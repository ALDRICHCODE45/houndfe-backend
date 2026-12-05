import type {
  OpeningDay,
  Weekday,
} from '../../shipping/pickup/domain/opening-hours';
import { createBusinessCalendar } from '../../chatbot-requests/domain/business-hours-calendar';
import {
  HOLD_DEFAULT_DURATION_MS,
  HOLD_OPEN_DAY_SCAN_DAYS,
  HOLD_REMINDER_LEAD_BUSINESS_MINUTES,
  HOLD_REMINDER_LEAD_MS,
  businessHoldDeadline,
  businessHoldReminderAt,
  holdReminderAt,
  toSaleHoldView,
  toStaffSaleHoldView,
} from './sale-hold';

const HOUR = 3_600_000;
const NOW = new Date('2026-11-18T12:00:00.000Z');
const at = (ms: number) => new Date(NOW.getTime() + ms);

describe('sale hold rules (pay-in-store-pickup / T1)', () => {
  it('defaults to 24 h with the reminder 3 h before (S3, S5)', () => {
    expect(HOLD_DEFAULT_DURATION_MS).toBe(24 * HOUR);
    expect(HOLD_REMINDER_LEAD_MS).toBe(3 * HOUR);
    expect(holdReminderAt(at(24 * HOUR), NOW)).toEqual(at(21 * HOUR));
  });

  it('skips the reminder when the hold is 3 h or shorter (reminder not in the future)', () => {
    expect(holdReminderAt(at(3 * HOUR + 1), NOW)).toEqual(at(1));
    expect(holdReminderAt(at(3 * HOUR), NOW)).toBeNull();
    expect(holdReminderAt(at(2 * HOUR), NOW)).toBeNull();
  });

  it('maps the columns to the wire view, null without an intent', () => {
    expect(
      toSaleHoldView({
        paymentIntent: null,
        holdExpiresAt: null,
        holdReminderAt: null,
        holdStage: 0,
        holdVersion: 0,
      }),
    ).toBeNull();
    expect(
      toSaleHoldView({
        paymentIntent: 'IN_STORE',
        holdExpiresAt: at(2 * HOUR),
        holdReminderAt: null,
        holdStage: 1,
        holdVersion: 3,
      }),
    ).toEqual({
      paymentIntent: 'IN_STORE',
      expiresAt: '2026-11-18T14:00:00.000Z',
      reminderAt: null,
      stage: 1,
      version: 3,
    });
  });

  it('T6 (S10): the staff view adds expiredAt = canceledAt only on a HOLD_EXPIRED cancel', () => {
    const hold = {
      paymentIntent: 'IN_STORE' as const,
      holdExpiresAt: at(2 * HOUR),
      holdReminderAt: null,
      holdStage: 2,
      holdVersion: 1,
    };
    expect(
      toStaffSaleHoldView({
        ...hold,
        cancelReason: 'HOLD_EXPIRED',
        canceledAt: at(HOUR),
      }),
    ).toEqual({
      paymentIntent: 'IN_STORE',
      expiresAt: '2026-11-18T14:00:00.000Z',
      reminderAt: null,
      stage: 2,
      version: 1,
      expiredAt: '2026-11-18T13:00:00.000Z',
    });
    // Another cancel reason, or an expiry without a cancel: exact old shape.
    for (const extra of [
      { cancelReason: 'CUSTOMER_REQUEST', canceledAt: at(HOUR) },
      { cancelReason: null, canceledAt: null },
    ]) {
      expect(toStaffSaleHoldView({ ...hold, ...extra })).toEqual(
        toSaleHoldView(hold),
      );
    }
    expect(
      toStaffSaleHoldView({
        ...hold,
        paymentIntent: null,
        cancelReason: 'HOLD_EXPIRED',
        canceledAt: at(HOUR),
      }),
    ).toBeNull();
  });
});

/**
 * pay-in-store-business-deadline / T1 (S1, S2) — the hold deadline in
 * business time. Instants are written with their offset (Mexico City is a
 * fixed -06:00 in 2026). 2026-12-05 is a Saturday.
 */
describe('business-time hold deadline (S1, S2)', () => {
  const WEEK: Weekday[] = [
    'MONDAY',
    'TUESDAY',
    'WEDNESDAY',
    'THURSDAY',
    'FRIDAY',
    'SATURDAY',
    'SUNDAY',
  ];
  const week = (
    ranges: Array<{ open: string; close: string }>,
    openDays: Weekday[],
  ): OpeningDay[] =>
    WEEK.map((day) => ({ day, ranges: openDays.includes(day) ? ranges : [] }));
  /** The SLA defaults: Mon–Sat 09:00–19:00, Sunday closed. */
  const mexico = (closedDates: string[] = []) =>
    createBusinessCalendar({
      timeZone: 'America/Mexico_City',
      days: week([{ open: '09:00', close: '19:00' }], WEEK.slice(0, 6)),
      closedDates,
    });
  const split = () =>
    createBusinessCalendar({
      timeZone: 'America/Mexico_City',
      days: week(
        [
          { open: '09:00', close: '13:00' },
          { open: '15:00', close: '19:00' },
        ],
        WEEK.slice(0, 5),
      ),
      closedDates: [],
    });
  const iso = (value: string) => new Date(value).toISOString();
  const deadline = (now: string, cal = mexico()) => {
    const result = businessHoldDeadline(cal, new Date(now));
    return {
      expiresAt: result.expiresAt.toISOString(),
      reminderAt: result.reminderAt?.toISOString() ?? null,
    };
  };

  it('uses one business day and a 3 business-hour reminder, scanning 14 days', () => {
    expect(HOLD_REMINDER_LEAD_BUSINESS_MINUTES).toBe(180);
    expect(HOLD_OPEN_DAY_SCAN_DAYS).toBe(14);
  });

  it('S1: Saturday 11:55 with Sunday closed -> Monday 11:55; reminder crosses back to Saturday', () => {
    expect(deadline('2026-12-05T11:55:00-06:00')).toEqual({
      expiresAt: iso('2026-12-07T11:55:00-06:00'),
      // Monday 09:00-11:55 is 2 h 55 min; the last 5 min are Saturday's.
      reminderAt: iso('2026-12-05T18:55:00-06:00'),
    });
  });

  it('keeps seconds and milliseconds of the wall clock', () => {
    expect(deadline('2026-12-03T10:15:42.250-06:00').expiresAt).toBe(
      iso('2026-12-04T10:15:42.250-06:00'),
    );
  });

  it('a time after that day’s last close -> that day’s close', () => {
    expect(deadline('2026-12-04T20:30:00-06:00')).toEqual({
      expiresAt: iso('2026-12-05T19:00:00-06:00'),
      reminderAt: iso('2026-12-05T16:00:00-06:00'),
    });
  });

  it('exactly at the close stays at the close', () => {
    expect(deadline('2026-12-03T19:00:00-06:00').expiresAt).toBe(
      iso('2026-12-04T19:00:00-06:00'),
    );
  });

  it('a time before that day’s first opening -> that day’s last close', () => {
    expect(deadline('2026-12-03T07:00:00-06:00')).toEqual({
      expiresAt: iso('2026-12-04T19:00:00-06:00'),
      reminderAt: iso('2026-12-04T16:00:00-06:00'),
    });
  });

  it('skips a closed date (Saturday holiday + closed Sunday -> Monday)', () => {
    expect(
      deadline('2026-12-11T10:00:00-06:00', mexico(['2026-12-12'])),
    ).toEqual({
      expiresAt: iso('2026-12-14T10:00:00-06:00'),
      // Monday 09:00-10:00 is 1 h; the other 2 h are Friday 17:00-19:00.
      reminderAt: iso('2026-12-11T17:00:00-06:00'),
    });
  });

  describe('several ranges per day (09-13, 15-19, Mon-Fri)', () => {
    it('inside the second range: same time; the reminder spans the break', () => {
      expect(deadline('2026-12-08T16:00:00-06:00', split())).toEqual({
        expiresAt: iso('2026-12-09T16:00:00-06:00'),
        reminderAt: iso('2026-12-09T11:00:00-06:00'),
      });
    });

    it('during the midday break: same time (inside the day’s hours span)', () => {
      expect(deadline('2026-12-08T14:00:00-06:00', split())).toEqual({
        expiresAt: iso('2026-12-09T14:00:00-06:00'),
        reminderAt: iso('2026-12-09T10:00:00-06:00'),
      });
    });

    it('after the last close: the close of the second range', () => {
      expect(deadline('2026-12-08T20:00:00-06:00', split()).expiresAt).toBe(
        iso('2026-12-09T19:00:00-06:00'),
      );
    });

    it('before the first opening: the last close, not the first one', () => {
      expect(deadline('2026-12-08T08:00:00-06:00', split()).expiresAt).toBe(
        iso('2026-12-09T19:00:00-06:00'),
      );
    });

    it('Friday -> Monday (weekend without ranges)', () => {
      expect(deadline('2026-12-04T12:00:00-06:00', split()).expiresAt).toBe(
        iso('2026-12-07T12:00:00-06:00'),
      );
    });
  });

  describe('America/Mexico_City around midnight (local date, not UTC)', () => {
    it('Friday 23:30 local (Saturday in UTC) -> Saturday’s close', () => {
      expect(deadline('2026-12-04T23:30:00-06:00')).toEqual({
        expiresAt: iso('2026-12-05T19:00:00-06:00'),
        reminderAt: iso('2026-12-05T16:00:00-06:00'),
      });
    });

    it('Saturday 23:30 local (Sunday in UTC) -> Monday’s close', () => {
      expect(deadline('2026-12-05T23:30:00-06:00').expiresAt).toBe(
        iso('2026-12-07T19:00:00-06:00'),
      );
    });

    it('Saturday 00:30 local -> Monday 00:30 is before opening -> Monday’s close', () => {
      expect(deadline('2026-12-05T00:30:00-06:00').expiresAt).toBe(
        iso('2026-12-07T19:00:00-06:00'),
      );
    });
  });

  it('the reminder is null when 3 business hours before is already past', () => {
    const tiny = createBusinessCalendar({
      timeZone: 'America/Mexico_City',
      days: week([{ open: '09:00', close: '10:00' }], WEEK),
      closedDates: [],
    });
    // Tuesday 09:30; 3 business hours back is Saturday 09:30 (in the past).
    expect(deadline('2026-12-07T09:30:00-06:00', tiny)).toEqual({
      expiresAt: iso('2026-12-08T09:30:00-06:00'),
      reminderAt: null,
    });
  });

  it('S2: no open day within 14 days -> now + 24 h, reminder 3 h before', () => {
    const closed = Array.from(
      { length: 14 },
      (_, i) => `2026-12-${String(8 + i).padStart(2, '0')}`,
    );
    expect(deadline('2026-12-07T10:00:00-06:00', mexico(closed))).toEqual({
      expiresAt: iso('2026-12-08T10:00:00-06:00'),
      reminderAt: iso('2026-12-08T07:00:00-06:00'),
    });
    // Day 14 itself is still scanned.
    expect(
      deadline('2026-12-07T10:00:00-06:00', mexico(closed.slice(0, 13)))
        .expiresAt,
    ).toBe(iso('2026-12-21T10:00:00-06:00'));
  });

  it('S2: no calendar (unusable settings) -> now + 24 h, reminder 3 h before', () => {
    const now = new Date('2026-12-05T11:55:00-06:00');
    expect(businessHoldDeadline(null, now)).toEqual({
      expiresAt: new Date(now.getTime() + 24 * HOUR),
      reminderAt: new Date(now.getTime() + 21 * HOUR),
    });
  });

  describe('businessHoldReminderAt (staff PATCH keeps its explicit deadline)', () => {
    const reminder = (expiresAt: string, now: string, cal = mexico()) =>
      businessHoldReminderAt(
        cal,
        new Date(expiresAt),
        new Date(now),
      )?.toISOString() ?? null;

    it('is 3 business hours before the explicit deadline', () => {
      expect(
        reminder('2026-12-07T11:55:00-06:00', '2026-12-05T10:00:00-06:00'),
      ).toBe(iso('2026-12-05T18:55:00-06:00'));
    });

    it('a deadline outside hours counts back from the last close', () => {
      expect(
        reminder('2026-12-06T15:00:00-06:00', '2026-12-05T10:00:00-06:00'),
      ).toBe(iso('2026-12-05T16:00:00-06:00'));
    });

    it('is null when that instant is not in the future', () => {
      expect(
        reminder('2026-12-07T11:55:00-06:00', '2026-12-05T18:55:00-06:00'),
      ).toBeNull();
      expect(
        reminder('2026-12-07T11:55:00-06:00', '2026-12-06T12:00:00-06:00'),
      ).toBeNull();
    });

    it('without a calendar falls back to 3 wall-clock hours', () => {
      const now = new Date('2026-12-05T10:00:00-06:00');
      const expiresAt = new Date('2026-12-07T11:55:00-06:00');
      expect(businessHoldReminderAt(null, expiresAt, now)).toEqual(
        holdReminderAt(expiresAt, now),
      );
    });
  });
});

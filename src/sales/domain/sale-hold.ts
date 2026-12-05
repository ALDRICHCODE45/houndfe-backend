/**
 * pay-in-store-pickup / T1 — hold rules of a pay-in-store PICKUP sale.
 *
 * S2/S5: the bot marks the intent with a default hold; staff move the
 * deadline per sale. S3: the customer reminder goes out before the deadline,
 * and only when the reminder instant is still in the future.
 *
 * pay-in-store-business-deadline / T1 (S1, S2): the bot's default hold is
 * ONE BUSINESS DAY on the branch's «Atención del chatbot» calendar (opening
 * hours + closed dates, in its time zone), see `businessHoldDeadline`, and the
 * reminder is 3 BUSINESS hours before the deadline (`businessHoldReminderAt`,
 * also used for a staff deadline). The wall-clock 24 h / 3 h values below are
 * the fallback when the calendar has no open day within 14 days.
 *
 * T2 expiry eligibility (documented here, enforced by the sweep): a hold
 * expires only while the sale is CONFIRMED, `paymentStatus` CREDIT and
 * `paidCents` 0. Any counter payment (PARTIAL/PAID) takes the sale out of
 * the expiry flow without touching the hold columns.
 */
import {
  BusinessCalendarError,
  type BusinessCalendar,
} from '../../chatbot-requests/domain/business-hours-calendar';

export type SalePaymentIntent = 'IN_STORE';

export const HOLD_DEFAULT_DURATION_MS = 24 * 60 * 60 * 1000;
export const HOLD_REMINDER_LEAD_MS = 3 * 60 * 60 * 1000;

/** S1: the reminder lead, in business minutes of the branch calendar. */
export const HOLD_REMINDER_LEAD_BUSINESS_MINUTES = 180;
/** S2: local dates scanned for the next open day before falling back. */
export const HOLD_OPEN_DAY_SCAN_DAYS = 14;

/** `holdStage` values written by the T2 sweep. */
export const HOLD_STAGE = { NONE: 0, REMINDED: 1, EXPIRED: 2 } as const;

/** Reminder instant for a deadline, or null when it would not be in the future. */
export function holdReminderAt(expiresAt: Date, now: Date): Date | null {
  const reminderAt = new Date(expiresAt.getTime() - HOLD_REMINDER_LEAD_MS);
  return reminderAt.getTime() > now.getTime() ? reminderAt : null;
}

/**
 * S1/S3: 3 business hours before `expiresAt` on the calendar, or null when
 * that instant is not in the future. Without a usable calendar (or with no
 * business time inside its horizon) it is the wall-clock `holdReminderAt`.
 */
export function businessHoldReminderAt(
  calendar: BusinessCalendar | null,
  expiresAt: Date,
  now: Date,
): Date | null {
  if (!calendar) return holdReminderAt(expiresAt, now);
  let reminderAt: Date;
  try {
    reminderAt = calendar.subtractBusinessMinutes(
      expiresAt,
      HOLD_REMINDER_LEAD_BUSINESS_MINUTES,
    );
  } catch (error) {
    if (error instanceof BusinessCalendarError) {
      return holdReminderAt(expiresAt, now);
    }
    throw error;
  }
  return reminderAt.getTime() > now.getTime() ? reminderAt : null;
}

/**
 * S1 "1 día hábil": the same local wall clock as `now` on the next OPEN day
 * of the calendar (a weekday with ranges that is not a closed date, strictly
 * after today's local date). When that time is before the day's first opening
 * or after its last close, the deadline is the day's LAST close (a time inside
 * a midday break is kept). Reminder: `businessHoldReminderAt`.
 *
 * S2: no calendar, or no open day within `HOLD_OPEN_DAY_SCAN_DAYS`: the
 * previous rule (now + 24 h, reminder 3 h before).
 */
export function businessHoldDeadline(
  calendar: BusinessCalendar | null,
  now: Date,
): { expiresAt: Date; reminderAt: Date | null } {
  const next = calendar?.wallTimeOnNextOpenDay(now, HOLD_OPEN_DAY_SCAN_DAYS);
  if (!calendar || !next) {
    const expiresAt = new Date(now.getTime() + HOLD_DEFAULT_DURATION_MS);
    return { expiresAt, reminderAt: holdReminderAt(expiresAt, now) };
  }
  const firstOpen = next.ranges[0][0].getTime();
  const lastClose = next.ranges[next.ranges.length - 1][1];
  const wall = next.at.getTime();
  const expiresAt =
    wall < firstOpen || wall > lastClose.getTime() ? lastClose : next.at;
  return {
    expiresAt,
    reminderAt: businessHoldReminderAt(calendar, expiresAt, now),
  };
}

/** Wire shape of the hold on staff and bot reads. */
export interface SaleHoldView {
  paymentIntent: SalePaymentIntent;
  expiresAt: string | null;
  reminderAt: string | null;
  stage: number;
  version: number;
}

export interface SaleHoldColumns {
  paymentIntent: SalePaymentIntent | null;
  holdExpiresAt: Date | null;
  holdReminderAt: Date | null;
  holdStage: number;
  holdVersion: number;
}

/** `null` for every sale that never declared a payment intent. */
export function toSaleHoldView(row: SaleHoldColumns): SaleHoldView | null {
  if (row.paymentIntent === null) return null;
  return {
    paymentIntent: row.paymentIntent,
    expiresAt: row.holdExpiresAt?.toISOString() ?? null,
    reminderAt: row.holdReminderAt?.toISOString() ?? null,
    stage: row.holdStage,
    version: row.holdVersion,
  };
}

/**
 * pay-in-store-pickup / T6 (S10) — the hold on STAFF reads (sale detail and
 * list rows): the bot view plus `expiredAt`, when the expiry was applied.
 *
 * Derived without a column: a HOLD_EXPIRED cancellation (sweep or manual
 * «Vencer apartado ahora») is the expiry, so `expiredAt` = `canceledAt`.
 * The key is present ONLY then (additive: every other hold keeps its exact
 * previous shape). An expiry that did NOT cancel (REVIEW / SETTLED, stage
 * 2) stores no instant: no `expiredAt`; staff read `stage` 2 with
 * `expiresAt` (the sweep applies it at the deadline; a manual expiry may be
 * earlier).
 */
export interface StaffSaleHoldView extends SaleHoldView {
  expiredAt?: string;
}

export function toStaffSaleHoldView(
  row: SaleHoldColumns & {
    cancelReason: string | null;
    canceledAt: Date | null;
  },
): StaffSaleHoldView | null {
  const view = toSaleHoldView(row);
  if (view === null) return null;
  if (row.cancelReason !== 'HOLD_EXPIRED' || !row.canceledAt) return view;
  return { ...view, expiredAt: row.canceledAt.toISOString() };
}

export const SALE_HOLD_SELECT = {
  paymentIntent: true,
  holdExpiresAt: true,
  holdReminderAt: true,
  holdStage: true,
  holdVersion: true,
} as const;

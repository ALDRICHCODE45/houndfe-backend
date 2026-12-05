/**
 * pay-in-store-business-deadline — the «Atención del chatbot» calendar a hold
 * spec's tenant runs on. The pay-in-store hold is one BUSINESS day on that
 * calendar, so a spec that reasons in wall-clock hours (24 h hold, reminder
 * 3 h before) seeds `ALWAYS_OPEN`: every day 00:00–24:00 in Mexico City (no
 * DST since 2022), where one business day is exactly 24 h and 3 business
 * hours exactly 3 h, whatever the real clock says when the suite runs.
 *
 * Written straight to the table (fixture): `24:00` is not accepted by the
 * settings PUT validation, but the business calendar reads it as the end of
 * the day.
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import { defaultSettings } from '../../chatbot-settings/domain/chatbot-attention-settings';
import {
  WEEKDAYS,
  type OpeningDay,
  type Weekday,
} from '../../shipping/pickup/domain/opening-hours';

export const HOLD_TEST_TIME_ZONE = 'America/Mexico_City';

/** The same ranges on `openDays`, no ranges on the other weekdays. */
export function holdWeek(
  ranges: Array<{ open: string; close: string }>,
  openDays: readonly Weekday[] = WEEKDAYS,
): OpeningDay[] {
  return WEEKDAYS.map((day) => ({
    day,
    ranges: openDays.includes(day) ? ranges : [],
  }));
}

export const ALWAYS_OPEN: OpeningDay[] = holdWeek([
  { open: '00:00', close: '24:00' },
]);

export async function seedHoldCalendar(
  prisma: PrismaClient,
  tenantId: string,
  days: OpeningDay[] = ALWAYS_OPEN,
  closedDates: string[] = [],
): Promise<void> {
  const defaults = defaultSettings();
  await prisma.chatbotAttentionSettings.create({
    data: {
      tenantId,
      version: 1,
      timeZone: HOLD_TEST_TIME_ZONE,
      days: days as unknown as Prisma.InputJsonArray,
      closedDates,
      slas: defaults.slas as unknown as Prisma.InputJsonArray,
      windowWarningMinutes: defaults.windowWarningMinutes,
      templateCostText: defaults.templateCostText,
      enabledSubtypes: defaults.enabledSubtypes,
      receiptCloseMarginMinutes: defaults.receiptCloseMarginMinutes,
      schedulingEnabled: false,
      slotMinutes: defaults.scheduling.slotMinutes,
      slotsOffered: defaults.scheduling.slotsOffered,
      maxScheduledPerSlot: defaults.scheduling.maxScheduledPerSlot,
    },
  });
}

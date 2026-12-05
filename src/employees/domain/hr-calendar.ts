/**
 * HR business calendar (AUTH-RRHH-08). HR dates (`effectiveFrom`, …) are
 * calendar dates persisted at UTC midnight (`@db.Date`). "Today" must be the
 * business-local date, not the UTC one: at 19:00 in Mexico City it is already
 * tomorrow in UTC.
 */
export const HR_TIME_ZONE = 'America/Mexico_City';

/** Today's business-local date as a UTC-midnight `Date` (comparable to `@db.Date`). */
export function hrTodayUtcDate(now: Date = new Date()): Date {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: HR_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now); // YYYY-MM-DD
  return new Date(`${parts}T00:00:00.000Z`);
}

/** A calendar date input (`YYYY-MM-DD` or ISO) as UTC midnight of its date part. */
export function toUtcCalendarDate(value: string | Date): Date {
  if (typeof value === 'string') {
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(value);
    if (match) return new Date(`${match[1]}T00:00:00.000Z`);
  }
  const d = new Date(value);
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
  );
}

/** True when `effectiveFrom` is after the business-local today. */
export function isScheduled(
  effectiveFrom: Date | string,
  now: Date = new Date(),
): boolean {
  return (
    toUtcCalendarDate(effectiveFrom).getTime() > hrTodayUtcDate(now).getTime()
  );
}

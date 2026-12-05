/**
 * audit COT-04 — quotation expiry resolution.
 *
 * The editor's «7 / 15 / 30 días» buttons mean a calendar DAY in the
 * sucursal. A date-only value (`YYYY-MM-DD`) is therefore stored as the last
 * millisecond of that day in the sucursal time zone (America/Mexico_City),
 * so the lazy EXPIRED transition, the editor and the PDF «Válido hasta» all
 * name the same local day. A full ISO instant is kept exactly as sent.
 */
export const QUOTATION_TIME_ZONE = 'America/Mexico_City';

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

export function resolveQuotationExpiry(
  value: string,
  timeZone: string = QUOTATION_TIME_ZONE,
): Date {
  const match = DATE_ONLY.exec(value);
  if (!match) return new Date(value);
  const [, y, m, d] = match.map(Number);
  // Start of the NEXT local day, minus 1 ms.
  const nextDayUtcGuess = Date.UTC(y, m - 1, d + 1, 0, 0, 0, 0);
  const offset = zoneOffsetMs(new Date(nextDayUtcGuess), timeZone);
  return new Date(nextDayUtcGuess - offset - 1);
}

/** `local wall clock − UTC` of `at` in `timeZone`, in milliseconds. */
function zoneOffsetMs(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at);
  const get = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value ?? 0);
  const wallClockAsUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return wallClockAsUtc - Math.floor(at.getTime() / 1000) * 1000;
}

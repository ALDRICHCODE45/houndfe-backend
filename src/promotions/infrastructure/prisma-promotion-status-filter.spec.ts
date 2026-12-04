import { buildPromotionEffectiveStatusWhere } from './prisma-promotion-status-filter';
import { derivePromotionEffectiveStatus } from '../domain/promotion-effective-status';
import type { PromotionStatus } from '../domain/promotion.entity';

type Row = {
  status: PromotionStatus;
  manuallyEnded: boolean;
  startDate: Date | null;
  endDate: Date | null;
};

/**
 * Minimal evaluator for the Prisma `where` subset the builder emits
 * (AND / OR / NOT, equality, null, gt/gte/lt/lte/not). Lets the spec pin
 * the SQL translation against the domain rule row by row instead of
 * snapshotting a query shape.
 */
function matches(row: Row, where: unknown): boolean {
  if (where === null || typeof where !== 'object') return true;
  return Object.entries(where as Record<string, unknown>).every(
    ([key, cond]) => {
      if (key === 'AND')
        return (cond as unknown[]).every((c) => matches(row, c));
      if (key === 'OR') return (cond as unknown[]).some((c) => matches(row, c));
      if (key === 'NOT') return !matches(row, cond);
      const value = (row as Record<string, unknown>)[key];
      if (cond === null) return value === null;
      if (cond instanceof Date || typeof cond !== 'object') {
        return cond instanceof Date
          ? value instanceof Date && value.getTime() === cond.getTime()
          : value === cond;
      }
      return Object.entries(cond as Record<string, unknown>).every(
        ([op, operand]) => {
          if (op === 'not') return value !== operand;
          if (value === null || value === undefined) return false;
          const a = (value as Date).getTime();
          const b = (operand as Date).getTime();
          if (op === 'gt') return a > b;
          if (op === 'gte') return a >= b;
          if (op === 'lt') return a < b;
          if (op === 'lte') return a <= b;
          throw new Error(`unsupported operator ${op}`);
        },
      );
    },
  );
}

const NOW = new Date('2026-12-04T18:00:00.000Z');
const PAST_START = new Date('2026-12-01T06:00:00.000Z');
const FUTURE_START = new Date('2026-12-10T06:00:00.000Z');
const PAST_END = new Date('2026-11-26T05:59:59.999Z');
const FUTURE_END = new Date('2026-12-26T05:59:59.999Z');

const STARTS = [null, PAST_START, NOW, FUTURE_START];
const ENDS = [null, PAST_END, NOW, FUTURE_END];
const STORED: PromotionStatus[] = ['ACTIVE', 'SCHEDULED', 'ENDED'];

function allRows(): Row[] {
  const rows: Row[] = [];
  for (const startDate of STARTS)
    for (const endDate of ENDS) {
      // Persisted rows always satisfy endDate >= startDate.
      if (startDate && endDate && endDate < startDate) continue;
      for (const status of STORED)
        for (const manuallyEnded of [false, true])
          rows.push({ status, manuallyEnded, startDate, endDate });
    }
  return rows;
}

describe('buildPromotionEffectiveStatusWhere', () => {
  it.each(STORED)(
    'status=%s selects exactly the rows whose effective status matches (stale column ignored)',
    (filter) => {
      const where = buildPromotionEffectiveStatusWhere(filter, NOW);
      for (const row of allRows()) {
        const expected = derivePromotionEffectiveStatus(row, NOW) === filter;
        expect({ row, selected: matches(row, where) }).toEqual({
          row,
          selected: expected,
        });
      }
    },
  );

  it.each(STORED)('never reads the persisted status column (%s)', (filter) => {
    expect(
      JSON.stringify(buildPromotionEffectiveStatusWhere(filter, NOW)),
    ).not.toContain('"status"');
  });

  it('the three filters partition every row (each row in exactly one bucket)', () => {
    const wheres = STORED.map((s) =>
      buildPromotionEffectiveStatusWhere(s, NOW),
    );
    for (const row of allRows()) {
      expect(wheres.filter((w) => matches(row, w))).toHaveLength(1);
    }
  });

  it('reported dev cases land in the date-derived bucket', () => {
    const scheduledButRunning: Row = {
      status: 'SCHEDULED',
      manuallyEnded: false,
      startDate: PAST_START,
      endDate: FUTURE_END,
    };
    const activeButExpired: Row = {
      status: 'ACTIVE',
      manuallyEnded: false,
      startDate: null,
      endDate: PAST_END,
    };
    const endedColumnButRunning: Row = {
      status: 'ENDED',
      manuallyEnded: false,
      startDate: PAST_START,
      endDate: FUTURE_END,
    };
    const active = buildPromotionEffectiveStatusWhere('ACTIVE', NOW);
    const ended = buildPromotionEffectiveStatusWhere('ENDED', NOW);
    expect(matches(scheduledButRunning, active)).toBe(true);
    expect(matches(activeButExpired, ended)).toBe(true);
    expect(matches(activeButExpired, active)).toBe(false);
    expect(matches(endedColumnButRunning, active)).toBe(true);
    expect(matches(endedColumnButRunning, ended)).toBe(false);
  });

  it('ACTIVE keeps the inclusive-bounds shape used by the bot snapshot', () => {
    expect(buildPromotionEffectiveStatusWhere('ACTIVE', NOW)).toEqual({
      manuallyEnded: false,
      AND: [
        { OR: [{ startDate: null }, { startDate: { lte: NOW } }] },
        { OR: [{ endDate: null }, { endDate: { gte: NOW } }] },
      ],
    });
  });
});

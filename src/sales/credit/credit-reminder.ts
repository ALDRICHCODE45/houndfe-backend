/**
 * customer-credit / T2 (S8) — the per-customer credit reminder planner. Pure:
 * the sweep reads the customer's open sales, the branch switch / offsets and
 * the stages already handled (under a per-customer lock) and applies the plan.
 *
 * ONE reminder per customer lists EVERY open debt (confirmed sales with
 * `openDebtCents > 0`, oldest due first; a sale without due date is listed
 * last). What triggers it is a STAGE: (due day D of a sale, offset o), due on
 * the local day `D + o`. Days:
 *
 *   - D is the UTC calendar date of `dueDate`, the due day of `GET /sales`
 *     and of the overdue cut (POS-picked dates are stored at 00:00Z);
 *   - "today" is the local date in the business timezone (the overdue cut's
 *     `businessToday`), so the day turns at local midnight, not at 00:00Z.
 *
 * For each due day only the LATEST reached offset counts (never a burst: on
 * the due day, 0 wins over -3), and only while it is at most
 * `CREDIT_REMINDER_GRACE_DAYS` late (a missed tick or a short outage still
 * sends it; a stage missed for longer, e.g. while the switch was OFF, is
 * never sent late). A stage that falls on or before the day of the sale
 * itself is ignored (a 1-day term never gets the "in 3 days" reminder). A
 * stage already handled (sent, or skipped for lack of phone) never goes
 * again; several sales due the same day share one stage; stages of several
 * due days that are due together go in the same reminder.
 */
import { businessToday } from '../../inventory/domain/fefo-allocator';

/** A missed stage is still sent up to this many days late. */
export const CREDIT_REMINDER_GRACE_DAYS = 2;

/** One confirmed sale of the customer (paid ones are filtered here too). */
export interface CreditDebt {
  saleId: string;
  folio: string | null;
  openDebtCents: number;
  confirmedAt: Date | null;
  dueDate: Date | null;
}

/** A stage: the due day (YYYY-MM-DD) and the offset in days. */
export interface CreditReminderStage {
  dueDate: string;
  offsetDays: number;
}

export interface CreditReminderFacts {
  /** The branch `creditRemindersEnabled`. */
  enabled: boolean;
  /** The branch `creditReminderOffsetsDays`. */
  offsetsDays: readonly number[];
  debts: readonly CreditDebt[];
  /** Stages already handled for this customer. */
  sentStages: readonly CreditReminderStage[];
}

export interface CreditReminderSale {
  saleId: string;
  folio: string | null;
  openDebtCents: number;
  /** Due day (YYYY-MM-DD) or null. */
  dueDate: string | null;
  /** The due day is before today (the overdue cut of `GET /sales`). */
  overdue: boolean;
}

export type CreditReminderPlan =
  | { kind: 'none' }
  | {
      kind: 'send';
      /** The local business day the plan was made for. */
      today: string;
      /** The stages this reminder handles, by due day. */
      stages: CreditReminderStage[];
      sales: CreditReminderSale[];
      totalOpenDebtCents: number;
      overdueDebtCents: number;
    };

const NONE: CreditReminderPlan = { kind: 'none' };

/** UTC calendar date of an instant. */
export const utcDay = (date: Date): string => date.toISOString().slice(0, 10);

/** `day + days` on the calendar (YYYY-MM-DD). */
export function addDays(day: string, days: number): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (YYYY-MM-DD). */
export function daysBetween(from: string, to: string): number {
  return Math.round(
    (Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) /
      86_400_000,
  );
}

/** The feed idempotency key of a reminder: its stages, in order. */
export function creditReminderKey(
  stages: readonly CreditReminderStage[],
): string {
  return [...stages]
    .sort(compareStages)
    .map((stage) => `${stage.dueDate}:${stage.offsetDays}`)
    .join('|');
}

function compareStages(a: CreditReminderStage, b: CreditReminderStage) {
  return a.dueDate === b.dueDate
    ? a.offsetDays - b.offsetDays
    : a.dueDate < b.dueDate
      ? -1
      : 1;
}

export function planCreditReminder(
  facts: CreditReminderFacts,
  now: Date,
  timeZone: string,
): CreditReminderPlan {
  if (!facts.enabled || facts.offsetsDays.length === 0) return NONE;
  const today = businessToday(now, timeZone);
  const open = facts.debts.filter((debt) => debt.openDebtCents > 0);
  const sent = new Set(
    facts.sentStages.map((s) => `${s.dueDate}:${s.offsetDays}`),
  );

  // The latest reached offset per due day, over the sales due that day.
  const latest = new Map<string, number>();
  for (const debt of open) {
    if (!debt.dueDate) continue;
    const dueDay = utcDay(debt.dueDate);
    const saleDay = debt.confirmedAt ? utcDay(debt.confirmedAt) : null;
    for (const offset of facts.offsetsDays) {
      const stageDay = addDays(dueDay, offset);
      if (stageDay > today) continue;
      if (saleDay !== null && stageDay <= saleDay) continue;
      const current = latest.get(dueDay);
      if (current === undefined || offset > current) latest.set(dueDay, offset);
    }
  }
  const stages: CreditReminderStage[] = [];
  for (const [dueDate, offsetDays] of latest) {
    const late = daysBetween(addDays(dueDate, offsetDays), today);
    if (late > CREDIT_REMINDER_GRACE_DAYS) continue;
    if (sent.has(`${dueDate}:${offsetDays}`)) continue;
    stages.push({ dueDate, offsetDays });
  }
  if (stages.length === 0) return NONE;
  stages.sort(compareStages);

  const sales = open
    .map(
      (debt): CreditReminderSale => ({
        saleId: debt.saleId,
        folio: debt.folio,
        openDebtCents: debt.openDebtCents,
        dueDate: debt.dueDate ? utcDay(debt.dueDate) : null,
        overdue: debt.dueDate !== null && utcDay(debt.dueDate) < today,
      }),
    )
    .sort((a, b) => {
      if (a.dueDate !== b.dueDate) {
        if (a.dueDate === null) return 1;
        if (b.dueDate === null) return -1;
        return a.dueDate < b.dueDate ? -1 : 1;
      }
      return a.saleId < b.saleId ? -1 : a.saleId > b.saleId ? 1 : 0;
    });
  return {
    kind: 'send',
    today,
    stages,
    sales,
    totalOpenDebtCents: sales.reduce((sum, s) => sum + s.openDebtCents, 0),
    overdueDebtCents: sales
      .filter((s) => s.overdue)
      .reduce((sum, s) => sum + s.openDebtCents, 0),
  };
}

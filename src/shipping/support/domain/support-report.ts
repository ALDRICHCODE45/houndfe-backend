/**
 * shipping-support-policy / T3 (S4; contract §4.3, §11.1 Q5, §12.5) — the
 * shipping support report: query validation and grouping math (pure).
 *
 * Range: LOCAL calendar dates of the business timezone (the analytics sales
 * reports' `America/Mexico_City`), half-open `[from, to)` like
 * `GET /analytics/*`, at most 366 days. A sale belongs to the local date of
 * its `confirmedAt`.
 *
 * One input row = one CONFIRMED sale whose shipping charge is backed by a
 * quote, with the money of the quote option that priced it (bot: the quote
 * row; POS: the selected option / own-route block inside the quote JSON).
 * Per order:
 *
 *   costCents             option cost (insurance never included)
 *   supportCents          option support (`creditCents`) from the snapshot
 *   chargedCents          the SHIPPING actually charged, taken from the
 *                         sale (shipping-support-policy T2/T3 verify D1):
 *                         `sales.shippingChargeCents` minus the option's
 *                         `insuranceCostCents` when the insurance is charged
 *                         to the customer, never below 0. Bot sales: the sale
 *                         charge (bot quotes carry no insurance).
 *   manualAdjustmentCents option customer charge − chargedCents (shipping
 *                         only; negative when more was charged). Whatever
 *                         made them differ counts: a manager `CHARGE`
 *                         (presets / chargeCents), an `OPTION_CHANGE` on a
 *                         charged order (charge kept, option changed) or any
 *                         other drift between the sale and the option. 0 when
 *                         they match (also after a DEFAULT / re-select).
 *
 * Staff-approved bot quotes (T5 verify; snapshot `supportBreakdown.override
 * = "SHIPPING_CHARGE_REVIEW"`, the computed policy result kept next to it):
 * `supportCents` is the COMPUTED policy support
 * (`supportBreakdown.computedSupportCents`) and `manualAdjustmentCents` the
 * computed customer charge (`costCents − computed support`) − chargedCents,
 * i.e. the approved support − the computed support when the sale charged
 * the approved charge (positive when the staff gave more). Those orders are
 * always in MANUAL_ADJUSTMENT (also when the amounts happen to match); their
 * rule group is the computed winning rule. Without a readable computed
 * support the stored support is kept.
 *
 * so `chargedCents = costCents − supportCents − manualAdjustmentCents` holds
 * per order, per group and in the totals (the option's
 * `customerChargeCents = costCents − creditCents`).
 *
 * `groupBy=rule` keys, in this order:
 *   PER_PIECE | FREE_FROM_TOTAL | PERCENT_OF_COST | FIXED_PER_ORDER — the
 *       snapshot's winning rule, support > 0;
 *   NO_SUPPORT — policy snapshot present, support 0 (winning rule null);
 *   LEGACY — no policy snapshot (priced before the policy existed) or an
 *       unreadable one;
 *   MANUAL_ADJUSTMENT — the orders with `manualAdjustmentCents ≠ 0` AGAIN
 *       (overlay).
 * The first six partition the orders (each order in exactly one, they sum to
 * `totals`); MANUAL_ADJUSTMENT is a subset view that overlaps them and must
 * not be added to them. `totals` always counts each order once.
 *
 * Every grouping is dense: every local date of the range, both channels and
 * every rule key appear, with zeros when empty.
 */
import { ANALYTICS_TIME_ZONE } from '../../../analytics/domain/analytics.constants';
import { enumerateLocalCalendarDates } from '../../../analytics/domain/local-calendar-dates';

export const SUPPORT_REPORT_TIME_ZONE = ANALYTICS_TIME_ZONE;
export const SUPPORT_REPORT_MAX_DAYS = 366;

export type SupportReportGroupBy = 'day' | 'channel' | 'rule';
const GROUP_BYS: readonly SupportReportGroupBy[] = ['day', 'channel', 'rule'];

export type SupportReportInvalidRule =
  | 'REQUIRED'
  | 'INVALID_DATE'
  | 'NOT_AFTER_FROM'
  | 'OUT_OF_RANGE';

export class SupportReportInvalidError extends Error {
  constructor(
    readonly field: 'from' | 'to' | 'groupBy',
    readonly rule: SupportReportInvalidRule,
    message?: string,
  ) {
    super(message ?? `${field}: ${rule}`);
    this.name = 'SupportReportInvalidError';
  }
}

export interface SupportReportQuery {
  from: string;
  to: string;
  groupBy: SupportReportGroupBy;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Days since 1970-01-01 of an exact real `YYYY-MM-DD`, else null. */
function dayNumber(value: string): number | null {
  const match = DATE.exec(value);
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  // Date.UTC is pure arithmetic on its arguments (no host timezone).
  const ms = Date.UTC(year, month - 1, day);
  const back = new Date(ms);
  if (
    year < 1 ||
    back.getUTCFullYear() !== year ||
    back.getUTCMonth() !== month - 1 ||
    back.getUTCDate() !== day
  ) {
    return null;
  }
  return ms / 86_400_000;
}

function parseDate(field: 'from' | 'to', raw: unknown): [string, number] {
  if (raw === undefined || raw === null || raw === '') {
    throw new SupportReportInvalidError(
      field,
      'REQUIRED',
      `${field} is required (YYYY-MM-DD in ${SUPPORT_REPORT_TIME_ZONE})`,
    );
  }
  const day = typeof raw === 'string' ? dayNumber(raw) : null;
  if (day === null) {
    throw new SupportReportInvalidError(
      field,
      'INVALID_DATE',
      `${field} must be an exact YYYY-MM-DD local date in ${SUPPORT_REPORT_TIME_ZONE}`,
    );
  }
  return [raw as string, day];
}

export function parseSupportReportQuery(raw: {
  from?: unknown;
  to?: unknown;
  groupBy?: unknown;
}): SupportReportQuery {
  const [from, fromDay] = parseDate('from', raw.from);
  const [to, toDay] = parseDate('to', raw.to);
  if (toDay <= fromDay) {
    throw new SupportReportInvalidError(
      'to',
      'NOT_AFTER_FROM',
      'to must be after from (the range is half-open [from, to))',
    );
  }
  if (toDay - fromDay > SUPPORT_REPORT_MAX_DAYS) {
    throw new SupportReportInvalidError(
      'to',
      'OUT_OF_RANGE',
      `The range spans at most ${SUPPORT_REPORT_MAX_DAYS} days`,
    );
  }
  let groupBy: SupportReportGroupBy = 'day';
  if (raw.groupBy !== undefined && raw.groupBy !== '') {
    if (!GROUP_BYS.includes(raw.groupBy as SupportReportGroupBy)) {
      throw new SupportReportInvalidError(
        'groupBy',
        'OUT_OF_RANGE',
        'groupBy must be day, channel or rule',
      );
    }
    groupBy = raw.groupBy as SupportReportGroupBy;
  }
  return { from, to, groupBy };
}

/** One quote-backed CONFIRMED sale (read by the report service). */
export interface SupportReportRow {
  /** Local date (business timezone) of `confirmedAt`. */
  localDate: string;
  /** Sale channel; ONLINE = the chatbot. */
  channel: 'POS' | 'ONLINE';
  /** The priced option (bot: quote row; POS: selected option JSON). */
  costCents: number;
  supportCents: number;
  customerChargeCents: number;
  /** `sales.shippingChargeCents` (POS: insurance included when charged). */
  saleChargeCents: number;
  /** `sales.shippingInsuranceChargedToCustomer`; null on bot sales. */
  insuranceChargedToCustomer: boolean | null;
  /** The selected option's `insuranceCostCents`; null on bot sales. */
  insuranceCostCents: number | null;
  /** Snapshot version of the priced option; null = priced before the policy. */
  policyVersion: number | null;
  /** Snapshot `winningRule` (raw). */
  winningRule: string | null;
  /** Snapshot `override` (raw): `SHIPPING_CHARGE_REVIEW` = staff-approved. */
  override: string | null;
  /** Snapshot `computedSupportCents` of an override (the policy support). */
  computedSupportCents: number | null;
}

/** `supportBreakdown.override` of a staff-approved bot quote (T5). */
export const SHIPPING_CHARGE_REVIEW_OVERRIDE = 'SHIPPING_CHARGE_REVIEW';

export const SUPPORT_REPORT_CHANNELS = ['POS', 'CHATBOT'] as const;
export type SupportReportChannel = (typeof SUPPORT_REPORT_CHANNELS)[number];

export const SUPPORT_REPORT_RULE_KEYS = [
  'PER_PIECE',
  'FREE_FROM_TOTAL',
  'PERCENT_OF_COST',
  'FIXED_PER_ORDER',
  'NO_SUPPORT',
  'LEGACY',
  'MANUAL_ADJUSTMENT',
] as const;
export type SupportReportRuleKey = (typeof SUPPORT_REPORT_RULE_KEYS)[number];

const WINNING_RULES = new Set<string>([
  'PER_PIECE',
  'FREE_FROM_TOTAL',
  'PERCENT_OF_COST',
  'FIXED_PER_ORDER',
]);

export interface SupportReportTotals {
  orders: number;
  costCents: number;
  supportCents: number;
  chargedCents: number;
  manualAdjustmentCents: number;
}

export interface SupportReportGroup extends SupportReportTotals {
  key: string;
}

export interface SupportReport {
  from: string;
  to: string;
  groupBy: SupportReportGroupBy;
  timeZone: string;
  groups: SupportReportGroup[];
  totals: SupportReportTotals;
}

interface OrderMoney {
  costCents: number;
  supportCents: number;
  chargedCents: number;
  manualAdjustmentCents: number;
  adjusted: boolean;
}

const isOverride = (row: SupportReportRow): boolean =>
  row.override === SHIPPING_CHARGE_REVIEW_OVERRIDE;

/** The policy support of the order (the computed one on an override). */
function policySupportCents(row: SupportReportRow): number {
  return isOverride(row) && row.computedSupportCents !== null
    ? row.computedSupportCents
    : row.supportCents;
}

function orderMoney(row: SupportReportRow): OrderMoney {
  const insuranceCents =
    row.insuranceChargedToCustomer === true ? (row.insuranceCostCents ?? 0) : 0;
  const chargedCents = Math.max(0, row.saleChargeCents - insuranceCents);
  const supportCents = policySupportCents(row);
  // The policy's customer charge; equal to the option's outside overrides.
  const computedChargeCents = isOverride(row)
    ? row.costCents - supportCents
    : row.customerChargeCents;
  const manualAdjustmentCents = computedChargeCents - chargedCents;
  return {
    costCents: row.costCents,
    supportCents,
    chargedCents,
    manualAdjustmentCents,
    adjusted: manualAdjustmentCents !== 0 || isOverride(row),
  };
}

/** The partition key of `groupBy=rule` (never MANUAL_ADJUSTMENT). */
export function ruleKeyOf(row: SupportReportRow): SupportReportRuleKey {
  if (row.policyVersion === null) return 'LEGACY';
  if (policySupportCents(row) === 0) return 'NO_SUPPORT';
  if (row.winningRule !== null && WINNING_RULES.has(row.winningRule)) {
    return row.winningRule as SupportReportRuleKey;
  }
  return 'LEGACY';
}

const emptyTotals = (): SupportReportTotals => ({
  orders: 0,
  costCents: 0,
  supportCents: 0,
  chargedCents: 0,
  manualAdjustmentCents: 0,
});

function add(target: SupportReportTotals, money: OrderMoney): void {
  target.orders += 1;
  target.costCents += money.costCents;
  target.supportCents += money.supportCents;
  target.chargedCents += money.chargedCents;
  target.manualAdjustmentCents += money.manualAdjustmentCents;
}

export function buildSupportReport(
  query: SupportReportQuery,
  rows: readonly SupportReportRow[],
): SupportReport {
  const keys: readonly string[] =
    query.groupBy === 'day'
      ? enumerateLocalCalendarDates(query.from, query.to)
      : query.groupBy === 'channel'
        ? SUPPORT_REPORT_CHANNELS
        : SUPPORT_REPORT_RULE_KEYS;
  const groups = new Map<string, SupportReportTotals>(
    keys.map((key) => [key, emptyTotals()]),
  );
  const totals = emptyTotals();
  for (const row of rows) {
    const money = orderMoney(row);
    add(totals, money);
    const key =
      query.groupBy === 'day'
        ? row.localDate
        : query.groupBy === 'channel'
          ? row.channel === 'ONLINE'
            ? 'CHATBOT'
            : 'POS'
          : ruleKeyOf(row);
    // A row outside the keys (cannot happen with the service's range
    // filter) still counts in the totals.
    const group = groups.get(key);
    if (group) add(group, money);
    if (query.groupBy === 'rule' && money.adjusted) {
      add(groups.get('MANUAL_ADJUSTMENT')!, money);
    }
  }
  return {
    from: query.from,
    to: query.to,
    groupBy: query.groupBy,
    timeZone: SUPPORT_REPORT_TIME_ZONE,
    groups: keys.map((key) => ({ key, ...groups.get(key)! })),
    totals,
  };
}

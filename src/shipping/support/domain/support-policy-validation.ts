/**
 * shipping-support-policy / T1 (S2; contract §1, §2, §11.1 + frontend
 * contract) — validation of the `PUT /shipping/support-policy` body and the
 * preview body. Every failure is `SupportPolicyInvalidError {field, rule}`,
 * answered as `400 SUPPORT_POLICY_INVALID` with `details: {field, rule}`.
 *
 * `rule` is one of the six codes promised to the frontend:
 *   REQUIRED      — missing, null where not allowed, or the wrong JSON type.
 *   EMPTY         — `rules: []` (the canonical «Sin apoyo» is [{type:NONE}]).
 *   NONE_NOT_ALONE, DUPLICATE_TYPE — rule-set shape.
 *   NEGATIVE      — a negative number.
 *   OUT_OF_RANGE  — anything else outside the allowed values (non-integer,
 *                   above the ceiling, percent outside 1–100, unknown rule
 *                   type or zone, combine ≠ MAX, too many rules/lines, note
 *                   longer than 500).
 * Unknown keys (including echoed server keys such as `id`, `version`,
 * `publishedAt`, `actor`) are ignored.
 */
import {
  SUPPORT_RULE_TYPES,
  type SupportInput,
  type SupportLine,
  type SupportPolicyDraft,
  type SupportRule,
  type SupportRuleType,
  type SupportZoneType,
} from './shipping-support';

export type SupportPolicyInvalidRule =
  | 'EMPTY'
  | 'NONE_NOT_ALONE'
  | 'DUPLICATE_TYPE'
  | 'OUT_OF_RANGE'
  | 'NEGATIVE'
  | 'REQUIRED';

export class SupportPolicyInvalidError extends Error {
  constructor(
    readonly field: string,
    readonly rule: SupportPolicyInvalidRule,
  ) {
    super(`Invalid shipping support policy: ${field} (${rule})`);
    this.name = 'SupportPolicyInvalidError';
  }
}

export const MAX_SUPPORT_RULES = 10;
export const MAX_SUPPORT_NOTE_LENGTH = 500;
/** Same ceiling as the former SHIPPING_CREDIT_* env values. */
export const MAX_SUPPORT_CENTS = 100_000_000;
export const MAX_PREVIEW_LINES = 200;
export const MAX_PREVIEW_QUANTITY = 10_000;

type Json = Record<string, unknown>;

const fail = (field: string, rule: SupportPolicyInvalidRule): never => {
  throw new SupportPolicyInvalidError(field, rule);
};

function object(value: unknown, field: string): Json {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return fail(field, 'REQUIRED');
  }
  return value as Json;
}

function integer(
  value: unknown,
  field: string,
  min = 0,
  max = MAX_SUPPORT_CENTS,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fail(field, 'REQUIRED');
  }
  if (value < 0 && min >= 0) fail(field, 'NEGATIVE');
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    fail(field, 'OUT_OF_RANGE');
  }
  return value;
}

function optionalCents(value: unknown, field: string): number | null {
  return value === undefined || value === null ? null : integer(value, field);
}

function bool(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') fail(field, 'REQUIRED');
  return value as boolean;
}

function parseRule(value: unknown, field: string): SupportRule {
  const raw = object(value, field);
  const type = raw.type;
  if (type === undefined || type === null)
    return fail(`${field}.type`, 'REQUIRED');
  if (
    typeof type !== 'string' ||
    !SUPPORT_RULE_TYPES.includes(type as SupportRuleType)
  ) {
    return fail(`${field}.type`, 'OUT_OF_RANGE');
  }
  switch (type as SupportRuleType) {
    case 'NONE':
      return { type: 'NONE' };
    case 'PER_PIECE':
      return {
        type: 'PER_PIECE',
        amountCents: integer(raw.amountCents, `${field}.amountCents`),
        minUnitPriceCents: integer(
          raw.minUnitPriceCents,
          `${field}.minUnitPriceCents`,
        ),
      };
    case 'FREE_FROM_TOTAL':
      return {
        type: 'FREE_FROM_TOTAL',
        minOrderTotalCents: integer(
          raw.minOrderTotalCents,
          `${field}.minOrderTotalCents`,
        ),
      };
    case 'PERCENT_OF_COST':
      return {
        type: 'PERCENT_OF_COST',
        percent: integer(raw.percent, `${field}.percent`, 1, 100),
      };
    case 'FIXED_PER_ORDER':
      return {
        type: 'FIXED_PER_ORDER',
        amountCents: integer(raw.amountCents, `${field}.amountCents`),
      };
  }
}

/**
 * The editable policy (`rules`, `appliesTo`, `maxPerOrderCents?`,
 * `botEscalation?`, `note?`, optional `combine: "MAX"`). `prefix` scopes the
 * reported field (`policy.` inside a preview body).
 */
export function parseSupportPolicyDraft(
  body: unknown,
  prefix = '',
  options: { ignoreNote?: boolean } = {},
): SupportPolicyDraft {
  const raw = object(body, prefix ? prefix.slice(0, -1) : 'body');

  if (!Array.isArray(raw.rules)) fail(`${prefix}rules`, 'REQUIRED');
  const rawRules = raw.rules as unknown[];
  if (rawRules.length === 0) fail(`${prefix}rules`, 'EMPTY');
  if (rawRules.length > MAX_SUPPORT_RULES) {
    fail(`${prefix}rules`, 'OUT_OF_RANGE');
  }
  const rules = rawRules.map((rule, index) =>
    parseRule(rule, `${prefix}rules[${index}]`),
  );
  const seen = new Set<SupportRuleType>();
  rules.forEach((rule, index) => {
    if (seen.has(rule.type)) {
      fail(`${prefix}rules[${index}].type`, 'DUPLICATE_TYPE');
    }
    seen.add(rule.type);
  });
  if (seen.has('NONE') && rules.length > 1) {
    fail(`${prefix}rules`, 'NONE_NOT_ALONE');
  }

  if (raw.combine !== undefined && raw.combine !== 'MAX') {
    fail(`${prefix}combine`, 'OUT_OF_RANGE');
  }

  const appliesTo = object(raw.appliesTo, `${prefix}appliesTo`);

  let botEscalation = {
    orderTotalAboveCents: null as number | null,
    supportAboveCents: null as number | null,
  };
  if (raw.botEscalation !== undefined && raw.botEscalation !== null) {
    const escalation = object(raw.botEscalation, `${prefix}botEscalation`);
    botEscalation = {
      orderTotalAboveCents: optionalCents(
        escalation.orderTotalAboveCents,
        `${prefix}botEscalation.orderTotalAboveCents`,
      ),
      supportAboveCents: optionalCents(
        escalation.supportAboveCents,
        `${prefix}botEscalation.supportAboveCents`,
      ),
    };
  }

  let note: string | null = null;
  if (!options.ignoreNote && raw.note !== undefined && raw.note !== null) {
    if (typeof raw.note !== 'string') fail(`${prefix}note`, 'REQUIRED');
    const trimmed = (raw.note as string).trim();
    if (trimmed.length > MAX_SUPPORT_NOTE_LENGTH) {
      fail(`${prefix}note`, 'OUT_OF_RANGE');
    }
    note = trimmed || null;
  }

  return {
    rules,
    combine: 'MAX',
    appliesTo: {
      carrier: bool(appliesTo.carrier, `${prefix}appliesTo.carrier`),
      ownRouteSurcharge: bool(
        appliesTo.ownRouteSurcharge,
        `${prefix}appliesTo.ownRouteSurcharge`,
      ),
    },
    maxPerOrderCents: optionalCents(
      raw.maxPerOrderCents,
      `${prefix}maxPerOrderCents`,
    ),
    botEscalation,
    note,
  };
}

export interface PublishRequest {
  /** The active version the editor started from (optimistic concurrency). */
  expectedVersion: number;
  draft: SupportPolicyDraft;
}

/** `PUT /shipping/support-policy` body. */
export function parsePublishInput(body: unknown): PublishRequest {
  const raw = object(body, 'body');
  const expectedVersion = integer(
    raw.expectedVersion,
    'expectedVersion',
    1,
    Number.MAX_SAFE_INTEGER,
  );
  return { expectedVersion, draft: parseSupportPolicyDraft(raw) };
}

const PREVIEW_ZONES: Record<string, SupportZoneType> = {
  CARRIER_ONLY: 'CARRIER',
  SURCHARGE: 'SURCHARGE',
  FREE: 'FREE',
};

export interface PreviewRequest {
  input: SupportInput;
  /** A draft to preview instead of the active policy (settings screen). */
  policy: SupportPolicyDraft | null;
}

/** `POST /shipping/support-policy/preview` body. */
export function parsePreviewInput(body: unknown): PreviewRequest {
  const raw = object(body, 'body');
  if (!Array.isArray(raw.lines)) fail('lines', 'REQUIRED');
  const rawLines = raw.lines as unknown[];
  if (rawLines.length > MAX_PREVIEW_LINES) fail('lines', 'OUT_OF_RANGE');
  const lines: SupportLine[] = rawLines.map((value, index) => {
    const field = `lines[${index}]`;
    const line = object(value, field);
    return {
      netUnitPriceCents: integer(
        line.netUnitPriceCents,
        `${field}.netUnitPriceCents`,
      ),
      quantity: integer(
        line.quantity,
        `${field}.quantity`,
        1,
        MAX_PREVIEW_QUANTITY,
      ),
    };
  });
  const costCents = integer(raw.shippingCostCents, 'shippingCostCents');
  if (raw.zoneType === undefined || raw.zoneType === null) {
    fail('zoneType', 'REQUIRED');
  }
  const zoneType =
    typeof raw.zoneType === 'string' &&
    Object.prototype.hasOwnProperty.call(PREVIEW_ZONES, raw.zoneType)
      ? PREVIEW_ZONES[raw.zoneType]
      : undefined;
  if (!zoneType) fail('zoneType', 'OUT_OF_RANGE');
  const policy =
    raw.policy === undefined || raw.policy === null
      ? null
      : parseSupportPolicyDraft(raw.policy, 'policy.', { ignoreNote: true });
  return {
    input: {
      lines,
      merchandiseTotalCents: lines.reduce(
        (sum, line) => sum + line.netUnitPriceCents * line.quantity,
        0,
      ),
      costCents,
      zoneType: zoneType!,
    },
    policy,
  };
}

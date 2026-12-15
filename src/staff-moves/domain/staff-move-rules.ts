/**
 * move-user-customer / T6 (doc 80 §3; S2-S4, S6) — pure rules of the staff
 * move: blocker / open-work shapes, the request fingerprint an idempotent
 * replay must match, the target-role list check and the open-work
 * resolutions (omitted = KEEP; a `required` ACTIVE route needs REASSIGN; a
 * reassignee must be one of its group's candidates).
 *
 * Errors reuse the doc 79 `MoveRuleError` (status + code + details), mapped
 * to HTTP by the service.
 */
import { createHash } from 'node:crypto';
import {
  MoveRuleError,
  normalizeMoveReason,
} from '../../sale-moves/domain/move-command';
import { canonicalJson } from '../../sale-moves/domain/move-token';

export { MoveRuleError, normalizeMoveReason };

export type PersonBlockerCode =
  | 'NO_PERMISSION'
  | 'NOT_IN_BRANCH'
  | 'SELF'
  | 'SUPER_ADMIN'
  | 'INSUFFICIENT_RANK'
  | 'ACCOUNT_MANAGED_ELSEWHERE'
  | 'OPEN_TILL'
  | 'CASH_IN_HANDS';

export type TargetBlockerCode =
  | 'SAME_BRANCH'
  | 'NOT_A_MEMBER'
  | 'TARGET_INACTIVE'
  | 'NO_PERMISSION'
  | 'INSUFFICIENT_RANK';

export interface StaffMoveBlocker<C extends string = string> {
  code: C;
  message: string;
  ref?: Record<string, unknown>;
}

export const OPEN_WORK_KINDS = [
  'DRAFT_SALE',
  'QUOTATION',
  'DELIVERY_ROUTE',
  'CHATBOT_REQUEST',
] as const;
export type OpenWorkKind = (typeof OPEN_WORK_KINDS)[number];

export const OPEN_WORK_LABELS: Record<OpenWorkKind, string> = {
  DRAFT_SALE: 'Borradores',
  QUOTATION: 'Cotizaciones',
  DELIVERY_ROUTE: 'Rutas de reparto',
  CHATBOT_REQUEST: 'Solicitudes del bot',
};

export interface OpenWorkItem {
  id: string;
  title: string;
  subtitle: string;
  updatedAt: string;
  /** ACTIVE route with keepOrigin=false: only REASSIGN (§3.2). */
  required: boolean;
}

export interface Candidate {
  userId: string;
  name: string;
}

export interface OpenWorkGroup {
  kind: OpenWorkKind;
  label: string;
  items: OpenWorkItem[];
  candidates: Candidate[];
}

export interface StaffMoveResolution {
  kind: OpenWorkKind;
  id: string;
  action: 'REASSIGN' | 'KEEP';
  toUserId?: string;
}

export interface StaffMoveRequest {
  token: string;
  targetTenantId: string;
  keepOrigin: boolean;
  targetRoleIds: string[];
  reason: string;
  resolutions?: StaffMoveResolution[];
}

/** 400 TARGET_ROLES_REQUIRED without at least one role (duplicates folded). */
export function normalizeTargetRoleIds(raw: unknown): string[] {
  const ids = Array.isArray(raw)
    ? raw.filter((id): id is string => typeof id === 'string' && !!id)
    : [];
  if (!ids.length)
    throw new MoveRuleError(
      400,
      'TARGET_ROLES_REQUIRED',
      'targetRoleIds: at least one role of the target branch',
    );
  return [...new Set(ids)].sort();
}

/**
 * The request fingerprint an Idempotency-Key replay must match: the person,
 * the target, keepOrigin, the roles, the normalized reason and the
 * resolutions (sorted). The token is left out: a retry after a new preview
 * is the same move.
 */
export function staffMoveRequestHash(
  userId: string,
  body: StaffMoveRequest,
  reason: string,
  roleIds: string[],
): string {
  const resolutions = [...(body.resolutions ?? [])]
    .map((r) => ({
      kind: r.kind,
      id: r.id,
      action: r.action,
      toUserId: r.action === 'REASSIGN' ? (r.toUserId ?? null) : null,
    }))
    .sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
  return createHash('sha256')
    .update(
      `staff-move-request-v1\0${canonicalJson({
        userId,
        targetTenantId: body.targetTenantId,
        keepOrigin: body.keepOrigin === true,
        roleIds,
        reason,
        resolutions,
      })}`,
    )
    .digest('base64url');
}

export interface PlannedReassign {
  kind: OpenWorkKind;
  id: string;
  toUserId: string;
}

export interface ResolutionPlan {
  reassign: PlannedReassign[];
  kept: Array<{ kind: OpenWorkKind; id: string }>;
}

/**
 * The resolutions against the CURRENT open work (the move recomputes it
 * under its locks and the token proved it is what the preview showed):
 *   - a malformed or repeated entry → 400 INVALID_ARGUMENT;
 *   - an id that is not in its group → 409 CONFLICT `changed: [openWork]`;
 *   - a `required` item without REASSIGN (KEEP or omitted) → 422
 *     ACTIVE_ROUTE_REQUIRES_REASSIGN `{kind, id}`;
 *   - a `toUserId` that is not one of its group's candidates → 400
 *     INVALID_REASSIGNEE `{kind, id}`;
 *   - every item not named is KEPT.
 */
export function planResolutions(
  groups: OpenWorkGroup[],
  resolutions: StaffMoveResolution[] | undefined,
): ResolutionPlan {
  const byKey = new Map<string, StaffMoveResolution>();
  for (const r of resolutions ?? []) {
    if (
      !r ||
      !OPEN_WORK_KINDS.includes(r.kind) ||
      typeof r.id !== 'string' ||
      (r.action !== 'REASSIGN' && r.action !== 'KEEP')
    )
      throw new MoveRuleError(
        400,
        'INVALID_ARGUMENT',
        'resolutions: each entry needs kind, id and action REASSIGN | KEEP',
      );
    const key = `${r.kind}:${r.id}`;
    if (byKey.has(key))
      throw new MoveRuleError(
        400,
        'INVALID_ARGUMENT',
        `resolutions: ${key} appears twice`,
      );
    byKey.set(key, r);
  }
  const groupOf = new Map(groups.map((g) => [g.kind, g]));
  for (const r of byKey.values()) {
    const group = groupOf.get(r.kind);
    if (!group?.items.some((item) => item.id === r.id))
      throw new MoveRuleError(
        409,
        'CONFLICT',
        'An item of the resolutions is not in the open work anymore; preview again',
        { changed: ['openWork'] },
      );
  }
  const plan: ResolutionPlan = { reassign: [], kept: [] };
  for (const group of groups)
    for (const item of group.items) {
      const r = byKey.get(`${group.kind}:${item.id}`);
      if (item.required && r?.action !== 'REASSIGN')
        throw new MoveRuleError(
          422,
          'ACTIVE_ROUTE_REQUIRES_REASSIGN',
          'A route in progress has to be reassigned to another driver',
          { kind: group.kind, id: item.id },
        );
      if (r?.action !== 'REASSIGN') {
        plan.kept.push({ kind: group.kind, id: item.id });
        continue;
      }
      if (!r.toUserId || !group.candidates.some((c) => c.userId === r.toUserId))
        throw new MoveRuleError(
          400,
          'INVALID_REASSIGNEE',
          'toUserId is not one of the candidates of its group',
          { kind: group.kind, id: item.id },
        );
      plan.reassign.push({
        kind: group.kind,
        id: item.id,
        toUserId: r.toUserId,
      });
    }
  return plan;
}

type Grant = { subject: string; action: string };

/**
 * A grant held, as CASL reads it: `manage` covers every action and `all`
 * every subject; grants merge across a person's memberships of the branch.
 */
export function holds(grants: Grant[], action: string, subject: string) {
  return grants.some(
    (g) =>
      (g.action === action || g.action === 'manage') &&
      (g.subject === subject || g.subject === 'all'),
  );
}

/**
 * The «Repartidor» picker rule (users.service.ts `isAssignableDriver`, the
 * GET /users/assignable-drivers selector): at least one role of the branch
 * grants read + update:DeliveryRoute and NO role grants create / delete on
 * it or manage:all (those are route managers).
 */
export function isAssignableDriver(roles: Grant[][]): boolean {
  let readUpdate = false;
  for (const grants of roles) {
    const keys = new Set(grants.map((g) => `${g.action}:${g.subject}`));
    if (
      keys.has('create:DeliveryRoute') ||
      keys.has('delete:DeliveryRoute') ||
      keys.has('manage:all')
    )
      return false;
    if (keys.has('read:DeliveryRoute') && keys.has('update:DeliveryRoute'))
      readUpdate = true;
  }
  return readUpdate;
}

/**
 * The candidates rule of each group (doc 80 §3.2): active members of the
 * origin, the moved person excluded, sorted by name.
 *   DRAFT_SALE       create:Sale (who can work a POS draft)
 *   QUOTATION        update:Quotation (the quotation edit routes)
 *   DELIVERY_ROUTE   the driver picker rule (isAssignableDriver)
 *   CHATBOT_REQUEST  read + update:ChatbotRequest (assignable-users.ts, the
 *                    `reassign` USER_NOT_ASSIGNABLE rule)
 */
export function candidateFits(kind: OpenWorkKind, roles: Grant[][]): boolean {
  const all = roles.flat();
  switch (kind) {
    case 'DRAFT_SALE':
      return holds(all, 'create', 'Sale');
    case 'QUOTATION':
      return holds(all, 'update', 'Quotation');
    case 'DELIVERY_ROUTE':
      return isAssignableDriver(roles);
    case 'CHATBOT_REQUEST':
      return (
        holds(all, 'read', 'ChatbotRequest') &&
        holds(all, 'update', 'ChatbotRequest')
      );
  }
}

/** `$1,250.00` (the doc 80 §3.2 subtitles). */
export function money(cents: number): string {
  return `$${(cents / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

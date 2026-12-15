/**
 * linked-customers / T8 (S2, S4, S5, S8, doc 76 §6, §7, §10; doc 75 §5.3) —
 * POST /customers/:id/linked/apply: copy the SOURCE customer's current saved
 * value of each key to the chosen linked branches.
 *
 * Request level, before anything is read in a target or written (400 / 404 /
 * 403, nothing per branch):
 *   - keys (customer-change-keys.ts): LINKED_MONEY_NOT_PROPAGATED /
 *     LINKED_CHANGE_KEY_INVALID; targets: LINKED_TARGET_IS_SOURCE /
 *     LINKED_TARGET_DUPLICATE; `excludeChanges` must be keys of `changes`;
 *   - the customer must be in the session branch (404 like GET
 *     /customers/:id); every key must be one the source can supply (400
 *     LINKED_CHANGE_KEY_INVALID) and the customer must have a real group
 *     (404 CUSTOMER_NOT_LINKED);
 *   - `phone` needs `read:CustomerPhone` in the SESSION branch (403
 *     LINKED_PHONE_NOT_READABLE): copying a phone the person cannot read to
 *     a branch where they can would reveal it.
 *
 * Per target, in the order given (one never stops the others; the source is
 * never written):
 *   1. BranchAuthority.accessIn → SKIPPED NOT_A_MEMBER / TENANT_INACTIVE;
 *   2. the branch has no member in the group → NOT_LINKED;
 *   3. the permissions of the equivalent routes there (every key:
 *      `update:Customer`) → NO_PERMISSION — the same check as preview's
 *      skipReason (permittedIn);
 *   4. as the person in that branch (TenantRunnerService.runAsUser, a fresh
 *      CLS scope) in ONE transaction of that branch:
 *        a. the link locks of the target customer (advisory, then the group
 *           row) and the re-check that it is still the member there, else
 *           SKIPPED NOT_LINKED; then the customer row `FOR UPDATE` (gone →
 *           NOT_LINKED; archived by a move → CUSTOMER_MOVED,
 *           move-user-customer / T8) — CustomerApplyStore;
 *        b. the target re-read on that transaction;
 *        c. `token` given and different from the token of the current values
 *           → SKIPPED CONFLICT with `fields` (current values, phone redacted
 *           without `read:CustomerPhone` there; no `fields` at all without
 *           `read:Customer` there); nothing written;
 *        d. every non-excluded key already equal → UNCHANGED (a phone the
 *           person cannot read there is never compared: always written);
 *        e. the differing keys written through the normal customer / pet
 *           paths (CustomerApplyExecutor), the POSSIBLE_DUPLICATE_THERE
 *           check and the APPLIED audit row, in that same transaction: all
 *           or nothing for the branch;
 *   5. errors → SKIPPED VALIDATION (code, message) or FAILED UNEXPECTED
 *      (logged).
 * One CustomerLinkEvent (op APPLY) per target. Credit, store credit,
 * `isTrusted` and sales are never written (S8): no key maps to them.
 */
import {
  ForbiddenException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { TenantRunnerService } from '../../shared/tenant/tenant-runner.service';
import { BranchAuthority } from '../../product-links/branch-authority';
import {
  classifyCustomerCopyError,
  LINKED_TARGET_DUPLICATE,
  LINKED_TARGET_IS_SOURCE,
} from '../copies/customer-copy-payload';
import { matchKeysOf, hasMatchKeys } from '../duplicates/customer-match';
import { LinkedCustomersRepository } from '../linked-read/linked-customers.repository';
import { customerNotLinked } from '../unlink/customer-not-linked';
import { CustomerApplyExecutor } from './customer-apply.executor';
import {
  CustomerApplyStore,
  type CustomerApplyEvent,
} from './customer-apply.store';
import {
  isPhoneKey,
  needsOf,
  permittedIn,
  readSource,
  readTarget,
  sameValue,
  writeOps,
} from './customer-change-handlers';
import {
  LINKED_CHANGE_KEY_INVALID,
  parseCustomerChangeKeys,
} from './customer-change-keys';
import { fieldViews, linkedCustomerToken } from './customer-change-view';
import type {
  CustomerApplySnapshot,
  CustomerChange,
} from './customer-change.types';
import { loadCustomerSource } from './customer-changes.source';
import type {
  ApplyInput,
  ApplyOutcome,
  ApplyResult,
  ApplyTargetInput,
  CustomerApplyWarning,
} from './customer-changes.types';

export const LINKED_PHONE_NOT_READABLE = 'LINKED_PHONE_NOT_READABLE';
export const POSSIBLE_DUPLICATE_THERE = 'POSSIBLE_DUPLICATE_THERE';

interface Plan {
  tenantId: string;
  token?: string;
  /** Non-excluded changes, in request order. */
  effective: CustomerChange[];
  excluded: string[];
}

interface Run {
  actorId: string;
  sourceTenantId: string;
  groupId: string;
  members: Map<string, string>;
  changes: CustomerChange[];
  source: CustomerApplySnapshot;
}

/** What the person may see in one target (CONFLICT values). */
interface TargetSight {
  canReadCustomer: boolean;
  canReadPhone: boolean;
}

type TxOutcome =
  | Extract<ApplyResult, { status: 'APPLIED' | 'UNCHANGED' }>
  | Extract<ApplyResult, { status: 'SKIPPED' }>;

type EventFn = (
  status: CustomerApplyEvent['status'],
  reason: string | null,
  extra?: { warnings?: string[]; code?: string | null },
) => CustomerApplyEvent;

/** Request-level 400s of the targets (doc 76 §10, doc 75 §10). */
function planTargets(
  sessionTenantId: string,
  changes: readonly CustomerChange[],
  targets: readonly ApplyTargetInput[],
): Plan[] {
  if (!Array.isArray(targets as unknown) || targets.length === 0) {
    throw new InvalidArgumentError('targets: give at least one branch');
  }
  const keys = new Set(changes.map((c) => c.key));
  const seen = new Set<string>();
  return targets.map((target, i) => {
    const label = `targets[${i}]`;
    if (typeof target?.tenantId !== 'string' || !target.tenantId.trim()) {
      throw new InvalidArgumentError(`${label}.tenantId: is required`);
    }
    if (target.tenantId === sessionTenantId) {
      throw new InvalidArgumentError(
        `${label}.tenantId: the current branch cannot be a target`,
        LINKED_TARGET_IS_SOURCE,
      );
    }
    if (seen.has(target.tenantId)) {
      throw new InvalidArgumentError(
        `${label}.tenantId: the branch "${target.tenantId}" is listed twice`,
        LINKED_TARGET_DUPLICATE,
      );
    }
    seen.add(target.tenantId);
    const excluded = [...new Set(target.excludeChanges ?? [])];
    for (const key of excluded) {
      if (!keys.has(key)) {
        throw new InvalidArgumentError(
          `${label}.excludeChanges: "${key}" is not one of the changes`,
          LINKED_CHANGE_KEY_INVALID,
        );
      }
    }
    const out = new Set(excluded);
    return {
      tenantId: target.tenantId,
      token: target.token,
      effective: changes.filter((c) => !out.has(c.key)),
      excluded: changes.filter((c) => out.has(c.key)).map((c) => c.key),
    };
  });
}

@Injectable()
export class LinkedCustomerChangesApply {
  private readonly logger = new Logger(LinkedCustomerChangesApply.name);

  constructor(
    private readonly repo: LinkedCustomersRepository,
    private readonly store: CustomerApplyStore,
    private readonly authority: BranchAuthority,
    private readonly runner: TenantRunnerService,
    private readonly tenantPrisma: TenantPrismaService,
    private readonly executor: CustomerApplyExecutor,
  ) {}

  async apply(
    userId: string,
    sessionTenantId: string,
    customerId: string,
    input: ApplyInput,
  ): Promise<ApplyOutcome> {
    const changes = parseCustomerChangeKeys(input.changes);
    const plans = planTargets(sessionTenantId, changes, input.targets);
    const { groupId, members, snapshot } = await loadCustomerSource(
      this.repo,
      this.store,
      sessionTenantId,
      customerId,
      changes,
    );
    if (!groupId) throw customerNotLinked();
    if (changes.some(isPhoneKey)) {
      const session = await this.authority.abilityIn(userId, sessionTenantId);
      if (!session.can('read', 'CustomerPhone')) {
        throw new ForbiddenException({
          statusCode: HttpStatus.FORBIDDEN,
          error: LINKED_PHONE_NOT_READABLE,
          code: LINKED_PHONE_NOT_READABLE,
          message:
            'Copying the phone needs read:CustomerPhone in the current branch',
        });
      }
    }

    const run: Run = {
      actorId: userId,
      sourceTenantId: sessionTenantId,
      groupId,
      members: new Map(members.map((m) => [m.tenantId, m.customerId])),
      changes,
      source: snapshot,
    };
    const results: ApplyResult[] = [];
    for (const plan of plans) results.push(await this.applyOne(run, plan));
    return { results };
  }

  private async applyOne(run: Run, plan: Plan): Promise<ApplyResult> {
    const { tenantId } = plan;
    const event: EventFn = (status, reason, extra = {}) => ({
      groupId: run.groupId,
      actorId: run.actorId,
      sourceTenantId: run.sourceTenantId,
      targetTenantId: tenantId,
      sourceCustomerId: run.source.customer.customerId,
      targetCustomerId: run.members.get(tenantId) ?? null,
      fields: plan.effective.map((c) => c.key),
      excludedKeys: plan.excluded,
      warnings: extra.warnings ?? [],
      status,
      reason,
      code: extra.code ?? null,
    });
    const finish = async (result: ApplyResult): Promise<ApplyResult> => {
      if (result.status !== 'APPLIED') {
        await this.audit(
          event(
            result.status,
            result.status === 'SKIPPED' || result.status === 'FAILED'
              ? result.reason
              : null,
            {
              code:
                result.status === 'SKIPPED' && result.reason === 'VALIDATION'
                  ? (result.code ?? null)
                  : null,
            },
          ),
        );
      }
      return result;
    };
    const skip = (
      reason: Extract<ApplyResult, { status: 'SKIPPED' }>['reason'],
    ) => finish({ tenantId, status: 'SKIPPED', reason });

    const access = await this.authority.accessIn(run.actorId, tenantId);
    if (access.kind !== 'OK') return skip(access.kind);
    const customerId = run.members.get(tenantId);
    if (!customerId) return skip('NOT_LINKED');
    if (!permittedIn(run.changes, access.ability)) return skip('NO_PERMISSION');
    const sight: TargetSight = {
      canReadCustomer: access.ability.can('read', 'Customer'),
      canReadPhone: access.ability.can('read', 'CustomerPhone'),
    };

    try {
      const outcome = await this.runner.runAsUser(tenantId, run.actorId, () =>
        this.tenantPrisma.runInTransaction(() =>
          this.applyInTx(run, plan, customerId, sight, event),
        ),
      );
      return await finish(outcome);
    } catch (error) {
      const kind = classifyCustomerCopyError(error);
      if (kind.kind === 'VALIDATION') {
        return finish({
          tenantId,
          status: 'SKIPPED',
          reason: 'VALIDATION',
          code: kind.code,
          message: kind.message,
        });
      }
      this.logger.error(
        `Apply of customer ${run.source.customer.customerId} to ${tenantId} failed`,
        error instanceof Error ? error.stack : String(error),
      );
      return finish({ tenantId, status: 'FAILED', reason: 'UNEXPECTED' });
    }
  }

  /** Inside the target transaction, as the person in that branch. */
  private async applyInTx(
    run: Run,
    plan: Plan,
    customerId: string,
    { canReadCustomer, canReadPhone }: TargetSight,
    event: EventFn,
  ): Promise<TxOutcome> {
    const { tenantId } = plan;
    const notLinked: TxOutcome = {
      tenantId,
      status: 'SKIPPED',
      reason: 'NOT_LINKED',
    };
    if (
      !(await this.store.lockMembershipInTx(run.groupId, tenantId, customerId))
    )
      return notLinked;
    if (!(await this.store.lockCustomerInTx(tenantId, customerId)))
      return notLinked;
    // move-user-customer / T8 (doc 80 §4.4) — a customer archived by a move
    // is never written (read on the locked row: the move locks it too).
    if (await this.store.movedTo(tenantId, customerId, true))
      return { tenantId, status: 'SKIPPED', reason: 'CUSTOMER_MOVED' };
    const target = await this.store.snapshot(
      tenantId,
      customerId,
      needsOf(run.changes),
      true,
    );
    if (!target) return notLinked;

    if (plan.token !== undefined) {
      const views = fieldViews(run.changes, target, canReadPhone);
      if (plan.token !== linkedCustomerToken(tenantId, customerId, views)) {
        return {
          tenantId,
          status: 'SKIPPED',
          reason: 'CONFLICT',
          ...(canReadCustomer ? { fields: views } : {}),
        };
      }
    }

    const differing = plan.effective.filter(
      (c) =>
        (isPhoneKey(c) && !canReadPhone) ||
        !sameValue(c, readSource(c, run.source), readTarget(c, target)),
    );
    if (!differing.length) {
      return { tenantId, status: 'UNCHANGED', excluded: plan.excluded };
    }

    const ops = differing.flatMap((c) =>
      writeOps(c, readSource(c, run.source), run.actorId),
    );
    await this.executor.run(customerId, ops);
    const warnings = await this.warnings(run, tenantId, customerId, differing);
    await this.store.recordEventInTx(event('APPLIED', null, { warnings }));
    return {
      tenantId,
      status: 'APPLIED',
      applied: plan.effective.map((c) => c.key),
      excluded: plan.excluded,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  /**
   * POSSIBLE_DUPLICATE_THERE: the phone / e-mail just written matches
   * another customer of that branch (duplicate-check rules). The write
   * stands: duplicates inside one branch are allowed today.
   */
  private async warnings(
    run: Run,
    tenantId: string,
    customerId: string,
    written: readonly CustomerChange[],
  ): Promise<CustomerApplyWarning[]> {
    const fields = new Set(written.map((c) => c.field));
    const source = run.source.customer.fields;
    const phone = fields.has('phone') ? source.phone : null;
    const keys = matchKeysOf({
      phoneCountryCode: phone?.phoneCountryCode ?? null,
      phone: phone?.phone ?? null,
      email: fields.has('email') ? source.email : null,
    });
    if (!hasMatchKeys(keys)) return [];
    return (await this.store.possibleDuplicateInTx(tenantId, customerId, keys))
      ? [POSSIBLE_DUPLICATE_THERE]
      : [];
  }

  /** One audit row per target; never changes the result. */
  private async audit(e: CustomerApplyEvent): Promise<void> {
    try {
      await this.store.recordEvent(e);
    } catch (error) {
      this.logger.error(
        `Could not audit the apply of customer ${e.sourceCustomerId} to ${e.targetTenantId}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }
}

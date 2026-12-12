/**
 * linked-products / T5 (S9, S10, S11, S12, doc 75 §5.3, §8, §10) — POST
 * /products/:id/linked/apply: copy the SOURCE's current saved value of each
 * key to the chosen linked branches.
 *
 * Request level, before anything is read in a target or written (400 / 404 /
 * 403, nothing per branch):
 *   - keys (linked-change-keys.ts): LINKED_STOCK_NOT_PROPAGATED /
 *     LINKED_CHANGE_KEY_INVALID; targets: LINKED_TARGET_IS_SOURCE /
 *     LINKED_TARGET_DUPLICATE; `excludeChanges` must be keys of `changes`;
 *   - the product must be in the session branch (404 like GET /products/:id)
 *     and have a real group (404 PRODUCT_NOT_LINKED); every key must be one
 *     the source can supply (400 LINKED_CHANGE_KEY_INVALID);
 *   - a cost key needs `read:ProductCost` in the SESSION branch (403
 *     LINKED_COST_NOT_READABLE): copying a cost the person cannot read to a
 *     branch where they can would reveal it.
 *
 * Per target, in the order given (one never stops the others; the source is
 * never written):
 *   1. BranchAuthority.accessIn → SKIPPED NOT_A_MEMBER / TENANT_INACTIVE;
 *   2. the branch has no member in the group → NOT_LINKED;
 *   3. the permissions of the equivalent edit routes there (every T5 key
 *      and T6 images / addVariant / archive / restore: `update:Product`;
 *      T6 removeVariant: `delete:Product`) → NO_PERMISSION — the same
 *      check as preview's skipReason (permittedIn);
 *   3b. T6 `images`: the source image files copied in storage as NEW files
 *      of the target, as the person, BEFORE the transaction
 *      (LinkedApplyImages.prepare); a storage failure → SKIPPED VALIDATION
 *      IMAGES_NOT_COPIED with nothing touched there;
 *   4. as the person in that branch (TenantRunnerService.runAsUser, a fresh
 *      CLS scope) in ONE transaction of that branch:
 *        a0. T11: the link locks of the target product (its advisory lock,
 *           then the group row, T10 order) and the re-check that it is
 *           still the group's member there, else SKIPPED NOT_LINKED with
 *           nothing written (LinkedApplyStore.lockMembershipInTx) — an
 *           unlink + relink between step 2 and here cannot get a field,
 *           a variant or a variant link row of a non-member written;
 *        a. the PATCH /products/:id locks (LinkedApplyStore.lockTargetInTx);
 *        b. the target re-read on that transaction;
 *        c. `token` given and different from the token of the current values
 *           → SKIPPED CONFLICT with `fields` (current values, cost redacted
 *           without `read:ProductCost` there; T7: no `fields` at all without
 *           `read:Product` there); nothing written;
 *        d. a non-excluded variant key whose variant is not linked there →
 *           SKIPPED VARIANT_NOT_LINKED (the whole branch);
 *        e. every non-excluded key already equal → UNCHANGED (a cost key the
 *           person cannot read there is never compared: always written);
 *        f. the differing keys written through the normal ProductsService
 *           update paths (LinkedApplyExecutor) and the APPLIED audit row, in
 *           that same transaction: all or nothing for the branch;
 *   5. errors → SKU_TAKEN / BARCODE_TAKEN / VALIDATION (code, message), or
 *      FAILED UNEXPECTED (logged);
 *   6. T6 images, after the transaction: prepared copies it did not keep
 *      (rolled back, UNCHANGED, CONFLICT…) are deleted, and after a commit
 *      the files of the replaced images too (like DELETE …/images/:id).
 * One ProductLinkEvent (op APPLY) per target. Stock is never written: no key
 * maps to a stock field (stock keys are rejected at parse time; addVariant
 * creates the variant with stock 0 and refuses a target without variants,
 * whose first variant would zero the product's own stock; T7: removeVariant
 * refuses a variant with stock there, SKIPPED VALIDATION
 * LINKED_VARIANT_HAS_STOCK). T7 — addVariant copies the source variant cost
 * only with `read:ProductCost` in the session branch; else it is created
 * without it and the branch reports `warnings: ["COST_NOT_COPIED"]` when the
 * source had one.
 */
import {
  ForbiddenException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { TenantRunnerService } from '../../shared/tenant/tenant-runner.service';
import { BranchAuthority } from '../branch-authority';
import {
  classifyCopyError,
  LINKED_TARGET_DUPLICATE,
  LINKED_TARGET_IS_SOURCE,
} from '../copies/linked-copy-payload';
import {
  LinkedProductsRepository,
  type SnapshotClient,
} from '../linked-read/linked-products.repository';
import type { LinkedProductSnapshot } from '../linked-read/linked-snapshot';
import { LinkedApplyExecutor } from './linked-apply.executor';
import { LinkedApplyImages } from './linked-apply-images';
import { LinkedApplyStore, type ApplyEvent } from './linked-apply.store';
import {
  LINKED_CHANGE_KEY_INVALID,
  parseChangeKeys,
} from './linked-change-keys';
import { permittedIn } from './linked-change-handlers';
import { fieldViews, linkedToken, readSource } from './linked-change-view';
import type {
  LinkedChange,
  LinkedRunResult,
  LinkedWriteContext,
  PreparedImages,
} from './linked-change.types';
import { loadLinkedSource } from './linked-changes.source';
import type {
  ApplyInput,
  ApplyResult,
  ApplyOutcome,
  ApplyTargetInput,
} from './linked-changes.types';

export const PRODUCT_NOT_LINKED = 'PRODUCT_NOT_LINKED';
export const LINKED_COST_NOT_READABLE = 'LINKED_COST_NOT_READABLE';

interface Plan {
  tenantId: string;
  token?: string;
  /** Non-excluded changes, in request order. */
  effective: LinkedChange[];
  excluded: string[];
}

interface Run {
  actorId: string;
  sourceTenantId: string;
  groupId: string;
  members: Map<string, string>;
  changes: LinkedChange[];
  source: LinkedProductSnapshot;
  /** T7 — `read:ProductCost` in the session branch (addVariant cost). */
  sessionCanReadCost: boolean;
}

/** What the person may see in one target (T7: CONFLICT values). */
interface TargetSight {
  canReadProduct: boolean;
  canReadCost: boolean;
}

/** Request-level 400s of the targets (doc 75 §10). */
function planTargets(
  sessionTenantId: string,
  changes: readonly LinkedChange[],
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

type TxOutcome =
  | Extract<ApplyResult, { status: 'APPLIED' | 'UNCHANGED' }>
  | Extract<ApplyResult, { status: 'SKIPPED' }>;

@Injectable()
export class LinkedChangesApply {
  private readonly logger = new Logger(LinkedChangesApply.name);

  constructor(
    private readonly repo: LinkedProductsRepository,
    private readonly authority: BranchAuthority,
    private readonly runner: TenantRunnerService,
    private readonly tenantPrisma: TenantPrismaService,
    private readonly executor: LinkedApplyExecutor,
    private readonly store: LinkedApplyStore,
    private readonly images: LinkedApplyImages,
  ) {}

  async apply(
    userId: string,
    sessionTenantId: string,
    productId: string,
    input: ApplyInput,
  ): Promise<ApplyOutcome> {
    const changes = parseChangeKeys(input.changes);
    const plans = planTargets(sessionTenantId, changes, input.targets);
    const { groupId, members, snapshot } = await loadLinkedSource(
      this.repo,
      sessionTenantId,
      productId,
      changes,
    );
    if (!groupId) {
      throw new NotFoundException({
        statusCode: HttpStatus.NOT_FOUND,
        error: PRODUCT_NOT_LINKED,
        code: PRODUCT_NOT_LINKED,
        message: 'The product is not linked to other branches',
      });
    }
    const session = await this.authority.abilityIn(userId, sessionTenantId);
    const sessionCanReadCost = session.can('read', 'ProductCost');
    if (changes.some((c) => c.handler.isCost(c))) {
      if (!sessionCanReadCost) {
        throw new ForbiddenException({
          statusCode: HttpStatus.FORBIDDEN,
          error: LINKED_COST_NOT_READABLE,
          code: LINKED_COST_NOT_READABLE,
          message:
            'Copying a cost needs read:ProductCost in the current branch',
        });
      }
    }

    const run: Run = {
      actorId: userId,
      sourceTenantId: sessionTenantId,
      groupId,
      members: new Map(members.map((m) => [m.tenantId, m.productId])),
      changes,
      source: snapshot,
      sessionCanReadCost,
    };
    const results: ApplyResult[] = [];
    for (const plan of plans) results.push(await this.applyOne(run, plan));
    return { results };
  }

  private async applyOne(run: Run, plan: Plan): Promise<ApplyResult> {
    const { tenantId } = plan;
    const fields = plan.effective.map((c) => c.key);
    const event = (
      status: ApplyEvent['status'],
      reason: string | null,
      extra: { warnings?: string[]; code?: string | null } = {},
    ): ApplyEvent => ({
      groupId: run.groupId,
      actorId: run.actorId,
      sourceTenantId: run.sourceTenantId,
      targetTenantId: tenantId,
      sourceProductId: run.source.productId,
      targetProductId: run.members.get(tenantId) ?? null,
      fields,
      excludedKeys: plan.excluded,
      warnings: extra.warnings ?? [],
      status,
      reason,
      code: extra.code ?? null,
    });
    const finish = async (result: ApplyResult): Promise<ApplyResult> => {
      if (result.status !== 'APPLIED') {
        await this.store.recordEvent(
          event(
            result.status,
            result.status === 'SKIPPED' || result.status === 'FAILED'
              ? result.reason
              : null,
            {
              code:
                result.status === 'SKIPPED' && result.reason === 'VALIDATION'
                  ? result.code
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
    const productId = run.members.get(tenantId);
    if (!productId) return skip('NOT_LINKED');
    // The same per-key check preview uses for its skipReason (T7).
    if (!permittedIn(run.changes, access.ability)) return skip('NO_PERMISSION');
    const sight: TargetSight = {
      canReadProduct: access.ability.can('read', 'Product'),
      canReadCost: access.ability.can('read', 'ProductCost'),
    };

    // T6 — `images`: the files are copied in storage BEFORE the transaction
    // (it cannot be rolled back); the rows are swapped inside it. A failed
    // copy leaves the branch untouched (SKIPPED VALIDATION
    // IMAGES_NOT_COPIED); copies the transaction did not keep are deleted.
    let prepared: PreparedImages | null = null;
    const deletePrepared = async (keep: ReadonlySet<string>) => {
      const unused = (prepared?.fileIds ?? []).filter((id) => !keep.has(id));
      if (unused.length)
        await this.images.deleteFiles(tenantId, run.actorId, unused);
    };
    try {
      if (plan.effective.some((c) => c.kind === 'images')) {
        prepared = await this.images.prepare(
          tenantId,
          run.actorId,
          productId,
          run.source.images ?? [],
        );
      }
      const { outcome, written } = await this.runner.runAsUser(
        tenantId,
        run.actorId,
        () =>
          this.tenantPrisma.runInTransaction(() =>
            this.applyInTx(run, plan, productId, sight, event, prepared),
          ),
      );
      await deletePrepared(new Set(written?.usedFileIds ?? []));
      // Like DELETE …/images/:id: the replaced files go, after commit.
      if (written?.obsoleteFileIds.length) {
        await this.images.deleteFiles(
          tenantId,
          run.actorId,
          written.obsoleteFileIds,
        );
      }
      return finish(outcome);
    } catch (error) {
      await deletePrepared(new Set());
      const kind = classifyCopyError(error);
      switch (kind.kind) {
        case 'SKU_TAKEN':
        case 'BARCODE_TAKEN':
          return skip(kind.kind);
        case 'VALIDATION':
          return finish({
            tenantId,
            status: 'SKIPPED',
            reason: 'VALIDATION',
            code: kind.code,
            message: kind.message,
          });
        default:
          this.logger.error(
            `Apply of product ${run.source.productId} to ${tenantId} failed`,
            error instanceof Error ? error.stack : String(error),
          );
          return finish({ tenantId, status: 'FAILED', reason: 'UNEXPECTED' });
      }
    }
  }

  /** Inside the target transaction, as the person in that branch. */
  private async applyInTx(
    run: Run,
    plan: Plan,
    productId: string,
    { canReadProduct, canReadCost }: TargetSight,
    event: (
      status: ApplyEvent['status'],
      reason: string | null,
      extra?: { warnings?: string[] },
    ) => ApplyEvent,
    prepared: PreparedImages | null,
  ): Promise<{ outcome: TxOutcome; written: LinkedRunResult | null }> {
    const { tenantId } = plan;
    const done = (outcome: TxOutcome) => ({ outcome, written: null });
    // T11 — the group was read before this transaction: the product may have
    // been unlinked (and another one of this branch linked) meanwhile. Under
    // the link locks, held to the end, it must still be the member here;
    // else nothing is written (no field, no variant, no variant link row).
    if (
      !(await this.store.lockMembershipInTx(run.groupId, tenantId, productId))
    )
      return done({ tenantId, status: 'SKIPPED', reason: 'NOT_LINKED' });
    await this.store.lockTargetInTx(tenantId, productId);
    const target = await this.repo.snapshot(
      tenantId,
      productId,
      run.groupId,
      this.tenantPrisma.getClient() as unknown as SnapshotClient,
    );
    if (!target)
      return done({ tenantId, status: 'SKIPPED', reason: 'NOT_LINKED' });

    if (plan.token !== undefined) {
      const views = fieldViews(run.changes, target, canReadCost);
      if (plan.token !== linkedToken(tenantId, productId, views)) {
        // T7 — the values there only for whoever may read products there.
        return done({
          tenantId,
          status: 'SKIPPED',
          reason: 'CONFLICT',
          ...(canReadProduct ? { fields: views } : {}),
        });
      }
    }
    if (plan.effective.some((c) => !c.handler.read(target, c).found)) {
      return done({
        tenantId,
        status: 'SKIPPED',
        reason: 'VARIANT_NOT_LINKED',
      });
    }

    const sourceValue = (c: LinkedChange) => {
      const read = readSource(c, run.source);
      return read.found ? (read.value ?? null) : null;
    };
    const differing = plan.effective.filter((c) => {
      if (c.handler.isCost(c) && !canReadCost) return true;
      const current = c.handler.read(target, c);
      return (
        !current.found ||
        !c.handler.same(c, sourceValue(c), current.value ?? null)
      );
    });
    if (!differing.length) {
      return done({ tenantId, status: 'UNCHANGED', excluded: plan.excluded });
    }

    const context: LinkedWriteContext = {
      groupId: run.groupId,
      actorId: run.actorId,
      source: run.source,
      prepared,
      copyCost: run.sessionCanReadCost,
    };
    const ops = differing.flatMap((c) =>
      c.handler.write(c, sourceValue(c), target, context),
    );
    const written = await this.executor.run(productId, ops);
    await this.store.recordEventInTx(
      event('APPLIED', null, { warnings: written?.warnings ?? [] }),
    );
    return {
      outcome: {
        tenantId,
        status: 'APPLIED',
        applied: plan.effective.map((c) => c.key),
        excluded: plan.excluded,
        ...(written?.warnings?.length ? { warnings: written.warnings } : {}),
      },
      // The offline specs' executor may answer nothing.
      written: written ?? null,
    };
  }
}

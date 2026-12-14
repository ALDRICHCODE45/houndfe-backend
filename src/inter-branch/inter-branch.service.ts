/**
 * linked-customers / T13b (S6, doc 76 §9.8) — the inter-branch store credit
 * account (Norte's sale used Centro's balance → «Centro le debe a Norte»):
 *
 *   balances     net per pair of sucursales (`netBalances`), only pairs
 *                touching a sucursal where the person is an (active) member
 *                with read:InterBranchBalance; 403 when there is none.
 *   movements    the same visibility, optionally one readable `tenantId`
 *                (else 403); newest first by (createdAt, id), opaque cursor
 *                (doc 75 §8.1), `limit` 1–50 (50) → else 400 INVALID_ARGUMENT.
 *   settle       create:InterBranchSettlement in the debtor OR the creditor
 *                sucursal (membership + active, BranchAuthority.accessIn);
 *                in ONE transaction: the pair's advisory lock, then the
 *                current net debtor → creditor, `amountCents` must be ≤ it
 *                (else 422 SETTLEMENT_EXCEEDS_BALANCE {netCents}), then one
 *                SETTLEMENT row. A record of the reconciliation only: no
 *                cash, no store credit moves. Concurrent settlements of a
 *                pair serialize on the lock, so they never exceed the net.
 *
 *   access       the menu signal: the same two rules, evaluated over the
 *                active member sucursales, as booleans / ids; never 403.
 *
 * Only sucursal names, amounts, the creditor (selling) sucursal's sale
 * folio, the customer's name and the actor are shown — never other data of
 * another sucursal.
 */
import { Injectable } from '@nestjs/common';
import {
  BranchAuthority,
  type MemberBranch,
} from '../product-links/branch-authority';
import {
  decodeHistoryCursor,
  encodeHistoryCursor,
} from '../product-links/history/link-history-cursor';
import {
  BusinessRuleViolationError,
  InsufficientPermissionsError,
  InvalidArgumentError,
} from '../shared/domain/domain-error';
import { mapLockRaceToConflict } from '../customer-links/shared-money/shared-credit';
import {
  netBalances,
  netOwed,
  pairLockKey,
  type InterBranchKind,
} from './inter-branch-balances';
import {
  InterBranchStore,
  type InterBranchMovementRow,
} from './inter-branch.store';

export const INTER_BRANCH_MOVEMENTS_MAX_LIMIT = 50;

export interface BranchRef {
  tenantId: string;
  name: string;
}

export interface InterBranchBalanceView {
  debtor: BranchRef;
  creditor: BranchRef;
  netCents: number;
}

export interface InterBranchMovementView {
  id: string;
  kind: InterBranchKind;
  amountCents: number;
  debtor: BranchRef;
  creditor: BranchRef;
  /** The selling (creditor) sucursal's sale (USE / REVERSAL); null on SETTLEMENT. */
  sale: { id: string; folio: string | null } | null;
  customer: { name: string } | null;
  note: string | null;
  by: { id: string; name: string } | null;
  at: string;
}

/** GET /inter-branch/store-credit/access (doc 76 §9.8). */
export interface InterBranchAccessView {
  canRead: boolean;
  readableTenantIds: string[];
  canSettleIn: string[];
}

export interface InterBranchSettlementInput {
  debtorTenantId: string;
  creditorTenantId: string;
  amountCents: number;
  note?: string | null;
}

/** 422 SETTLEMENT_EXCEEDS_BALANCE {netCents} (root + `details`). */
export function settlementExceedsBalance(
  netCents: number,
): BusinessRuleViolationError {
  return new BusinessRuleViolationError(
    'SETTLEMENT_EXCEEDS_BALANCE',
    'SETTLEMENT_EXCEEDS_BALANCE',
    { netCents, details: { netCents } },
  );
}

function parseLimit(raw: string | undefined): number {
  if (raw === undefined) return INTER_BRANCH_MOVEMENTS_MAX_LIMIT;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > INTER_BRANCH_MOVEMENTS_MAX_LIMIT) {
    throw new InvalidArgumentError(
      `limit must be an integer between 1 and ${INTER_BRANCH_MOVEMENTS_MAX_LIMIT}`,
    );
  }
  return n;
}

const fullName = (first: string | null, last: string | null) =>
  first === null ? null : [first, last].filter(Boolean).join(' ');

function toMovementView(row: InterBranchMovementRow): InterBranchMovementView {
  const customerName = fullName(row.customerFirstName, row.customerLastName);
  return {
    id: row.id,
    kind: row.kind,
    amountCents: Number(row.amountCents),
    debtor: { tenantId: row.debtorTenantId, name: row.debtorName },
    creditor: { tenantId: row.creditorTenantId, name: row.creditorName },
    sale: row.saleId ? { id: row.saleId, folio: row.saleFolio } : null,
    customer: customerName === null ? null : { name: customerName },
    note: row.note,
    by: row.createdById
      ? { id: row.createdById, name: row.createdByName ?? '' }
      : null,
    at: row.createdAt.toISOString(),
  };
}

@Injectable()
export class InterBranchStoreCreditService {
  constructor(
    private readonly store: InterBranchStore,
    private readonly authority: BranchAuthority,
  ) {}

  /**
   * THE read rule: active member sucursales where the person has
   * read:InterBranchBalance (possibly none). Shared by the endpoints
   * (`readableTenants`) and the menu signal (`access`).
   */
  private async readableTenantIds(
    userId: string,
    branches?: readonly MemberBranch[],
  ): Promise<string[]> {
    const out: string[] = [];
    for (const branch of branches ??
      (await this.authority.memberBranches(userId))) {
      const ability = await this.authority.abilityIn(userId, branch.tenantId);
      if (ability.can('read', 'InterBranchBalance')) out.push(branch.tenantId);
    }
    return out;
  }

  /** `readableTenantIds`, 403 when there is none (balances / movements). */
  private async readableTenants(userId: string): Promise<string[]> {
    const out = await this.readableTenantIds(userId);
    if (out.length === 0) throw new InsufficientPermissionsError();
    return out;
  }

  /**
   * doc 76 §9.8 — what the person may do here, whatever the session
   * sucursal: `readableTenantIds` is exactly what balances / movements use
   * (`canRead` ⇔ they do not 403), `canSettleIn` the active member
   * sucursales passing the settlement check (`canSettleIn`). Never 403.
   */
  async access(userId: string): Promise<InterBranchAccessView> {
    const branches = await this.authority.memberBranches(userId);
    const readableTenantIds = await this.readableTenantIds(userId, branches);
    const canSettleIn: string[] = [];
    for (const branch of branches) {
      if (await this.canSettleIn(userId, branch.tenantId)) {
        canSettleIn.push(branch.tenantId);
      }
    }
    return {
      canRead: readableTenantIds.length > 0,
      readableTenantIds,
      canSettleIn,
    };
  }

  async balances(userId: string): Promise<{ items: InterBranchBalanceView[] }> {
    const readable = await this.readableTenants(userId);
    const balances = netBalances(await this.store.directedSums(readable));
    const names = await this.store.tenantNames(
      balances.flatMap((b) => [b.debtorTenantId, b.creditorTenantId]),
    );
    const ref = (tenantId: string): BranchRef => ({
      tenantId,
      name: names.get(tenantId) ?? '',
    });
    return {
      items: balances.map((b) => ({
        debtor: ref(b.debtorTenantId),
        creditor: ref(b.creditorTenantId),
        netCents: b.netCents,
      })),
    };
  }

  async movements(
    userId: string,
    params: { tenantId?: string; cursor?: string; limit?: string },
  ): Promise<{ items: InterBranchMovementView[]; nextCursor: string | null }> {
    const limit = parseLimit(params.limit);
    const after =
      params.cursor === undefined ? null : decodeHistoryCursor(params.cursor);
    const readable = await this.readableTenants(userId);
    let tenantIds = readable;
    if (params.tenantId !== undefined) {
      if (!readable.includes(params.tenantId)) {
        throw new InsufficientPermissionsError();
      }
      tenantIds = [params.tenantId];
    }
    const rows = await this.store.page({ tenantIds, after, take: limit + 1 });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(toMovementView),
      nextCursor:
        rows.length > limit && last
          ? encodeHistoryCursor({ at: last.createdAt, id: last.id })
          : null,
    };
  }

  /** THE settlement rule for one sucursal: member + active + the key. */
  private async canSettleIn(userId: string, tenantId: string) {
    const access = await this.authority.accessIn(userId, tenantId);
    return (
      access.kind === 'OK' &&
      access.ability.can('create', 'InterBranchSettlement')
    );
  }

  async settle(
    userId: string,
    input: InterBranchSettlementInput,
  ): Promise<{ movement: InterBranchMovementView; netCents: number }> {
    const { debtorTenantId, creditorTenantId, amountCents } = input;
    if (debtorTenantId === creditorTenantId) {
      throw new InvalidArgumentError(
        'debtorTenantId and creditorTenantId must be different sucursales',
      );
    }
    if (!Number.isInteger(amountCents) || amountCents < 1) {
      throw new InvalidArgumentError('amountCents must be a positive integer');
    }
    if (
      !(await this.canSettleIn(userId, debtorTenantId)) &&
      !(await this.canSettleIn(userId, creditorTenantId))
    ) {
      throw new InsufficientPermissionsError();
    }
    const note = input.note?.trim() ? input.note.trim() : null;
    const written = await mapLockRaceToConflict(() =>
      this.store.transaction(async (tx) => {
        await this.store.lockPair(
          tx,
          pairLockKey(debtorTenantId, creditorTenantId),
        );
        const net = netOwed(
          await this.store.pairSums(tx, debtorTenantId, creditorTenantId),
          debtorTenantId,
          creditorTenantId,
        );
        if (amountCents > net) throw settlementExceedsBalance(Math.max(net, 0));
        const row = await this.store.insertSettlement(tx, {
          debtorTenantId,
          creditorTenantId,
          amountCents,
          note,
          createdById: userId,
        });
        return { row, netAfter: net - amountCents };
      }),
    );
    const names = await this.store.tenantNames([
      debtorTenantId,
      creditorTenantId,
    ]);
    return {
      movement: {
        id: written.row.id,
        kind: 'SETTLEMENT',
        amountCents,
        debtor: {
          tenantId: debtorTenantId,
          name: names.get(debtorTenantId) ?? '',
        },
        creditor: {
          tenantId: creditorTenantId,
          name: names.get(creditorTenantId) ?? '',
        },
        sale: null,
        customer: null,
        note,
        by: { id: userId, name: await this.store.userName(userId) },
        at: written.row.createdAt.toISOString(),
      },
      netCents: written.netAfter,
    };
  }
}

/**
 * linked-customers / T5 (S3, S4, S5, doc 76 §5.2, §5.4) — «¿Es el mismo
 * cliente?» answers and the possible-duplicates inbox.
 *
 * Permission rule (§5.2, §8): `update:Customer` in the session branch and an
 * active membership in the other branch, no permission there (nothing of
 * the other customer is written). Checked before reading anything of the
 * other branch: 403 NO_PERMISSION / NOT_A_MEMBER / TENANT_INACTIVE.
 *
 * `answer`:
 *   - SAME: the shared linking core (CustomerLinker.linkInTx, origin
 *     DUPLICATE_CHECK): new group / join / merge, 409 GROUP_CONFLICT, 404
 *     CUSTOMER_NOT_FOUND, an already linked pair answers LINKED. The pair's
 *     decision (PENDING, or a DISTINCT resolved from the inbox) is removed
 *     and audited `DECISION` / `RESOLVED_SAME` once (a PENDING one by the
 *     core, which audits every PENDING pair a link removes); LINK rows
 *     audit the link.
 *   - DISTINCT: stores the canonical pair as DISTINCT (or converts the
 *     PENDING); visible on both customers, never asked again.
 *   - LATER: stores PENDING; an existing PENDING stays; a DISTINCT is never
 *     downgraded (answers DISTINCT).
 *   DISTINCT / LATER need both customers to exist, not be linked together
 *   (409 ALREADY_LINKED) and still match by phone or e-mail (400
 *   CUSTOMERS_DO_NOT_MATCH; `matchedBy` is required by the table).
 *   `other.matchToken` (duplicate-check, access NONE) stands for the hidden
 *   id; expired / invalid → 410 MATCH_TOKEN_EXPIRED.
 * Every write of a pair runs in one transaction under both customers'
 * advisory locks (the linking core's; DISTINCT / LATER also lock their
 * current groups before reading the pair), retried on a concurrent-writer
 * conflict; still colliding → 409 LINKED_CONCURRENT_UPDATE. A link (any
 * path) removes the PENDING decisions among all members of the resulting
 * group (CustomerLinker.linkInTx).
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { BranchAuthority } from '../../product-links/branch-authority';
import { canonicalCustomerPair } from '../customer-link-groups.repository';
import { pairMatchedBy, type MatchedBy } from '../duplicates/customer-match';
import { MatchTokenSealer } from '../duplicates/match-token';
import {
  CustomerLinker,
  isRetryableCustomerLinkError,
  type CustomerLinkCall,
} from '../link/customer-linker';
import {
  CustomerLinkStore,
  type CustomerLinkEventRow,
  type Tx,
} from '../link/customer-link.store';
import type { CustomerRef } from '../link/customer-link.types';
import { decodeInboxCursor, encodeInboxCursor } from './inbox-cursor';
import {
  CustomerDecisionStore,
  type CompareAddress,
  type CompareSideRow,
  type DecisionStatus,
} from './customer-decisions.store';

export type DecisionAnswer = 'SAME' | 'DISTINCT' | 'LATER';

export interface DecisionInput {
  customerId: string;
  other: { tenantId: string; customerId?: string; matchToken?: string };
  answer: DecisionAnswer;
}

export type DecisionResult =
  | { status: 'LINKED'; groupId: string }
  | { status: 'DISTINCT' | 'PENDING'; decisionId: string };

export interface InboxItem {
  id: string;
  status: DecisionStatus;
  matchedBy: string[];
  customer: { customerId: string; customerName: string };
  other: {
    tenantId: string;
    name: string;
    customerId: string | null;
    customerName: string;
  };
  by: { userId: string; name: string } | null;
  at: string;
}

/** T15 — the key fields of one side of a compare (doc 76 §5.4). */
export interface CompareFields {
  phone:
    | { phoneCountryCode: string | null; phone: string | null }
    | { redacted: true }
    | null;
  email: string | null;
  rfc: string | null;
  firstAddress: CompareAddress | null;
  petsCount: number;
  createdAt: string;
  lastPurchaseAt: string | null;
}

export interface CompareSide {
  tenantId: string;
  branchName: string;
  access: 'READ' | 'NONE';
  customerId: string | null;
  customerName: string;
  fields?: CompareFields;
}

export interface DecisionCompareView {
  decisionId: string;
  status: DecisionStatus;
  matchedBy: string[];
  /** [session branch side, other side]. */
  sides: [CompareSide, CompareSide];
}

export const DEFAULT_INBOX_LIMIT = 50;

const blankText = (v: string | null) => v === null || v.trim() === '';

function httpError(
  Ctor: new (body: object) => HttpException,
  status: HttpStatus,
  code: string,
  message: string,
): HttpException {
  return new Ctor({ statusCode: status, error: code, code, message });
}

const notFound = (code: string, message: string) =>
  httpError(NotFoundException, HttpStatus.NOT_FOUND, code, message);
const customerNotFound = () =>
  notFound('CUSTOMER_NOT_FOUND', 'The customer does not exist in its branch');
const decisionNotFound = () =>
  notFound(
    'DECISION_NOT_FOUND',
    'No such decision involving the current branch',
  );
const badRequest = (code: string, message: string) =>
  httpError(BadRequestException, HttpStatus.BAD_REQUEST, code, message);
const conflict = (code: string, message: string) =>
  httpError(ConflictException, HttpStatus.CONFLICT, code, message);
const forbidden = (code: string) =>
  httpError(
    ForbiddenException,
    HttpStatus.FORBIDDEN,
    code,
    code === 'NO_PERMISSION'
      ? 'update:Customer is required in the current branch'
      : code === 'TENANT_INACTIVE'
        ? 'The other branch is inactive'
        : 'You are not a member of the other branch',
  );

@Injectable()
export class CustomerDecisions {
  constructor(
    private readonly store: CustomerDecisionStore,
    private readonly linker: CustomerLinker,
    private readonly links: CustomerLinkStore,
    private readonly authority: BranchAuthority,
    private readonly tokens: MatchTokenSealer,
  ) {}

  async answer(
    actorId: string,
    sessionTenantId: string,
    input: DecisionInput,
  ): Promise<DecisionResult> {
    const otherTenantId = input.other.tenantId;
    if (otherTenantId === sessionTenantId) {
      throw badRequest(
        'LINKED_TARGET_IS_SOURCE',
        'The other customer must be of another branch',
      );
    }
    const call = await this.authorize(actorId, sessionTenantId, otherTenantId);
    const otherId = this.otherCustomerId(actorId, sessionTenantId, input.other);
    const mine = { tenantId: sessionTenantId, customerId: input.customerId };
    const other = { tenantId: otherTenantId, customerId: otherId };
    return this.decide(call, mine, other, input.answer);
  }

  async resolve(
    actorId: string,
    sessionTenantId: string,
    decisionId: string,
    answer: 'SAME' | 'DISTINCT',
  ): Promise<DecisionResult> {
    const found = await this.store.findForBranch(decisionId, sessionTenantId);
    if (!found) throw decisionNotFound();
    const call = await this.authorize(
      actorId,
      sessionTenantId,
      found.other.tenantId,
    );
    return this.decide(call, found.mine, found.other, answer);
  }

  async remove(
    actorId: string,
    sessionTenantId: string,
    decisionId: string,
  ): Promise<void> {
    const found = await this.store.findForBranch(decisionId, sessionTenantId);
    if (!found) throw decisionNotFound();
    const call = await this.authorize(
      actorId,
      sessionTenantId,
      found.other.tenantId,
    );
    const removed = await this.inTx(async (tx) => {
      await this.links.lockCustomers(tx, [found.mine, found.other]);
      if (!(await this.store.deleteDecision(tx, found.id))) return false;
      await this.links.recordEvents(tx, [
        this.decisionEvent(call, null, found.mine, found.other, 'UNDONE'),
      ]);
      return true;
    });
    if (!removed) throw decisionNotFound();
  }

  /**
   * T15 (S3, S5, doc 76 §5.4) — read-only compare of a PENDING or
   * DISTINCT pair of the session branch (404 DECISION_NOT_FOUND otherwise,
   * same rule as DELETE). The session side is always READ (the route
   * requires read:Customer there); the other side is READ only with an
   * active membership and read:Customer there (BranchAuthority.accessIn),
   * else NONE = customer name + branch, without its id or any field (its
   * details are not even read). The phone needs read:CustomerPhone in that
   * side's branch, else `{ redacted: true }`. Archived customers are
   * compared too. Never money, isTrusted or sale amounts.
   */
  async compare(
    actorId: string,
    sessionTenantId: string,
    decisionId: string,
  ): Promise<DecisionCompareView> {
    const found = await this.store.findForBranch(decisionId, sessionTenantId);
    if (!found) throw decisionNotFound();
    const [session, otherAccess] = await Promise.all([
      this.authority.abilityIn(actorId, sessionTenantId),
      this.authority.accessIn(actorId, found.other.tenantId),
    ]);
    const otherAbility =
      otherAccess.kind === 'OK' && otherAccess.ability.can('read', 'Customer')
        ? otherAccess.ability
        : null;
    const [mine, other] = await Promise.all([
      this.store.compareSide(found.mine, true),
      this.store.compareSide(found.other, otherAbility !== null),
    ]);
    // A customer deleted meanwhile takes its decision with it (cascade).
    if (!mine || !other) throw decisionNotFound();
    return {
      decisionId: found.id,
      status: found.status,
      matchedBy: found.matchedBy,
      sides: [
        this.compareSide(
          found.mine,
          mine,
          session.can('read', 'CustomerPhone'),
        ),
        otherAbility
          ? this.compareSide(
              found.other,
              other,
              otherAbility.can('read', 'CustomerPhone'),
            )
          : {
              tenantId: found.other.tenantId,
              branchName: other.branchName,
              access: 'NONE',
              customerId: null,
              customerName: other.customerName,
            },
      ],
    };
  }

  private compareSide(
    ref: CustomerRef,
    row: CompareSideRow,
    readsPhone: boolean,
  ): CompareSide {
    const d = row.detail;
    const side: CompareSide = {
      tenantId: ref.tenantId,
      branchName: row.branchName,
      access: 'READ',
      customerId: ref.customerId,
      customerName: row.customerName,
    };
    if (!d) return side;
    const hasPhone = !blankText(d.phone) || !blankText(d.phoneCountryCode);
    side.fields = {
      phone: !readsPhone
        ? { redacted: true }
        : hasPhone
          ? { phoneCountryCode: d.phoneCountryCode, phone: d.phone }
          : null,
      email: d.email,
      rfc: d.rfc,
      firstAddress: d.firstAddress,
      petsCount: d.petsCount,
      createdAt: d.createdAt.toISOString(),
      lastPurchaseAt: d.lastPurchaseAt ? d.lastPurchaseAt.toISOString() : null,
    };
    return side;
  }

  async list(
    actorId: string,
    sessionTenantId: string,
    query: { status: DecisionStatus; cursor?: string; limit?: number },
  ): Promise<{ items: InboxItem[]; nextCursor: string | null }> {
    const limit = query.limit ?? DEFAULT_INBOX_LIMIT;
    let after: { createdAt: Date; id: string } | null = null;
    if (query.cursor) {
      after = decodeInboxCursor(query.cursor, query.status);
      if (!after) {
        throw badRequest('INVALID_ARGUMENT', 'cursor: invalid cursor');
      }
    }
    const rows = await this.store.list(
      sessionTenantId,
      query.status,
      after,
      limit + 1,
    );
    const page = rows.slice(0, limit);
    const readable = new Map<string, Promise<boolean>>();
    const canRead = (tenantId: string) => {
      let r = readable.get(tenantId);
      if (!r) {
        r = this.authority
          .abilityIn(actorId, tenantId)
          .then((a) => a.can('read', 'Customer'));
        readable.set(tenantId, r);
      }
      return r;
    };
    const items: InboxItem[] = [];
    for (const r of page) {
      items.push({
        id: r.id,
        status: r.status,
        matchedBy: r.matchedBy,
        customer: {
          customerId: r.mine.customerId,
          customerName: r.mine.customerName,
        },
        other: {
          tenantId: r.other.tenantId,
          name: r.other.branchName,
          customerId: (await canRead(r.other.tenantId))
            ? r.other.customerId
            : null,
          customerName: r.other.customerName,
        },
        by: r.by,
        at: (r.resolvedAt ?? r.createdAt).toISOString(),
      });
    }
    const last = page[page.length - 1];
    return {
      items,
      nextCursor:
        rows.length > limit && last
          ? encodeInboxCursor(query.status, last.createdAt, last.id)
          : null,
    };
  }

  /** Session update:Customer + active membership in the other branch. */
  private async authorize(
    actorId: string,
    sessionTenantId: string,
    otherTenantId: string,
  ): Promise<CustomerLinkCall> {
    const call = this.linker.newCall(actorId, sessionTenantId, {
      dryRun: false,
      origin: 'DUPLICATE_CHECK',
    });
    const denied = await this.linker.firstDenied(call, [otherTenantId]);
    if (denied) throw forbidden(denied);
    return call;
  }

  private otherCustomerId(
    actorId: string,
    sessionTenantId: string,
    other: DecisionInput['other'],
  ): string {
    if (other.customerId) return other.customerId;
    if (!other.matchToken) {
      throw badRequest(
        'INVALID_ARGUMENT',
        'other: customerId or matchToken is required',
      );
    }
    const id = this.tokens.open(
      { userId: actorId, sessionTenantId, otherTenantId: other.tenantId },
      other.matchToken,
    );
    if (!id) {
      throw httpError(
        GoneException,
        HttpStatus.GONE,
        'MATCH_TOKEN_EXPIRED',
        'The match token expired or is invalid; check the duplicates again',
      );
    }
    return id;
  }

  private decide(
    call: CustomerLinkCall,
    mine: CustomerRef,
    other: CustomerRef,
    answer: DecisionAnswer,
  ): Promise<DecisionResult> {
    return answer === 'SAME'
      ? this.same(call, mine, other)
      : this.record(call, mine, other, answer);
  }

  private async same(
    call: CustomerLinkCall,
    mine: CustomerRef,
    other: CustomerRef,
  ): Promise<DecisionResult> {
    const members = [mine, other];
    const result = await this.inTx(async (tx) => {
      await this.links.lockCustomers(tx, members);
      // A LINKED answer already removed (and audited RESOLVED_SAME) the
      // pair's PENDING decision in linkInTx; what is left here (a DISTINCT,
      // or any decision of an already linked pair) is removed and audited
      // now, so each removed decision has exactly one RESOLVED_SAME row.
      const r = await this.linker.linkInTx(tx, call, members);
      const groupId =
        r.status === 'LINKED' ||
        (r.status === 'SKIPPED' && r.reason === 'ALREADY_LINKED')
          ? r.groupId
          : null;
      if (groupId) {
        const removed = await this.links.removeDecisions(tx, members, [
          'PENDING',
          'DISTINCT',
        ]);
        if (removed.length) {
          await this.links.recordEvents(tx, [
            this.decisionEvent(call, groupId, mine, other, 'RESOLVED_SAME'),
          ]);
        }
      }
      return r;
    });
    if (result.status === 'LINKED' && result.groupId) {
      return { status: 'LINKED', groupId: result.groupId };
    }
    if (result.status === 'SKIPPED') {
      switch (result.reason) {
        case 'ALREADY_LINKED':
          return { status: 'LINKED', groupId: result.groupId };
        case 'GROUP_CONFLICT':
          throw conflict(
            'GROUP_CONFLICT',
            'Linking would leave two customers of one branch in the group',
          );
        case 'NOT_FOUND':
          throw customerNotFound();
        case 'NOT_A_MEMBER':
        case 'TENANT_INACTIVE':
        case 'NO_PERMISSION':
          throw forbidden(result.reason);
      }
    }
    throw new Error(`Unexpected SAME outcome ${JSON.stringify(result)}`);
  }

  private async record(
    call: CustomerLinkCall,
    mine: CustomerRef,
    other: CustomerRef,
    answer: 'DISTINCT' | 'LATER',
  ): Promise<DecisionResult> {
    return this.inTx(async (tx) => {
      // The linking core's locks, before reading the pair: the customers'
      // advisory locks (sorted), then their current groups (FOR UPDATE), so
      // a link that merges them into one group, even without naming either
      // of them, either commits first (409 ALREADY_LINKED below) or waits
      // and then removes this PENDING decision with the group's others.
      await this.links.lockCustomers(tx, [mine, other]);
      await this.links.lockGroupsOf(tx, [mine, other]);
      const state = await this.store.pairState(tx, mine, other);
      if (!state.mine || !state.other) throw customerNotFound();
      if (state.sameGroupId) {
        throw conflict(
          'ALREADY_LINKED',
          'The two customers are already linked; unlink them first',
        );
      }
      const existing = state.decision;
      if (existing?.status === 'DISTINCT') {
        return { status: 'DISTINCT', decisionId: existing.id };
      }
      if (existing && answer === 'LATER') {
        return { status: 'PENDING', decisionId: existing.id };
      }
      let decisionId: string;
      if (existing) {
        await this.store.markDistinct(tx, existing.id, call.actorId);
        decisionId = existing.id;
      } else {
        const matchedBy: MatchedBy[] = pairMatchedBy(state.mine, state.other);
        if (!matchedBy.length) {
          throw badRequest(
            'CUSTOMERS_DO_NOT_MATCH',
            'The customers no longer share a phone or an e-mail',
          );
        }
        decisionId = await this.store.createDecision(
          tx,
          canonicalCustomerPair(mine, other),
          answer === 'DISTINCT' ? 'DISTINCT' : 'PENDING',
          matchedBy,
          call.actorId,
        );
      }
      const status = answer === 'DISTINCT' ? 'DISTINCT' : 'PENDING';
      await this.links.recordEvents(tx, [
        this.decisionEvent(call, null, mine, other, status),
      ]);
      return { status, decisionId };
    });
  }

  private decisionEvent(
    call: CustomerLinkCall,
    groupId: string | null,
    mine: CustomerRef,
    other: CustomerRef,
    status: 'DISTINCT' | 'PENDING' | 'RESOLVED_SAME' | 'UNDONE',
  ): CustomerLinkEventRow {
    return {
      groupId,
      actorId: call.actorId,
      sourceTenantId: mine.tenantId,
      targetTenantId: other.tenantId,
      sourceCustomerId: mine.customerId,
      targetCustomerId: other.customerId,
      op: 'DECISION',
      status,
      reason: null,
      code: null,
    };
  }

  /** The linking core's retried transaction; exhausted → 409. */
  private async inTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.linker.runTx(fn);
    } catch (error) {
      if (isRetryableCustomerLinkError(error)) {
        throw conflict(
          'LINKED_CONCURRENT_UPDATE',
          'The link changed at the same time; nothing was written, try again',
        );
      }
      throw error;
    }
  }
}

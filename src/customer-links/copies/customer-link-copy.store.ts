/**
 * linked-customers / T3 (S3, S4, S8, doc 76 §1, §2, §4.1, §7) — data access
 * of a customer copy to other branches.
 *
 * `customer_link_*` / `customer_pair_decisions` rows name several tenants
 * and are NOT tenant-scoped (see customer-link-groups.repository.ts): every
 * query here names its tenants explicitly. Reads use the root client with
 * `tenantId` filters. `finishCopyInTx` / `linkExistingInTx` run in a
 * transaction of the TARGET branch opened by CustomerLinkCopies (as the
 * person, after the copy was created): the link rows, the decisions and the
 * audit row commit or roll back together.
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { CustomerMovedTo } from '../../customers/domain/customer-moved.error';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import { Customer } from '../../customers/domain/customer.entity';
import type { CreateCustomerDto } from '../../customers/dto/create-customer.dto';
import { canonicalCustomerPair } from '../customer-link-groups.repository';
import type { CopyMatchKeys } from './customer-copy-payload';
import type {
  CustomerGroup,
  DuplicateCandidate,
  MatchedBy,
  SourceCustomer,
} from './customer-copy.types';

/** The source's group already has a customer in the target (race / retry). */
export class AlreadyLinkedError extends Error {
  constructor(readonly customerId: string) {
    super('The link group already has a customer in that branch');
    this.name = 'AlreadyLinkedError';
  }
}

/** Joining the two groups would leave two customers of one branch. */
export class GroupConflictError extends Error {
  readonly code = 'GROUP_CONFLICT';
  constructor() {
    super('Linking would leave two customers of one branch in the group');
    this.name = 'GroupConflictError';
  }
}

/** Audit row of a target (doc 76 §7, op COPY). */
export interface CustomerCopyEvent {
  groupId: string | null;
  actorId: string;
  sourceTenantId: string;
  targetTenantId: string;
  sourceCustomerId: string;
  targetCustomerId: string | null;
  fields: string[];
  warnings: string[];
  status: 'CREATED' | 'LINKED' | 'SKIPPED' | 'FAILED';
  reason: string | null;
  code: string | null;
}

export interface FinishCopyInput {
  actorId: string;
  source: { tenantId: string; id: string };
  targetTenantId: string;
  targetCustomerId: string;
  /** `commercial` only; POST /customers has no field for it. */
  preferredPaymentMethod: string | null;
  /** onDuplicate CREATE: the person said they are other customers. */
  distinctFrom: Array<{ customerId: string; matchedBy: MatchedBy[] }>;
  fields: string[];
}

export interface LinkExistingInput {
  actorId: string;
  source: { tenantId: string; id: string };
  targetTenantId: string;
  targetCustomerId: string;
}

export interface LinkTxResult {
  groupId: string;
  eventId: string;
}

const lockKey = (tenantId: string, customerId: string) =>
  `customer-link-source:${tenantId}:${customerId}`;

/** A PENDING decision removed by onDuplicate LINK, with its pair. */
interface RemovedPair {
  id: string;
  tenantAId: string;
  customerAId: string;
  tenantBId: string;
  customerBId: string;
}

type PairSide = { tenantId: string; customerId: string };

/** DECISION audit row (doc 76 §7): only ids and the status, never values. */
const decisionEvent = (
  actorId: string,
  groupId: string | null,
  status: 'DISTINCT' | 'RESOLVED_SAME',
  source: PairSide,
  target: PairSide,
) => ({
  op: 'DECISION',
  groupId,
  actorId,
  sourceTenantId: source.tenantId,
  sourceCustomerId: source.customerId,
  targetTenantId: target.tenantId,
  targetCustomerId: target.customerId,
  fields: [],
  excludedKeys: [],
  warnings: [],
  status,
  reason: null,
  code: null,
});

const ymd = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

const fullName = (c: { firstName: string; lastName: string | null }) =>
  [c.firstName, c.lastName].filter((v) => v && v.trim()).join(' ');

@Injectable()
export class CustomerLinkCopyStore {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantPrisma: TenantPrismaService,
  ) {}

  /**
   * The source customer of the session branch with its addresses (oldest
   * first) and ACTIVE pets. Credit, store credit, isTrusted and archive
   * state are not selected (S8).
   */
  async loadSource(
    tenantId: string,
    customerId: string,
  ): Promise<SourceCustomer | null> {
    const c = await this.prisma.customer.findFirst({
      where: { tenantId, id: customerId },
      select: {
        id: true,
        tenantId: true,
        firstName: true,
        lastName: true,
        phoneCountryCode: true,
        phone: true,
        email: true,
        comments: true,
        globalPriceListId: true,
        preferredPaymentMethod: true,
        businessName: true,
        fiscalZipCode: true,
        rfc: true,
        fiscalRegime: true,
        billingStreet: true,
        billingExteriorNumber: true,
        billingInteriorNumber: true,
        billingZipCode: true,
        billingNeighborhood: true,
        billingMunicipality: true,
        billingCity: true,
        billingState: true,
        addresses: {
          where: { tenantId },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            street: true,
            exteriorNumber: true,
            interiorNumber: true,
            zipCode: true,
            neighborhood: true,
            municipality: true,
            city: true,
            state: true,
            visualReferences: true,
            carrierPhone: true,
            label: true,
            latitude: true,
            longitude: true,
          },
        },
        pets: {
          where: { tenantId, status: 'ACTIVE' },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          select: {
            id: true,
            name: true,
            species: true,
            speciesOther: true,
            breed: true,
            size: true,
            birthDate: true,
            birthDatePrecision: true,
            allergies: true,
            notes: true,
          },
        },
      },
    });
    if (!c) return null;
    return {
      ...c,
      pets: c.pets.map((p) => ({ ...p, birthDate: ymd(p.birthDate) })),
    };
  }

  /**
   * move-user-customer / T8 (doc 80 §4.4) — the `movedTo` of the first of
   * `customerIds` (in that order) archived by a move in `tenantId`, or null.
   * «Copiar a» refuses such a source with 409 CUSTOMER_MOVED.
   */
  async movedSource(
    tenantId: string,
    customerIds: readonly string[],
  ): Promise<CustomerMovedTo | null> {
    if (!customerIds.length) return null;
    const rows = await this.prisma.customer.findMany({
      where: {
        tenantId,
        id: { in: [...new Set(customerIds)] },
        movedToTenantId: { not: null },
        movedToCustomerId: { not: null },
      },
      select: { id: true, movedToTenantId: true, movedToCustomerId: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const first = customerIds.map((id) => byId.get(id)).find((r) => !!r);
    if (!first?.movedToTenantId || !first.movedToCustomerId) return null;
    const target = await this.prisma.tenant.findUnique({
      where: { id: first.movedToTenantId },
      select: { name: true },
    });
    return {
      tenantId: first.movedToTenantId,
      name: target?.name ?? '',
      customerId: first.movedToCustomerId,
    };
  }

  /** The customer's link group and its members, or null when unlinked. */
  async findGroup(
    tenantId: string,
    customerId: string,
  ): Promise<CustomerGroup | null> {
    const member = await this.prisma.customerLinkMember.findUnique({
      where: { tenantId_customerId: { tenantId, customerId } },
      select: {
        groupId: true,
        group: {
          select: {
            members: { select: { tenantId: true, customerId: true } },
          },
        },
      },
    });
    return member
      ? { groupId: member.groupId, members: member.group.members }
      : null;
  }

  /**
   * Unarchived customers of `targetTenantId` whose phone (exact stored
   * forms of the canonical number) or e-mail (exact on lower(btrim(email)),
   * so `_` / `%` are plain characters) matches, that are not in
   * `excludeGroupId` (the source's group) and whose pair with the source is
   * not already decided DISTINCT («nunca se vuelve a preguntar», doc 76 §1).
   * Every exclusion runs in the query, before the cap, so a real candidate
   * is never cut by excluded rows. Oldest first, at most `limit`.
   */
  async findDuplicates(
    targetTenantId: string,
    source: { tenantId: string; id: string },
    keys: CopyMatchKeys,
    excludeGroupId: string | null,
    limit = 20,
  ): Promise<DuplicateCandidate[]> {
    const or: Prisma.Sql[] = keys.phonePairs.map(
      (p) =>
        Prisma.sql`(c."phoneCountryCode" = ${p.phoneCountryCode} AND c."phone" = ${p.phone})`,
    );
    if (keys.email) {
      or.push(Prisma.sql`lower(btrim(c."email")) = ${keys.email}`);
    }
    if (!or.length) return [];
    const rows = await this.prisma.$queryRaw<
      Array<{
        id: string;
        firstName: string;
        lastName: string | null;
        phoneCountryCode: string | null;
        phone: string | null;
        email: string | null;
        groupId: string | null;
      }>
    >(Prisma.sql`
      SELECT c."id", c."firstName", c."lastName", c."phoneCountryCode",
             c."phone", c."email", m."groupId"
        FROM "customers" c
        LEFT JOIN "customer_link_members" m
          ON m."tenantId" = c."tenantId" AND m."customerId" = c."id"
       WHERE c."tenantId" = ${targetTenantId}
         AND c."archivedAt" IS NULL
         AND (${Prisma.join(or, ' OR ')})
         ${
           excludeGroupId
             ? Prisma.sql`AND (m."groupId" IS NULL OR m."groupId" <> ${excludeGroupId})`
             : Prisma.empty
         }
         AND NOT EXISTS (
           SELECT 1 FROM "customer_pair_decisions" d
            WHERE d."status" = 'DISTINCT'
              AND ((d."tenantAId" = ${source.tenantId}
                    AND d."customerAId" = ${source.id}
                    AND d."tenantBId" = c."tenantId"
                    AND d."customerBId" = c."id")
                OR (d."tenantBId" = ${source.tenantId}
                    AND d."customerBId" = ${source.id}
                    AND d."tenantAId" = c."tenantId"
                    AND d."customerAId" = c."id"))
         )
       ORDER BY c."createdAt" ASC, c."id" ASC
       LIMIT ${limit}
    `);

    const phoneKeys = new Set(
      keys.phonePairs.map((p) => `${p.phoneCountryCode}|${p.phone}`),
    );
    return rows.map((r) => {
      const matchedBy: MatchedBy[] = [];
      if (phoneKeys.has(`${r.phoneCountryCode}|${r.phone}`)) {
        matchedBy.push('PHONE');
      }
      if (keys.email && r.email?.trim().toLowerCase() === keys.email) {
        matchedBy.push('EMAIL');
      }
      return {
        customerId: r.id,
        customerName: fullName(r),
        matchedBy,
        groupId: r.groupId,
      };
    });
  }

  /**
   * In a transaction of the target, right after the copy (and its pets)
   * were created through the normal paths:
   *
   *   1. a per-source advisory lock (two copies of one source serialize, so
   *      the group is created once);
   *   2. the source's group, or a new one with the source as first member
   *      (origin COPY); a group that already has a member in the target
   *      throws AlreadyLinkedError (the caller deletes the copy); a
   *      concurrent link from another path surfaces as P2002;
   *   3. the copy as member (origin COPY);
   *   4. `preferredPaymentMethod` (commercial) on the copy;
   *   5. onDuplicate CREATE: one DISTINCT decision per candidate pair
   *      (source × candidate, canonical order; a PENDING one is resolved),
   *      each audited DECISION / DISTINCT (source → candidate);
   *   6. the CREATED audit row.
   */
  async finishCopyInTx(input: FinishCopyInput): Promise<LinkTxResult> {
    const tx = this.txClient();
    const { actorId, source, targetTenantId, targetCustomerId } = input;
    await this.lock(tx, [lockKey(source.tenantId, source.id)]);

    let groupId = await this.groupOf(tx, source.tenantId, source.id);
    if (groupId) {
      const taken = await tx.customerLinkMember.findUnique({
        where: { groupId_tenantId: { groupId, tenantId: targetTenantId } },
        select: { customerId: true },
      });
      if (taken) throw new AlreadyLinkedError(taken.customerId);
    } else {
      groupId = await this.newGroup(tx, actorId, source, 'COPY');
    }
    await tx.customerLinkMember.create({
      data: {
        groupId,
        tenantId: targetTenantId,
        customerId: targetCustomerId,
        origin: 'COPY',
        linkedById: actorId,
      },
    });

    if (input.preferredPaymentMethod) {
      await tx.customer.updateMany({
        where: { tenantId: targetTenantId, id: targetCustomerId },
        data: { preferredPaymentMethod: input.preferredPaymentMethod },
      });
    }

    const now = new Date();
    for (const d of input.distinctFrom) {
      const pair = canonicalCustomerPair(
        { tenantId: source.tenantId, customerId: source.id },
        { tenantId: targetTenantId, customerId: d.customerId },
      );
      await tx.customerPairDecision.upsert({
        where: {
          tenantAId_customerAId_tenantBId_customerBId: pair,
        },
        create: {
          ...pair,
          status: 'DISTINCT',
          matchedBy: d.matchedBy,
          createdById: actorId,
        },
        update: {
          status: 'DISTINCT',
          matchedBy: d.matchedBy,
          resolvedById: actorId,
          resolvedAt: now,
        },
      });
      // «Es otro cliente» is visible in both histories (doc 76 §7).
      await tx.customerLinkEvent.create({
        data: decisionEvent(
          actorId,
          null,
          'DISTINCT',
          { tenantId: source.tenantId, customerId: source.id },
          { tenantId: targetTenantId, customerId: d.customerId },
        ),
      });
    }

    const event = await tx.customerLinkEvent.create({
      data: {
        op: 'COPY',
        groupId,
        actorId,
        sourceTenantId: source.tenantId,
        targetTenantId,
        sourceCustomerId: source.id,
        targetCustomerId,
        fields: input.fields,
        warnings: [],
        status: 'CREATED',
        reason: null,
        code: null,
      },
      select: { id: true },
    });
    return { groupId, eventId: event.id };
  }

  /**
   * onDuplicate LINK: links the source with the existing customer of the
   * target (nothing is written on either customer). Locks both customers
   * (sorted keys). The pair ends in one group: a new one, the group of the
   * side that has one, or both groups merged when no branch would repeat;
   * otherwise GroupConflictError. The source's group already having a
   * member in the target → AlreadyLinkedError. Every PENDING decision among
   * the customers of the resulting group is removed (SAME, doc 76 §5.2);
   * DISTINCT ones stay; each removed one is audited DECISION /
   * RESOLVED_SAME. Writes the LINKED audit row.
   */
  async linkExistingInTx(input: LinkExistingInput): Promise<LinkTxResult> {
    const tx = this.txClient();
    const { actorId, source, targetTenantId, targetCustomerId } = input;
    await this.lock(tx, [
      lockKey(source.tenantId, source.id),
      lockKey(targetTenantId, targetCustomerId),
    ]);

    const sourceGroup = await this.groupOf(tx, source.tenantId, source.id);
    const targetGroup = await this.groupOf(
      tx,
      targetTenantId,
      targetCustomerId,
    );
    if (sourceGroup) {
      const taken = await tx.customerLinkMember.findUnique({
        where: {
          groupId_tenantId: { groupId: sourceGroup, tenantId: targetTenantId },
        },
        select: { customerId: true },
      });
      if (taken) throw new AlreadyLinkedError(taken.customerId);
    }

    let groupId: string;
    if (!sourceGroup && !targetGroup) {
      groupId = await this.newGroup(tx, actorId, source, 'LINK');
      await this.addMember(
        tx,
        groupId,
        targetTenantId,
        targetCustomerId,
        actorId,
      );
    } else if (sourceGroup && !targetGroup) {
      groupId = sourceGroup;
      await this.addMember(
        tx,
        groupId,
        targetTenantId,
        targetCustomerId,
        actorId,
      );
    } else if (!sourceGroup && targetGroup) {
      groupId = targetGroup;
      if (await this.hasBranch(tx, groupId, source.tenantId)) {
        throw new GroupConflictError();
      }
      await this.addMember(tx, groupId, source.tenantId, source.id, actorId);
    } else {
      groupId = sourceGroup!;
      const other = targetGroup!;
      const [a, b] = await Promise.all([
        tx.customerLinkMember.findMany({
          where: { groupId },
          select: { tenantId: true },
        }),
        tx.customerLinkMember.findMany({
          where: { groupId: other },
          select: { tenantId: true },
        }),
      ]);
      const mine = new Set(a.map((m) => m.tenantId));
      if (b.some((m) => mine.has(m.tenantId))) throw new GroupConflictError();
      await tx.customerLinkMember.updateMany({
        where: { groupId: other },
        data: { groupId },
      });
      await tx.customerLinkEvent.updateMany({
        where: { groupId: other },
        data: { groupId },
      });
      await tx.customerLinkGroup.delete({ where: { id: other } });
    }

    // Every customer of the resulting group is now the same: remove the
    // PENDING decisions among all of them (not only the copied pair's), as
    // CustomerLinkStore.removePendingAmong does for POST /customer-links.
    const members = await tx.customerLinkMember.findMany({
      where: { groupId },
      select: { tenantId: true, customerId: true },
    });
    const resolved = await this.removePendingAmong(tx, members);
    // Each PENDING pair the link answered: «es el mismo» (doc 76 §7), the
    // copied (session) customer as source when it is in the pair.
    for (const d of resolved) {
      const sourceIsB =
        d.tenantBId === source.tenantId && d.customerBId === source.id;
      const a = { tenantId: d.tenantAId, customerId: d.customerAId };
      const b = { tenantId: d.tenantBId, customerId: d.customerBId };
      await tx.customerLinkEvent.create({
        data: decisionEvent(
          actorId,
          groupId,
          'RESOLVED_SAME',
          sourceIsB ? b : a,
          sourceIsB ? a : b,
        ),
      });
    }

    const event = await tx.customerLinkEvent.create({
      data: {
        op: 'COPY',
        groupId,
        actorId,
        sourceTenantId: source.tenantId,
        targetTenantId,
        sourceCustomerId: source.id,
        targetCustomerId,
        fields: [],
        warnings: [],
        status: 'LINKED',
        reason: null,
        code: null,
      },
      select: { id: true },
    });
    return { groupId, eventId: event.id };
  }

  /**
   * move-sale / T2 (doc 79 §4; S5) — the customer row of a move COPY,
   * written in the CALLER'S transaction (the move's), which
   * CustomersService.create cannot do (it opens its own root transaction).
   * Mirrors that create for what a copy carries (S8: no credit, store credit,
   * isTrusted or archive state): the domain entity validates and normalises
   * the fields (Customer.create), then the row and its address copies
   * (trimmed like the create). Returns the new customer id.
   */
  async createCopyCustomerInTx(
    targetTenantId: string,
    dto: CreateCustomerDto,
  ): Promise<string> {
    const tx = this.txClient();
    const customer = Customer.create({
      id: crypto.randomUUID(),
      firstName: dto.firstName,
      lastName: dto.lastName,
      phoneCountryCode: dto.phoneCountryCode,
      phone: dto.phone,
      email: dto.email,
      globalPriceListId: dto.globalPriceListId,
      comments: dto.comments,
      businessName: dto.businessName,
      fiscalZipCode: dto.fiscalZipCode,
      rfc: dto.rfc,
      fiscalRegime: dto.fiscalRegime,
      billingStreet: dto.billingStreet,
      billingExteriorNumber: dto.billingExteriorNumber,
      billingInteriorNumber: dto.billingInteriorNumber,
      billingZipCode: dto.billingZipCode,
      billingNeighborhood: dto.billingNeighborhood,
      billingMunicipality: dto.billingMunicipality,
      billingCity: dto.billingCity,
      billingState: dto.billingState,
    });
    const text = (value: string | null | undefined) => value?.trim() || null;
    await tx.customer.create({
      data: {
        ...customer.toPersistence(),
        tenantId: targetTenantId,
      } as Prisma.CustomerUncheckedCreateInput,
    });
    if (dto.addresses?.length) {
      await tx.customerAddress.createMany({
        data: dto.addresses.map((addr) => ({
          customerId: customer.id,
          street: addr.street.trim(),
          exteriorNumber: text(addr.exteriorNumber),
          interiorNumber: text(addr.interiorNumber),
          zipCode: text(addr.zipCode),
          neighborhood: text(addr.neighborhood),
          municipality: text(addr.municipality),
          city: text(addr.city),
          state: addr.state ?? null,
          latitude: addr.latitude ?? null,
          longitude: addr.longitude ?? null,
          visualReferences: text(addr.visualReferences),
          carrierPhone: text(addr.carrierPhone),
          label: text(addr.label),
          tenantId: targetTenantId,
        })),
      });
    }
    return customer.id;
  }

  /**
   * move-user-customer / T7 (doc 80 §4.4) — the MOVED row of the link
   * history, in the move's transaction (after the link): the source's group,
   * the origin customer as source and the target customer as target.
   */
  async recordMovedInTx(input: {
    actorId: string;
    sourceTenantId: string;
    sourceCustomerId: string;
    targetTenantId: string;
    targetCustomerId: string;
  }): Promise<void> {
    const tx = this.txClient();
    const groupId = await this.groupOf(
      tx,
      input.sourceTenantId,
      input.sourceCustomerId,
    );
    await tx.customerLinkEvent.create({
      data: {
        op: 'MOVED',
        groupId,
        actorId: input.actorId,
        sourceTenantId: input.sourceTenantId,
        targetTenantId: input.targetTenantId,
        sourceCustomerId: input.sourceCustomerId,
        targetCustomerId: input.targetCustomerId,
        fields: [],
        excludedKeys: [],
        warnings: [],
        status: 'MOVED',
        reason: null,
        code: null,
      },
    });
  }

  /** Audit row of a target that was not created / linked (doc 76 §7). */
  async recordEvent(event: CustomerCopyEvent): Promise<void> {
    await this.prisma.customerLinkEvent.create({
      data: { ...event, op: 'COPY', excludedKeys: [] },
    });
  }

  private txClient() {
    if (!this.tenantPrisma.isInTransaction()) {
      throw new Error('The link step must run inside the target transaction');
    }
    return this.tenantPrisma.getClient() as unknown as Prisma.TransactionClient;
  }

  private async lock(tx: Prisma.TransactionClient, keys: string[]) {
    for (const key of [...keys].sort()) {
      await tx.$queryRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`,
      );
    }
  }

  /**
   * ONE statement deleting the PENDING decisions whose both sides are in
   * `refs` (DISTINCT stays). Same SQL as CustomerLinkStore.removePendingAmong
   * (link/customer-link.store.ts), replicated so this module does not need
   * the CustomerLinksModule providers.
   */
  private async removePendingAmong(
    tx: Prisma.TransactionClient,
    refs: ReadonlyArray<{ tenantId: string; customerId: string }>,
  ): Promise<RemovedPair[]> {
    const unique = [
      ...new Map(
        refs.map((r) => [`${r.tenantId}:${r.customerId}`, r]),
      ).values(),
    ];
    if (unique.length < 2) return [];
    const set = Prisma.join(
      unique.map((r) => Prisma.sql`(${r.tenantId}, ${r.customerId})`),
    );
    return tx.$queryRaw<RemovedPair[]>(
      Prisma.sql`DELETE FROM "customer_pair_decisions"
        WHERE "status" = 'PENDING'
          AND ("tenantAId", "customerAId") IN (${set})
          AND ("tenantBId", "customerBId") IN (${set})
        RETURNING "id", "tenantAId", "customerAId", "tenantBId", "customerBId"`,
    );
  }

  private async groupOf(
    tx: Prisma.TransactionClient,
    tenantId: string,
    customerId: string,
  ): Promise<string | null> {
    const m = await tx.customerLinkMember.findUnique({
      where: { tenantId_customerId: { tenantId, customerId } },
      select: { groupId: true },
    });
    return m?.groupId ?? null;
  }

  private async hasBranch(
    tx: Prisma.TransactionClient,
    groupId: string,
    tenantId: string,
  ): Promise<boolean> {
    return !!(await tx.customerLinkMember.findUnique({
      where: { groupId_tenantId: { groupId, tenantId } },
      select: { id: true },
    }));
  }

  private async newGroup(
    tx: Prisma.TransactionClient,
    actorId: string,
    source: { tenantId: string; id: string },
    origin: 'COPY' | 'LINK',
  ): Promise<string> {
    const { id } = await tx.customerLinkGroup.create({
      data: { createdById: actorId },
      select: { id: true },
    });
    await tx.customerLinkMember.create({
      data: {
        groupId: id,
        tenantId: source.tenantId,
        customerId: source.id,
        origin,
        linkedById: actorId,
      },
    });
    return id;
  }

  private async addMember(
    tx: Prisma.TransactionClient,
    groupId: string,
    tenantId: string,
    customerId: string,
    actorId: string,
  ): Promise<void> {
    await tx.customerLinkMember.create({
      data: {
        groupId,
        tenantId,
        customerId,
        origin: 'LINK',
        linkedById: actorId,
      },
    });
  }
}

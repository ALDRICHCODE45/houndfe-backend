/**
 * linked-products / T10 (S13, doc 75 §6.2-§6.4) — data access of link,
 * manual variant pairing and unlink.
 *
 * `product_link_*` rows name several tenants and are NOT tenant-scoped (see
 * product-link-groups.repository.ts): this store uses the root client and
 * every query names its tenants explicitly. Products and variants are read
 * with an explicit `tenantId` too. Nothing here writes a product, a variant
 * or stock: only link rows and audit rows.
 *
 * Locking (every membership change of these flows):
 *   1. transaction advisory locks on the products involved (sorted; the key
 *      copies already use for their source);
 *   2. `FOR UPDATE` on the group rows, sorted by id, re-reading the
 *      memberships after each lock until no unlocked group appears (a
 *      concurrent merge may have moved a member meanwhile).
 * The unique indexes stay the backstop of any other writer (copies, apply's
 * addVariant): a violation aborts the transaction and the caller retries.
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../shared/prisma/prisma.service';
import {
  dissolveIfSingleton,
  dropSingleRowVariantKeys,
  lockLinkGroups,
  lockProductLinks,
} from '../product-link-groups.repository';
import type { LinkEventData } from '../history/link-event';
import type {
  LinkMemberRef,
  LinkPlan,
  LinkState,
  VariantLinkRow,
} from './link.types';

type Tx = Prisma.TransactionClient;

/** T12 — LINK / UNLINK / PAIR_VARIANTS rows (history/link-event.ts). */
export interface LinkEvent extends LinkEventData {
  targetTenantId: string;
  op: 'LINK' | 'UNLINK' | 'PAIR_VARIANTS';
}

export interface Membership {
  groupId: string;
  members: LinkMemberRef[];
}

export interface PairingState {
  /** Member branch → the variants of its product (oldest first). */
  variants: Map<string, Array<{ id: string; name: string }>>;
  rows: VariantLinkRow[];
}

/** Longest a group's transaction may wait for / hold its locks. */
const TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const;
const MAX_LOCK_ROUNDS = 5;

const refWhere = (refs: readonly LinkMemberRef[]) =>
  refs.map((r) => ({ tenantId: r.tenantId, productId: r.productId }));

@Injectable()
export class ProductLinkStore {
  constructor(private readonly prisma: PrismaService) {}

  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(fn, TX_OPTIONS);
  }

  lockProducts(tx: Tx, refs: readonly LinkMemberRef[]): Promise<void> {
    return lockProductLinks(tx, refs);
  }

  /**
   * Everything a link decision needs. With `lock`, the groups of the
   * requested products are locked and the memberships re-read until stable;
   * without (dryRun) one plain read.
   */
  async loadState(
    tx: Tx,
    refs: readonly LinkMemberRef[],
    opts: { lock: boolean },
  ): Promise<LinkState> {
    const memberships = await this.stableMemberships(tx, refs, opts.lock);
    const groupIds = [...new Set(memberships.map((m) => m.groupId))];
    const products = await tx.product.findMany({
      where: {
        OR: refs.map((r) => ({ tenantId: r.tenantId, id: r.productId })),
      },
      select: { id: true, tenantId: true, archivedAt: true },
    });
    const groups = groupIds.length
      ? await tx.productLinkGroup.findMany({
          where: { id: { in: groupIds } },
          select: {
            id: true,
            createdAt: true,
            members: { select: { tenantId: true, productId: true } },
            variantLinks: {
              select: { variantLinkKey: true, tenantId: true, variantId: true },
            },
          },
        })
      : [];
    const variants = await tx.variant.findMany({
      where: { OR: refWhere(refs) },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        tenantId: true,
        productId: true,
        name: true,
        sku: true,
        barcode: true,
        combinationKey: true,
      },
    });
    return {
      products: products.map((p) => ({
        tenantId: p.tenantId,
        id: p.id,
        archived: p.archivedAt !== null,
      })),
      memberships,
      groups: groups.map((g) => ({
        id: g.id,
        createdAt: g.createdAt,
        members: g.members,
        links: g.variantLinks,
      })),
      variants,
    };
  }

  /**
   * Writes a plan computed by planLink on the state read under the same
   * locks. Order matters: renamed keys first (under their old group), then
   * the merged members move — their variant links follow through the
   * (groupId, tenantId) foreign key ON UPDATE CASCADE — and the merged
   * groups' audit rows follow too; then the emptied groups go, the new
   * members and the matched variant links are inserted.
   */
  async writePlan(tx: Tx, actorId: string, plan: LinkPlan): Promise<string> {
    const groupId =
      plan.survivorGroupId ??
      (
        await tx.productLinkGroup.create({
          data: { createdById: actorId },
          select: { id: true },
        })
      ).id;
    for (const r of plan.rekeys) {
      await tx.productVariantLink.updateMany({
        where: { groupId: r.groupId, variantLinkKey: r.from },
        data: { variantLinkKey: r.to },
      });
    }
    if (plan.mergedGroupIds.length) {
      const merged = { in: plan.mergedGroupIds };
      await tx.productLinkMember.updateMany({
        where: { groupId: merged },
        data: { groupId },
      });
      await tx.productLinkEvent.updateMany({
        where: { groupId: merged },
        data: { groupId },
      });
      await tx.productLinkGroup.deleteMany({ where: { id: merged } });
    }
    if (plan.newMembers.length) {
      await tx.productLinkMember.createMany({
        data: plan.newMembers.map((m) => ({
          groupId,
          tenantId: m.tenantId,
          productId: m.productId,
          origin: 'LINK_EXISTING' as const,
          linkedById: actorId,
        })),
      });
    }
    if (plan.newLinks.length) {
      await tx.productVariantLink.createMany({
        data: plan.newLinks.map((l) => ({ ...l, groupId })),
      });
    }
    return groupId;
  }

  /** Audit rows (doc 75 §8); inside `tx`, or on their own with null. */
  async recordEvents(tx: Tx | null, events: LinkEvent[]): Promise<void> {
    if (!events.length) return;
    await (tx ?? this.prisma).productLinkEvent.createMany({ data: events });
  }

  async productExists(tenantId: string, productId: string): Promise<boolean> {
    const row = await this.prisma.product.findFirst({
      where: { id: productId, tenantId },
      select: { id: true },
    });
    return row !== null;
  }

  /** The product's group and its members (no lock), or null. */
  async membershipOf(
    tenantId: string,
    productId: string,
  ): Promise<Membership | null> {
    return this.readMembership(this.prisma, { tenantId, productId });
  }

  /** Same, with the group row locked (call after lockProducts). */
  async lockedMembership(
    tx: Tx,
    ref: LinkMemberRef,
  ): Promise<Membership | null> {
    const rows = await this.stableMemberships(tx, [ref], true);
    return rows.length ? this.readMembership(tx, ref) : null;
  }

  async pairingState(
    tx: Tx,
    groupId: string,
    members: readonly LinkMemberRef[],
  ): Promise<PairingState> {
    const [variants, rows] = await Promise.all([
      tx.variant.findMany({
        where: { OR: refWhere(members) },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, tenantId: true, name: true },
      }),
      tx.productVariantLink.findMany({
        where: { groupId },
        orderBy: [{ variantLinkKey: 'asc' }, { tenantId: 'asc' }],
        select: { variantLinkKey: true, tenantId: true, variantId: true },
      }),
    ]);
    const byTenant = new Map<string, Array<{ id: string; name: string }>>();
    for (const m of members) byTenant.set(m.tenantId, []);
    for (const v of variants) {
      byTenant.get(v.tenantId)?.push({ id: v.id, name: v.name });
    }
    return { variants: byTenant, rows };
  }

  async applyPairing(
    tx: Tx,
    groupId: string,
    deletes: readonly VariantLinkRow[],
    inserts: readonly VariantLinkRow[],
  ): Promise<void> {
    if (deletes.length) {
      await tx.productVariantLink.deleteMany({
        where: {
          groupId,
          OR: deletes.map((d) => ({
            tenantId: d.tenantId,
            variantId: d.variantId,
          })),
        },
      });
    }
    if (inserts.length) {
      await tx.productVariantLink.createMany({
        data: inserts.map((l) => ({ ...l, groupId })),
      });
    }
  }

  /**
   * Takes the product out of its group: its member row goes and, by
   * cascade, its variant links; keys left with one row are dropped; a group
   * left with one member is dissolved. Returns whether it was dissolved.
   */
  async removeMember(
    tx: Tx,
    groupId: string,
    ref: LinkMemberRef,
  ): Promise<boolean> {
    await tx.productLinkMember.deleteMany({
      where: { groupId, tenantId: ref.tenantId, productId: ref.productId },
    });
    await dropSingleRowVariantKeys(tx, groupId);
    return dissolveIfSingleton(tx, groupId);
  }

  private async readMembership(
    client: Tx | PrismaService,
    ref: LinkMemberRef,
  ): Promise<Membership | null> {
    const row = await client.productLinkMember.findUnique({
      where: {
        tenantId_productId: {
          tenantId: ref.tenantId,
          productId: ref.productId,
        },
      },
      select: {
        groupId: true,
        group: {
          select: { members: { select: { tenantId: true, productId: true } } },
        },
      },
    });
    return row ? { groupId: row.groupId, members: row.group.members } : null;
  }

  private async stableMemberships(
    tx: Tx,
    refs: readonly LinkMemberRef[],
    lock: boolean,
  ): Promise<Array<LinkMemberRef & { groupId: string }>> {
    const locked = new Set<string>();
    for (let round = 0; ; round += 1) {
      const rows = await tx.productLinkMember.findMany({
        where: { OR: refWhere(refs) },
        select: { tenantId: true, productId: true, groupId: true },
      });
      if (!lock) return rows;
      const pending = rows.map((r) => r.groupId).filter((g) => !locked.has(g));
      if (!pending.length) return rows;
      if (round >= MAX_LOCK_ROUNDS) {
        throw new Error('Link groups kept changing while locking them');
      }
      await lockLinkGroups(tx, pending);
      for (const g of pending) locked.add(g);
    }
  }
}

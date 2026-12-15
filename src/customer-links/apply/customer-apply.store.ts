/**
 * linked-customers / T8 (doc 76 §6, §7) — data access of linked customer
 * apply that is not a customer use case:
 *
 *   - `snapshot`: the §6.1 picture of a customer in a branch (+ its
 *     addresses / ACTIVE pets when a key needs them); the root client for
 *     the source and preview, the target transaction for apply (`inTx`).
 *     Every query names its tenant; never money, `isTrusted` or sales (S8);
 *   - `lockMembershipInTx` + `lockCustomerInTx`: inside the TARGET
 *     transaction, in this order (the same order as link / unlink / copies:
 *     the customer's advisory lock, then the group row), then the customer
 *     row `FOR UPDATE` (the lock pet create / customer delete take; PATCH
 *     /customers/:id itself takes only the row lock of its UPDATE). Held to
 *     the end, so the token check, the re-read and every write of the branch
 *     see one state;
 *   - `setPaymentMethodInTx` / `createAddressInTx`: the two writes that
 *     cannot go through a service that joins the transaction (PATCH has no
 *     `preferredPaymentMethod`; CustomersService.addAddress writes with the
 *     ROOT client, outside any ambient transaction, and would also wait on
 *     the row lock held here). Same columns / normalization as the service;
 *   - `possibleDuplicateInTx`: POSSIBLE_DUPLICATE_THERE (duplicate-check
 *     rules, customer-match.ts);
 *   - the APPLY audit row: `recordEventInTx` for APPLIED (commits or rolls
 *     back with the writes), `recordEvent` for every other outcome (root
 *     client; the link tables are not tenant-scoped).
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { CreateAddressDto } from '../../customers/dto/address.dto';
import {
  readCustomerMovedTo,
  type CustomerMovedTo,
} from '../../customers/domain/customer-moved.error';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { MatchKeys } from '../duplicates/customer-match';
import { customerSnapshot } from '../linked-read/linked-customer-fields';
import { LINKED_CUSTOMER_SELECT } from '../linked-read/linked-customers.repository';
import { customerLinkLockKey } from '../unlink/customer-unlink.store';
import type {
  CustomerApplySnapshot,
  LinkedAddress,
  LinkedPet,
  SnapshotNeeds,
} from './customer-change.types';

/**
 * `fields` = the applied (non-excluded) keys, `excludedKeys` = the target's
 * excludeChanges, `warnings` of an APPLIED run, `code` of a SKIPPED
 * VALIDATION; source / target = the session customer and the target's member
 * customer (null when the branch has none in the group). Never values.
 */
export interface CustomerApplyEvent {
  groupId: string | null;
  actorId: string;
  sourceTenantId: string;
  targetTenantId: string;
  sourceCustomerId: string;
  targetCustomerId: string | null;
  fields: string[];
  excludedKeys: string[];
  warnings: string[];
  status: 'APPLIED' | 'UNCHANGED' | 'SKIPPED' | 'FAILED';
  reason: string | null;
  code: string | null;
}

export const APPLY_OP = 'APPLY';

const ADDRESS_SELECT = {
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
} as const;

const PET_SELECT = {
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
} as const;

const OLDEST_FIRST = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];

const ymd = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

/** Trimmed text, `null` when absent or blank (CustomersService.addAddress). */
const textOrNull = (value: string | null | undefined) => value?.trim() || null;

type Client = Pick<
  PrismaService,
  'customer' | 'customerAddress' | 'customerPet'
>;

@Injectable()
export class CustomerApplyStore {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantPrisma: TenantPrismaService,
  ) {}

  private txClient() {
    if (!this.tenantPrisma.isInTransaction()) {
      throw new Error('linked apply must run inside the target transaction');
    }
    return this.tenantPrisma.getClient();
  }

  async snapshot(
    tenantId: string,
    customerId: string,
    needs: SnapshotNeeds,
    inTx = false,
  ): Promise<CustomerApplySnapshot | null> {
    const client = (inTx ? this.txClient() : this.prisma) as unknown as Client;
    const row = await client.customer.findFirst({
      where: { id: customerId, tenantId },
      select: LINKED_CUSTOMER_SELECT,
    });
    if (!row) return null;
    const addresses: LinkedAddress[] = needs.addresses
      ? await client.customerAddress.findMany({
          where: { tenantId, customerId },
          orderBy: OLDEST_FIRST,
          select: ADDRESS_SELECT,
        })
      : [];
    const pets: LinkedPet[] = needs.pets
      ? (
          await client.customerPet.findMany({
            where: { tenantId, customerId, status: 'ACTIVE' },
            orderBy: OLDEST_FIRST,
            select: PET_SELECT,
          })
        ).map((p) => ({ ...p, birthDate: ymd(p.birthDate) }))
      : [];
    return { customer: customerSnapshot(tenantId, row), addresses, pets };
  }

  /**
   * The link locks of the target customer (its advisory lock — the key of
   * link / unlink / copies — then its group row `FOR SHARE`: applies of other
   * members do not wait for each other; link / unlink / merge take it `FOR
   * UPDATE`), then whether `customerId` is still the group's member there.
   * False: SKIPPED NOT_LINKED and nothing is written.
   */
  async lockMembershipInTx(
    groupId: string,
    tenantId: string,
    customerId: string,
  ): Promise<boolean> {
    const tx = this.txClient();
    const key = customerLinkLockKey(tenantId, customerId);
    await tx.$queryRaw(
      Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`,
    );
    const group = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT "id" FROM "customer_link_groups" WHERE "id" = ${groupId} FOR SHARE
    `);
    if (group.length !== 1) return false;
    const member = await tx.$queryRaw<{ customerId: string }[]>(Prisma.sql`
      SELECT "customerId" FROM "customer_link_members"
        WHERE "groupId" = ${groupId} AND "tenantId" = ${tenantId}
    `);
    return member.length === 1 && member[0].customerId === customerId;
  }

  /** The target customer row `FOR UPDATE`; false when it is gone. */
  async lockCustomerInTx(tenantId: string, customerId: string) {
    const rows = await this.txClient().$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT "id" FROM "customers"
        WHERE "tenantId" = ${tenantId} AND "id" = ${customerId} FOR UPDATE
    `);
    return rows.length === 1;
  }

  /**
   * move-user-customer / T8 (doc 80 §4.4) — where the customer went when a
   * move archived it, else null. `inTx`: on the target transaction, after
   * `lockCustomerInTx` (the move takes the same row FOR UPDATE, so the
   * answer is the committed one).
   */
  async movedTo(
    tenantId: string,
    customerId: string,
    inTx = false,
  ): Promise<CustomerMovedTo | null> {
    const client = inTx ? this.txClient() : this.prisma;
    return readCustomerMovedTo(client, customerId, tenantId);
  }

  /** `preferredPaymentMethod` (no PATCH field), as the copies write it. */
  async setPaymentMethodInTx(
    tenantId: string,
    customerId: string,
    value: string | null,
  ): Promise<void> {
    await this.txClient().customer.updateMany({
      where: { tenantId, id: customerId },
      data: { preferredPaymentMethod: value, updatedAt: new Date() },
    });
  }

  /** A new address, exactly as CustomersService.addAddress builds it. */
  async createAddressInTx(
    tenantId: string,
    customerId: string,
    dto: CreateAddressDto,
  ): Promise<void> {
    await this.txClient().customerAddress.create({
      data: {
        customerId,
        street: dto.street.trim(),
        exteriorNumber: textOrNull(dto.exteriorNumber),
        interiorNumber: textOrNull(dto.interiorNumber),
        zipCode: textOrNull(dto.zipCode),
        neighborhood: textOrNull(dto.neighborhood),
        municipality: textOrNull(dto.municipality),
        city: textOrNull(dto.city),
        state: dto.state ?? null,
        latitude: dto.latitude ?? null,
        longitude: dto.longitude ?? null,
        visualReferences: textOrNull(dto.visualReferences),
        carrierPhone: textOrNull(dto.carrierPhone),
        label: textOrNull(dto.label),
        tenantId,
      },
    });
  }

  /**
   * Whether another unarchived customer of `tenantId` (not `customerId`)
   * matches the keys exactly — the duplicate-check rules (phone on its
   * canonical stored forms, e-mail on lower(btrim())). Customers of one
   * branch are never linked to each other, so every one of them counts.
   */
  async possibleDuplicateInTx(
    tenantId: string,
    customerId: string,
    keys: MatchKeys,
  ): Promise<boolean> {
    const or: Prisma.Sql[] = keys.phonePairs.map(
      (p) =>
        Prisma.sql`(c."phoneCountryCode" = ${p.phoneCountryCode} AND c."phone" = ${p.phone})`,
    );
    if (keys.email) {
      or.push(Prisma.sql`lower(btrim(c."email")) = ${keys.email}`);
    }
    if (!or.length) return false;
    const rows = await this.txClient().$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT c."id" FROM "customers" c
       WHERE c."tenantId" = ${tenantId}
         AND c."id" <> ${customerId}
         AND c."archivedAt" IS NULL
         AND (${Prisma.join(or, ' OR ')})
       LIMIT 1
    `);
    return rows.length > 0;
  }

  async recordEventInTx(event: CustomerApplyEvent): Promise<void> {
    await this.txClient().customerLinkEvent.create({
      data: { ...event, op: APPLY_OP },
    });
  }

  async recordEvent(event: CustomerApplyEvent): Promise<void> {
    await this.prisma.customerLinkEvent.create({
      data: { ...event, op: APPLY_OP },
    });
  }
}

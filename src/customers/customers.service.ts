import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Customer, normalizePhoneDigits } from './domain/customer.entity';
import type { ICustomerRepository } from './domain/customer.repository';
import { CUSTOMER_REPOSITORY } from './domain/customer.repository';
import { CreateCustomerDto } from './dto/create-customer.dto';
import { UpdateCustomerDto } from './dto/update-customer.dto';
import { CreateAddressDto } from './dto/address.dto';
import { UpdateAddressDto } from './dto/address.dto';
import {
  EntityNotFoundError,
  InvalidArgumentError,
} from '../shared/domain/domain-error';
import { PrismaService } from '../shared/prisma/prisma.service';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import { Prisma } from '@prisma/client';
import { petNameKey } from '../customer-pets/domain/customer-pet-rules';
import {
  customerOwnSearchSql,
  normalizeCustomerSearch,
} from './customer-search.sql';
import { safeTimeZone } from './credit/customer-credit';
import { readCustomerCreditBlocks } from './credit/customer-credit.reader';
import { SharedCreditBlockReader } from '../customer-links/shared-money/shared-credit-block.reader';
import {
  assertCustomerNotMoved,
  customerMovedError,
} from './domain/customer-moved.error';
import { LinkedStoreCreditReader } from '../customer-links/shared-money/linked-store-credit.reader';
import {
  DEFAULT_BUSINESS_TIMEZONE,
  overdueCutoff,
} from './listing/customer-sales-metrics.sql';

/**
 * customer-credit / T1 (S2) — the four override keys. Absent = unchanged;
 * null = back to the branch default (`creditNote`: blank = null).
 */
export const CUSTOMER_CREDIT_KEYS = [
  'creditEnabled',
  'creditLimitCents',
  'creditDays',
  'creditNote',
] as const;

/** True when the body carries any credit key (null included). */
export function hasCreditOverride(dto: object): boolean {
  return CUSTOMER_CREDIT_KEYS.some(
    (key) => (dto as Record<string, unknown>)[key] !== undefined,
  );
}

function creditOverrideData(dto: CreateCustomerDto | UpdateCustomerDto) {
  return {
    ...(dto.creditEnabled !== undefined
      ? { creditEnabled: dto.creditEnabled }
      : {}),
    ...(dto.creditLimitCents !== undefined
      ? { creditLimitCents: dto.creditLimitCents }
      : {}),
    ...(dto.creditDays !== undefined ? { creditDays: dto.creditDays } : {}),
    ...(dto.creditNote !== undefined
      ? { creditNote: textOrNull(dto.creditNote) }
      : {}),
  };
}

/**
 * customer-credit / T1 (S3) — `withCredit` adds the `credit` block (debt
 * included), decided by the controller from the caller's ability.
 */
export interface CustomerReadOptions {
  withCredit?: boolean;
}

/**
 * Prisma passes `contains` to `LIKE` as is, so `%`, `_` and `\` in a search
 * term would act as wildcards; escape them to match literally.
 */
export const escapeLike = (term: string) => term.replace(/[\\%_]/g, '\\$&');

/** Trimmed text, `null` when absent, null or blank. */
const textOrNull = (value: string | null | undefined) => value?.trim() || null;

/**
 * linked-customers / T2 (S3, doc 76 §3.2) — the group's member count for
 * `linkedBranchCount` of the `GET /customers` items, loaded with the list
 * query (no per-row query). The relation goes through the composite
 * (tenantId, customerId) FK, so only this branch's own member rows are read.
 */
const LINK_COUNT_INCLUDE = {
  linkMember: {
    select: { group: { select: { _count: { select: { members: true } } } } },
  },
} as const satisfies Prisma.CustomerInclude;

/** audit-fixes D26 — the three delivery fields of a new address. */
const addressExtras = (dto: CreateAddressDto) => ({
  visualReferences: textOrNull(dto.visualReferences),
  carrierPhone: textOrNull(dto.carrierPhone),
  label: textOrNull(dto.label),
});

@Injectable()
export class CustomersService {
  constructor(
    @Inject(CUSTOMER_REPOSITORY)
    private readonly customerRepo: ICustomerRepository,
    private readonly prisma: PrismaService,
    private readonly tenantPrisma: TenantPrismaService,
    // customer-credit / T1 — business timezone of the overdue cut-off.
    // Optional so existing `new CustomersService(repo, prisma, tenantPrisma)`
    // callers keep compiling (default Mexico City).
    @Optional() private readonly config?: ConfigService,
    // linked-customers / T12 (doc 76 §9.6) — `credit.shared` of the detail
    // read. Provided by the global SharedMoneyModule; absent (direct unit
    // constructors, modules booted without it) = no `shared` key.
    @Optional()
    private readonly sharedCreditBlocks?: SharedCreditBlockReader,
    // linked-customers / T13b (doc 76 §9.7 «Lectura») — `linkedStoreCredit`
    // of every detail response. Global SharedMoneyModule; absent = no key.
    @Optional()
    private readonly linkedStoreCredit?: LinkedStoreCreditReader,
  ) {}

  // ==================== Customer CRUD ====================

  async create(dto: CreateCustomerDto, options: CustomerReadOptions = {}) {
    const tenantId = this.tenantPrisma.getTenantId();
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

    const customerId = customer.id;
    const p = customer.toPersistence();

    await this.prisma.$transaction(async (tx) => {
      await tx.customer.create({
        data: {
          ...p,
          ...creditOverrideData(dto),
          tenantId,
        } as Prisma.CustomerUncheckedCreateInput,
      });

      if (dto.addresses?.length) {
        await tx.customerAddress.createMany({
          data: dto.addresses.map((addr) => ({
            customerId,
            street: addr.street.trim(),
            exteriorNumber: addr.exteriorNumber?.trim() || null,
            interiorNumber: addr.interiorNumber?.trim() || null,
            zipCode: addr.zipCode?.trim() || null,
            neighborhood: addr.neighborhood?.trim() || null,
            municipality: addr.municipality?.trim() || null,
            city: addr.city?.trim() || null,
            state: addr.state ?? null,
            latitude: addr.latitude ?? null,
            longitude: addr.longitude ?? null,
            ...addressExtras(addr),
            tenantId,
          })),
        });
      }
    });

    return this.buildFullResponse(customerId, options);
  }

  /**
   * Customer list (POS pickers), newest first. Archived customers are never
   * listed (audit-fixes D14). With `search` (customer-pets / T1, contract §5)
   * a customer matches through its own fields (`customerOwnSearchSql`: every
   * word in name, e-mail, phone or business name, accent-insensitive, or the
   * phone as displayed — audit-fixes CLIENTES-05) or through the name of one
   * of its ACTIVE pets (`nameKey`, accent-insensitive). Every item carries
   * `matchedPetName`: the pet's name when the match came only through a pet,
   * `null` when the customer matched on its own fields or there is no search.
   */
  async findAll(search?: string) {
    const prisma = this.tenantPrisma.getClient();
    const include = {
      globalPriceList: { select: { id: true, name: true } },
      addresses: { orderBy: { createdAt: 'asc' } },
      ...LINK_COUNT_INCLUDE,
    } satisfies Prisma.CustomerInclude;
    const active = { archivedAt: null } satisfies Prisma.CustomerWhereInput;

    // `?search=a&search=b` arrives as an array: not a usable term.
    const term = normalizeCustomerSearch(search);
    if (!term) {
      const customers = await prisma.customer.findMany({
        where: active,
        orderBy: { createdAt: 'desc' },
        include,
      });
      return customers.map((c) => ({
        ...this.toListItem(c, null),
        movedTo: null,
      }));
    }

    // move-user-customer / T7 (doc 80 §4.4) — with a search, a customer
    // archived BY A MOVE is listed too (with `movedTo`), so the POS shows
    // «Se movió a Norte» instead of creating it again; one archived by hand
    // stays hidden.
    const ownIds = await this.ownMatchIds(term);
    const ownWhere: Prisma.CustomerWhereInput = { id: { in: [...ownIds] } };
    const petKey = petNameKey(term);
    const petMatch: Prisma.CustomerPetWhereInput = {
      status: 'ACTIVE',
      nameKey: { contains: escapeLike(petKey) },
    };
    const customers = await prisma.customer.findMany({
      where: {
        // Active, or archived by a move (never archived by hand).
        NOT: { archivedAt: { not: null }, movedToTenantId: null },
        ...(petKey
          ? { OR: [ownWhere, { pets: { some: petMatch } }] }
          : ownWhere),
      },
      orderBy: { createdAt: 'desc' },
      include: {
        ...include,
        pets: {
          where: petMatch,
          orderBy: [{ nameKey: 'asc' }, { createdAt: 'asc' }],
          take: 1,
          select: { name: true },
        },
      },
    });

    const movedNames = await this.tenantNames(
      customers.map((c) => c.movedToTenantId),
    );
    return customers.map((c) => {
      const { pets, ...rest } = c;
      const viaPetOnly = pets.length > 0 && !ownIds.has(c.id);
      return {
        ...this.toListItem(rest, viaPetOnly ? pets[0].name : null),
        movedTo:
          c.movedToTenantId && c.movedToCustomerId
            ? {
                tenantId: c.movedToTenantId,
                name: movedNames.get(c.movedToTenantId) ?? '',
                customerId: c.movedToCustomerId,
              }
            : null,
      };
    });
  }

  /** Names of the given sucursales (one query; nulls ignored). */
  private async tenantNames(
    ids: ReadonlyArray<string | null>,
  ): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter((id): id is string => !!id))];
    if (!unique.length) return new Map();
    const rows = await this.tenantPrisma.getClient().tenant.findMany({
      where: { id: { in: unique } },
      select: { id: true, name: true },
    });
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  /**
   * move-user-customer / T7 (doc 80 §4.4) — `movedTo` (this customer was
   * moved out: the latest CustomerMove from it) and `movedFrom` (it received
   * a moved customer: the latest CustomerMove to it), each
   * `{ tenantId, tenantName, customerId, movedAt, reason, movedBy }` or null.
   */
  private async moveLinks(customerId: string) {
    const tenantId = this.tenantPrisma.getTenantId();
    const prisma = this.tenantPrisma.getClient();
    const select = {
      fromTenantId: true,
      fromCustomerId: true,
      toTenantId: true,
      toCustomerId: true,
      movedAt: true,
      reason: true,
      movedBy: { select: { id: true, name: true } },
    } as const;
    const order = [{ movedAt: 'desc' as const }, { id: 'desc' as const }];
    const [out, into] = await Promise.all([
      prisma.customerMove.findFirst({
        where: { fromTenantId: tenantId, fromCustomerId: customerId },
        orderBy: order,
        select,
      }),
      prisma.customerMove.findFirst({
        where: { toTenantId: tenantId, toCustomerId: customerId },
        orderBy: order,
        select,
      }),
    ]);
    const names = await this.tenantNames([
      out?.toTenantId ?? null,
      into?.fromTenantId ?? null,
    ]);
    const view = (
      move: NonNullable<typeof out>,
      side: { tenantId: string; customerId: string },
    ) => ({
      tenantId: side.tenantId,
      tenantName: names.get(side.tenantId) ?? '',
      customerId: side.customerId,
      movedAt: move.movedAt.toISOString(),
      reason: move.reason,
      movedBy: { id: move.movedBy.id, name: move.movedBy.name },
    });
    return {
      movedTo: out
        ? view(out, { tenantId: out.toTenantId, customerId: out.toCustomerId })
        : null,
      movedFrom: into
        ? view(into, {
            tenantId: into.fromTenantId,
            customerId: into.fromCustomerId,
          })
        : null,
    };
  }

  async findOne(id: string, options: CustomerReadOptions = {}) {
    const detail = await this.buildFullResponse(id, {
      ...options,
      withPetCount: true,
    });
    // move-user-customer / T7 (doc 80 §4.4) — only the detail read.
    return { ...detail, ...(await this.moveLinks(id)) };
  }

  async update(
    id: string,
    dto: UpdateCustomerDto,
    options: CustomerReadOptions = {},
  ) {
    // move-user-customer / T10 (doc 80 §4.4) — one transaction: the customer
    // row is locked FOR NO KEY UPDATE first (it waits for a move holding it
    // FOR UPDATE), the aggregate is read under that lock, the CUSTOMER_MOVED
    // check reads the locked row (like DELETE), then the save.
    await this.tenantPrisma.runInTransaction(async () => {
      const tx = this.tenantPrisma.getClient();
      const tenantId = this.tenantPrisma.getTenantId();
      const locked = await tx.$queryRaw<
        Array<{
          movedToTenantId: string | null;
          movedToCustomerId: string | null;
        }>
      >`
        SELECT "movedToTenantId", "movedToCustomerId" FROM customers WHERE id = ${id} AND "tenantId" = ${tenantId} FOR NO KEY UPDATE
      `;
      const customer = await this.customerRepo.findById(id);
      if (!customer) throw new EntityNotFoundError('Customer', id);
      // move-user-customer / T8 (doc 80 §4.4) — a moved customer is
      // read-only here: one works with the target's customer.
      const moved = locked?.[0];
      if (moved?.movedToTenantId && moved.movedToCustomerId) {
        const target = await tx.tenant.findUnique({
          where: { id: moved.movedToTenantId },
          select: { name: true },
        });
        throw customerMovedError({
          tenantId: moved.movedToTenantId,
          name: target?.name ?? '',
          customerId: moved.movedToCustomerId,
        });
      }
      await this.applyUpdate(id, customer, dto);
    });

    return this.buildFullResponse(id, options);
  }

  /** The PATCH body onto the locked aggregate, then the save (same tx). */
  private async applyUpdate(
    id: string,
    customer: Customer,
    dto: UpdateCustomerDto,
  ): Promise<void> {
    if (dto.firstName !== undefined) {
      const trimmed = dto.firstName.trim();
      if (!trimmed)
        throw new InvalidArgumentError('Customer first name is required');
      customer.firstName = trimmed;
    }
    if (dto.lastName !== undefined)
      customer.lastName = dto.lastName?.trim() || null;
    if (dto.phoneCountryCode !== undefined)
      customer.phoneCountryCode = normalizePhoneDigits(dto.phoneCountryCode);
    if (dto.phone !== undefined)
      customer.phone = normalizePhoneDigits(dto.phone);
    if (dto.email !== undefined)
      customer.email = dto.email?.trim().toLowerCase() || null;
    if (dto.globalPriceListId !== undefined)
      customer.globalPriceListId = dto.globalPriceListId || null;
    if (dto.comments !== undefined)
      customer.comments = dto.comments?.trim() || null;
    // customers-listing T4 (contract §6.1): a JSON boolean, absent = unchanged.
    if (dto.isTrusted !== undefined) customer.isTrusted = dto.isTrusted;

    // Billing fields
    if (dto.businessName !== undefined)
      customer.businessName = dto.businessName?.trim() || null;
    if (dto.fiscalZipCode !== undefined)
      customer.fiscalZipCode = dto.fiscalZipCode?.trim() || null;
    if (dto.rfc !== undefined)
      customer.rfc = dto.rfc?.trim().toUpperCase() || null;
    if (dto.fiscalRegime !== undefined)
      customer.fiscalRegime = dto.fiscalRegime || null;
    if (dto.billingStreet !== undefined)
      customer.billingStreet = dto.billingStreet?.trim() || null;
    if (dto.billingExteriorNumber !== undefined)
      customer.billingExteriorNumber =
        dto.billingExteriorNumber?.trim() || null;
    if (dto.billingInteriorNumber !== undefined)
      customer.billingInteriorNumber =
        dto.billingInteriorNumber?.trim() || null;
    if (dto.billingZipCode !== undefined)
      customer.billingZipCode = dto.billingZipCode?.trim() || null;
    if (dto.billingNeighborhood !== undefined)
      customer.billingNeighborhood = dto.billingNeighborhood?.trim() || null;
    if (dto.billingMunicipality !== undefined)
      customer.billingMunicipality = dto.billingMunicipality?.trim() || null;
    if (dto.billingCity !== undefined)
      customer.billingCity = dto.billingCity?.trim() || null;
    if (dto.billingState !== undefined)
      customer.billingState = dto.billingState || null;

    customer.updatedAt = new Date();
    await this.customerRepo.save(customer);
    const credit = creditOverrideData(dto);
    if (Object.keys(credit).length > 0) {
      // customer-credit / T1 (S2) — the override columns live outside the
      // aggregate; written in the same transaction as the profile.
      await this.tenantPrisma.getClient().customer.update({
        where: { id },
        data: credit,
      });
    }
  }

  /**
   * 409 `CUSTOMER_HAS_OPEN_DEBT` while the customer owes money (audit-fixes
   * D14, checked inside the repository's delete transaction), then 409
   * `CUSTOMER_HAS_STORE_CREDIT` {balanceCents} while it has store credit
   * (bot-sale-cancel / S11, owner 2026-12-10).
   * move-user-customer / T8 (doc 80 §4.4) — before those, a customer
   * archived by a move answers 409 CUSTOMER_MOVED (checked on the locked
   * row in the repository's delete transaction, so it serializes with a
   * move).
   */
  async remove(id: string): Promise<void> {
    const customer = await this.customerRepo.findById(id);
    if (!customer) throw new EntityNotFoundError('Customer', id);
    await this.customerRepo.delete(id);
  }

  /**
   * audit-fixes D14 — hide the customer from `GET /customers`, the default
   * listing and the POS pickers. Sales, debt, pets and addresses are not
   * touched. Archiving an archived customer keeps the first stamp.
   */
  async archive(id: string, userId: string) {
    const customer = await this.customerRepo.findById(id);
    if (!customer) throw new EntityNotFoundError('Customer', id);
    await this.tenantPrisma.getClient().customer.updateMany({
      where: { id, archivedAt: null },
      data: { archivedAt: new Date(), archivedBy: userId },
    });
    return this.buildFullResponse(id, { withPetCount: true });
  }

  /**
   * audit-fixes D14 — back to the lists; restoring an active one is a no-op.
   * move-user-customer / T7 (doc 80 §4.4) — a customer archived by a move
   * answers 409 CUSTOMER_MOVED (one works with the target's customer).
   */
  async restore(id: string) {
    const customer = await this.customerRepo.findById(id);
    if (!customer) throw new EntityNotFoundError('Customer', id);
    await assertCustomerNotMoved(
      this.tenantPrisma.getClient(),
      id,
      this.tenantPrisma.getTenantId(),
    );
    await this.tenantPrisma.getClient().customer.updateMany({
      where: { id, archivedAt: { not: null } },
      data: { archivedAt: null, archivedBy: null },
    });
    return this.buildFullResponse(id, { withPetCount: true });
  }

  // ==================== Addresses ====================

  async addAddress(customerId: string, dto: CreateAddressDto) {
    const tenantId = this.tenantPrisma.getTenantId();
    const customer = await this.customerRepo.findById(customerId);
    if (!customer) throw new EntityNotFoundError('Customer', customerId);

    return this.prisma.customerAddress.create({
      data: {
        customerId,
        street: dto.street.trim(),
        exteriorNumber: dto.exteriorNumber?.trim() || null,
        interiorNumber: dto.interiorNumber?.trim() || null,
        zipCode: dto.zipCode?.trim() || null,
        neighborhood: dto.neighborhood?.trim() || null,
        municipality: dto.municipality?.trim() || null,
        city: dto.city?.trim() || null,
        state: dto.state ?? null,
        latitude: dto.latitude ?? null,
        longitude: dto.longitude ?? null,
        ...addressExtras(dto),
        tenantId,
      },
    });
  }

  async getAddresses(customerId: string) {
    const prisma = this.tenantPrisma.getClient();
    const customer = await this.customerRepo.findById(customerId);
    if (!customer) throw new EntityNotFoundError('Customer', customerId);

    return prisma.customerAddress.findMany({
      where: { customerId },
      orderBy: { createdAt: 'asc' },
    });
  }

  async updateAddress(
    customerId: string,
    addressId: string,
    dto: UpdateAddressDto,
  ) {
    const prisma = this.tenantPrisma.getClient();
    const address = await prisma.customerAddress.findFirst({
      where: { id: addressId, customerId },
    });
    if (!address) throw new EntityNotFoundError('CustomerAddress', addressId);

    return this.prisma.customerAddress.update({
      where: { id: addressId },
      data: {
        ...(dto.street !== undefined ? { street: dto.street.trim() } : {}),
        ...(dto.exteriorNumber !== undefined
          ? { exteriorNumber: dto.exteriorNumber?.trim() || null }
          : {}),
        ...(dto.interiorNumber !== undefined
          ? { interiorNumber: dto.interiorNumber?.trim() || null }
          : {}),
        ...(dto.zipCode !== undefined
          ? { zipCode: dto.zipCode?.trim() || null }
          : {}),
        ...(dto.neighborhood !== undefined
          ? { neighborhood: dto.neighborhood?.trim() || null }
          : {}),
        ...(dto.municipality !== undefined
          ? { municipality: dto.municipality?.trim() || null }
          : {}),
        ...(dto.city !== undefined ? { city: dto.city?.trim() || null } : {}),
        ...(dto.state !== undefined ? { state: dto.state || null } : {}),
        ...(dto.latitude !== undefined
          ? { latitude: dto.latitude, longitude: dto.longitude }
          : {}),
        // audit-fixes D26: absent = unchanged, null or blank = cleared.
        ...(dto.visualReferences !== undefined
          ? { visualReferences: textOrNull(dto.visualReferences) }
          : {}),
        ...(dto.carrierPhone !== undefined
          ? { carrierPhone: textOrNull(dto.carrierPhone) }
          : {}),
        ...(dto.label !== undefined ? { label: textOrNull(dto.label) } : {}),
      },
    });
  }

  async removeAddress(customerId: string, addressId: string): Promise<void> {
    const prisma = this.tenantPrisma.getClient();
    const address = await prisma.customerAddress.findFirst({
      where: { id: addressId, customerId },
    });
    if (!address) throw new EntityNotFoundError('CustomerAddress', addressId);
    await this.prisma.customerAddress.delete({ where: { id: addressId } });
  }

  // ==================== Helpers ====================

  /**
   * Ids of the tenant's active (or moved, doc 80 §4.4) customers matching
   * `term` through their own fields — the same SQL as `GET /customers/listing` (raw SQL is not
   * tenant-scoped by the Prisma extension: the tenant is explicit).
   */
  private async ownMatchIds(term: string): Promise<Set<string>> {
    const tenantId = this.tenantPrisma.getTenantId();
    const rows = await this.tenantPrisma.getClient().$queryRaw<
      Array<{ id: string }>
    >(Prisma.sql`
      SELECT c."id" FROM "customers" c
      WHERE c."tenantId" = ${tenantId}
        AND (c."archivedAt" IS NULL OR c."movedToTenantId" IS NOT NULL)
        AND ${customerOwnSearchSql(term, 'c')}`);
    return new Set(rows.map((row) => row.id));
  }

  private toListItem(
    c: Prisma.CustomerGetPayload<{
      include: {
        globalPriceList: { select: { id: true; name: true } };
        addresses: true;
      } & typeof LINK_COUNT_INCLUDE;
    }>,
    matchedPetName: string | null,
  ) {
    // linked-customers / T2 — OTHER branches of the group; a group left
    // with one member reads as unlinked.
    const groupMembers = c.linkMember?.group._count.members ?? 0;
    return {
      ...Customer.fromPersistence({
        id: c.id,
        firstName: c.firstName,
        lastName: c.lastName,
        phoneCountryCode: c.phoneCountryCode,
        phone: c.phone,
        email: c.email,
        globalPriceListId: c.globalPriceListId,
        comments: c.comments,
        preferredPaymentMethod: c.preferredPaymentMethod,
        businessName: c.businessName,
        fiscalZipCode: c.fiscalZipCode,
        rfc: c.rfc,
        fiscalRegime: c.fiscalRegime,
        billingStreet: c.billingStreet,
        billingExteriorNumber: c.billingExteriorNumber,
        billingInteriorNumber: c.billingInteriorNumber,
        billingZipCode: c.billingZipCode,
        billingNeighborhood: c.billingNeighborhood,
        billingMunicipality: c.billingMunicipality,
        billingCity: c.billingCity,
        billingState: c.billingState,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        // customers-listing T4: the GET /customers item keeps its shape, so
        // `isTrusted` is read but not returned here (contract §6).
      }).toListResponse(),
      globalPriceList: c.globalPriceList ?? null,
      addresses: c.addresses,
      matchedPetName,
      linkedBranchCount: groupMembers > 1 ? groupMembers - 1 : 0,
    };
  }

  private async buildFullResponse(
    customerId: string,
    options: { withPetCount?: boolean; withCredit?: boolean } = {},
  ) {
    const prisma = this.tenantPrisma.getClient();
    const data = await prisma.customer.findUnique({
      where: { id: customerId },
      include: {
        globalPriceList: { select: { id: true, name: true } },
        addresses: { orderBy: { createdAt: 'asc' } },
        ...(options.withPetCount
          ? { _count: { select: { pets: { where: { status: 'ACTIVE' } } } } }
          : {}),
      },
    });

    if (!data) throw new EntityNotFoundError('Customer', customerId);

    // linked-customers / T13b (§9.7) — balances of the linked customers in
    // the other sucursales (sucursal name + amount only), only with
    // `sharedStoreCredit` on and a real group; the list rows never read it.
    const linkedStoreCredit = await this.linkedStoreCredit?.read(
      this.tenantPrisma.getTenantId(),
      customerId,
      prisma,
    );

    const customer = Customer.fromPersistence({
      id: data.id,
      firstName: data.firstName,
      lastName: data.lastName,
      phoneCountryCode: data.phoneCountryCode,
      phone: data.phone,
      email: data.email,
      globalPriceListId: data.globalPriceListId,
      comments: data.comments,
      preferredPaymentMethod: data.preferredPaymentMethod,
      isTrusted: data.isTrusted,
      businessName: data.businessName,
      fiscalZipCode: data.fiscalZipCode,
      rfc: data.rfc,
      fiscalRegime: data.fiscalRegime,
      billingStreet: data.billingStreet,
      billingExteriorNumber: data.billingExteriorNumber,
      billingInteriorNumber: data.billingInteriorNumber,
      billingZipCode: data.billingZipCode,
      billingNeighborhood: data.billingNeighborhood,
      billingMunicipality: data.billingMunicipality,
      billingCity: data.billingCity,
      billingState: data.billingState,
      createdAt: data.createdAt,
      updatedAt: data.updatedAt,
    });

    return {
      ...customer.toResponse(),
      globalPriceList: data.globalPriceList ?? null,
      addresses: data.addresses,
      // audit-fixes D14: null while active.
      archivedAt: data.archivedAt ? data.archivedAt.toISOString() : null,
      archivedBy: data.archivedBy ?? null,
      // bot-sale-cancel / T4 (S11, doc 74 §7) — «saldo a favor», with the
      // permission to read the customer (no extra grant).
      storeCreditBalanceCents: data.storeCreditBalanceCents,
      ...(linkedStoreCredit ? { linkedStoreCredit } : {}),
      // customer-pets / T1: only the detail read (`GET /customers/:id`) adds it.
      ...(options.withPetCount
        ? { activePetsCount: data._count?.pets ?? 0 }
        : {}),
      // customer-credit / T1 (S3): absent (not null) without the read grant.
      // fix/charge-approval-target — the customer's own (override) values ride
      // with the block, same visibility (null = follows the branch), so the
      // edit form can tell «del cliente» from «de la sucursal».
      ...(options.withCredit
        ? {
            creditEnabled: data.creditEnabled,
            creditLimitCents: data.creditLimitCents,
            creditDays: data.creditDays,
            creditNote: data.creditNote,
            credit: await this.creditBlock(customerId),
          }
        : {}),
    };
  }

  /** customer-credit / T1 (S3) — effective credit + debt of one customer. */
  private async creditBlock(customerId: string) {
    const tenantId = this.tenantPrisma.getTenantId();
    const timeZone = safeTimeZone(
      this.config?.get<string>('PROMOTIONS_BUSINESS_TIMEZONE'),
      DEFAULT_BUSINESS_TIMEZONE,
    );
    const overdueBefore = overdueCutoff(new Date(), timeZone);
    const blocks = await readCustomerCreditBlocks(
      this.tenantPrisma.getClient(),
      {
        tenantId,
        customerIds: [customerId],
        overdueBefore,
      },
    );
    const block = blocks.get(customerId);
    if (!block) throw new EntityNotFoundError('Customer', customerId);
    // linked-customers / T12 (§9.6) — the group debt, only with shared credit
    // on and a real group; the block's own numbers stay this sucursal's.
    const shared = await this.sharedCreditBlocks?.read({
      tenantId,
      customerId,
      overdueBefore,
      block,
    });
    return shared ? { ...block, shared } : block;
  }
}

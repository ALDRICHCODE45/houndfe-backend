/**
 * linked-customers / T6 (S7, S8, doc 76 §5.3) — the cross-branch reads of
 * `GET /customers/:id/linked/:tenantId/prefill`. Read-only, ROOT client on
 * purpose (the link tables are not tenant-scoped and the reads are about
 * ANOTHER branch): every query names its tenant explicitly. The caller
 * (`CustomerPrefill`) decides which branch may be read; this class never
 * checks permissions.
 *
 * Never selects money (credit override, store credit), `isTrusted`, the
 * archive state of pets / addresses, or sales (S8).
 */
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../shared/prisma/prisma.service';
import {
  customerSnapshot,
  type LinkedCustomerSnapshot,
} from '../linked-read/linked-customer-fields';
import { LINKED_CUSTOMER_SELECT } from '../linked-read/linked-customers.repository';

export interface PrefillMembership {
  groupId: string;
  members: Array<{ tenantId: string; customerId: string }>;
}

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

export interface PrefillAddress {
  id: string;
  street: string;
  exteriorNumber: string | null;
  interiorNumber: string | null;
  zipCode: string | null;
  neighborhood: string | null;
  municipality: string | null;
  city: string | null;
  state: string | null;
  visualReferences: string | null;
  carrierPhone: string | null;
  label: string | null;
  latitude: number | null;
  longitude: number | null;
}

/** The same pet fields a copy brings (customer-link-copy.store.ts). */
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

export interface PrefillPet {
  id: string;
  name: string;
  species: string;
  speciesOther: string | null;
  breed: string | null;
  size: string | null;
  /** `YYYY-MM-DD`, or null. */
  birthDate: string | null;
  birthDatePrecision: string | null;
  allergies: string | null;
  notes: string | null;
}

const ymd = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

const OLDEST_FIRST = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];

@Injectable()
export class CustomerPrefillRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The customer exists in `tenantId` (archived included). */
  async customerExists(tenantId: string, customerId: string): Promise<boolean> {
    const row = await this.prisma.customer.findFirst({
      where: { id: customerId, tenantId },
      select: { id: true },
    });
    return row !== null;
  }

  /** The customer's link group and its members, or null when unlinked. */
  async membership(
    tenantId: string,
    customerId: string,
  ): Promise<PrefillMembership | null> {
    const row = await this.prisma.customerLinkMember.findUnique({
      where: { tenantId_customerId: { tenantId, customerId } },
      select: {
        groupId: true,
        group: {
          select: { members: { select: { tenantId: true, customerId: true } } },
        },
      },
    });
    return row ? { groupId: row.groupId, members: row.group.members } : null;
  }

  /** The §6.1 picture of the customer in `tenantId`, or null. */
  async snapshot(
    tenantId: string,
    customerId: string,
  ): Promise<LinkedCustomerSnapshot | null> {
    const row = await this.prisma.customer.findFirst({
      where: { id: customerId, tenantId },
      select: LINKED_CUSTOMER_SELECT,
    });
    return row ? customerSnapshot(tenantId, row) : null;
  }

  /** The customer's shipping addresses in `tenantId`, oldest first. */
  addresses(tenantId: string, customerId: string): Promise<PrefillAddress[]> {
    return this.prisma.customerAddress.findMany({
      where: { tenantId, customerId },
      orderBy: OLDEST_FIRST,
      select: ADDRESS_SELECT,
    });
  }

  /** The customer's ACTIVE pets in `tenantId`, oldest first. */
  async pets(tenantId: string, customerId: string): Promise<PrefillPet[]> {
    const rows = await this.prisma.customerPet.findMany({
      where: { tenantId, customerId, status: 'ACTIVE' },
      orderBy: OLDEST_FIRST,
      select: PET_SELECT,
    });
    return rows.map((p) => ({ ...p, birthDate: ymd(p.birthDate) }));
  }
}

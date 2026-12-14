/**
 * linked-customers / T12 (S6, doc 76 §9.4) — data access of the one
 * business settings row and its audit. Not tenant-scoped (no tenantId):
 * root client, explicit ids.
 *
 * The update runs in one transaction: ensure the row, lock it FOR UPDATE
 * (two PUTs serialize; the second sees the first one's result), write the
 * flags and ONE audit row (who, when, before, after). A PUT that changes
 * nothing writes nothing.
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../shared/prisma/prisma.service';
import {
  BUSINESS_SETTINGS_ID,
  flagsOf,
  LINKED_CUSTOMERS_SETTINGS_KEY,
  type LinkedCustomerMoneyFlags,
  type LinkedCustomerMoneyPatch,
} from './linked-customer-money-settings';

export interface StoredLinkedCustomerMoneySettings extends LinkedCustomerMoneyFlags {
  updatedAt: Date;
  updatedBy: { userId: string; name: string } | null;
}

export interface ActiveBranch {
  tenantId: string;
  name: string;
}

const VIEW_SELECT = {
  sharedStoreCredit: true,
  sharedCredit: true,
  updatedAt: true,
  updatedBy: { select: { id: true, name: true } },
} as const;

type ViewRow = LinkedCustomerMoneyFlags & {
  updatedAt: Date;
  updatedBy: { id: string; name: string } | null;
};

const toStored = (row: ViewRow): StoredLinkedCustomerMoneySettings => ({
  ...flagsOf(row),
  updatedAt: row.updatedAt,
  updatedBy: row.updatedBy
    ? { userId: row.updatedBy.id, name: row.updatedBy.name }
    : null,
});

@Injectable()
export class BusinessSettingsStore {
  constructor(private readonly prisma: PrismaService) {}

  /** The row, or null when it does not exist (= both off). */
  async read(): Promise<StoredLinkedCustomerMoneySettings | null> {
    const row = await this.prisma.businessSettings.findUnique({
      where: { id: BUSINESS_SETTINGS_ID },
      select: VIEW_SELECT,
    });
    return row ? toStored(row) : null;
  }

  /** Every ACTIVE sucursal of the business, sorted by name then id. */
  async activeBranches(): Promise<ActiveBranch[]> {
    const rows = await this.prisma.tenant.findMany({
      where: { isActive: true },
      select: { id: true, name: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    return rows.map((t) => ({ tenantId: t.id, name: t.name }));
  }

  async update(input: {
    actorId: string;
    patch: LinkedCustomerMoneyPatch;
  }): Promise<StoredLinkedCustomerMoneySettings> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO "business_settings" ("id") VALUES ('default')
        ON CONFLICT ("id") DO NOTHING`;
      const [locked] = await tx.$queryRaw<LinkedCustomerMoneyFlags[]>`
        SELECT "sharedStoreCredit", "sharedCredit"
        FROM "business_settings" WHERE "id" = 'default' FOR UPDATE`;
      const before = flagsOf(locked);
      const after: LinkedCustomerMoneyFlags = {
        sharedStoreCredit:
          input.patch.sharedStoreCredit ?? before.sharedStoreCredit,
        sharedCredit: input.patch.sharedCredit ?? before.sharedCredit,
      };
      if (
        after.sharedStoreCredit === before.sharedStoreCredit &&
        after.sharedCredit === before.sharedCredit
      ) {
        const current = await tx.businessSettings.findUnique({
          where: { id: BUSINESS_SETTINGS_ID },
          select: VIEW_SELECT,
        });
        return toStored(current as ViewRow);
      }
      const updated = await tx.businessSettings.update({
        where: { id: BUSINESS_SETTINGS_ID },
        data: {
          ...after,
          updatedAt: new Date(),
          updatedById: input.actorId,
        },
        select: VIEW_SELECT,
      });
      await tx.businessSettingsEvent.create({
        data: {
          key: LINKED_CUSTOMERS_SETTINGS_KEY,
          actorId: input.actorId,
          before: before as unknown as Prisma.InputJsonObject,
          after: after as unknown as Prisma.InputJsonObject,
        },
      });
      return toStored(updated);
    });
  }
}

/**
 * linked-customers / T12 (S6, doc 76 §9.4, §9.6) — the switches as the money
 * paths read them (POS credit check, bot notice, credit block).
 *
 * Read through the caller's client when given (the charge transaction), so
 * no second connection is taken while the transaction holds one. Cached per
 * request (CLS): a charge decides with ONE value from its first lock to its
 * decision, even if a PUT commits meanwhile. Outside a request (jobs, direct
 * calls) every call reads. A missing row = both off.
 */
import { Injectable, Optional } from '@nestjs/common';
import { Prisma, type PrismaClient } from '@prisma/client';
import { ClsService } from 'nestjs-cls';
import { PrismaService } from '../shared/prisma/prisma.service';
import {
  DEFAULT_LINKED_CUSTOMER_MONEY,
  flagsOf,
  type LinkedCustomerMoneyFlags,
} from './linked-customer-money-settings';

const CACHE_KEY = Symbol('linked-customer-money-settings');

/** Any client able to run raw SQL (root, tenant-extended or transaction). */
export type RawSqlClient = Pick<PrismaClient, '$queryRaw'>;

@Injectable()
export class SharedMoneySettings {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly cls?: ClsService,
  ) {}

  async read(client?: RawSqlClient): Promise<LinkedCustomerMoneyFlags> {
    const cacheable = this.cls?.isActive() ?? false;
    if (cacheable) {
      const cached = this.cls!.get<LinkedCustomerMoneyFlags | undefined>(
        CACHE_KEY as unknown as string,
      );
      if (cached) return cached;
    }
    const rows = await (client ?? this.prisma).$queryRaw<
      LinkedCustomerMoneyFlags[]
    >(Prisma.sql`
      SELECT "sharedStoreCredit", "sharedCredit"
      FROM "business_settings" WHERE "id" = 'default'`);
    const flags = rows[0]
      ? flagsOf(rows[0])
      : { ...DEFAULT_LINKED_CUSTOMER_MONEY };
    if (cacheable) this.cls!.set(CACHE_KEY as unknown as string, flags);
    return flags;
  }
}

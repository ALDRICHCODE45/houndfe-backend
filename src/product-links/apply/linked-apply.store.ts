/**
 * linked-products / T5 (doc 75 §5.3, §8) — data access of apply that is not
 * a product edit:
 *
 *   - `lockTargetInTx`: inside the TARGET transaction, the same gates
 *     PATCH /products/:id takes first and in the same order (catalog
 *     lifecycle shared lock, the tenant row FOR SHARE, the product row FOR
 *     UPDATE), so the token check, the re-read and every write of that branch
 *     see one stable product and nothing deadlocks against the normal edit
 *     paths (their own locks are re-entrant in the same transaction);
 *   - the ProductLinkEvent rows (op APPLY): `recordEventInTx` for APPLIED,
 *     inside the target transaction (commits or rolls back with the writes);
 *     `recordEvent` for every other outcome (root client; the link tables
 *     are not tenant-scoped and every row names its tenants).
 */
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { lockCatalogLifecycle } from '../../catalog-editorial/infrastructure/prisma-catalog-lifecycle-gate';
import { EntityNotFoundError } from '../../shared/domain/domain-error';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';

export interface ApplyEvent {
  groupId: string | null;
  actorId: string;
  sourceTenantId: string;
  targetTenantId: string;
  fields: string[];
  status: 'APPLIED' | 'UNCHANGED' | 'SKIPPED' | 'FAILED';
  reason: string | null;
}

export const APPLY_OP = 'APPLY';

@Injectable()
export class LinkedApplyStore {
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

  async lockTargetInTx(tenantId: string, productId: string): Promise<void> {
    const tx = this.txClient();
    await lockCatalogLifecycle(tx, 'shared');
    const tenants = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT "id" FROM "tenants" WHERE "id" = ${tenantId} FOR SHARE
    `);
    if (tenants.length !== 1)
      throw new EntityNotFoundError('Product', productId);
    const products = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT "id" FROM "products" WHERE "tenantId" = ${tenantId}
        AND "id" = ${productId} FOR UPDATE
    `);
    if (products.length !== 1)
      throw new EntityNotFoundError('Product', productId);
  }

  async recordEventInTx(event: ApplyEvent): Promise<void> {
    await this.txClient().productLinkEvent.create({
      data: { ...event, op: APPLY_OP },
    });
  }

  async recordEvent(event: ApplyEvent): Promise<void> {
    await this.prisma.productLinkEvent.create({
      data: { ...event, op: APPLY_OP },
    });
  }
}

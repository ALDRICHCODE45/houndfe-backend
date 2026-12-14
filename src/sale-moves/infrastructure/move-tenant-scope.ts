/**
 * move-sale / T2 (doc 79 §1, §4) — ONE database transaction for a move that
 * writes in two sucursales.
 *
 * The services a move reuses (stock journal, cash ledger, product /
 * customer copy, folio) are bound to the CLS tenant: `TenantPrismaService`
 * reads `tenantId` from CLS on every query and joins the transaction client
 * stored in CLS (`prismaTxClient`). `TenantRunnerService.runAsUser` opens a
 * FRESH scope on purpose (no outer transaction), so it cannot be used here.
 *
 * Design (chosen over explicit-tenant raw SQL writers, which would duplicate
 * the journal / ledger rules):
 *
 *   transaction(work)  opens the move's single interactive transaction on the
 *                      tenant-scoped client (exactly what
 *                      `TenantPrismaService.runInTransaction` does, plus a
 *                      longer budget: the move takes several locks and may
 *                      wait for a concurrent move / cancel of the same sale)
 *                      and publishes it in CLS under the key
 *                      `TenantPrismaService` reads. A guard checks that
 *                      `TenantPrismaService.isInTransaction()` sees it, so a
 *                      renamed key fails loudly instead of auto-committing.
 *   run(tenant, user, fn)
 *                      runs `fn` in a NESTED CLS context (`ifNested:
 *                      'inherit'`: a copy of the current one) with `tenantId`
 *                      / `userId` replaced. The copy keeps the SAME
 *                      transaction client, so every tenant-bound service
 *                      called inside writes into the move's transaction,
 *                      scoped to that tenant. The outer context is never
 *                      modified: when `fn` settles, the caller is back in its
 *                      own tenant (nothing to restore, nothing to leak).
 *   runUnscoped(fn)    the same with `tenantId: null` + `isSuperAdmin: true`
 *                      (the tenant extension then adds no filter) — ONLY for
 *                      code whose every query names its tenant explicitly:
 *                      the product link store (doc 75 link rules, both
 *                      tenants) and the in-transaction re-checks of
 *                      `SaleMoveReader` (sale, blockers, links, tills,
 *                      methods, folio; verify L1), which refuses to run
 *                      scoped inside a transaction.
 *
 * All three refuse to run outside a transaction they can see.
 */
import { Injectable } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { createTenantScopedPrisma } from '../../shared/prisma/tenant-prisma.factory';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';

/** The CLS key `TenantPrismaService` joins (tenant-prisma.service.ts). */
export const TX_CLIENT_KEY = 'prismaTxClient';

/** Budget of the move transaction (the product-link store uses the same). */
export const MOVE_TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const;

@Injectable()
export class MoveTenantScope {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cls: ClsService<TenantClsStore>,
    private readonly tenantPrisma: TenantPrismaService,
  ) {}

  async transaction<T>(work: () => Promise<T>): Promise<T> {
    if (this.tenantPrisma.isInTransaction()) {
      throw new Error('A sale move opens its own transaction');
    }
    const root = createTenantScopedPrisma(this.prisma, this.cls);
    return root.$transaction(
      (tx) =>
        // A nested context: the caller's context never holds the client.
        this.cls.run({ ifNested: 'inherit' }, async () => {
          this.cls.set(TX_CLIENT_KEY, tx);
          if (!this.tenantPrisma.isInTransaction()) {
            throw new Error(
              'TenantPrismaService does not see the move transaction',
            );
          }
          return work();
        }),
      MOVE_TX_OPTIONS,
    );
  }

  run<T>(tenantId: string, userId: string, fn: () => Promise<T>): Promise<T> {
    if (!tenantId?.trim() || !userId?.trim()) {
      throw new Error('MoveTenantScope.run needs a tenant and a user');
    }
    return this.nested(() => {
      this.cls.set('tenantId', tenantId);
      this.cls.set('userId', userId);
      this.cls.set('isSuperAdmin', false);
      this.cls.set('tenantSlug', null);
    }, fn);
  }

  runUnscoped<T>(fn: () => Promise<T>): Promise<T> {
    return this.nested(() => {
      this.cls.set('tenantId', null);
      this.cls.set('isSuperAdmin', true);
    }, fn);
  }

  private nested<T>(seed: () => void, fn: () => Promise<T>): Promise<T> {
    if (!this.tenantPrisma.isInTransaction()) {
      throw new Error('MoveTenantScope runs only inside the move transaction');
    }
    return this.cls.run({ ifNested: 'inherit' }, () => {
      seed();
      return fn();
    });
  }
}

/**
 * move-sale / T2 — MoveTenantScope: one transaction, two tenants. The
 * tenant-bound services see the move's transaction client in every scope;
 * the scope's tenant never leaks to the caller; nothing runs outside the
 * transaction. (The database proof — a failure after target writes rolls
 * the origin writes back — is in sale-moves-commit.integration.spec.ts.)
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { ClsService } from 'nestjs-cls';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { MOVE_TX_OPTIONS, MoveTenantScope } from './move-tenant-scope';

function setup() {
  const cls = new ClsService<TenantClsStore>(new AsyncLocalStorage());
  const tx = { marker: 'move-tx', $extends: () => tx };
  const options: unknown[] = [];
  const prisma = {
    $extends: () => ({
      $transaction: async (
        cb: (client: unknown) => Promise<unknown>,
        opts: unknown,
      ) => {
        options.push(opts);
        return cb(tx);
      },
    }),
  } as unknown as PrismaService;
  const tenantPrisma = new TenantPrismaService(prisma, cls);
  const scope = new MoveTenantScope(prisma, cls, tenantPrisma);
  return { cls, scope, tenantPrisma, options };
}

describe('MoveTenantScope', () => {
  it('runs target work in the SAME transaction, scoped to the target, and restores the origin', async () => {
    const { cls, scope, tenantPrisma, options } = setup();
    const seen: Array<[string | null, boolean]> = [];
    await cls.run(async () => {
      cls.set('tenantId', 'centro');
      cls.set('userId', 'ana');
      await scope.transaction(async () => {
        seen.push([cls.get('tenantId'), tenantPrisma.isInTransaction()]);
        await scope.run('norte', 'ana', () => {
          seen.push([cls.get('tenantId'), tenantPrisma.isInTransaction()]);
          expect(tenantPrisma.getTenantId()).toBe('norte');
          return Promise.resolve();
        });
        seen.push([cls.get('tenantId'), tenantPrisma.isInTransaction()]);
        await scope.runUnscoped(() => {
          expect(cls.get('tenantId')).toBeNull();
          expect(cls.get('isSuperAdmin')).toBe(true);
          expect(tenantPrisma.isInTransaction()).toBe(true);
          return Promise.resolve();
        });
        expect(cls.get('isSuperAdmin')).not.toBe(true);
      });
      // The caller's context never held the transaction client.
      expect(tenantPrisma.isInTransaction()).toBe(false);
      expect(cls.get('tenantId')).toBe('centro');
    });
    expect(seen).toEqual([
      ['centro', true],
      ['norte', true],
      ['centro', true],
    ]);
    expect(options).toEqual([MOVE_TX_OPTIONS]);
  });

  it('the scope is restored even when the work fails', async () => {
    const { cls, scope } = setup();
    await cls.run(async () => {
      cls.set('tenantId', 'centro');
      await scope.transaction(async () => {
        await expect(
          scope.run('norte', 'ana', () => Promise.reject(new Error('boom'))),
        ).rejects.toThrow('boom');
        expect(cls.get('tenantId')).toBe('centro');
      });
    });
  });

  it('refuses to scope anything outside the move transaction, and a nested move transaction', async () => {
    const { cls, scope } = setup();
    await cls.run(async () => {
      cls.set('tenantId', 'centro');
      expect(() => scope.run('norte', 'ana', () => Promise.resolve(1))).toThrow(
        /inside the move transaction/,
      );
      expect(() => scope.runUnscoped(() => Promise.resolve(1))).toThrow(
        /inside the move transaction/,
      );
      await scope.transaction(async () => {
        await expect(
          scope.transaction(() => Promise.resolve(1)),
        ).rejects.toThrow(/opens its own transaction/);
      });
    });
  });
});

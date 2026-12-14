/**
 * move-sale verify L1 — the reader's client: the root client for the
 * eligibility / preview endpoints (no transaction), the MOVE's transaction
 * client for the re-checks the move runs under its locks (no second
 * connection while the move holds one: no pool wait, a consistent view),
 * and only from an unscoped context there (its queries name both tenants;
 * a tenant-scoped client would rewrite them to the session tenant).
 */
import type { ClsService } from 'nestjs-cls';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../../shared/tenant/tenant-cls-store.interface';
import { SaleMoveReader } from './sale-move.reader';

function setup(opts: {
  inTx: boolean;
  tenantId?: string | null;
  isSuperAdmin?: boolean;
}) {
  const root = {
    tenant: { findFirst: jest.fn().mockResolvedValue({ name: 'Root' }) },
  };
  const tx = {
    tenant: { findFirst: jest.fn().mockResolvedValue({ name: 'Tx' }) },
  };
  const tenantPrisma = {
    isInTransaction: () => opts.inTx,
    getClient: () => tx,
  } as unknown as TenantPrismaService;
  const store: Record<string, unknown> = {
    tenantId: opts.tenantId ?? null,
    isSuperAdmin: opts.isSuperAdmin ?? false,
  };
  const cls = {
    get: (key: string) => store[key],
  } as unknown as ClsService<TenantClsStore>;
  const reader = new SaleMoveReader(
    root as unknown as PrismaService,
    tenantPrisma,
    cls,
  );
  return { reader, root, tx };
}

describe('SaleMoveReader client (verify L1)', () => {
  it('outside a transaction: the root client', async () => {
    const { reader, root, tx } = setup({ inTx: false, tenantId: 'centro' });
    expect(await reader.tenantName('norte')).toBe('Root');
    expect(root.tenant.findFirst).toHaveBeenCalled();
    expect(tx.tenant.findFirst).not.toHaveBeenCalled();
  });

  it('inside the move transaction, unscoped: the transaction client', async () => {
    const { reader, root, tx } = setup({
      inTx: true,
      tenantId: null,
      isSuperAdmin: true,
    });
    expect(await reader.tenantName('norte')).toBe('Tx');
    expect(root.tenant.findFirst).not.toHaveBeenCalled();
    expect(tx.tenant.findFirst).toHaveBeenCalledWith({
      where: { id: 'norte' },
      select: { name: true },
    });
  });

  it('inside a transaction scoped to a tenant: refuses (it would filter the other branch away)', async () => {
    const { reader } = setup({ inTx: true, tenantId: 'centro' });
    await expect(reader.tenantName('norte')).rejects.toThrow(/unscoped/);
  });
});

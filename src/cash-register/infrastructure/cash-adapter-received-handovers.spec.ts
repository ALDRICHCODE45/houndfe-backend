/**
 * audit-fixes-backend W2 (caja) — CAJA-14: history of RECEIVED handovers.
 *
 * `GET /cash-handovers/custody` lists only what is still owed to the actor
 * (plus reusable FLOAT). The new `RECEIVED_HANDOVERS` query lists what the
 * authenticated actor already received (they now answer for that cash):
 *
 *   - requires `read:CashHandover` (audit visibility is not a substitute);
 *   - tenant + authenticated receiver scope only; pending rows and rows
 *     received by someone else never appear;
 *   - newest receipt first, optional kind and receivedAt range filters,
 *     total computed before pagination; CASL evaluated per row.
 */
import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import { queryReceivedHandovers } from './cash-adapter-custody-queries';
import {
  actor,
  asItems,
  makeTenantHarness,
  type Host,
} from './cash-adapter.test-support';

const READ = [['read', 'CashHandover']] as const;

function seed(host: Host): void {
  host.db.registers.push({
    id: 'reg-1',
    tenantId: host.tenantId,
    name: 'Audit Caja A',
    isActive: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  host.db.users.push(
    { id: 'u1', name: 'Audit Cajero', email: 'a@x.test', isActive: true },
    { id: 'u2', name: 'Audit Supervisor', email: 'b@x.test', isActive: true },
  );
  host.db.sessions.push({
    id: 's-1',
    tenantId: host.tenantId,
    registerId: 'reg-1',
    cashierUserId: 'u1',
    openingCents: 0,
    status: 'SUBMITTED',
    openedAt: new Date(),
    frozenAt: null,
    submittedAt: null,
    closedAt: null,
    drawerReleasedAt: null,
    openingHandoverId: null,
    expectedJson: null,
  });
  const base = {
    tenantId: host.tenantId,
    sourceSessionId: 's-1',
    createdByUserId: 'u1',
    recipientUserId: 'u2',
    notes: null,
    receiptNotes: null,
  };
  host.db.handovers.push(
    {
      ...base,
      id: 'h-withdrawal',
      kind: 'WITHDRAWAL',
      declaredCents: 66350,
      receivedCents: 66350,
      receivedAt: new Date('2026-12-05T15:00:00Z'),
      receivedByUserId: 'u2',
      receiptNotes: 'Contado frente al cajero',
      createdAt: new Date('2026-12-05T14:55:00Z'),
    },
    {
      ...base,
      id: 'h-float',
      kind: 'FLOAT',
      declaredCents: 20000,
      receivedCents: 20000,
      receivedAt: new Date('2026-12-05T15:05:00Z'),
      receivedByUserId: 'u2',
      createdAt: new Date('2026-12-05T14:56:00Z'),
    },
    {
      ...base,
      id: 'h-pending',
      kind: 'WITHDRAWAL',
      declaredCents: 100,
      receivedCents: null,
      receivedAt: null,
      receivedByUserId: null,
      createdAt: new Date('2026-12-05T14:57:00Z'),
    },
    {
      ...base,
      id: 'h-other-receiver',
      kind: 'WITHDRAWAL',
      recipientUserId: 'u3',
      declaredCents: 300,
      receivedCents: 300,
      receivedAt: new Date('2026-12-05T15:10:00Z'),
      receivedByUserId: 'u3',
      createdAt: new Date('2026-12-05T14:58:00Z'),
    },
    {
      ...base,
      id: 'h-other-tenant',
      tenantId: 'tenant-b',
      kind: 'WITHDRAWAL',
      declaredCents: 400,
      receivedCents: 400,
      receivedAt: new Date('2026-12-05T15:20:00Z'),
      receivedByUserId: 'u2',
      createdAt: new Date('2026-12-05T14:59:00Z'),
    },
  );
}

describe('CAJA-14 — received handovers history (RECEIVED_HANDOVERS)', () => {
  it('lists only what the actor received in this tenant, newest receipt first', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    seed(host);

    const doc = await queryReceivedHandovers(
      tenantPrisma.getClient(),
      host.tenantId,
      actor('u2', READ),
      { page: { page: 1, limit: 25 } },
    );

    expect(doc.total).toBe(2);
    expect(doc.page).toBe(1);
    expect(doc.limit).toBe(25);
    const items = asItems(doc.items);
    expect(items.map((item) => item.id)).toEqual(['h-float', 'h-withdrawal']);
    expect(items[1]).toEqual({
      id: 'h-withdrawal',
      sessionId: 's-1',
      kind: 'WITHDRAWAL',
      declaredCents: 66350,
      receivedCents: 66350,
      differenceCents: 0,
      senderUserId: 'u1',
      senderDisplayName: 'Audit Cajero',
      sourceRegisterId: 'reg-1',
      sourceRegisterName: 'Audit Caja A',
      declaredAt: '2026-12-05T14:55:00.000Z',
      receivedAt: '2026-12-05T15:00:00.000Z',
      notes: null,
      receiptNotes: 'Contado frente al cajero',
    });
  });

  it('filters by kind and by the receivedAt range, and paginates after counting', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    seed(host);
    const tx = tenantPrisma.getClient();

    const floats = await queryReceivedHandovers(
      tx,
      host.tenantId,
      actor('u2', READ),
      { page: { page: 1, limit: 25 }, handoverKind: 'FLOAT' },
    );
    expect(asItems(floats.items).map((item) => item.id)).toEqual(['h-float']);

    const ranged = await queryReceivedHandovers(
      tx,
      host.tenantId,
      actor('u2', READ),
      {
        page: {
          page: 1,
          limit: 25,
          from: '2026-12-05T14:59:00Z',
          to: '2026-12-05T15:01:00Z',
        },
      },
    );
    expect(asItems(ranged.items).map((item) => item.id)).toEqual([
      'h-withdrawal',
    ]);

    const second = await queryReceivedHandovers(
      tx,
      host.tenantId,
      actor('u2', READ),
      { page: { page: 2, limit: 1 } },
    );
    expect(second.total).toBe(2);
    expect(asItems(second.items).map((item) => item.id)).toEqual([
      'h-withdrawal',
    ]);
  });

  it('applies a conditional grant per row before the total', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    seed(host);
    const { can, build } = new AbilityBuilder<AppAbility>(createMongoAbility);
    can('read', 'CashHandover', { handoverKind: 'FLOAT' });

    const doc = await queryReceivedHandovers(
      tenantPrisma.getClient(),
      host.tenantId,
      { userId: 'u2', ability: build() },
      { page: { page: 1, limit: 25 } },
    );

    expect(doc.total).toBe(1);
    expect(asItems(doc.items).map((item) => item.id)).toEqual(['h-float']);
  });

  it('denies without read:CashHandover (audit is not a substitute)', async () => {
    const { host, tenantPrisma } = makeTenantHarness();
    seed(host);

    await expect(
      queryReceivedHandovers(
        tenantPrisma.getClient(),
        host.tenantId,
        actor('u2', [['read', 'CashSessionAudit']]),
        { page: { page: 1, limit: 25 } },
      ),
    ).rejects.toMatchObject({ code: 'CASH_PERMISSION_DENIED' });
  });
});

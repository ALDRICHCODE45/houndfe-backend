/**
 * linked-customers / T12 (S6, doc 76 §9.6) — SharedCredit against REAL
 * PostgreSQL: the group locks are the customer link advisory keys (a link /
 * copy / linked edit of any member waits for the charge), they are released
 * at the end of the transaction, and the group debt equals the per-branch
 * `customerSalesMetricsSql` numbers of each member.
 */
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { SharedMoneySettings } from '../../business-settings/shared-money-settings';
import { customerSalesMetricsSql } from '../../customers/listing/customer-sales-metrics.sql';
import {
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  worldPrisma,
  ZoneWorld,
} from '../../delivery-zones/test-support/delivery-zone-world';
import type { PrismaService } from '../../shared/prisma/prisma.service';
import { customerLockKey } from '../link/customer-link.store';
import { SharedCredit } from './shared-credit';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;
const CUTOFF = new Date('2026-12-12T06:00:00.000Z');

describeIfDb('SharedCredit (PostgreSQL)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  const groupIds: string[] = [];
  const shared = new SharedCredit(
    new SharedMoneySettings(prisma as unknown as PrismaService),
  );

  afterEach(async () => {
    await prisma.businessSettings.upsert({
      where: { id: 'default' },
      update: { sharedCredit: false },
      create: { id: 'default' },
    });
    await world.cleanup();
    await prisma.customerLinkGroup.deleteMany({
      where: { id: { in: groupIds } },
    });
    groupIds.length = 0;
  });

  afterAll(async () => {
    await disconnectWorldPrisma();
  });

  async function linkedPair() {
    const refs: Array<{ tenantId: string; customerId: string }> = [];
    for (const name of ['Norte', 'Centro']) {
      const tenantId = await world.tenant(name);
      const customerId = randomUUID();
      await prisma.customer.create({
        data: { id: customerId, tenantId, firstName: 'Ana' },
      });
      refs.push({ tenantId, customerId });
    }
    const group = await prisma.customerLinkGroup.create({ data: {} });
    groupIds.push(group.id);
    for (const r of refs) {
      await prisma.customerLinkMember.create({
        data: { groupId: group.id, ...r, origin: 'LINK' },
      });
    }
    return refs;
  }

  const tryLock = (key: string) =>
    prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<Array<{ ok: boolean }>>(
        Prisma.sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS ok`,
      );
      return row.ok;
    });

  it('holds the link advisory key of EVERY member until the transaction ends', async () => {
    const [norte, centro] = await linkedPair();
    await prisma.businessSettings.upsert({
      where: { id: 'default' },
      update: { sharedCredit: true },
      create: { id: 'default', sharedCredit: true },
    });
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = prisma.$transaction(
      async (tx) => {
        const members = await shared.lockGroupFor(
          tx,
          norte.tenantId,
          norte.customerId,
        );
        expect(members).toHaveLength(2);
        locked();
        await hold;
      },
      { timeout: 20_000 },
    );
    await isLocked;
    for (const ref of [norte, centro]) {
      expect(await tryLock(customerLockKey(ref.tenantId, ref.customerId))).toBe(
        false,
      );
    }
    release();
    await holder;
    expect(
      await tryLock(customerLockKey(centro.tenantId, centro.customerId)),
    ).toBe(true);
  });

  it('switch off: takes no lock and answers null', async () => {
    const [norte] = await linkedPair();
    await prisma.$transaction(async (tx) => {
      expect(
        await shared.lockGroupFor(tx, norte.tenantId, norte.customerId),
      ).toBeNull();
      expect(
        await tryLock(customerLockKey(norte.tenantId, norte.customerId)),
      ).toBe(true);
    });
  });

  it('group debt = customerSalesMetricsSql of each member (explicit pairs)', async () => {
    const [norte, centro] = await linkedPair();
    const cashier = await world.member(norte.tenantId, 'Cajera', []);
    const sale = (
      ref: { tenantId: string; customerId: string },
      openDebtCents: number,
      dueDate: Date,
    ) =>
      prisma.sale.create({
        data: {
          tenantId: ref.tenantId,
          userId: cashier.userId,
          customerId: ref.customerId,
          status: 'CONFIRMED',
          totalCents: openDebtCents,
          debtCents: openDebtCents,
          confirmedAt: new Date('2026-12-01T00:00:00.000Z'),
          dueDate,
        } as never,
      });
    await sale(norte, 500, new Date('2027-01-01T00:00:00.000Z'));
    await sale(centro, 1200, new Date('2026-12-01T00:00:00.000Z'));
    const debt = await shared.debtOf(prisma, [centro, norte], CUTOFF);
    for (const m of debt.members) {
      const [own] = await prisma.$queryRaw<
        Array<{ openDebtCents: bigint; overdueDebtCents: bigint }>
      >(
        customerSalesMetricsSql({
          tenantId: m.tenantId,
          customerId: Prisma.sql`${m.customerId}`,
          overdueBefore: CUTOFF,
        }),
      );
      expect(m.openDebtCents).toBe(Number(own.openDebtCents));
      expect(m.overdueDebtCents).toBe(Number(own.overdueDebtCents));
    }
    expect(debt).toMatchObject({ openDebtCents: 1700, overdueDebtCents: 1200 });
  });
});

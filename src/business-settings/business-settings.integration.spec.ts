/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- supertest bodies are untyped JSON */
/**
 * linked-customers / T12 (S6, doc 76 §9.4) — GET / PUT
 * /business-settings/linked-customers against REAL PostgreSQL through the
 * production pipeline (JWT → tenant → CASL, validation pipe, filters):
 *
 *  - GET needs read:Customer in the session sucursal;
 *  - PUT needs update:LinkedCustomerMoneySettings in EVERY active sucursal
 *    of the business: 403 NO_PERMISSION_IN_ALL_BRANCHES lists the ones
 *    missing (no membership or no grant), nothing written;
 *  - with the key everywhere the PUT writes the row and one audit row (who,
 *    before, after); a repeated PUT writes nothing; bad bodies are 400.
 *
 * The row is global: the suite snapshots it and restores it afterwards. The
 * «every active sucursal» success case grants the person the key in every
 * active tenant of the test database (roles / memberships tracked and
 * removed afterwards).
 */
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types';
import {
  createZoneTestApp,
  disconnectWorldPrisma,
  SKIP_DB_INTEGRATION,
  TEST_JWT_SECRET,
  worldPrisma,
  ZoneWorld,
} from '../delivery-zones/test-support/delivery-zone-world';
import { SharedMoneyModule } from '../customer-links/shared-money/shared-money.module';
import { BusinessSettingsModule } from './business-settings.module';

const describeIfDb = SKIP_DB_INTEGRATION ? describe.skip : describe;
const KEY = 'LinkedCustomerMoneySettings:update';

describeIfDb('business settings: linked customers (PostgreSQL)', () => {
  const prisma = worldPrisma();
  const world = new ZoneWorld();
  const extraRoleIds: string[] = [];
  const actorIds: string[] = [];
  let app: INestApplication;
  let snapshot: {
    sharedStoreCredit: boolean;
    sharedCredit: boolean;
    updatedById: string | null;
  } | null;
  const server = () => app.getHttpServer() as App;

  beforeAll(async () => {
    app = await createZoneTestApp({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [
            () => ({
              JWT_SECRET: TEST_JWT_SECRET,
              JWT_REFRESH_SECRET: 'business-settings-refresh',
              SPACES_BUCKET: 'unused',
              SPACES_ENDPOINT: 'https://unused.invalid',
              SPACES_REGION: 'unused',
              SPACES_ACCESS_KEY_ID: 'unused',
              SPACES_SECRET_ACCESS_KEY: 'unused',
              SPACES_PUBLIC_BASE_URL: 'https://unused.invalid',
              SPACES_UPLOAD_MAX_MB: '5',
            }),
          ],
        }),
        EventEmitterModule.forRoot(),
        SharedMoneyModule,
        BusinessSettingsModule,
      ],
    });
    snapshot = await prisma.businessSettings.findUnique({
      where: { id: 'default' },
      select: {
        sharedStoreCredit: true,
        sharedCredit: true,
        updatedById: true,
      },
    });
  });

  afterEach(async () => {
    await prisma.businessSettings.upsert({
      where: { id: 'default' },
      update: {
        sharedStoreCredit: snapshot?.sharedStoreCredit ?? false,
        sharedCredit: snapshot?.sharedCredit ?? false,
        updatedById: snapshot?.updatedById ?? null,
      },
      create: { id: 'default' },
    });
    if (actorIds.length > 0) {
      await prisma.businessSettingsEvent.deleteMany({
        where: { actorId: { in: actorIds } },
      });
      actorIds.length = 0;
    }
    if (extraRoleIds.length > 0) {
      await prisma.tenantMembership.deleteMany({
        where: { roleId: { in: extraRoleIds } },
      });
      await prisma.rolePermission.deleteMany({
        where: { roleId: { in: extraRoleIds } },
      });
      await prisma.role.deleteMany({ where: { id: { in: extraRoleIds } } });
      extraRoleIds.length = 0;
    }
    await world.cleanup();
  });

  afterAll(async () => {
    await app?.close();
    await disconnectWorldPrisma();
  });

  /** Gives `userId` a role with `grants` in `tenantId` (tracked). */
  async function grantIn(userId: string, tenantId: string, grants: string[]) {
    const role = await prisma.role.create({
      data: { tenantId, name: `bs-${randomUUID()}` },
    });
    extraRoleIds.push(role.id);
    for (const grant of grants) {
      const [subject, action] = grant.split(':');
      const permission = await prisma.permission.upsert({
        where: { subject_action: { subject, action } },
        update: {},
        create: { subject, action, description: `${action} ${subject}` },
      });
      await prisma.rolePermission.create({
        data: { roleId: role.id, permissionId: permission.id },
      });
    }
    await prisma.tenantMembership.create({
      data: { userId, tenantId, roleId: role.id },
    });
  }

  const get = (token: string) =>
    request(server())
      .get('/business-settings/linked-customers')
      .set('Authorization', `Bearer ${token}`);
  const put = (token: string, body: unknown) =>
    request(server())
      .put('/business-settings/linked-customers')
      .set('Authorization', `Bearer ${token}`)
      .send(body as object);

  it('GET needs read:Customer in the session sucursal and answers the §9.4 shape', async () => {
    const t = await world.tenant('Norte');
    const reader = await world.member(t, 'Lectora', ['Customer:read']);
    const res = await get(reader.token);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(Object.keys(res.body).sort()).toEqual(
      ['sharedCredit', 'sharedStoreCredit', 'updatedAt', 'updatedBy'].sort(),
    );
    expect(typeof res.body.sharedCredit).toBe('boolean');

    const stranger = await world.member(t, 'Sin permiso', ['Sale:read']);
    expect((await get(stranger.token)).status).toBe(403);
  });

  it('PUT without the key in every active sucursal: 403 NO_PERMISSION_IN_ALL_BRANCHES with the list, nothing written', async () => {
    const norte = await world.tenant('Norte');
    const centro = await world.tenant('Centro');
    const sur = await world.tenant('Sur');
    const inactive = await world.tenant('Cerrada');
    await prisma.tenant.update({
      where: { id: inactive },
      data: { isActive: false },
    });
    const owner = await world.member(norte, 'Dueña', [KEY, 'Customer:read']);
    await grantIn(owner.userId, centro, ['Customer:read']); // member, no key
    // not a member of Sur
    const before = await prisma.businessSettings.findUnique({
      where: { id: 'default' },
    });

    const res = await put(owner.token, { sharedCredit: true });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      statusCode: 403,
      error: 'NO_PERMISSION_IN_ALL_BRANCHES',
      code: 'NO_PERMISSION_IN_ALL_BRANCHES',
    });
    const listed = (res.body.branches as Array<{ tenantId: string }>).map(
      (b) => b.tenantId,
    );
    expect(listed).toEqual(expect.arrayContaining([centro, sur]));
    expect(listed).not.toContain(norte);
    expect(listed).not.toContain(inactive);
    expect(res.body.branches).toEqual(
      expect.arrayContaining([{ tenantId: centro, name: 'Centro' }]),
    );
    expect(
      await prisma.businessSettings.findUnique({ where: { id: 'default' } }),
    ).toEqual(before);
    expect(
      await prisma.businessSettingsEvent.count({
        where: { actorId: owner.userId },
      }),
    ).toBe(0);
  });

  it('PUT with the key in every active sucursal: writes the switch and one audit row; the same PUT again writes nothing', async () => {
    const home = await world.tenant('Norte');
    const owner = await world.member(home, 'Dueña', [KEY, 'Customer:read']);
    actorIds.push(owner.userId);
    const active = await prisma.tenant.findMany({
      where: { isActive: true, id: { not: home } },
      select: { id: true },
    });
    for (const t of active) await grantIn(owner.userId, t.id, [KEY]);
    const start = await get(owner.token);
    const target = !start.body.sharedCredit;

    const res = await put(owner.token, { sharedCredit: target });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      sharedCredit: target,
      sharedStoreCredit: start.body.sharedStoreCredit,
      updatedBy: { userId: owner.userId, name: 'Dueña' },
    });
    const events = await prisma.businessSettingsEvent.findMany({
      where: { actorId: owner.userId },
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      key: 'linked-customers',
      before: {
        sharedCredit: !target,
        sharedStoreCredit: start.body.sharedStoreCredit,
      },
      after: {
        sharedCredit: target,
        sharedStoreCredit: start.body.sharedStoreCredit,
      },
    });
    expect((await get(owner.token)).body.sharedCredit).toBe(target);

    const again = await put(owner.token, { sharedCredit: target });
    expect(again.status).toBe(200);
    expect(
      await prisma.businessSettingsEvent.count({
        where: { actorId: owner.userId },
      }),
    ).toBe(1);
  });

  it.each([{}, { sharedCredit: 'yes' }, { sharedCredit: true, extra: 1 }])(
    'PUT %j is 400',
    async (body) => {
      const t = await world.tenant('Norte');
      const owner = await world.member(t, 'Dueña', [KEY]);
      expect((await put(owner.token, body)).status).toBe(400);
    },
  );
});

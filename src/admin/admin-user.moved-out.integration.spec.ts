/**
 * move-user-customer / T8 (doc 80 §3.5, phase 4) — PostgreSQL: «Movidos a
 * otra sucursal». `GET /admin/users?moved=out` lists the people who left the
 * session branch by a staff move (keepOrigin=false) and are not members
 * again — the LATEST move touching the branch took them out, the same rule
 * as 403 MEMBERSHIP_MOVED (§3.4) — each row as today plus `moveId`,
 * `movedTo {tenantId, name}`, `movedAt`, `movedBy {id, name}` and
 * `readOnly: true`. `GET /admin/users/:id` of such a person answers read-only
 * with the same move fields; anyone else outside the branch is still 404.
 *
 * The `read:User` guard is the controller's (unchanged); the trail rows are
 * written directly (the move itself is covered by staff-moves).
 */
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import type { PrismaService } from '../shared/prisma/prisma.service';
import type { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import { PrismaUserRepository } from '../auth/infrastructure/prisma-user.repository';
import { PrismaTenantRepository } from '../tenants/infrastructure/prisma-tenant.repository';
import { EntityNotFoundError } from '../shared/domain/domain-error';
import { AdminUserService } from './admin-user.service';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

describeDb('admin users moved out (PostgreSQL, doc 80 §3.5)', () => {
  let db: PrismaClient;
  let prisma: PrismaService;
  const ownedTenants: string[] = [];
  const ownedUsers: string[] = [];

  beforeAll(() => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[admin-moved-out]');
    db = new PrismaClient();
    prisma = db as unknown as PrismaService;
  });

  afterAll(async () => {
    await db.tenant.deleteMany({ where: { id: { in: ownedTenants } } });
    await db.staffMove.deleteMany({ where: { userId: { in: ownedUsers } } });
    await db.user.deleteMany({ where: { id: { in: ownedUsers } } });
    await db.$disconnect();
  });

  async function branch(name: string) {
    const slug = `moved-out-${randomUUID()}`;
    const t = await new PrismaTenantRepository(prisma).create({
      name: `${name} ${slug.slice(-6)}`,
      slug,
    });
    ownedTenants.push(t.id);
    return { id: t.id, name: t.name };
  }

  async function person(name: string, memberships: string[] = []) {
    const id = randomUUID();
    ownedUsers.push(id);
    await db.user.create({
      data: {
        id,
        name,
        email: `${id}@moved-out.invalid`,
        hashedPassword: 'not-a-login-hash',
      },
    });
    for (const tenantId of memberships) await member(id, tenantId);
    return id;
  }

  async function member(userId: string, tenantId: string) {
    const role = await db.role.findFirstOrThrow({
      where: { tenantId, name: 'Cashier' },
    });
    await db.tenantMembership.create({
      data: { userId, tenantId, roleId: role.id },
    });
  }

  let clock = Date.parse('2026-12-15T10:00:00.000Z');
  async function trail(
    userId: string,
    from: string,
    to: string,
    movedById: string,
    keepOrigin = false,
  ) {
    clock += 60_000;
    return db.staffMove.create({
      data: {
        userId,
        fromTenantId: from,
        toTenantId: to,
        keepOrigin,
        fromRoleNames: ['Cashier'],
        toRoleNames: ['Cashier'],
        reason: 'Se dio de alta en la sucursal equivocada',
        resolutionsJson: {},
        movedById,
        movedAt: new Date(clock),
        idempotencyKey: randomUUID(),
      },
    });
  }

  function serviceIn(tenantId: string | null, isSuperAdmin = false) {
    const cls = { get: () => ({ tenantId, isSuperAdmin, userId: 'x' }) };
    const tenantPrisma = {
      getClient: () => db,
    } as unknown as TenantPrismaService;
    return new AdminUserService(
      new PrismaUserRepository(prisma),
      {} as never,
      prisma,
      tenantPrisma,
      cls as never,
      {} as never,
    );
  }

  async function world() {
    const centro = await branch('Centro');
    const norte = await branch('Norte');
    const boss = await person('Gerente', [centro.id, norte.id]);
    const stays = await person('Se queda', [centro.id]);
    return { centro, norte, boss, stays };
  }

  it('moved=out lists who left by a move and is not back; rows as today plus the latest move, readOnly', async () => {
    const w = await world();
    const ana = await person('Ana López', [w.norte.id]);
    const move = await trail(ana, w.centro.id, w.norte.id, w.boss);

    const page = await serviceIn(w.centro.id).findAll({ moved: 'out' });
    expect(page.meta).toEqual({ total: 1, page: 1, limit: 20, totalPages: 1 });
    expect(page.data).toEqual([
      expect.objectContaining({
        id: ana,
        name: 'Ana López',
        email: `${ana}@moved-out.invalid`,
        roles: [],
        moveId: move.id,
        movedTo: { tenantId: w.norte.id, name: w.norte.name },
        movedAt: move.movedAt.toISOString(),
        movedBy: { id: w.boss, name: 'Gerente' },
        readOnly: true,
      }),
    ]);
    // Never the hash or the refresh token (today's row shape).
    expect(page.data[0]).not.toHaveProperty('hashedPassword');
  });

  it('without moved the list is unchanged (members only, no move fields)', async () => {
    const w = await world();
    const ana = await person('Ana López', [w.norte.id]);
    await trail(ana, w.centro.id, w.norte.id, w.boss);
    const page = await serviceIn(w.centro.id).findAll({});
    expect(page.data.map((r) => r.id).sort()).toEqual([w.boss, w.stays].sort());
    expect(page.data[0]).not.toHaveProperty('readOnly');
    expect(page.data[0]).not.toHaveProperty('movedTo');
  });

  it('excludes: re-added as a member, moved back in later, moved with keepOrigin, and moves between two other branches', async () => {
    const w = await world();
    const sur = await branch('Sur');
    // Re-added with POST members after the move out.
    const readded = await person('Re agregada', [w.norte.id]);
    await trail(readded, w.centro.id, w.norte.id, w.boss);
    await member(readded, w.centro.id);
    // Moved out and then moved back in (the latest move is inbound).
    const back = await person('De regreso', [w.centro.id]);
    await trail(back, w.centro.id, w.norte.id, w.boss);
    await trail(back, w.norte.id, w.centro.id, w.boss);
    // «Se queda en las dos» then removed by a plain DELETE: not a move out.
    const both = await person('En las dos', [w.norte.id]);
    await trail(both, w.centro.id, w.norte.id, w.boss, true);
    // Norte → Sur never touched Centro.
    const elsewhere = await person('En otras', [sur.id]);
    await trail(elsewhere, w.norte.id, sur.id, w.boss);
    // The one that counts.
    const out = await person('Salió', [w.norte.id]);
    await trail(out, w.centro.id, w.norte.id, w.boss);

    const page = await serviceIn(w.centro.id).findAll({ moved: 'out' });
    expect(page.data.map((r) => r.id)).toEqual([out]);
    // From Norte, `elsewhere` left Norte by a move.
    const fromNorte = await serviceIn(w.norte.id).findAll({ moved: 'out' });
    expect(fromNorte.data.map((r) => r.id)).toContain(elsewhere);
  });

  it('the latest move out wins (movedTo of that move); search, sort and pagination apply', async () => {
    const w = await world();
    const sur = await branch('Sur');
    const ana = await person('Ana López', [sur.id]);
    await trail(ana, w.centro.id, w.norte.id, w.boss);
    await trail(ana, w.norte.id, w.centro.id, w.boss);
    const latest = await trail(ana, w.centro.id, sur.id, w.boss);
    const beto = await person('Beto Ruiz', [w.norte.id]);
    await trail(beto, w.centro.id, w.norte.id, w.boss);

    const svc = serviceIn(w.centro.id);
    const all = await svc.findAll({ moved: 'out' });
    expect(all.data.map((r) => r.id)).toEqual([ana, beto]);
    expect(all.data[0]).toEqual(
      expect.objectContaining({
        moveId: latest.id,
        movedTo: { tenantId: sur.id, name: sur.name },
      }),
    );
    expect(
      (await svc.findAll({ moved: 'out', search: 'beto' })).data.map(
        (r) => r.id,
      ),
    ).toEqual([beto]);
    expect(
      (await svc.findAll({ moved: 'out', sortOrder: 'desc' })).data.map(
        (r) => r.id,
      ),
    ).toEqual([beto, ana]);
    const second = await svc.findAll({ moved: 'out', limit: 1, page: 2 });
    expect(second.data.map((r) => r.id)).toEqual([beto]);
    expect(second.meta).toEqual({ total: 2, page: 2, limit: 1, totalPages: 2 });
  });

  it('GET /admin/users/:id of a moved-out person: read-only with movedTo / movedAt / movedBy; anyone else outside the branch stays 404', async () => {
    const w = await world();
    const ana = await person('Ana López', [w.norte.id]);
    const move = await trail(ana, w.centro.id, w.norte.id, w.boss);
    const svc = serviceIn(w.centro.id);
    await expect(svc.findOne(ana)).resolves.toEqual({
      user: expect.objectContaining({ id: ana, name: 'Ana López' }),
      roles: [],
      readOnly: true,
      moveId: move.id,
      movedTo: { tenantId: w.norte.id, name: w.norte.name },
      movedAt: move.movedAt.toISOString(),
      movedBy: { id: w.boss, name: 'Gerente' },
    });
    // A member reads as today (no read-only fields).
    const today = await svc.findOne(w.stays);
    expect(today).not.toHaveProperty('readOnly');
    // Never in the branch, or only moved between two other branches: 404.
    const sur = await branch('Sur');
    const stranger = await person('Ajena', [w.norte.id]);
    await trail(stranger, w.norte.id, sur.id, w.boss);
    await expect(svc.findOne(stranger)).rejects.toBeInstanceOf(
      EntityNotFoundError,
    );
    // Re-added: a member again, today's detail.
    await member(ana, w.centro.id);
    expect(await svc.findOne(ana)).not.toHaveProperty('readOnly');
  });

  it('the global super-admin view (no branch) has no moved-out list', async () => {
    const page = await serviceIn(null, true).findAll({ moved: 'out' });
    expect(page).toEqual({
      data: [],
      meta: { total: 0, page: 1, limit: 20, totalPages: 0 },
    });
  });
});

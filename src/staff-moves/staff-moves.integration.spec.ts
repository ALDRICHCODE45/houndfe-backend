/**
 * move-user-customer / T6 (doc 80 §3; S2-S4, S6) — PostgreSQL: staff move
 * eligibility, preview and the one-transaction move (memberships, open-work
 * reassignment, StaffMove trail, idempotency, token conflicts, rollback and
 * the shared user-row lock with membership edits).
 *
 * Every test owns its branches (default roles from the tenant repository:
 * Manager holds move:User and update:TenantMembership), people and rows.
 */
import { randomUUID } from 'node:crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { normalizeTestDatabaseUrl } from '../../test/integration/setup/test-database-url';
import type { PrismaService } from '../shared/prisma/prisma.service';
import { CaslAbilityFactory } from '../auth/authorization/casl-ability.factory';
import { PERMISSION_REGISTRY } from '../auth/authorization/domain/permission';
import { BranchAuthority } from '../product-links/branch-authority';
import { PrismaTenantRepository } from '../tenants/infrastructure/prisma-tenant.repository';
import { ChatbotRequestNotifyConsumer } from '../notifications/outbox/chatbot-request-notify.consumer';
import { StaffMoveService } from './application/staff-move.service';
import { StaffMoveTokenSigner } from './domain/staff-move-token';
import type { StaffMoveRequest } from './domain/staff-move-rules';

const describeDb =
  process.env.SKIP_DB_INTEGRATION === '1' ? describe.skip : describe;

describeDb('staff move (PostgreSQL)', () => {
  let db: PrismaClient;
  let tenants: PrismaTenantRepository;
  let service: StaffMoveService;
  const ownedTenants: string[] = [];
  const ownedUsers: string[] = [];
  const ownedRoles: string[] = [];
  const ownedPermissions: string[] = [];

  beforeAll(async () => {
    normalizeTestDatabaseUrl(process.env.DATABASE_URL, '[staff-moves]');
    db = new PrismaClient();
    const prisma = db as unknown as PrismaService;
    tenants = new PrismaTenantRepository(prisma);
    for (const p of PERMISSION_REGISTRY) {
      const existing = await db.permission.findUnique({
        where: { subject_action: { subject: p.subject, action: p.action } },
      });
      if (!existing) {
        const created = await db.permission.create({
          data: { subject: p.subject, action: p.action },
        });
        ownedPermissions.push(created.id);
      }
    }
    const abilities = new CaslAbilityFactory(prisma);
    service = new StaffMoveService(
      prisma,
      new BranchAuthority(prisma, abilities),
      new StaffMoveTokenSigner('staff-move-test-secret'),
    );
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await db.tenant.deleteMany({ where: { id: { in: ownedTenants } } });
    await db.role.deleteMany({ where: { id: { in: ownedRoles } } });
    await db.user.deleteMany({ where: { id: { in: ownedUsers } } });
    await db.permission.deleteMany({ where: { id: { in: ownedPermissions } } });
    await db.$disconnect();
  });

  // ── fixtures ────────────────────────────────────────────────────────────
  async function branch(name = 'Sucursal') {
    const slug = `staff-move-${randomUUID()}`;
    const tenant = await tenants.create({ name: `${name} ${slug}`, slug });
    ownedTenants.push(tenant.id);
    return tenant.id;
  }

  async function person(name: string, roles: Array<[string, string]>) {
    const id = randomUUID();
    ownedUsers.push(id);
    await db.user.create({
      data: {
        id,
        name,
        email: `${id}@staff-move.invalid`,
        hashedPassword: await bcrypt.hash('Current123!', 4),
      },
    });
    for (const [tenantId, roleName] of roles)
      await grant(id, tenantId, roleName);
    return id;
  }

  async function grant(userId: string, tenantId: string, roleName: string) {
    const role = await roleOf(tenantId, roleName);
    await db.tenantMembership.create({
      data: { userId, tenantId, roleId: role.id },
    });
  }

  const roleOf = (tenantId: string, name: string) =>
    db.role.findFirstOrThrow({ where: { tenantId, name } });

  const rolesOf = async (userId: string, tenantId: string) =>
    (
      await db.tenantMembership.findMany({
        where: { userId, tenantId },
        include: { role: true },
      })
    )
      .map((m) => m.role.name)
      .sort();

  /** Origin A, target B; Manager actor in both; Ana (Cashier) in A. */
  async function world() {
    const a = await branch('Centro');
    const b = await branch('Norte');
    const actor = await person('Gerente', [
      [a, 'Manager'],
      [b, 'Manager'],
    ]);
    const ana = await person('Ana López', [[a, 'Cashier']]);
    const luis = await person('Luis', [[a, 'Cashier']]);
    const driver = await person('Repa', [[a, 'Repartidor']]);
    return { a, b, actor, ana, luis, driver };
  }

  async function draftSale(
    tenantId: string,
    userId: string,
    sellerUserId?: string,
  ) {
    return db.sale.create({
      data: {
        tenantId,
        userId,
        sellerUserId,
        status: 'DRAFT',
        totalCents: 125000,
      },
    });
  }

  async function quotation(tenantId: string, sellerUserId: string) {
    return db.quotation.create({
      data: {
        tenantId,
        sellerUserId,
        status: 'SENT',
        totalCents: 340000,
        folio: `C-${randomUUID().slice(0, 8)}`,
      },
    });
  }

  async function route(
    tenantId: string,
    driverUserId: string,
    status: 'DRAFT' | 'ACTIVE',
  ) {
    return db.deliveryRoute.create({
      data: {
        tenantId,
        driverUserId,
        status,
        startedAt: status === 'ACTIVE' ? new Date() : null,
      },
    });
  }

  async function botRequest(tenantId: string, assigneeUserId: string) {
    return db.chatbotRequest.create({
      data: {
        tenantId,
        folio: Math.floor(Math.random() * 1_000_000) + 1,
        kind: 'DECISION',
        subtype: 'DISCOUNT',
        status: 'IN_PROGRESS',
        customerKey: `unknown:${randomUUID()}`,
        source: 'test',
        sourceRequestId: randomUUID(),
        summary: 'Descuento',
        assigneeUserId,
        assigneeDisplayName: 'Ana',
        claimedAt: new Date(),
      },
    });
  }

  async function openTill(tenantId: string, cashierUserId: string) {
    const register = await db.cashRegister.create({
      data: { tenantId, name: `Caja ${randomUUID().slice(0, 4)}` },
    });
    return db.cashSession.create({
      data: {
        tenantId,
        registerId: register.id,
        cashierUserId,
        openingCents: 0,
      },
    });
  }

  const body = (
    token: string,
    targetTenantId: string,
    roleIds: string[],
    extra: Partial<StaffMoveRequest> = {},
  ): StaffMoveRequest => ({
    token,
    targetTenantId,
    keepOrigin: false,
    targetRoleIds: roleIds,
    reason: 'Se dio de alta en Centro por error',
    ...extra,
  });

  async function previewAndMove(
    w: { a: string; b: string; actor: string },
    userId: string,
    extra: Partial<StaffMoveRequest> = {},
    key = randomUUID(),
  ) {
    const preview = await service.preview(w.actor, w.a, userId, {
      targetTenantId: extra.targetTenantId ?? w.b,
      keepOrigin: extra.keepOrigin ?? false,
    });
    const cashier = await roleOf(extra.targetTenantId ?? w.b, 'Cashier');
    return {
      preview,
      result: await service.move({
        actorId: w.actor,
        originTenantId: w.a,
        userId,
        idempotencyKey: key,
        body: body(preview.token, w.b, [cashier.id], extra),
      }),
    };
  }

  const codes = (blockers: Array<{ code: string }>) =>
    blockers.map((b) => b.code);

  // ── §3.1 eligibility ────────────────────────────────────────────────────
  describe('eligibility blockers (§3.1)', () => {
    it('a clean person: canMove, origin roles, the target listed', async () => {
      const w = await world();
      const view = await service.eligibility(w.actor, w.a, w.ana);
      expect(view.canMove).toBe(true);
      expect(view.user).toEqual(
        expect.objectContaining({ id: w.ana, name: 'Ana López' }),
      );
      expect(view.originRoles.map((r) => r.name)).toEqual(['Cashier']);
      expect(view.blockers).toEqual([]);
      expect(view.targets).toEqual([
        expect.objectContaining({
          tenantId: w.b,
          canMoveHere: true,
          isMemberAlready: false,
          blockers: [],
        }),
      ]);
    });

    it('NO_PERMISSION without move:User in the origin', async () => {
      const w = await world();
      const view = await service.eligibility(w.luis, w.a, w.ana);
      expect(codes(view.blockers)).toContain('NO_PERMISSION');
      expect(view.canMove).toBe(false);
      // FE request 2026-12-15: server messages in neutral Mexican «tú».
      expect(view.blockers).toContainEqual(
        expect.objectContaining({
          message: 'No tienes permiso para mover empleados en esta sucursal.',
        }),
      );
    });

    it('NOT_IN_BRANCH for a person who is not a member (no name / email shown)', async () => {
      const w = await world();
      const outsider = await person('Fuera', [[w.b, 'Cashier']]);
      const view = await service.eligibility(w.actor, w.a, outsider);
      expect(codes(view.blockers)).toEqual(['NOT_IN_BRANCH']);
      expect(view.user).toEqual({ id: outsider, name: null, email: null });
    });

    it('SELF', async () => {
      const w = await world();
      const view = await service.eligibility(w.actor, w.a, w.actor);
      expect(codes(view.blockers)).toContain('SELF');
      expect(view.blockers).toContainEqual(
        expect.objectContaining({
          message: 'No puedes mover tu propia cuenta.',
        }),
      );
    });

    it('SUPER_ADMIN', async () => {
      const w = await world();
      const global = await db.role.create({
        data: { tenantId: null, name: `Super Admin ${randomUUID()}` },
      });
      ownedRoles.push(global.id);
      const all = await db.permission.upsert({
        where: { subject_action: { subject: 'all', action: 'manage' } },
        create: { subject: 'all', action: 'manage' },
        update: {},
      });
      await db.rolePermission.create({
        data: { roleId: global.id, permissionId: all.id },
      });
      await db.tenantMembership.create({
        data: { userId: w.ana, tenantId: w.b, roleId: global.id },
      });
      const view = await service.eligibility(w.actor, w.a, w.ana);
      expect(codes(view.blockers)).toContain('SUPER_ADMIN');
    });

    it('INSUFFICIENT_RANK for a peer Manager', async () => {
      const w = await world();
      const peer = await person('Par', [
        [w.a, 'Manager'],
        [w.b, 'Manager'],
      ]);
      const view = await service.eligibility(w.actor, w.a, peer);
      expect(codes(view.blockers)).toEqual(['INSUFFICIENT_RANK']);
    });

    it('ACCOUNT_MANAGED_ELSEWHERE only for branches where the mover lacks move:User', async () => {
      const w = await world();
      const sur = await branch('Sur');
      await grant(w.ana, sur, 'Cashier');
      const view = await service.eligibility(w.actor, w.a, w.ana);
      expect(view.blockers).toEqual([
        expect.objectContaining({
          code: 'ACCOUNT_MANAGED_ELSEWHERE',
          ref: { tenantIds: [sur] },
        }),
      ]);
      expect(view.otherBranches).toEqual([
        { tenantId: sur, name: expect.stringContaining('Sur') },
      ]);
      // A Manager there too (move:User): no longer blocked.
      await grant(w.actor, sur, 'Manager');
      const after = await service.eligibility(w.actor, w.a, w.ana);
      expect(after.blockers).toEqual([]);
    });

    it('OPEN_TILL for an OPEN / COUNTING / SUBMITTED session, with its id', async () => {
      const w = await world();
      const session = await openTill(w.a, w.ana);
      const view = await service.eligibility(w.actor, w.a, w.ana);
      expect(view.blockers).toEqual([
        expect.objectContaining({
          code: 'OPEN_TILL',
          ref: { cashSessionId: session.id },
        }),
      ]);
      await db.cashSession.update({
        where: { id: session.id },
        data: {
          status: 'CLOSED',
          closedAt: new Date(),
          frozenAt: new Date(),
          submittedAt: new Date(),
        },
      });
      expect((await service.eligibility(w.actor, w.a, w.ana)).blockers).toEqual(
        [],
      );
    });

    it('CASH_IN_HANDS for a pending driver cash handover', async () => {
      const w = await world();
      await db.driverCashHandover.create({
        data: {
          tenantId: w.a,
          driverUserId: w.ana,
          expectedCents: 5000,
          declaredCents: 5000,
        },
      });
      const view = await service.eligibility(w.actor, w.a, w.ana);
      expect(codes(view.blockers)).toEqual(['CASH_IN_HANDS']);
    });

    it('target blockers: SAME_BRANCH, NOT_A_MEMBER, NO_PERMISSION, TARGET_INACTIVE; isMemberAlready', async () => {
      const w = await world();
      const one = async (t: string) =>
        (await service.eligibility(w.actor, w.a, w.ana, t)).targets;
      expect(await one(w.a)).toEqual([
        expect.objectContaining({
          canMoveHere: false,
          blockers: [expect.objectContaining({ code: 'SAME_BRANCH' })],
        }),
      ]);
      const stranger = await branch('Ajena');
      expect(codes((await one(stranger))[0].blockers)).toEqual([
        'NOT_A_MEMBER',
      ]);
      const cashierOnly = await branch('Solo cajero');
      await grant(w.actor, cashierOnly, 'Cashier');
      expect(codes((await one(cashierOnly))[0].blockers)).toEqual([
        'NO_PERMISSION',
      ]);
      const closed = await branch('Cerrada');
      await grant(w.actor, closed, 'Manager');
      await db.tenant.update({
        where: { id: closed },
        data: { isActive: false },
      });
      expect(codes((await one(closed))[0].blockers)).toEqual([
        'TARGET_INACTIVE',
      ]);

      await grant(w.ana, w.b, 'Vendedor');
      const [target] = await one(w.b);
      expect(target).toEqual(
        expect.objectContaining({
          canMoveHere: true,
          isMemberAlready: true,
          blockers: [],
        }),
      );
      const view = await service.eligibility(w.actor, w.a, w.ana, w.b);
      expect(view.canMove).toBe(true);
    });
  });

  describe('L6 follow-ups: rank in the listing, no membership oracle', () => {
    it('the listing (no targetTenantId) applies the destination INSUFFICIENT_RANK rule, like the single-target form', async () => {
      const w = await world();
      await grant(w.ana, w.b, 'Manager');
      const listed = await service.eligibility(w.actor, w.a, w.ana);
      const single = await service.eligibility(w.actor, w.a, w.ana, w.b);
      expect(listed.targets).toEqual([
        expect.objectContaining({
          tenantId: w.b,
          canMoveHere: false,
          isMemberAlready: true,
          blockers: [expect.objectContaining({ code: 'INSUFFICIENT_RANK' })],
        }),
      ]);
      expect(listed.targets).toEqual(single.targets);
      expect(listed.canMove).toBe(false);
      expect(single.canMove).toBe(false);
    });

    it('a person outside the origin: isMemberAlready false and no rank verdict in the target (both forms)', async () => {
      const w = await world();
      const outsider = await person('Fuera', [[w.b, 'Manager']]);
      const single = await service.eligibility(w.actor, w.a, outsider, w.b);
      const listed = await service.eligibility(w.actor, w.a, outsider);
      for (const view of [single, listed])
        expect(view.targets).toEqual([
          expect.objectContaining({
            tenantId: w.b,
            isMemberAlready: false,
            blockers: [],
          }),
        ]);
      expect(codes(single.blockers)).toEqual(['NOT_IN_BRANCH']);
    });

    it('a target where the mover lacks move:User (or that is inactive): isMemberAlready false', async () => {
      const w = await world();
      const cashierOnly = await branch('Solo cajero');
      await grant(w.actor, cashierOnly, 'Cashier');
      await grant(w.ana, cashierOnly, 'Cashier');
      const [noPermission] = (
        await service.eligibility(w.actor, w.a, w.ana, cashierOnly)
      ).targets;
      expect(noPermission).toEqual(
        expect.objectContaining({
          isMemberAlready: false,
          blockers: [expect.objectContaining({ code: 'NO_PERMISSION' })],
        }),
      );
      const closed = await branch('Cerrada');
      await grant(w.actor, closed, 'Manager');
      await grant(w.ana, closed, 'Cashier');
      await db.tenant.update({
        where: { id: closed },
        data: { isActive: false },
      });
      const [inactive] = (
        await service.eligibility(w.actor, w.a, w.ana, closed)
      ).targets;
      expect(inactive).toEqual(
        expect.objectContaining({
          isMemberAlready: false,
          blockers: [expect.objectContaining({ code: 'TARGET_INACTIVE' })],
        }),
      );
    });
  });

  // ── §3.2 preview ────────────────────────────────────────────────────────
  describe('preview (§3.2)', () => {
    it('422 MOVE_BLOCKED with the blockers', async () => {
      const w = await world();
      await openTill(w.a, w.ana);
      await expect(
        service.preview(w.actor, w.a, w.ana, {
          targetTenantId: w.b,
          keepOrigin: false,
        }),
      ).rejects.toMatchObject({
        status: 422,
        response: expect.objectContaining({
          code: 'MOVE_BLOCKED',
          blockers: [expect.objectContaining({ code: 'OPEN_TILL' })],
        }),
      });
    });

    it('token + expiresAt, every target role with grantable, four groups in order with candidates', async () => {
      const w = await world();
      const strong = await db.role.create({
        data: { tenantId: w.b, name: 'Dueño' },
      });
      const roleUpdate = await db.permission.findUniqueOrThrow({
        where: { subject_action: { subject: 'Role', action: 'update' } },
      });
      await db.rolePermission.create({
        data: { roleId: strong.id, permissionId: roleUpdate.id },
      });
      const draft = await draftSale(w.a, w.ana);
      const q = await quotation(w.a, w.ana);
      const active = await route(w.a, w.ana, 'ACTIVE');
      const pending = await route(w.a, w.ana, 'DRAFT');
      const req = await botRequest(w.a, w.ana);
      const now = new Date();
      const view = await service.preview(
        w.actor,
        w.a,
        w.ana,
        { targetTenantId: w.b, keepOrigin: false },
        now,
      );
      expect(typeof view.token).toBe('string');
      expect(view.expiresAt).toBe(
        new Date(now.getTime() + 10 * 60_000).toISOString(),
      );
      expect(view.keepOrigin).toBe(false);
      expect(view.currentTargetRoleIds).toEqual([]);
      expect(view.targetRoles).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'Cashier', grantable: true }),
          {
            id: strong.id,
            name: 'Dueño',
            grantable: false,
            reason: 'INSUFFICIENT_RANK',
          },
        ]),
      );
      expect(view.openWork.map((g) => g.kind)).toEqual([
        'DRAFT_SALE',
        'QUOTATION',
        'DELIVERY_ROUTE',
        'CHATBOT_REQUEST',
      ]);
      const [drafts, quotes, routes, bot] = view.openWork;
      expect(drafts.items.map((i) => i.id)).toEqual([draft.id]);
      expect(drafts.candidates.map((c) => c.userId).sort()).toEqual(
        [w.actor, w.luis].sort(),
      );
      expect(quotes.items.map((i) => i.id)).toEqual([q.id]);
      expect(routes.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: active.id, required: true }),
          expect.objectContaining({ id: pending.id, required: false }),
        ]),
      );
      expect(routes.candidates.map((c) => c.userId)).toEqual([w.driver]);
      expect(bot.items.map((i) => i.id)).toEqual([req.id]);
      expect(bot.candidates.map((c) => c.userId)).toContain(w.luis);
      expect(bot.candidates.map((c) => c.userId)).not.toContain(w.ana);
      expect(view.warnings.map((x) => x.code)).toEqual(['ORPHANED_WORK']);
    });

    it('keepOrigin true: nothing required, no ORPHANED_WORK; empty groups still present', async () => {
      const w = await world();
      await route(w.a, w.ana, 'ACTIVE');
      const view = await service.preview(w.actor, w.a, w.ana, {
        targetTenantId: w.b,
        keepOrigin: true,
      });
      expect(view.openWork).toHaveLength(4);
      expect(view.openWork[2].items[0].required).toBe(false);
      expect(view.openWork[0].items).toEqual([]);
      expect(view.warnings).toEqual([]);
    });

    it('LIVE_CHAT_WILL_END when she attends a live chat and leaves the origin', async () => {
      const w = await world();
      const req = await botRequest(w.a, w.ana);
      const conversation = await db.chatbotConversation.create({
        data: { tenantId: w.a, conversationRef: `ref-${randomUUID()}` },
      });
      await db.chatbotLiveSession.create({
        data: {
          tenantId: w.a,
          requestId: req.id,
          conversationId: conversation.id,
          epoch: 1,
          state: 'ACTIVE',
          staffUserId: w.ana,
          startSeq: 1,
          activeAt: new Date(),
        },
      });
      const view = await service.preview(w.actor, w.a, w.ana, {
        targetTenantId: w.b,
        keepOrigin: false,
      });
      expect(view.warnings.map((x) => x.code)).toContain('LIVE_CHAT_WILL_END');
      const kept = await service.preview(w.actor, w.a, w.ana, {
        targetTenantId: w.b,
        keepOrigin: true,
      });
      expect(kept.warnings.map((x) => x.code)).not.toContain(
        'LIVE_CHAT_WILL_END',
      );
    });
  });

  // ── §3.3 move ───────────────────────────────────────────────────────────
  describe('move (§3.3)', () => {
    it('keepOrigin=false: origin memberships gone, target roles created, trail written', async () => {
      const w = await world();
      const { result } = await previewAndMove(w, w.ana);
      expect(result).toEqual(
        expect.objectContaining({
          userId: w.ana,
          fromTenantId: w.a,
          toTenantId: w.b,
          keepOrigin: false,
          reassigned: 0,
          kept: 0,
          movedBy: { id: w.actor, name: 'Gerente' },
        }),
      );
      expect(await rolesOf(w.ana, w.a)).toEqual([]);
      expect(await rolesOf(w.ana, w.b)).toEqual(['Cashier']);
      const trail = await db.staffMove.findUniqueOrThrow({
        where: { id: result.moveId },
      });
      expect(trail).toEqual(
        expect.objectContaining({
          userId: w.ana,
          fromTenantId: w.a,
          toTenantId: w.b,
          keepOrigin: false,
          fromRoleNames: ['Cashier'],
          toRoleNames: ['Cashier'],
          reason: 'Se dio de alta en Centro por error',
          movedById: w.actor,
        }),
      );
    });

    it('keepOrigin=true: she stays in the origin too', async () => {
      const w = await world();
      await previewAndMove(w, w.ana, { keepOrigin: true });
      expect(await rolesOf(w.ana, w.a)).toEqual(['Cashier']);
      expect(await rolesOf(w.ana, w.b)).toEqual(['Cashier']);
    });

    it('isMemberAlready: her role set in the target is replaced', async () => {
      const w = await world();
      await grant(w.ana, w.b, 'Vendedor');
      await grant(w.ana, w.b, 'Repartidor');
      const preview = await service.preview(w.actor, w.a, w.ana, {
        targetTenantId: w.b,
        keepOrigin: false,
      });
      expect(preview.currentTargetRoleIds.sort()).toEqual(
        [
          (await roleOf(w.b, 'Vendedor')).id,
          (await roleOf(w.b, 'Repartidor')).id,
        ].sort(),
      );
      await service.move({
        actorId: w.actor,
        originTenantId: w.a,
        userId: w.ana,
        idempotencyKey: randomUUID(),
        body: body(preview.token, w.b, [(await roleOf(w.b, 'Cashier')).id]),
      });
      expect(await rolesOf(w.ana, w.b)).toEqual(['Cashier']);
    });

    it('INSUFFICIENT_RANK in the target when she is a peer Manager there: no demotion', async () => {
      const w = await world();
      const stale = await service.preview(w.actor, w.a, w.ana, {
        targetTenantId: w.b,
        keepOrigin: false,
      });
      await grant(w.ana, w.b, 'Manager');
      const view = await service.eligibility(w.actor, w.a, w.ana, w.b);
      expect(view.canMove).toBe(false);
      expect(view.targets).toEqual([
        expect.objectContaining({
          canMoveHere: false,
          isMemberAlready: true,
          blockers: [expect.objectContaining({ code: 'INSUFFICIENT_RANK' })],
        }),
      ]);
      await expect(
        service.preview(w.actor, w.a, w.ana, {
          targetTenantId: w.b,
          keepOrigin: false,
        }),
      ).rejects.toMatchObject({
        status: 422,
        response: expect.objectContaining({ code: 'MOVE_BLOCKED' }),
      });
      // A token from before the grant no longer matches (blockers changed).
      const cashier = await roleOf(w.b, 'Cashier');
      await expect(
        service.move({
          actorId: w.actor,
          originTenantId: w.a,
          userId: w.ana,
          idempotencyKey: randomUUID(),
          body: body(stale.token, w.b, [cashier.id]),
        }),
      ).rejects.toMatchObject({ status: 409 });
      expect(await rolesOf(w.ana, w.b)).toEqual(['Manager']);
      expect(await rolesOf(w.ana, w.a)).toEqual(['Cashier']);
    });

    it('reassigns each kind; an omitted item is KEEP', async () => {
      const w = await world();
      // No default role edits quotations: the Manager of A gets update:Quotation.
      const updateQuotation = await db.permission.findUniqueOrThrow({
        where: { subject_action: { subject: 'Quotation', action: 'update' } },
      });
      await db.rolePermission.create({
        data: {
          roleId: (await roleOf(w.a, 'Manager')).id,
          permissionId: updateQuotation.id,
        },
      });
      const asCashier = await draftSale(w.a, w.ana);
      const asSeller = await draftSale(w.a, w.luis, w.ana);
      const kept = await draftSale(w.a, w.ana);
      const q = await quotation(w.a, w.ana);
      const active = await route(w.a, w.ana, 'ACTIVE');
      const req = await botRequest(w.a, w.ana);
      const { result } = await previewAndMove(w, w.ana, {
        resolutions: [
          {
            kind: 'DRAFT_SALE',
            id: asCashier.id,
            action: 'REASSIGN',
            toUserId: w.luis,
          },
          {
            kind: 'DRAFT_SALE',
            id: asSeller.id,
            action: 'REASSIGN',
            toUserId: w.actor,
          },
          {
            kind: 'QUOTATION',
            id: q.id,
            action: 'REASSIGN',
            toUserId: w.actor,
          },
          {
            kind: 'DELIVERY_ROUTE',
            id: active.id,
            action: 'REASSIGN',
            toUserId: w.driver,
          },
          {
            kind: 'CHATBOT_REQUEST',
            id: req.id,
            action: 'REASSIGN',
            toUserId: w.luis,
          },
        ],
      });
      expect(result.reassigned).toBe(5);
      expect(result.kept).toBe(1);
      const s1 = await db.sale.findUniqueOrThrow({
        where: { id: asCashier.id },
      });
      expect(s1.userId).toBe(w.luis);
      const s2 = await db.sale.findUniqueOrThrow({
        where: { id: asSeller.id },
      });
      expect([s2.userId, s2.sellerUserId]).toEqual([w.luis, w.actor]);
      expect(
        (await db.sale.findUniqueOrThrow({ where: { id: kept.id } })).userId,
      ).toBe(w.ana);
      expect(
        (await db.quotation.findUniqueOrThrow({ where: { id: q.id } }))
          .sellerUserId,
      ).toBe(w.actor);
      expect(
        (await db.deliveryRoute.findUniqueOrThrow({ where: { id: active.id } }))
          .driverUserId,
      ).toBe(w.driver);
      const r = await db.chatbotRequest.findUniqueOrThrow({
        where: { id: req.id },
      });
      expect(r).toEqual(
        expect.objectContaining({
          assigneeUserId: w.luis,
          assigneeDisplayName: 'Luis',
          version: req.version + 1,
        }),
      );
      expect(r.claimedAt!.getTime()).toBeGreaterThanOrEqual(
        req.claimedAt!.getTime(),
      );
      const event = await db.chatbotRequestEvent.findFirstOrThrow({
        where: { requestId: req.id, type: 'REASSIGNED' },
      });
      expect(event).toEqual(
        expect.objectContaining({ actorId: w.actor, version: req.version + 1 }),
      );
    });

    it('422 ACTIVE_ROUTE_REQUIRES_REASSIGN when an ACTIVE route is omitted or KEEP', async () => {
      const w = await world();
      const active = await route(w.a, w.ana, 'ACTIVE');
      for (const resolutions of [
        [],
        [
          {
            kind: 'DELIVERY_ROUTE' as const,
            id: active.id,
            action: 'KEEP' as const,
          },
        ],
      ])
        await expect(
          previewAndMove(w, w.ana, { resolutions }),
        ).rejects.toMatchObject({
          status: 422,
          response: expect.objectContaining({
            code: 'ACTIVE_ROUTE_REQUIRES_REASSIGN',
            kind: 'DELIVERY_ROUTE',
            id: active.id,
          }),
        });
      expect(await rolesOf(w.ana, w.a)).toEqual(['Cashier']);
    });

    it('400 INVALID_REASSIGNEE for someone outside the candidates', async () => {
      const w = await world();
      const draft = await draftSale(w.a, w.ana);
      await expect(
        previewAndMove(w, w.ana, {
          resolutions: [
            {
              kind: 'DRAFT_SALE',
              id: draft.id,
              action: 'REASSIGN',
              toUserId: w.driver,
            },
          ],
        }),
      ).rejects.toMatchObject({
        status: 400,
        response: expect.objectContaining({
          code: 'INVALID_REASSIGNEE',
          kind: 'DRAFT_SALE',
          id: draft.id,
        }),
      });
    });

    it('400 TARGET_ROLES_REQUIRED, 400 ROLE_TENANT_MISMATCH, 403 ROLE_NOT_GRANTABLE, 400 INVALID_ARGUMENT', async () => {
      const w = await world();
      const strong = await db.role.create({
        data: { tenantId: w.b, name: 'Dueño' },
      });
      const roleUpdate = await db.permission.findUniqueOrThrow({
        where: { subject_action: { subject: 'Role', action: 'update' } },
      });
      await db.rolePermission.create({
        data: { roleId: strong.id, permissionId: roleUpdate.id },
      });
      const preview = await service.preview(w.actor, w.a, w.ana, {
        targetTenantId: w.b,
        keepOrigin: false,
      });
      const attempt = (
        roleIds: string[],
        extra: Partial<StaffMoveRequest> = {},
      ) =>
        service.move({
          actorId: w.actor,
          originTenantId: w.a,
          userId: w.ana,
          idempotencyKey: randomUUID(),
          body: body(preview.token, w.b, roleIds, extra),
        });
      await expect(attempt([])).rejects.toMatchObject({
        status: 400,
        response: expect.objectContaining({ code: 'TARGET_ROLES_REQUIRED' }),
      });
      await expect(
        attempt([(await roleOf(w.a, 'Cashier')).id]),
      ).rejects.toMatchObject({
        status: 400,
        response: expect.objectContaining({ code: 'ROLE_TENANT_MISMATCH' }),
      });
      await expect(attempt([strong.id])).rejects.toMatchObject({
        status: 403,
        response: expect.objectContaining({ code: 'ROLE_NOT_GRANTABLE' }),
      });
      await expect(
        attempt([(await roleOf(w.b, 'Cashier')).id], { reason: '  x ' }),
      ).rejects.toMatchObject({
        status: 400,
        response: expect.objectContaining({ code: 'INVALID_ARGUMENT' }),
      });
      await expect(
        service.move({
          actorId: w.actor,
          originTenantId: w.a,
          userId: w.ana,
          idempotencyKey: undefined,
          body: body(preview.token, w.b, [strong.id]),
        }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'IDEMPOTENCY_KEY_REQUIRED' }),
      });
      await expect(
        service.move({
          actorId: w.actor,
          originTenantId: w.a,
          userId: w.ana,
          idempotencyKey: 'k'.repeat(201),
          body: body(preview.token, w.b, [strong.id]),
        }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'IDEMPOTENCY_KEY_TOO_LONG' }),
      });
      expect(await rolesOf(w.ana, w.a)).toEqual(['Cashier']);
      expect(await rolesOf(w.ana, w.b)).toEqual([]);
    });

    it('the same Idempotency-Key replays the same 201; another body is IDEMPOTENCY_KEY_REUSED', async () => {
      const w = await world();
      const key = randomUUID();
      const preview = await service.preview(w.actor, w.a, w.ana, {
        targetTenantId: w.b,
        keepOrigin: false,
      });
      const cashier = (await roleOf(w.b, 'Cashier')).id;
      const request = body(preview.token, w.b, [cashier]);
      const input = {
        actorId: w.actor,
        originTenantId: w.a,
        userId: w.ana,
        idempotencyKey: key,
      };
      const first = await service.move({ ...input, body: request });
      const again = await service.move({ ...input, body: { ...request } });
      expect(again).toEqual(first);
      expect(await db.staffMove.count({ where: { userId: w.ana } })).toBe(1);
      await expect(
        service.move({
          ...input,
          body: { ...request, reason: 'Otro motivo distinto' },
        }),
      ).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({ code: 'IDEMPOTENCY_KEY_REUSED' }),
      });
    });

    it('409 CONFLICT with changed when the open work or the blockers changed after the preview', async () => {
      const w = await world();
      const preview = await service.preview(w.actor, w.a, w.ana, {
        targetTenantId: w.b,
        keepOrigin: false,
      });
      const cashier = (await roleOf(w.b, 'Cashier')).id;
      await draftSale(w.a, w.ana);
      await expect(
        service.move({
          actorId: w.actor,
          originTenantId: w.a,
          userId: w.ana,
          idempotencyKey: randomUUID(),
          body: body(preview.token, w.b, [cashier]),
        }),
      ).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({
          code: 'CONFLICT',
          changed: ['openWork'],
        }),
      });
      const again = await service.preview(w.actor, w.a, w.ana, {
        targetTenantId: w.b,
        keepOrigin: false,
      });
      await openTill(w.a, w.ana);
      await expect(
        service.move({
          actorId: w.actor,
          originTenantId: w.a,
          userId: w.ana,
          idempotencyKey: randomUUID(),
          body: body(again.token, w.b, [cashier]),
        }),
      ).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({
          code: 'CONFLICT',
          changed: ['blockers'],
        }),
      });
      expect(await rolesOf(w.ana, w.a)).toEqual(['Cashier']);
    });

    it('409 MOVE_TOKEN_EXPIRED after 10 minutes; 400 MOVE_TOKEN_INVALID for a forged token', async () => {
      const w = await world();
      const issued = new Date(Date.now() - 11 * 60_000);
      const preview = await service.preview(
        w.actor,
        w.a,
        w.ana,
        { targetTenantId: w.b, keepOrigin: false },
        issued,
      );
      const cashier = (await roleOf(w.b, 'Cashier')).id;
      const input = { actorId: w.actor, originTenantId: w.a, userId: w.ana };
      await expect(
        service.move({
          ...input,
          idempotencyKey: randomUUID(),
          body: body(preview.token, w.b, [cashier]),
        }),
      ).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({ code: 'MOVE_TOKEN_EXPIRED' }),
      });
      await expect(
        service.move({
          ...input,
          idempotencyKey: randomUUID(),
          body: body('forged', w.b, [cashier]),
        }),
      ).rejects.toMatchObject({
        status: 400,
        response: expect.objectContaining({ code: 'MOVE_TOKEN_INVALID' }),
      });
    });

    it('a failure after the first write rolls everything back (memberships and work rows)', async () => {
      const w = await world();
      const draft = await draftSale(w.a, w.ana);
      jest
        .spyOn(StaffMoveService.prototype as never, 'record' as never)
        .mockRejectedValueOnce(new Error('boom') as never);
      await expect(
        previewAndMove(w, w.ana, {
          resolutions: [
            {
              kind: 'DRAFT_SALE',
              id: draft.id,
              action: 'REASSIGN',
              toUserId: w.luis,
            },
          ],
        }),
      ).rejects.toThrow('boom');
      expect(await rolesOf(w.ana, w.a)).toEqual(['Cashier']);
      expect(await rolesOf(w.ana, w.b)).toEqual([]);
      expect(
        (await db.sale.findUniqueOrThrow({ where: { id: draft.id } })).userId,
      ).toBe(w.ana);
      expect(await db.staffMove.count({ where: { userId: w.ana } })).toBe(0);
    });

    it('waits for a membership edit holding the user lock and re-checks after it (409 CONFLICT blockers)', async () => {
      const w = await world();
      const preview = await service.preview(w.actor, w.a, w.ana, {
        targetTenantId: w.b,
        keepOrigin: false,
      });
      const cashier = (await roleOf(w.b, 'Cashier')).id;
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      // The membership service's lock: users FOR UPDATE, then the DELETE.
      const edit = db.$transaction(async (tx) => {
        await tx.$queryRaw(
          Prisma.sql`SELECT "id" FROM "users" WHERE "id" = ${w.ana} FOR UPDATE`,
        );
        locked();
        await held;
        await tx.tenantMembership.deleteMany({
          where: { userId: w.ana, tenantId: w.a },
        });
      });
      await isLocked;
      const move = service.move({
        actorId: w.actor,
        originTenantId: w.a,
        userId: w.ana,
        idempotencyKey: randomUUID(),
        body: body(preview.token, w.b, [cashier]),
      });
      await new Promise((r) => setTimeout(r, 300));
      release();
      await edit;
      await expect(move).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({
          code: 'CONFLICT',
          changed: expect.arrayContaining(['blockers']),
        }),
      });
      expect(await rolesOf(w.ana, w.b)).toEqual([]);
    });

    it('a reassignee removed from the origin while the move runs: 409 CONFLICT openWork, nothing written', async () => {
      const w = await world();
      const draft = await draftSale(w.a, w.ana);
      const preview = await service.preview(w.actor, w.a, w.ana, {
        targetTenantId: w.b,
        keepOrigin: false,
      });
      const cashier = (await roleOf(w.b, 'Cashier')).id;
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      // Luis's membership removal (the membership service's lock on HIS row),
      // still uncommitted when the move reads the candidates.
      const removal = db.$transaction(async (tx) => {
        await tx.$queryRaw(
          Prisma.sql`SELECT "id" FROM "users" WHERE "id" = ${w.luis} FOR UPDATE`,
        );
        await tx.tenantMembership.deleteMany({
          where: { userId: w.luis, tenantId: w.a },
        });
        locked();
        await held;
      });
      await isLocked;
      const move = service.move({
        actorId: w.actor,
        originTenantId: w.a,
        userId: w.ana,
        idempotencyKey: randomUUID(),
        body: body(preview.token, w.b, [cashier], {
          resolutions: [
            {
              kind: 'DRAFT_SALE',
              id: draft.id,
              action: 'REASSIGN',
              toUserId: w.luis,
            },
          ],
        }),
      });
      await new Promise((r) => setTimeout(r, 300));
      release();
      await removal;
      await expect(move).rejects.toMatchObject({
        status: 409,
        response: expect.objectContaining({
          code: 'CONFLICT',
          changed: ['openWork'],
        }),
      });
      expect(
        (await db.sale.findUniqueOrThrow({ where: { id: draft.id } })).userId,
      ).toBe(w.ana);
      expect(await rolesOf(w.ana, w.a)).toEqual(['Cashier']);
      expect(await rolesOf(w.ana, w.b)).toEqual([]);
    });
  });

  // ── phase 4: reads and notices (§3.3 step 6, §3.5) ──────────────────────
  describe('phase 4 — GET /users/:userId/moves and STAFF_MOVED (§3.5)', () => {
    /** A move of `userId` from `origin` to `target` by `actor` (Cashier there). */
    async function moveBetween(
      actor: string,
      origin: string,
      target: string,
      userId: string,
      extra: Partial<StaffMoveRequest> = {},
    ) {
      const preview = await service.preview(actor, origin, userId, {
        targetTenantId: target,
        keepOrigin: extra.keepOrigin ?? false,
      });
      const cashier = await roleOf(target, 'Cashier');
      return service.move({
        actorId: actor,
        originTenantId: origin,
        userId,
        idempotencyKey: randomUUID(),
        body: body(preview.token, target, [cashier.id], extra),
      });
    }

    const nameOf = async (tenantId: string) =>
      (await db.tenant.findUniqueOrThrow({ where: { id: tenantId } })).name;

    /** Drains the notify outbox rows of these branches (bounded). */
    async function deliverNotices(tenantIds: string[]) {
      const consumer = new ChatbotRequestNotifyConsumer(
        db as unknown as PrismaService,
        { publishCreated: async () => undefined },
        () => new Date(),
        25,
        3,
      );
      for (let i = 0; i < 200; i++) {
        const pending = await db.outboxEvent.count({
          where: {
            tenantId: { in: tenantIds },
            eventType: 'chatbot_request.notify',
            status: 'PENDING',
          },
        });
        if (pending === 0) return;
        if (!(await consumer.processOne())) return;
      }
    }

    const noticesOf = async (tenantId: string) =>
      (
        await db.notification.findMany({
          where: { tenantId, type: 'STAFF_MOVED' },
        })
      ).map((n) => ({
        userId: n.userId,
        payload: n.payload as Record<string, unknown>,
      }));

    it('history: the moves of the person touching the session branch, newest first, in the §3.5 shape', async () => {
      const w = await world();
      const sur = await branch('Sur');
      await grant(w.actor, sur, 'Manager');
      const first = await moveBetween(w.actor, w.a, w.b, w.ana);
      const draft = await draftSale(w.b, w.ana);
      const preview = await service.preview(w.actor, w.b, w.ana, {
        targetTenantId: sur,
        keepOrigin: true,
      });
      const second = await service.move({
        actorId: w.actor,
        originTenantId: w.b,
        userId: w.ana,
        idempotencyKey: randomUUID(),
        body: body(preview.token, sur, [(await roleOf(sur, 'Cashier')).id], {
          keepOrigin: true,
          reason: 'Apoyo en Sur',
        }),
      });
      expect(second.kept).toBe(1);
      expect(draft.id).toBeDefined();

      const inNorte = await service.history(w.b, w.ana);
      expect(inNorte.items.map((i) => i.id)).toEqual([
        second.moveId,
        first.moveId,
      ]);
      expect(inNorte.items[1]).toEqual({
        id: first.moveId,
        from: { tenantId: w.a, name: await nameOf(w.a) },
        to: { tenantId: w.b, name: await nameOf(w.b) },
        keepOrigin: false,
        fromRoleNames: ['Cashier'],
        toRoleNames: ['Cashier'],
        reason: 'Se dio de alta en Centro por error',
        reassigned: 0,
        kept: 0,
        movedAt: first.movedAt,
        movedBy: { id: w.actor, name: 'Gerente' },
      });
      expect(inNorte.items[0]).toEqual(
        expect.objectContaining({
          from: { tenantId: w.b, name: await nameOf(w.b) },
          to: { tenantId: sur, name: await nameOf(sur) },
          keepOrigin: true,
          reason: 'Apoyo en Sur',
          reassigned: 0,
          kept: 1,
        }),
      );
      // No idempotency key (or the stored request) is ever exposed.
      expect(Object.keys(inNorte.items[0]).sort()).toEqual(
        [
          'from',
          'fromRoleNames',
          'id',
          'keepOrigin',
          'kept',
          'movedAt',
          'movedBy',
          'reason',
          'reassigned',
          'to',
          'toRoleNames',
        ].sort(),
      );
    });

    it('history never shows a move between two other branches', async () => {
      const w = await world();
      const sur = await branch('Sur');
      await grant(w.actor, sur, 'Manager');
      const first = await moveBetween(w.actor, w.a, w.b, w.ana);
      const later = await moveBetween(w.actor, w.b, sur, w.ana);
      // From Centro only Centro → Norte; Norte → Sur does not touch Centro.
      expect(
        (await service.history(w.a, w.ana)).items.map((i) => i.id),
      ).toEqual([first.moveId]);
      expect(
        (await service.history(sur, w.ana)).items.map((i) => i.id),
      ).toEqual([later.moveId]);
      // A person never moved through the branch: empty, not an error.
      expect(await service.history(w.a, w.luis)).toEqual({ items: [] });
      const other = await branch('Otra');
      expect(await service.history(other, w.ana)).toEqual({ items: [] });
    });

    it('STAFF_MOVED: one outbox row per branch in the move transaction; delivered to move:User holders of each branch and to the moved person in the target', async () => {
      const w = await world();
      const norteManager = await person('Gerente Norte', [[w.b, 'Manager']]);
      const result = await moveBetween(w.actor, w.a, w.b, w.ana);
      const rows = await db.outboxEvent.findMany({
        where: {
          tenantId: { in: [w.a, w.b] },
          eventType: 'chatbot_request.notify',
        },
      });
      expect(
        rows
          .map((r) => ({
            tenantId: r.tenantId,
            side: (r.payload as { side: string }).side,
            type: (r.payload as { type: string }).type,
            dedupKey: (r.payload as { dedupKey: string }).dedupKey,
          }))
          .sort((x, y) => x.side.localeCompare(y.side)),
      ).toEqual([
        {
          tenantId: w.a,
          side: 'ORIGIN',
          type: 'STAFF_MOVED',
          dedupKey: `staff-moved:${result.moveId}`,
        },
        {
          tenantId: w.b,
          side: 'TARGET',
          type: 'STAFF_MOVED',
          dedupKey: `staff-moved:${result.moveId}`,
        },
      ]);

      await deliverNotices([w.a, w.b]);
      const origin = await noticesOf(w.a);
      // Centro: only move:User holders (the Cashiers do not hold it).
      expect(origin.map((n) => n.userId)).toEqual([w.actor]);
      expect(origin[0].payload).toEqual(
        expect.objectContaining({
          side: 'ORIGIN',
          moveId: result.moveId,
          userId: w.ana,
          userName: 'Ana López',
          fromBranchName: await nameOf(w.a),
          toBranchName: await nameOf(w.b),
          movedByName: 'Gerente',
          reason: 'Se dio de alta en Centro por error',
        }),
      );
      expect(origin[0].payload.self).toBeUndefined();
      const target = await noticesOf(w.b);
      expect(target.map((n) => n.userId).sort()).toEqual(
        [w.actor, norteManager, w.ana].sort(),
      );
      expect(target.find((n) => n.userId === w.ana)?.payload.self).toBe(true);

      // Delivered once: a replayed row never notifies twice.
      await db.outboxEvent.updateMany({
        where: { id: { in: rows.map((r) => r.id) } },
        data: { status: 'PENDING' },
      });
      await deliverNotices([w.a, w.b]);
      expect((await noticesOf(w.b)).length).toBe(3);
    });

    it('an idempotent replay writes no second notice; a rolled-back move writes none', async () => {
      const w = await world();
      const key = randomUUID();
      const cashier = (await roleOf(w.b, 'Cashier')).id;
      const first = await previewAndMove(w, w.ana, {}, key);
      const count = () =>
        db.outboxEvent.count({
          where: {
            tenantId: { in: [w.a, w.b] },
            eventType: 'chatbot_request.notify',
          },
        });
      expect(await count()).toBe(2);
      // Replay of Ana's move: same key, same body → the same 201, no notice.
      const replay = await service.move({
        actorId: w.actor,
        originTenantId: w.a,
        userId: w.ana,
        idempotencyKey: key,
        body: body(first.preview.token, w.b, [cashier]),
      });
      expect(replay).toEqual(first.result);
      expect(await count()).toBe(2);
      const preview = await service.preview(w.actor, w.a, w.luis, {
        targetTenantId: w.b,
        keepOrigin: false,
      });
      jest
        .spyOn(
          StaffMoveService.prototype as unknown as {
            record: (...args: unknown[]) => Promise<void>;
          },
          'record',
        )
        .mockRejectedValueOnce(new Error('trail write failed'));
      await expect(
        service.move({
          actorId: w.actor,
          originTenantId: w.a,
          userId: w.luis,
          idempotencyKey: randomUUID(),
          body: body(preview.token, w.b, [cashier]),
        }),
      ).rejects.toThrow('trail write failed');
      expect(await count()).toBe(2);
    });
  });
});

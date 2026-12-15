import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';
import { PermissionsGuard } from '../../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { TenantContextGuard } from '../../shared/tenant/tenant-context.guard';
import { PERMISSIONS_KEY } from '../../auth/authorization/decorators/require-permissions.decorator';
import type { AuthenticatedUser } from '../../auth/interfaces/jwt-payload.interface';
import { StaffMoveService } from '../application/staff-move.service';
import { StaffMoveTokenSigner } from '../domain/staff-move-token';
import { StaffMovesController } from './staff-moves.controller';

const user: AuthenticatedUser = {
  userId: 'actor',
  email: 'a@x.invalid',
  tenantId: 'centro',
  tenantSlug: 'centro',
  isSuperAdmin: false,
};

describe('StaffMovesController (doc 80 §3)', () => {
  const perms = (method: keyof StaffMovesController) =>
    Reflect.getMetadata(
      PERMISSIONS_KEY,
      StaffMovesController.prototype[method] as object,
    ) as unknown;

  it('guards: read:TenantMembership for eligibility / preview, move:User for the move', () => {
    expect(perms('eligibility')).toEqual([['read', 'TenantMembership']]);
    expect(perms('preview')).toEqual([['read', 'TenantMembership']]);
    expect(perms('move')).toEqual([['move', 'User']]);
  });

  it('phase 4 — GET /users/:userId/moves: read:TenantMembership in the session branch, no-store, origin from the JWT', async () => {
    expect(perms('history')).toEqual([['read', 'TenantMembership']]);
    const headers = Reflect.getMetadata(
      '__headers__',
      StaffMovesController.prototype.history as object,
    ) as unknown;
    expect(headers).toEqual([{ name: 'Cache-Control', value: 'no-store' }]);
    const moves = { history: jest.fn().mockResolvedValue({ items: [] }) };
    const controller = new StaffMovesController(
      moves as unknown as StaffMoveService,
    );
    await expect(controller.history('ana', user)).resolves.toEqual({
      items: [],
    });
    expect(moves.history).toHaveBeenCalledWith('centro', 'ana');
  });

  it('phase 4 polish — GET /users/:userId/moves: a malformed userId → 400 before the service (never a 500)', async () => {
    const moves = { history: jest.fn().mockResolvedValue({ items: [] }) };
    const allow = {
      canActivate: (ctx: ExecutionContext) => {
        ctx.switchToHttp().getRequest<{ user?: AuthenticatedUser }>().user =
          user;
        return true;
      },
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [StaffMovesController],
      providers: [{ provide: StaffMoveService, useValue: moves }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(allow)
      .overrideGuard(TenantContextGuard)
      .useValue(allow)
      .overrideGuard(PermissionsGuard)
      .useValue(allow)
      .compile();
    const app: INestApplication = moduleRef.createNestApplication();
    await app.init();
    try {
      const server = app.getHttpServer() as App;
      for (const bad of ['not-a-uuid', '123', "1' OR '1'='1"]) {
        const res = await request(server).get(
          `/users/${encodeURIComponent(bad)}/moves`,
        );
        expect(res.status).toBe(400);
      }
      expect(moves.history).not.toHaveBeenCalled();
      const id = '3f2c1d8e-9b7a-4c5d-8e6f-1a2b3c4d5e6f';
      await request(server).get(`/users/${id}/moves`).expect(200);
      expect(moves.history).toHaveBeenCalledWith('centro', id);
    } finally {
      await app.close();
    }
  });

  it('passes the JWT mover and origin; keepOrigin defaults to false', async () => {
    const moves = {
      eligibility: jest.fn().mockResolvedValue({}),
      preview: jest.fn().mockResolvedValue({}),
      move: jest.fn().mockResolvedValue({}),
    };
    const controller = new StaffMovesController(
      moves as unknown as StaffMoveService,
    );
    await controller.eligibility('ana', { targetTenantId: 'norte' }, user);
    expect(moves.eligibility).toHaveBeenCalledWith(
      'actor',
      'centro',
      'ana',
      'norte',
    );
    await controller.preview('ana', { targetTenantId: 'norte' }, user);
    expect(moves.preview).toHaveBeenCalledWith('actor', 'centro', 'ana', {
      targetTenantId: 'norte',
      keepOrigin: false,
    });
    await controller.move(
      'ana',
      {
        token: 't',
        targetTenantId: 'norte',
        targetRoleIds: ['r'],
        reason: 'motivo',
      },
      'key-1',
      user,
    );
    expect(moves.move).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'actor',
        originTenantId: 'centro',
        userId: 'ana',
        idempotencyKey: 'key-1',
        body: expect.objectContaining({ keepOrigin: false }),
      }),
    );
  });
});

describe('StaffMoveService — concurrency (doc 80 §3.3)', () => {
  it.each([
    ['a deadlock', new Error('ERROR: deadlock detected (40P01)')],
    [
      'a transaction timeout (P2028)',
      new Prisma.PrismaClientKnownRequestError('timeout', {
        code: 'P2028',
        clientVersion: 'test',
      }),
    ],
    [
      'a lock timeout',
      new Error('canceling statement due to lock timeout (55P03)'),
    ],
  ])('%s → 409 CONCURRENT_UPDATE_CONFLICT', async (_name, failure) => {
    const prisma = { $transaction: jest.fn().mockRejectedValue(failure) };
    const service = new StaffMoveService(
      prisma as never,
      {} as never,
      new StaffMoveTokenSigner('s'),
    );
    await expect(
      service.move({
        actorId: 'actor',
        originTenantId: 'centro',
        userId: 'ana',
        idempotencyKey: 'k',
        body: {
          token: 't',
          targetTenantId: 'norte',
          keepOrigin: false,
          targetRoleIds: ['r'],
          reason: 'motivo',
        },
      }),
    ).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({
        code: 'CONCURRENT_UPDATE_CONFLICT',
      }),
    });
  });
});

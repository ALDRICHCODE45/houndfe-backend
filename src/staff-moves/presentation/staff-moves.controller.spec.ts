import { Prisma } from '@prisma/client';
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

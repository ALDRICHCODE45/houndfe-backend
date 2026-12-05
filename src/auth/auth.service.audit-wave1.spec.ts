/**
 * ROLES-08 — a user with several roles in ONE sucursal has one membership row
 * per role. Login and /auth/me must list each sucursal once, and a single
 * distinct sucursal logs in directly (no /select-tenant with duplicate rows).
 */
import type { ConfigService } from '@nestjs/config';
import type { JwtService } from '@nestjs/jwt';
import { AuthService } from './auth.service';
import type { IUserRepository } from './domain/user.repository';
import type { CaslAbilityFactory } from './authorization/casl-ability.factory';
import type { PrismaService } from '../shared/prisma/prisma.service';
import type { LoginOtpService } from './login-otp.service';
import type { User } from './domain/user.entity';

const centro = { id: 't-1', name: 'Centro', slug: 'centro', isActive: true };
const norte = { id: 't-2', name: 'Norte', slug: 'norte', isActive: true };

function setup(
  memberships: Array<{ tenant: typeof centro }>,
  opts: { isActive?: boolean; passwordOk?: boolean } = {},
) {
  const user = {
    id: 'user-1',
    email: { value: 'ana@example.test' },
    hashedPassword: {
      compare: jest.fn().mockResolvedValue(opts.passwordOk ?? true),
    },
    isActive: opts.isActive ?? true,
    toResponse: () => ({
      id: 'user-1',
      email: 'ana@example.test',
      name: 'Ana',
    }),
    updateRefreshToken: jest.fn(),
  } as unknown as User;
  const userRepo = {
    findByEmail: jest.fn().mockResolvedValue(user),
    findById: jest.fn().mockResolvedValue(user),
    save: jest.fn(),
  };
  const prisma = {
    tenantMembership: { findMany: jest.fn().mockResolvedValue(memberships) },
    role: { findFirst: jest.fn().mockResolvedValue(null) },
  };
  const jwt = { signAsync: jest.fn().mockResolvedValue('signed') };
  const config = {
    get: (k: string, fallback?: string) =>
      k === 'NODE_ENV' ? 'development' : fallback,
    getOrThrow: (k: string) => k,
  } as unknown as ConfigService;
  const service = new AuthService(
    userRepo as unknown as IUserRepository,
    jwt as unknown as JwtService,
    config,
    {} as CaslAbilityFactory,
    prisma as unknown as PrismaService,
    {} as LoginOtpService,
  );
  return { service, jwt };
}

describe('AuthService — ROLES-08 multi-role memberships', () => {
  const login = { email: 'ana@example.test', password: 'Current123!' };

  it('two roles in one sucursal log in directly with that sucursal once', async () => {
    const { service, jwt } = setup([{ tenant: centro }, { tenant: centro }]);
    const result = await service.login(login);
    expect(result).toMatchObject({
      requiresTenantSelection: false,
      tenants: [{ id: 't-1', name: 'Centro', slug: 'centro' }],
    });
    expect(jwt.signAsync).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 't-1' }),
      expect.any(Object),
    );
  });

  it('two sucursales (one with two roles) still ask to choose, listing each once', async () => {
    const { service } = setup([
      { tenant: centro },
      { tenant: norte },
      { tenant: centro },
    ]);
    const result = await service.login(login);
    expect(result).toMatchObject({
      requiresTenantSelection: true,
      tenants: [
        { id: 't-1', name: 'Centro', slug: 'centro' },
        { id: 't-2', name: 'Norte', slug: 'norte' },
      ],
    });
  });

  it('GET /auth/me lists each sucursal once', async () => {
    const { service } = setup([{ tenant: centro }, { tenant: centro }]);
    const profile = await service.getProfile('user-1', 't-1');
    expect(profile.memberships).toEqual([
      { id: 't-1', name: 'Centro', slug: 'centro' },
    ]);
    expect(profile.tenant).toEqual({
      id: 't-1',
      name: 'Centro',
      slug: 'centro',
    });
  });
});

describe('AuthService — ADMIN-SISTEMA-03 deactivated account on login', () => {
  const login = { email: 'ana@example.test', password: 'Current123!' };

  it('correct password on a deactivated account → USER_INACTIVE, no tokens', async () => {
    const { service, jwt } = setup([{ tenant: centro }], { isActive: false });
    await expect(service.login(login)).rejects.toMatchObject({
      code: 'USER_INACTIVE',
    });
    expect(jwt.signAsync).not.toHaveBeenCalled();
  });

  it('wrong password on a deactivated account stays INVALID_CREDENTIALS (no leak)', async () => {
    const { service } = setup([{ tenant: centro }], {
      isActive: false,
      passwordOk: false,
    });
    await expect(service.login(login)).rejects.toMatchObject({
      code: 'INVALID_CREDENTIALS',
    });
  });
});

/**
 * AuthService - Application layer (Use Cases).
 *
 * Orchestrates authentication domain logic and infrastructure.
 *
 * RESPONSIBILITIES:
 * - Receive DTOs from controller
 * - Translate to domain operations
 * - Coordinate with repository and JWT service
 * - Return results
 *
 * DOES NOT contain business logic (that's in User entity and VOs).
 */
import {
  ForbiddenException,
  Inject,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { hashRefreshToken, verifyRefreshToken } from './refresh-token-hash';
import type { IUserRepository } from './domain/user.repository';
import { USER_REPOSITORY } from './domain/user.repository';
import { User } from './domain/user.entity';
import { Email } from './domain/value-objects/email.value-object';
import { HashedPassword } from './domain/value-objects/hashed-password.value-object';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import {
  InvalidCredentialsError,
  UserInactiveError,
  EntityAlreadyExistsError,
  EntityNotFoundError,
} from '../shared/domain/domain-error';
import type { JwtTokenPayload } from './interfaces/jwt-payload.interface';
import type ms from 'ms';
import {
  CaslAbilityFactory,
  type EffectivePermission,
} from './authorization/casl-ability.factory';
import { PrismaService } from '../shared/prisma/prisma.service';
import type { AuthenticatedUser } from './interfaces/jwt-payload.interface';
import type { SelectTenantDto } from './dto/select-tenant.dto';
import type { SwitchTenantDto } from './dto/switch-tenant.dto';
import { LoginOtpService, type LoginOtpEnvelope } from './login-otp.service';
import { isFinalJwtPayload } from './infrastructure/strategies/jwt.strategy';
import {
  findMembershipMove,
  membershipMovedError,
} from './authorization/membership-moved';
import type { VerifyLoginOtpDto } from './dto/verify-login-otp.dto';
import type { ResendLoginOtpDto } from './dto/resend-login-otp.dto';

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
}

export type RegistrationResponse = { user: ReturnType<User['toResponse']> };

export interface AuthResponse extends AuthTokens {
  user: ReturnType<User['toResponse']>;
}

export interface TenantSummary {
  id: string;
  name: string;
  slug: string;
}

export interface LoginSuccessResponse extends AuthTokens {
  requiresTenantSelection: false;
  user: ReturnType<User['toResponse']>;
  tenants: TenantSummary[];
}

export interface LoginTenantSelectionResponse {
  requiresTenantSelection: true;
  user: ReturnType<User['toResponse']>;
  tenants: TenantSummary[];
  tempToken: string;
  expiresIn: 300;
}

export type LoginResponse = LoginSuccessResponse | LoginTenantSelectionResponse;

type AuthContext = {
  tenantId: string | null;
  tenantSlug: string | null;
  isSuperAdmin: boolean;
};

type TenantSelectionTokenPayload = {
  sub: string;
  email: string;
  purpose: 'tenant-selection';
  authProof: 'password-email-otp-v1' | 'password-development-v1';
};

export interface UserPermissionsResponse {
  permissions: EffectivePermission[];
  permissionCodes: string[];
}

/**
 * SMOKE-02 — refresh additively returns the caller's CURRENT permissions
 * (same shape as GET /auth/me/permissions) so grants/revocations made after
 * login reach the session without a re-login.
 */
export interface RefreshResponse extends AuthTokens, UserPermissionsResponse {
  user: ReturnType<User['toResponse']>;
}

/** First membership per tenant id, preserving order (ROLES-08). */
function uniqueByTenant<T extends { tenant: { id: string } }>(rows: T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.tenant.id)) return false;
    seen.add(row.tenant.id);
    return true;
  });
}

@Injectable()
export class AuthService {
  constructor(
    @Inject(USER_REPOSITORY)
    private readonly userRepo: IUserRepository,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly caslAbilityFactory: CaslAbilityFactory,
    private readonly prisma: PrismaService,
    private readonly loginOtp: LoginOtpService,
  ) {}

  async register(dto: RegisterDto): Promise<RegistrationResponse> {
    const email = Email.create(dto.email);

    const exists = await this.userRepo.existsByEmail(email);
    if (exists) throw new EntityAlreadyExistsError('User', dto.email);

    const hashedPassword = await HashedPassword.fromPlain(dto.password);

    const user = User.create({
      id: crypto.randomUUID(),
      email,
      hashedPassword,
      name: dto.name,
    });

    const saved = await this.userRepo.save(user);
    return { user: saved.toResponse() };
  }

  async login(dto: LoginDto): Promise<LoginOtpEnvelope | LoginResponse> {
    const email = Email.create(dto.email);
    const user = await this.userRepo.findByEmail(email);

    if (!user) throw new InvalidCredentialsError();

    const isPasswordValid = await user.hashedPassword.compare(dto.password);
    if (!isPasswordValid) throw new InvalidCredentialsError();

    if (!user.isActive) {
      // ADMIN-SISTEMA-03: only AFTER the password matched, so a wrong
      // password never learns whether the account exists or is deactivated.
      throw new UserInactiveError();
    }

    if (this.configService.get<string>('NODE_ENV') === 'development') {
      return this.completeLogin(user, 'password-development-v1');
    }

    return this.loginOtp.issue(user.id);
  }

  async verifyLoginOtp(dto: VerifyLoginOtpDto): Promise<LoginResponse> {
    // Verification consumes the challenge before any session or pending token.
    const identity = await this.loginOtp.verify(dto.challengeId, dto.code);
    const user = await this.userRepo.findById(identity.id);
    if (!user || !user.isActive || user.email.value !== identity.email) {
      throw new InvalidCredentialsError();
    }
    return this.completeLogin(user);
  }

  resendLoginOtp(dto: ResendLoginOtpDto): Promise<LoginOtpEnvelope> {
    return this.loginOtp.resend(dto.challengeId);
  }

  private async completeLogin(
    user: User,
    authProof: TenantSelectionTokenPayload['authProof'] = 'password-email-otp-v1',
  ): Promise<LoginResponse> {
    const memberships = await this.prisma.tenantMembership.findMany({
      where: { userId: user.id },
      include: {
        tenant: true,
        role: true,
      },
    });

    // ROLES-08: one membership row per role — collapse to one per sucursal.
    const activeMemberships = uniqueByTenant(
      memberships.filter((m) => m.tenant.isActive),
    );
    const tenants = activeMemberships.map((m) => ({
      id: m.tenant.id,
      name: m.tenant.name,
      slug: m.tenant.slug,
    }));

    const hasGlobalSuperAdminRole = await this.prisma.role.findFirst({
      where: {
        tenantId: null,
        tenantMemberships: {
          some: { userId: user.id },
        },
        OR: [
          { isSystem: true, name: 'Super Admin' },
          {
            permissions: {
              some: {
                permission: {
                  subject: 'all',
                  action: 'manage',
                },
              },
            },
          },
        ],
      },
      select: { id: true },
    });

    if (hasGlobalSuperAdminRole) {
      const authContext: AuthContext = {
        tenantId: null,
        tenantSlug: null,
        isSuperAdmin: true,
      };
      const tokens = await this.generateTokens(
        user.id,
        user.email.value,
        authContext,
      );
      await this.updateRefreshTokenHash(user.id, tokens.refreshToken);

      return {
        requiresTenantSelection: false,
        ...tokens,
        tenants,
        user: user.toResponse(),
      };
    }

    if (activeMemberships.length === 1) {
      const selected = activeMemberships[0];
      const authContext: AuthContext = {
        tenantId: selected.tenant.id,
        tenantSlug: selected.tenant.slug,
        isSuperAdmin: false,
      };
      const tokens = await this.generateTokens(
        user.id,
        user.email.value,
        authContext,
      );
      await this.updateRefreshTokenHash(user.id, tokens.refreshToken);

      return {
        requiresTenantSelection: false,
        ...tokens,
        tenants,
        user: user.toResponse(),
      };
    }

    if (activeMemberships.length > 1) {
      const tempToken = await this.generateTenantSelectionToken(
        user.id,
        user.email.value,
        authProof,
      );

      return {
        requiresTenantSelection: true,
        user: user.toResponse(),
        tenants,
        tempToken,
        expiresIn: 300,
      };
    }

    throw new ForbiddenException('User does not belong to an active tenant');
  }

  async selectTenant(dto: SelectTenantDto): Promise<AuthResponse> {
    const payload = await this.verifyTenantSelectionToken(dto.tempToken);

    const membership = await this.prisma.tenantMembership.findFirst({
      where: {
        userId: payload.sub,
        tenantId: dto.tenantId,
      },
      include: {
        tenant: true,
      },
    });

    if (!membership) {
      throw new ForbiddenException(
        'User does not belong to the selected tenant',
      );
    }

    if (!membership.tenant.isActive) {
      throw new ForbiddenException('Selected tenant is inactive');
    }

    const user = await this.userRepo.findById(payload.sub);
    if (!user || !user.isActive || user.email.value !== payload.email) {
      throw new InvalidCredentialsError();
    }

    const authContext: AuthContext = {
      tenantId: membership.tenant.id,
      tenantSlug: membership.tenant.slug,
      isSuperAdmin: false,
    };

    const tokens = await this.generateTokens(
      user.id,
      user.email.value,
      authContext,
    );
    await this.updateRefreshTokenHash(user.id, tokens.refreshToken);

    return {
      ...tokens,
      user: user.toResponse(),
    };
  }

  async switchTenant(
    currentUser: AuthenticatedUser,
    dto: SwitchTenantDto,
  ): Promise<AuthTokens> {
    if (currentUser.isSuperAdmin) {
      return this.switchTenantAsSuperAdmin(currentUser, dto);
    }

    return this.switchTenantAsMember(currentUser, dto);
  }

  private async switchTenantAsSuperAdmin(
    currentUser: AuthenticatedUser,
    dto: SwitchTenantDto,
  ): Promise<AuthTokens> {
    let authContext: AuthContext;

    if (!dto.tenantId) {
      authContext = {
        tenantId: null,
        tenantSlug: null,
        isSuperAdmin: true,
      };
    } else {
      const tenant = await this.prisma.tenant.findUnique({
        where: { id: dto.tenantId },
      });

      if (!tenant) throw new ForbiddenException('TENANT_NOT_FOUND');
      if (!tenant.isActive) throw new ForbiddenException('TENANT_INACTIVE');

      authContext = {
        tenantId: tenant.id,
        tenantSlug: tenant.slug,
        isSuperAdmin: true,
      };
    }

    const tokens = await this.generateTokens(
      currentUser.userId,
      currentUser.email,
      authContext,
    );
    await this.updateRefreshTokenHash(currentUser.userId, tokens.refreshToken);

    return tokens;
  }

  private async switchTenantAsMember(
    currentUser: AuthenticatedUser,
    dto: SwitchTenantDto,
    opts: { inactiveAsDenied?: boolean } = {},
  ): Promise<AuthTokens> {
    if (!dto.tenantId) {
      throw new ForbiddenException('SUPER_ADMIN_REQUIRED');
    }

    const membership = await this.prisma.tenantMembership.findFirst({
      where: {
        userId: currentUser.userId,
        tenantId: dto.tenantId,
      },
      include: { tenant: true },
    });

    if (!membership) throw new ForbiddenException('TENANT_ACCESS_DENIED');
    // The refresh recovery (doc 80 §3.4) answers only TENANT_ACCESS_DENIED.
    if (!membership.tenant.isActive)
      throw new ForbiddenException(
        opts.inactiveAsDenied ? 'TENANT_ACCESS_DENIED' : 'TENANT_INACTIVE',
      );

    const authContext: AuthContext = {
      tenantId: membership.tenant.id,
      tenantSlug: membership.tenant.slug,
      isSuperAdmin: false,
    };

    const tokens = await this.generateTokens(
      currentUser.userId,
      currentUser.email,
      authContext,
    );
    await this.updateRefreshTokenHash(currentUser.userId, tokens.refreshToken);

    return tokens;
  }

  /**
   * `targetTenantId` (doc 80 §3.4, S7 recovery once the access token
   * expired) is read ONLY where this refresh answers 403 MEMBERSHIP_MOVED:
   * a member of that active branch gets the switch-tenant answer (tokens for
   * it, the refresh hash rotated); anyone else 403 TENANT_ACCESS_DENIED. On
   * the normal path it is ignored (the token's branch is re-signed as
   * always): it never widens what a valid refresh token can do.
   */
  refreshTokens(refreshToken: string): Promise<RefreshResponse>;
  refreshTokens(
    refreshToken: string,
    targetTenantId?: string,
  ): Promise<RefreshResponse | AuthTokens>;
  async refreshTokens(
    refreshToken: string,
    targetTenantId?: string,
  ): Promise<RefreshResponse | AuthTokens> {
    let payload: JwtTokenPayload;
    try {
      payload = await this.jwtService.verifyAsync<JwtTokenPayload>(
        refreshToken,
        {
          secret: this.configService.getOrThrow<string>('JWT_REFRESH_SECRET'),
        },
      );
    } catch {
      throw new InvalidCredentialsError();
    }

    if (!isFinalJwtPayload(payload)) throw new InvalidCredentialsError();

    const user = await this.userRepo.findById(payload.sub);
    if (!user || !user.isActive || !user.hashedRefreshToken) {
      throw new InvalidCredentialsError();
    }

    const isValid = await verifyRefreshToken(
      refreshToken,
      user.hashedRefreshToken,
    );
    if (!isValid) throw new InvalidCredentialsError();

    // move-user-customer / T6 (doc 80 §3.4) — moved out of the token's
    // branch: 403 MEMBERSHIP_MOVED instead of re-signing the stale branch
    // (the refresh token is not rotated; the FE switches tenant). A removal
    // without a move keeps the pre-existing behaviour below.
    if (payload.tenantId && !payload.isSuperAdmin) {
      const move = await findMembershipMove(
        this.prisma,
        user.id,
        payload.tenantId,
      );
      if (move && targetTenantId === undefined)
        throw membershipMovedError(move);
      if (move)
        return this.switchTenantAsMember(
          {
            userId: user.id,
            email: user.email.value,
            tenantId: payload.tenantId,
            tenantSlug: payload.tenantSlug,
            isSuperAdmin: false,
          },
          { tenantId: targetTenantId },
          { inactiveAsDenied: true },
        );
    }

    const authContext: AuthContext = {
      tenantId: payload.tenantId,
      tenantSlug: payload.tenantSlug,
      isSuperAdmin: payload.isSuperAdmin,
    };

    const tokens = await this.generateTokens(
      user.id,
      user.email.value,
      authContext,
    );
    await this.updateRefreshTokenHash(user.id, tokens.refreshToken);

    // SMOKE-02: computed fresh from the DB for the token's tenant. A removed
    // membership yields [] (refresh itself keeps its pre-existing behaviour).
    const permissions =
      (await this.caslAbilityFactory.getEffectivePermissions(user.id, {
        tenantId: authContext.tenantId,
        isSuperAdmin: authContext.isSuperAdmin,
      })) ?? [];

    return {
      ...tokens,
      user: user.toResponse(),
      permissions,
      permissionCodes: permissions.map((p) => `${p.action}:${p.subject}`),
    };
  }

  /**
   * D23a — fresh tokens for the caller's current context after a password
   * change. Storing the new refresh hash revokes every earlier refresh token.
   */
  async reissueSession(currentUser: AuthenticatedUser): Promise<AuthTokens> {
    const user = await this.userRepo.findById(currentUser.userId);
    if (!user || !user.isActive) throw new InvalidCredentialsError();
    const tokens = await this.generateTokens(user.id, user.email.value, {
      tenantId: currentUser.tenantId,
      tenantSlug: currentUser.tenantSlug,
      isSuperAdmin: currentUser.isSuperAdmin,
    });
    await this.updateRefreshTokenHash(user.id, tokens.refreshToken);
    return tokens;
  }

  async logout(userId: string): Promise<void> {
    const user = await this.userRepo.findById(userId);
    if (!user) throw new EntityNotFoundError('User', userId);

    user.clearRefreshToken();
    await this.userRepo.save(user);
  }

  async getProfile(
    userId: string,
    tenantId?: string | null,
  ): Promise<{
    id: string;
    email: string;
    name: string;
    isActive: boolean;
    createdAt: string;
    tenant: TenantSummary | null;
    memberships: TenantSummary[];
  }> {
    const user = await this.userRepo.findById(userId);
    if (!user) throw new EntityNotFoundError('User', userId);

    const memberships = await this.prisma.tenantMembership.findMany({
      where: { userId },
      include: { tenant: true },
    });

    const activeMemberships = uniqueByTenant(
      memberships.filter((membership) => membership.tenant.isActive),
    ).map((membership) => ({
      id: membership.tenant.id,
      name: membership.tenant.name,
      slug: membership.tenant.slug,
    }));

    // move-user-customer / T6 (doc 80 §3.4) — the session's branch has no
    // membership (only then: no extra query for a member) and a staff move
    // took the person out of it: 403 MEMBERSHIP_MOVED.
    if (
      tenantId != null &&
      !memberships.some((membership) => membership.tenant.id === tenantId)
    ) {
      const move = await findMembershipMove(this.prisma, userId, tenantId);
      if (move) throw membershipMovedError(move);
    }

    const currentTenant =
      tenantId == null
        ? null
        : (activeMemberships.find((membership) => membership.id === tenantId) ??
          null);

    return {
      ...user.toResponse(),
      tenant: currentTenant,
      memberships: activeMemberships,
    };
  }

  async getUserPermissions(
    user: AuthenticatedUser,
  ): Promise<UserPermissionsResponse> {
    const permissions = await this.caslAbilityFactory.getEffectivePermissions(
      user.userId,
      {
        tenantId: user.tenantId,
        isSuperAdmin: user.isSuperAdmin,
      },
    );

    if (!permissions) throw new EntityNotFoundError('User', user.userId);

    // move-user-customer / T6 (S7) — same rule as GET /auth/me: the JWT
    // branch has no membership and a staff move took the person out of it
    // → 403 MEMBERSHIP_MOVED. Only checked on an empty list (no extra query
    // for a member with permissions); findMembershipMove re-checks the
    // membership, so a member whose roles grant nothing still gets `[]`.
    if (permissions.length === 0 && user.tenantId != null) {
      const move = await findMembershipMove(
        this.prisma,
        user.userId,
        user.tenantId,
      );
      if (move) throw membershipMovedError(move);
    }

    const permissionCodes = permissions.map((p) => `${p.action}:${p.subject}`);

    return { permissions, permissionCodes };
  }

  private async generateTokens(
    userId: string,
    email: string,
    authContext: AuthContext,
  ): Promise<AuthTokens> {
    const payload: JwtTokenPayload = {
      sub: userId,
      email,
      tenantId: authContext.tenantId,
      tenantSlug: authContext.tenantSlug,
      isSuperAdmin: authContext.isSuperAdmin,
    };

    const accessExpiration = this.configService.get<ms.StringValue>(
      'JWT_ACCESS_EXPIRATION',
      '15m',
    );
    const refreshExpiration = this.configService.get<ms.StringValue>(
      'JWT_REFRESH_EXPIRATION',
      '7d',
    );

    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync(payload, {
        secret: this.configService.getOrThrow<string>('JWT_SECRET'),
        expiresIn: accessExpiration,
      }),
      this.jwtService.signAsync(payload, {
        secret: this.configService.getOrThrow<string>('JWT_REFRESH_SECRET'),
        expiresIn: refreshExpiration,
      }),
    ]);

    return { accessToken, refreshToken };
  }

  private async generateTenantSelectionToken(
    userId: string,
    email: string,
    authProof: TenantSelectionTokenPayload['authProof'],
  ): Promise<string> {
    const payload: TenantSelectionTokenPayload = {
      sub: userId,
      email,
      purpose: 'tenant-selection',
      authProof,
    };

    return this.jwtService.signAsync(payload, {
      secret: this.configService.getOrThrow<string>('JWT_SECRET'),
      expiresIn: '5m',
    });
  }

  private async verifyTenantSelectionToken(
    tempToken: string,
  ): Promise<TenantSelectionTokenPayload> {
    try {
      const payload =
        await this.jwtService.verifyAsync<TenantSelectionTokenPayload>(
          tempToken,
          {
            secret: this.configService.getOrThrow<string>('JWT_SECRET'),
          },
        );

      const validProof =
        payload?.authProof === 'password-email-otp-v1' ||
        (this.configService.get<string>('NODE_ENV') === 'development' &&
          payload?.authProof === 'password-development-v1');

      if (
        !payload ||
        payload.purpose !== 'tenant-selection' ||
        !validProof ||
        typeof payload.sub !== 'string' ||
        !payload.sub.trim() ||
        typeof payload.email !== 'string' ||
        !payload.email.trim()
      ) {
        throw new UnauthorizedException('Invalid token purpose');
      }

      return payload;
    } catch {
      throw new UnauthorizedException('Invalid or expired temp token');
    }
  }

  private async updateRefreshTokenHash(
    userId: string,
    refreshToken: string,
  ): Promise<void> {
    const hash = await hashRefreshToken(refreshToken);
    const user = await this.userRepo.findById(userId);
    if (!user) throw new EntityNotFoundError('User', userId);

    user.updateRefreshToken(hash);
    await this.userRepo.save(user);
  }
}

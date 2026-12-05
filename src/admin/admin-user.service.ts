/**
 * AdminUserService - User management use cases.
 *
 * RESPONSIBILITIES:
 * - CRUD operations for users (admin perspective)
 * - Role assignment
 * - User activation/deactivation
 *
 * DOES NOT contain business logic (that's in User entity).
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClsService } from 'nestjs-cls';
import type { IUserRepository } from '../auth/domain/user.repository';
import type { IRoleRepository } from '../auth/authorization/domain/role.repository';
import { USER_REPOSITORY } from '../auth/domain/user.repository';
import { ROLE_REPOSITORY } from '../auth/authorization/domain/role.repository';
import { PrismaService } from '../shared/prisma/prisma.service';
import { TenantPrismaService } from '../shared/prisma/tenant-prisma.service';
import type { TenantClsStore } from '../shared/tenant/tenant-cls-store.interface';
import { User } from '../auth/domain/user.entity';
import { Email } from '../auth/domain/value-objects/email.value-object';
import { HashedPassword } from '../auth/domain/value-objects/hashed-password.value-object';
import { EntityNotFoundError } from '../shared/domain/domain-error';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import type {
  AppAbility,
  AppActions,
  AppSubjects,
} from '../auth/authorization/domain/permission';
import {
  PaginationQueryDto,
  type UserSortField,
  type UserSortOrder,
} from './dto/pagination-query.dto';

/** A `TenantMembership` row with its user and the role's id + name. */
type TenantMembershipWithUser = Prisma.TenantMembershipGetPayload<{
  include: { user: true; role: { select: { id: true; name: true } } };
}>;

type AdminUserListResponse = {
  data: Array<
    ReturnType<User['toResponse']> & {
      roles: Array<{ id: string; name: string }>;
    }
  >;
  meta: { total: number; page: number; limit: number; totalPages: number };
};

/**
 * Aggregates the roles of a user's memberships into a single array,
 * deduplicated by role id (a user may hold the same role across tenants).
 */
function aggregateRoles(
  memberships: Array<{ role: { id: string; name: string } }>,
): Array<{ id: string; name: string }> {
  const rolesById = new Map<string, { id: string; name: string }>();
  for (const membership of memberships) {
    rolesById.set(membership.role.id, {
      id: membership.role.id,
      name: membership.role.name,
    });
  }
  return [...rolesById.values()];
}

@Injectable()
export class AdminUserService {
  constructor(
    @Inject(USER_REPOSITORY)
    private readonly userRepo: IUserRepository,
    @Inject(ROLE_REPOSITORY)
    private readonly roleRepo: IRoleRepository,
    private readonly prisma: PrismaService,
    private readonly tenantPrisma: TenantPrismaService,
    private readonly cls: ClsService<TenantClsStore>,
  ) {}

  async findAll(query: PaginationQueryDto): Promise<AdminUserListResponse> {
    const { tenantId, isSuperAdmin } = this.cls.get();
    const tenantPrisma = this.tenantPrisma.getClient();

    const search = query.search;
    if (search !== undefined && search.length === 1) {
      throw new BadRequestException('SEARCH_QUERY_TOO_SHORT');
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const sortBy: UserSortField = query.sortBy ?? 'name';
    const sortOrder: UserSortOrder = query.sortOrder ?? 'asc';
    const skip = (page - 1) * limit;
    const orderBy: Prisma.UserOrderByWithRelationInput = {
      [sortBy]: sortOrder,
    };

    if (isSuperAdmin && tenantId === null) {
      // Global branch: NO tenant scoping. `search` matches the user's name,
      // email OR any role they hold across tenants (a `some` relation filter).
      // Roles are aggregated from all memberships in a single query (no N+1).
      const where: Prisma.UserWhereInput =
        typeof search === 'string' && search.length >= 2
          ? {
              OR: [
                { name: { contains: search, mode: 'insensitive' } },
                { email: { contains: search, mode: 'insensitive' } },
                {
                  tenantMemberships: {
                    some: {
                      role: {
                        name: { contains: search, mode: 'insensitive' },
                      },
                    },
                  },
                },
              ],
            }
          : {};

      const [users, total] = await Promise.all([
        this.prisma.user.findMany({
          where,
          include: {
            tenantMemberships: {
              select: { role: { select: { id: true, name: true } } },
            },
          },
          orderBy,
          skip,
          take: limit,
        }),
        this.prisma.user.count({ where }),
      ]);

      return {
        data: users.map((u) => ({
          ...User.fromPersistence({
            ...u,
            hashedRefreshToken: u.hashedRefreshToken ?? null,
          }).toResponse(),
          roles: aggregateRoles(u.tenantMemberships),
        })),
        meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
      };
    }

    // Tenant branch: rows are TenantMembership. A user may hold SEVERAL role
    // memberships in the same tenant, but the admin users screen shows one row
    // per user, so memberships are merged by userId with their roles
    // aggregated. Prisma cannot combine `distinct` with `include`, so we fetch
    // the filtered + sorted memberships (orderBy on the USER fields sorts
    // BEFORE grouping; the first-seen row per user carries the sort key),
    // merge by userId preserving that order, and only then slice for
    // pagination. `total` is the distinct-user count of the SAME filtered
    // `where` — one user equals one response row. Correct-first: tenants with
    // very large membership tables pay for the in-memory merge.
    const memberships = await tenantPrisma.tenantMembership.findMany({
      where: {
        tenantId: tenantId ?? undefined,
        ...(typeof search === 'string' && search.length >= 2
          ? {
              OR: [
                { user: { name: { contains: search, mode: 'insensitive' } } },
                { user: { email: { contains: search, mode: 'insensitive' } } },
                { role: { name: { contains: search, mode: 'insensitive' } } },
              ],
            }
          : {}),
      },
      include: { user: true, role: { select: { id: true, name: true } } },
      orderBy: { user: orderBy },
    });

    // Merge memberships by userId. Within a tenant the
    // `@@unique([userId, tenantId, roleId])` constraint guarantees a user can
    // never hold the same role twice, so no per-user role dedup is needed here.
    const usersByUserId = new Map<
      string,
      {
        user: TenantMembershipWithUser['user'];
        roles: Array<{ id: string; name: string }>;
      }
    >();

    for (const membership of memberships) {
      const existing = usersByUserId.get(membership.user.id);
      const role = { id: membership.role.id, name: membership.role.name };
      if (existing) {
        existing.roles.push(role);
      } else {
        usersByUserId.set(membership.user.id, {
          user: membership.user,
          roles: [role],
        });
      }
    }

    const users = [...usersByUserId.values()];
    const total = users.length;

    return {
      data: users.slice(skip, skip + limit).map(({ user, roles }) => ({
        ...User.fromPersistence({
          ...user,
          hashedRefreshToken: user.hashedRefreshToken ?? null,
        }).toResponse(),
        roles,
      })),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async findOne(id: string): Promise<{
    user: ReturnType<User['toResponse']>;
    roles: Array<{ id: string; name: string }>;
  }> {
    const { tenantId, isSuperAdmin } = this.cls.get();
    const tenantPrisma = this.tenantPrisma.getClient();
    const result = await this.userRepo.findByIdWithRoles(id);
    if (!result) throw new EntityNotFoundError('User', id);

    if (isSuperAdmin && tenantId === null) {
      return {
        user: result.user.toResponse(),
        roles: result.roles,
      };
    }

    const membership = await tenantPrisma.tenantMembership.findFirst({
      where: { userId: id, tenantId: tenantId ?? undefined },
      select: { id: true },
    });

    if (!membership) {
      throw new EntityNotFoundError('User', id);
    }

    const memberships = await tenantPrisma.tenantMembership.findMany({
      where: { userId: id, tenantId: tenantId ?? undefined },
      include: { role: { select: { id: true, name: true } } },
    });

    return {
      user: result.user.toResponse(),
      roles: memberships.map((tenantMembership) => ({
        id: tenantMembership.role.id,
        name: tenantMembership.role.name,
      })),
    };
  }

  /**
   * ADMIN-SISTEMA-01 — creates a NEW user. An email that already exists is a
   * 409 `EMAIL_ALREADY_EXISTS` (never a silent role attach to someone else);
   * adding an existing person to a sucursal is
   * POST /tenants/:tenantId/members. The role must belong to the current
   * tenant (a global or foreign role would grant privileges cross-tenant).
   */
  async create(dto: CreateUserDto): Promise<ReturnType<User['toResponse']>> {
    const { tenantId } = this.cls.get();
    const tenantPrisma = this.tenantPrisma.getClient();
    const email = Email.create(dto.email);

    if (!dto.roleId) {
      throw new EntityNotFoundError('Role', 'roleId');
    }

    const existing = await this.prisma.user.findUnique({
      where: { email: email.value },
    });
    if (existing) throw new ConflictException('EMAIL_ALREADY_EXISTS');

    const role = await this.prisma.role.findUnique({
      where: { id: dto.roleId },
      select: { id: true, tenantId: true },
    });
    if (!role) throw new EntityNotFoundError('Role', dto.roleId);
    if (tenantId && role.tenantId !== tenantId) {
      throw new BadRequestException('INVALID_TENANT_ROLE_SET');
    }

    const userId = crypto.randomUUID();
    const hashedPassword = await HashedPassword.fromPlain(dto.password);
    const user = User.create({
      id: userId,
      email,
      hashedPassword,
      name: dto.name,
    });

    try {
      await this.userRepo.save(user);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('EMAIL_ALREADY_EXISTS');
      }
      throw error;
    }

    if (tenantId) {
      await tenantPrisma.tenantMembership.create({
        data: {
          userId,
          tenantId,
          roleId: dto.roleId,
        },
      });
    }

    const finalUser = await this.userRepo.findById(userId);
    if (!finalUser) throw new EntityNotFoundError('User', userId);

    return finalUser.toResponse();
  }

  async update(
    id: string,
    dto: UpdateUserDto,
    actor: AuthenticatedUser,
    ability: AppAbility,
  ): Promise<ReturnType<User['toResponse']>> {
    const { tenantId, isSuperAdmin } = actor;
    const changesRoles = dto.roleIds !== undefined;
    const changesActive = dto.isActive !== undefined;
    // ADMIN-SISTEMA-03: (re)activation is the inverse of DELETE → same grant.
    if (changesActive && !ability?.can('delete', 'User')) {
      throw new ForbiddenException();
    }
    if (dto.isActive === false && actor.userId === id) {
      throw new BadRequestException('CANNOT_DEACTIVATE_SELF');
    }
    // Hash before the row lock (bcrypt is slow); policy = user creation.
    let hashedPassword: string | undefined;
    if (dto.password !== undefined) {
      try {
        hashedPassword = (await HashedPassword.fromPlain(dto.password)).value;
      } catch {
        throw new BadRequestException('Password must be at least 8 characters');
      }
    }
    // Use the guard's pre-mutation snapshot, including for self-demotion.
    if (
      !ability?.can('update', 'User') ||
      (changesRoles && !ability.can('update', 'TenantMembership')) ||
      (!tenantId && (changesRoles || !isSuperAdmin))
    ) {
      throw new ForbiddenException();
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        // Match OTP's lock: User.id is PostgreSQL TEXT, not UUID.
        await tx.$queryRaw(
          Prisma.sql`SELECT "id" FROM "users" WHERE "id" = ${id} FOR UPDATE`,
        );
        const stored = await tx.user.findUnique({ where: { id } });
        if (!stored) throw new EntityNotFoundError('User', id);

        const memberships = tenantId
          ? await tx.tenantMembership.findMany({
              where: { userId: id, tenantId },
              include: { role: { select: { tenantId: true } } },
            })
          : [];
        if (tenantId && memberships.length === 0) {
          throw new EntityNotFoundError('User', id);
        }
        if (!isSuperAdmin) {
          // Keep the exact global-privilege predicate used by completeLogin.
          const privileged = await tx.role.findFirst({
            where: {
              tenantId: null,
              tenantMemberships: { some: { userId: id } },
              OR: [
                { isSystem: true, name: 'Super Admin' },
                {
                  permissions: {
                    some: { permission: { subject: 'all', action: 'manage' } },
                  },
                },
              ],
            },
            select: { id: true },
          });
          if (privileged) throw new ForbiddenException();
        }

        const roleIds = dto.roleIds;
        if (roleIds !== undefined) {
          if (
            !Array.isArray(roleIds) ||
            roleIds.length === 0 ||
            new Set(roleIds).size !== roleIds.length ||
            memberships.some(
              (membership) => membership.role.tenantId !== tenantId,
            )
          ) {
            throw new BadRequestException('INVALID_TENANT_ROLE_SET');
          }
          const roles = await tx.role.findMany({
            where: { id: { in: roleIds }, tenantId },
            select: { id: true, tenantId: true },
          });
          if (
            roles.length !== roleIds.length ||
            roles.some((role) => role.tenantId !== tenantId)
          ) {
            throw new BadRequestException('INVALID_TENANT_ROLE_SET');
          }
        }

        const user = User.fromPersistence(stored);
        user.updateProfile(dto.name);
        const email =
          dto.email === undefined ? undefined : Email.create(dto.email).value;
        const emailChanged = email !== undefined && email !== stored.email;
        // D-1: credentials, email and status are account-wide (global); the
        // name too. Only tenant-scoped data (roles) stays editable for a
        // person who also works in another sucursal.
        const touchesAccount =
          hashedPassword !== undefined || emailChanged || changesActive;
        if (touchesAccount || user.name !== stored.name) {
          await this.assertAccountManageable(tx, id, actor, ability, {
            rank: touchesAccount,
          });
        }
        if (emailChanged) {
          const duplicate = await tx.user.findUnique({ where: { email } });
          if (duplicate && duplicate.id !== id)
            throw new ConflictException('EMAIL_ALREADY_EXISTS');
        }
        const revokesSessions =
          hashedPassword !== undefined || dto.isActive === false;
        const updated = await tx.user.update({
          where: { id },
          data: {
            name: user.name,
            ...(email === undefined ? {} : { email }),
            ...(changesActive ? { isActive: dto.isActive } : {}),
            ...(hashedPassword === undefined ? {} : { hashedPassword }),
            ...(revokesSessions ? { hashedRefreshToken: null } : {}),
          },
        });
        if (emailChanged || revokesSessions) {
          // Keep history and budgets; delayed delivery cannot activate FAILED.
          await tx.loginOtpChallenge.updateMany({
            where: { userId: id, state: { in: ['PENDING', 'ACTIVE'] } },
            data: { state: 'FAILED' },
          });
        }
        if (roleIds !== undefined && tenantId) {
          await tx.tenantMembership.deleteMany({
            where: { userId: id, tenantId, roleId: { notIn: roleIds } },
          });
          const existing = new Set(
            memberships.map((membership) => membership.roleId),
          );
          const added = roleIds.filter((roleId) => !existing.has(roleId));
          if (added.length) {
            await tx.tenantMembership.createMany({
              data: added.map((roleId) => ({ userId: id, tenantId, roleId })),
            });
          }
        }
        return User.fromPersistence(updated).toResponse();
      });
    } catch (error) {
      // Translate uniqueness races only after Prisma has rolled back all writes.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('USER_UPDATE_CONFLICT');
      }
      throw error;
    }
  }

  /**
   * Soft delete (deactivation). In a tenant context the target must be a
   * member of that tenant; only a super admin may deactivate a globally
   * privileged account (same predicate as login); nobody deactivates
   * themselves (D-2); and the account must be manageable from here (D-1).
   */
  async deactivate(
    id: string,
    actor: AuthenticatedUser,
    ability: AppAbility,
  ): Promise<void> {
    const { tenantId, isSuperAdmin } = actor;
    if (actor.userId === id) {
      throw new BadRequestException('CANNOT_DEACTIVATE_SELF');
    }
    const user = await this.userRepo.findById(id);
    if (!user) throw new EntityNotFoundError('User', id);

    if (tenantId) {
      const membership = await this.prisma.tenantMembership.findFirst({
        where: { userId: id, tenantId },
        select: { id: true },
      });
      if (!membership) throw new EntityNotFoundError('User', id);
    }
    if (!isSuperAdmin) {
      const privileged = await this.prisma.role.findFirst({
        where: {
          tenantId: null,
          tenantMemberships: { some: { userId: id } },
          OR: [
            { isSystem: true, name: 'Super Admin' },
            {
              permissions: {
                some: { permission: { subject: 'all', action: 'manage' } },
              },
            },
          ],
        },
        select: { id: true },
      });
      if (privileged) throw new ForbiddenException();
    }
    await this.assertAccountManageable(this.prisma, id, actor, ability, {
      rank: true,
    });

    user.deactivate();
    await this.userRepo.save(user);
  }

  /**
   * D-1 — accounts are global, so a tenant actor may only touch account-wide
   * fields (password, email, status, name) of a person who works ONLY in the
   * actor's sucursal (`ACCOUNT_MANAGED_ELSEWHERE`), and — for password,
   * email and status — whose permissions in this sucursal the actor also
   * holds (`INSUFFICIENT_RANK`; a peer with the same permissions is fine).
   * Global super admins and self-service edits are exempt.
   */
  private async assertAccountManageable(
    client: Pick<
      Prisma.TransactionClient,
      'tenantMembership' | 'rolePermission'
    >,
    targetId: string,
    actor: AuthenticatedUser,
    ability: AppAbility,
    opts: { rank: boolean },
  ): Promise<void> {
    const { tenantId } = actor;
    if (actor.isSuperAdmin || !tenantId || actor.userId === targetId) return;
    const elsewhere = await client.tenantMembership.findFirst({
      where: { userId: targetId, tenantId: { not: tenantId } },
      select: { id: true },
    });
    if (elsewhere) throw new ForbiddenException('ACCOUNT_MANAGED_ELSEWHERE');
    if (!opts.rank) return;
    const grants = await client.rolePermission.findMany({
      where: {
        role: { tenantMemberships: { some: { userId: targetId, tenantId } } },
      },
      select: { permission: { select: { subject: true, action: true } } },
    });
    const outranks = grants.some(
      ({ permission }) =>
        !ability.can(
          permission.action as AppActions,
          permission.subject as AppSubjects,
        ),
    );
    if (outranks) throw new ForbiddenException('INSUFFICIENT_RANK');
  }
}

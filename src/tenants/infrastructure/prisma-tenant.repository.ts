import {
  ConflictException,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../shared/prisma/prisma.service';
import {
  DEFAULT_TENANT_ROLES,
  grantKey,
} from '../../auth/authorization/domain/default-roles';
import type { ITenantRepository } from '../domain/tenant.repository';
import type { Tenant } from '../domain/tenant.entity';

@Injectable()
export class PrismaTenantRepository implements ITenantRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * ADMIN-SISTEMA-02 — the tenant and its default roles (Manager, Cashier,
   * Vendedor, Repartidor; src/auth/authorization/domain/default-roles.ts)
   * commit together, so a new sucursal can be staffed right away. A missing
   * Permission row (boot seeder not run) rolls everything back.
   */
  async create(data: {
    name: string;
    slug: string;
    address?: string;
    phone?: string;
  }): Promise<Tenant> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const created = await tx.tenant.create({
          data: {
            name: data.name,
            slug: data.slug,
            address: data.address ?? null,
            phone: data.phone ?? null,
          },
        });
        await this.seedDefaultRoles(tx, created.id);
        return created;
      });
    } catch (error) {
      this.handleConflict(error);
      throw error;
    }
  }

  private async seedDefaultRoles(
    tx: Prisma.TransactionClient,
    tenantId: string,
  ): Promise<void> {
    const grants = DEFAULT_TENANT_ROLES.flatMap((role) => role.grants);
    const permissions = await tx.permission.findMany({
      where: {
        OR: grants.map(({ subject, action }) => ({ subject, action })),
      },
      select: { id: true, subject: true, action: true },
    });
    const idByKey = new Map(
      permissions.map((p) => [`${p.subject}:${p.action}`, p.id]),
    );
    const missing = [...new Set(grants.map(grantKey))].filter(
      (key) => !idByKey.has(key),
    );
    if (missing.length > 0) {
      throw new Error(
        `Default role permissions not seeded: ${missing.join(', ')}`,
      );
    }
    for (const definition of DEFAULT_TENANT_ROLES) {
      const role = await tx.role.create({
        data: {
          tenantId,
          name: definition.name,
          description: definition.description,
          isSystem: true,
        },
      });
      await tx.rolePermission.createMany({
        data: definition.grants.map((grant) => ({
          roleId: role.id,
          permissionId: idByKey.get(grantKey(grant)) as string,
        })),
        skipDuplicates: true,
      });
    }
  }

  async findById(id: string): Promise<Tenant | null> {
    return this.prisma.tenant.findUnique({ where: { id } });
  }

  async findBySlug(slug: string): Promise<Tenant | null> {
    return this.prisma.tenant.findUnique({ where: { slug } });
  }

  async findAll(includeInactive = false): Promise<Tenant[]> {
    return this.prisma.tenant.findMany({
      where: includeInactive ? {} : { isActive: true },
      orderBy: { createdAt: 'desc' },
    });
  }

  async update(
    id: string,
    data: Partial<
      Pick<Tenant, 'name' | 'slug' | 'address' | 'phone' | 'isActive'>
    >,
  ): Promise<Tenant> {
    try {
      return await this.prisma.tenant.update({
        where: { id },
        data: {
          name: data.name,
          slug: data.slug,
          address: data.address,
          phone: data.phone,
          isActive: data.isActive,
        },
      });
    } catch (error) {
      this.handleConflict(error);
      throw error;
    }
  }

  async deactivate(id: string): Promise<void> {
    await this.prisma.tenant.update({
      where: { id },
      data: { isActive: false },
    });
  }

  private handleConflict(error: unknown): never | void {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: string }).code === 'P2002'
    ) {
      throw new ConflictException('TENANT_ALREADY_EXISTS');
    }

    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: string }).code?.startsWith('P')
    ) {
      throw new InternalServerErrorException('Tenant persistence failed');
    }
  }
}

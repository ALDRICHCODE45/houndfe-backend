/**
 * CaslAbilityFactory - Creates CASL abilities for users.
 *
 * Injectable service that builds MongoAbility instances from user permissions.
 *
 * RESPONSIBILITIES:
 * - Query user → roles → permissions from database
 * - Flatten permissions from all roles
 * - Build CASL ability using AbilityBuilder
 * - Handle 'manage' on 'all' for super admin
 * - Expose effective permissions for frontend consumption
 *
 * PERFORMANCE: Single Prisma query with nested includes per request.
 * Lazy loading (no caching yet — deferred for later optimization).
 */

import { Injectable } from '@nestjs/common';
import { AbilityBuilder, createMongoAbility } from '@casl/ability';
import { PrismaService } from '../../shared/prisma/prisma.service';
import type { AppAbility, AppActions, AppSubjects } from './domain/permission';

/** Effective permission for a user — deduplicated and sorted. */
export interface EffectivePermission {
  subject: AppSubjects;
  action: AppActions;
}

export interface AbilityContext {
  tenantId: string | null;
  isSuperAdmin: boolean;
}

@Injectable()
export class CaslAbilityFactory {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Creates a CASL ability instance for a specific user.
   *
   * @param userId - The user's ID
   * @returns AppAbility instance with all user permissions
   */
  async createForUser(
    userId: string,
    context: AbilityContext,
  ): Promise<AppAbility> {
    const { can, build } = new AbilityBuilder<AppAbility>(createMongoAbility);

    if (context.isSuperAdmin && context.tenantId === null) {
      can('manage', 'all');
      return build();
    }

    const permissions = await this.queryUserPermissions(
      userId,
      context.tenantId,
    );

    if (!permissions) {
      // User not found → return empty ability (no permissions)
      return build();
    }

    // delivery-routes / WU3 — driver-ownership condition matcher
    // (design ADR-5). The route-manager vs driver-only discriminator
    // is permission-derived: a caller is a route manager when ANY of
    // their granted `DeliveryRoute` permissions include `create` or
    // `delete`. For driver-only callers we emit ONLY the conditional
    // rules:
    //   can('read',   'DeliveryRoute', { driverUserId: userId })
    //   can('update', 'DeliveryRoute', { driverUserId: userId })
    // so the `PermissionsGuard` can re-check with `subject(...)` and
    // CASL evaluates the condition against the typed subject (string
    // subjects ignore conditions — that's the bug ADR-5 fixes).
    //
    // CRITICAL: we MUST NOT also emit `can('read', 'DeliveryRoute')`
    // for driver-only callers. CASL's `can(action, subject)` short-
    // circuits as soon as ANY matching rule passes; an unconditional
    // rule would leak through every tagged-subject instance check
    // (a foreign driverUserId would still match because the
    // unconditional rule grants the permission broadly). For route-
    // managers we emit the unconditional rules in the loop below
    // (their existence IS the explicit permission grant).
    const isRouteManager = permissions.some(
      (p) =>
        p.subject === 'DeliveryRoute' &&
        (p.action === 'create' || p.action === 'delete'),
    );
    const isDriverOnly =
      !isRouteManager && permissions.some((p) => p.subject === 'DeliveryRoute');

    for (const permission of permissions) {
      // audit-decisions-r2 / T1 (S3) — `start:DeliveryRoute` «Iniciar mis
      // rutas asignadas» is NEVER unconditional, whoever holds it: it is
      // emitted below with the `{ driverUserId }` condition. A route manager
      // starts any route through create + update, not through this row.
      if (
        permission.subject === 'DeliveryRoute' &&
        permission.action === 'start'
      ) {
        continue;
      }
      // Driver-only callers on DeliveryRoute read/update get the
      // conditional rules emitted further down; skip the
      // unconditional emit here so the condition is the ONLY
      // matching rule on the ability for that subject+action.
      if (
        isDriverOnly &&
        permission.subject === 'DeliveryRoute' &&
        (permission.action === 'read' || permission.action === 'update')
      ) {
        continue;
      }
      can(permission.action, permission.subject);
    }

    if (isDriverOnly) {
      // Only emit the read/update condition when the caller actually
      // holds the base permission. A caller with neither read nor
      // update on DeliveryRoute gets no DeliveryRoute rules at all
      // (no need to attach a condition they can't satisfy).
      const canRead = permissions.some(
        (p) => p.subject === 'DeliveryRoute' && p.action === 'read',
      );
      const canUpdate = permissions.some(
        (p) => p.subject === 'DeliveryRoute' && p.action === 'update',
      );
      if (canRead) can('read', 'DeliveryRoute', { driverUserId: userId });
      if (canUpdate) can('update', 'DeliveryRoute', { driverUserId: userId });
    }

    if (
      permissions.some(
        (p) => p.subject === 'DeliveryRoute' && p.action === 'start',
      )
    ) {
      can('start', 'DeliveryRoute', { driverUserId: userId });
    }

    return build();
  }

  /**
   * Returns the effective permissions for a user — deduplicated and deterministically sorted.
   *
   * Reuses the same user → roles → permissions query as createForUser().
   * Used by GET /auth/me/permissions for frontend consumption.
   *
   * @param userId - The user's ID
   * @returns Deduplicated permissions sorted by action:subject, or null if user not found
   */
  async getEffectivePermissions(
    userId: string,
    context: AbilityContext,
  ): Promise<EffectivePermission[] | null> {
    if (context.isSuperAdmin && context.tenantId === null) {
      return [{ action: 'manage', subject: 'all' }];
    }

    const raw = await this.queryUserPermissions(userId, context.tenantId);

    // null means user was not found (preserve distinction for error handling upstream)
    if (raw === null) return null;

    // Deduplicate using Set with "action:subject" key
    const seen = new Set<string>();
    const unique: EffectivePermission[] = [];

    for (const perm of raw) {
      const key = `${perm.action}:${perm.subject}`;
      if (!seen.has(key)) {
        seen.add(key);
        unique.push({ subject: perm.subject, action: perm.action });
      }
    }

    // Deterministic sort: action ASC, then subject ASC
    unique.sort((a, b) => {
      const actionCmp = a.action.localeCompare(b.action);
      return actionCmp !== 0 ? actionCmp : a.subject.localeCompare(b.subject);
    });

    return unique;
  }

  /**
   * Queries all permissions for a user via roles (single Prisma query).
   *
   * @returns Flattened permission array, or null if user not found
   */
  private async queryUserPermissions(
    userId: string,
    tenantId: string | null,
  ): Promise<EffectivePermission[] | null> {
    if (!tenantId) return [];

    const memberships = await this.prisma.tenantMembership.findMany({
      where: { userId, tenantId },
      include: {
        role: {
          include: {
            permissions: {
              include: {
                permission: true,
              },
            },
          },
        },
      },
    });

    return memberships.flatMap((membership) =>
      membership.role.permissions.map((rolePermission) => ({
        action: rolePermission.permission.action as AppActions,
        subject: rolePermission.permission.subject as AppSubjects,
      })),
    );
  }
}

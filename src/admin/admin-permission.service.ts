/**
 * AdminPermissionService - Permission listing use case.
 *
 * RESPONSIBILITIES:
 * - List all permissions grouped by subject
 * - Hide the registered-but-dead subjects (HIDDEN_PERMISSION_SUBJECTS,
 *   audit-decisions-r2 S1): their rows stay, the role editor never sees them
 *
 * Read-only service (permissions are seeded, not managed via API).
 */
import { Inject, Injectable } from '@nestjs/common';
import type { IPermissionRepository } from '../auth/authorization/domain/permission.repository';
import { PERMISSION_REPOSITORY } from '../auth/authorization/domain/permission.repository';
import { HIDDEN_PERMISSION_SUBJECTS } from '../auth/authorization/domain/permission';

const HIDDEN = new Set<string>(HIDDEN_PERMISSION_SUBJECTS);

@Injectable()
export class AdminPermissionService {
  constructor(
    @Inject(PERMISSION_REPOSITORY)
    private readonly permissionRepo: IPermissionRepository,
  ) {}

  async findAll(): Promise<{
    [subject: string]: Array<{
      id: string;
      action: string;
      description: string | null;
    }>;
  }> {
    const permissions = await this.permissionRepo.findAll();

    // Group by subject
    const grouped: {
      [subject: string]: Array<{
        id: string;
        action: string;
        description: string | null;
      }>;
    } = {};

    for (const p of permissions) {
      if (HIDDEN.has(p.subject)) continue;
      if (!grouped[p.subject]) {
        grouped[p.subject] = [];
      }
      grouped[p.subject].push({
        id: p.id,
        action: p.action,
        description: p.description,
      });
    }

    return grouped;
  }
}

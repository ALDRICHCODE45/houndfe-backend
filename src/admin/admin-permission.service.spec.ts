/**
 * audit-decisions-r2 / T1 (S1) — GET /admin/permissions lists only the
 * permissions that gate something. `Order:*` (dead subject, ROLES-19) is
 * filtered out; its Permission rows stay in the database so existing
 * RolePermission links and the registry keep resolving.
 */
import type {
  IPermissionRepository,
  PermissionRecord,
} from '../auth/authorization/domain/permission.repository';
import { AdminPermissionService } from './admin-permission.service';

const row = (subject: string, action: string): PermissionRecord => ({
  id: `perm-${subject}-${action}`,
  subject,
  action,
  description: `${action} ${subject}`,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
});

describe('AdminPermissionService.findAll (S1)', () => {
  const rows = [
    row('Order', 'create'),
    row('Order', 'manage'),
    row('SaleComment', 'read'),
    row('EmployeeTimeOff', 'delete'),
    row('DeliveryRoute', 'start'),
  ];
  const service = new AdminPermissionService({
    findAll: () => Promise.resolve(rows),
    findByIds: () => Promise.resolve([]),
  } as IPermissionRepository);

  it('hides every Order permission', async () => {
    const grouped = await service.findAll();
    expect(grouped).not.toHaveProperty('Order');
  });

  it('keeps listing the other permissions grouped by subject (previous behavior)', async () => {
    const grouped = await service.findAll();
    expect(grouped).toEqual({
      SaleComment: [
        { id: 'perm-SaleComment-read', action: 'read', description: 'read SaleComment' },
      ],
      EmployeeTimeOff: [
        {
          id: 'perm-EmployeeTimeOff-delete',
          action: 'delete',
          description: 'delete EmployeeTimeOff',
        },
      ],
      DeliveryRoute: [
        { id: 'perm-DeliveryRoute-start', action: 'start', description: 'start DeliveryRoute' },
      ],
    });
  });
});

/**
 * move-user-customer / T5 (S8; doc 80 §5.2) — POST /admin/users body: the
 * legacy single `roleId` or `memberships: [{ tenantId, roleIds[] }]`. Shapes
 * are validated here; "both forms" and repeated sucursales are rejected by the
 * service with a stable code (admin-user.create-memberships.integration.spec).
 */
import { createAppValidationPipe } from '../../shared/listing/app-validation.pipe';
import { CreateUserDto } from './create-user.dto';

const validate = (body: unknown) =>
  createAppValidationPipe().transform(body, {
    type: 'body',
    metatype: CreateUserDto,
  });

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const R1 = '33333333-3333-4333-8333-333333333333';
const R2 = '44444444-4444-4444-8444-444444444444';
const base = { email: 'ana@example.com', password: 'password123', name: 'Ana' };

describe('CreateUserDto', () => {
  it('keeps accepting the legacy single roleId', async () => {
    await expect(validate({ ...base, roleId: R1 })).resolves.toMatchObject({
      ...base,
      roleId: R1,
    });
  });

  it('accepts memberships with one or more roles per sucursal', async () => {
    const memberships = [
      { tenantId: T1, roleIds: [R1] },
      { tenantId: T2, roleIds: [R1, R2] },
    ];
    await expect(validate({ ...base, memberships })).resolves.toMatchObject({
      ...base,
      memberships,
    });
  });

  it.each([
    ['neither roleId nor memberships', {}],
    ['empty memberships', { memberships: [] }],
    ['memberships not an array', { memberships: { tenantId: T1 } }],
    [
      'an entry without roles',
      { memberships: [{ tenantId: T1, roleIds: [] }] },
    ],
    ['an entry without roleIds', { memberships: [{ tenantId: T1 }] }],
    [
      'a repeated role in an entry',
      { memberships: [{ tenantId: T1, roleIds: [R1, R1] }] },
    ],
    ['a non-uuid tenant', { memberships: [{ tenantId: 'x', roleIds: [R1] }] }],
    ['a non-uuid role', { memberships: [{ tenantId: T1, roleIds: ['x'] }] }],
    [
      'an unknown entry field',
      { memberships: [{ tenantId: T1, roleIds: [R1], extra: 1 }] },
    ],
  ])('rejects %s with 400', async (_label, body) => {
    await expect(validate({ ...base, ...body })).rejects.toMatchObject({
      status: 400,
    });
  });
});

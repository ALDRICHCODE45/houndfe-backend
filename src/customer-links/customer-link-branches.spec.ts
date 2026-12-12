/**
 * linked-customers / T1 (S1, S5, doc 76 §3.1, §8) — `GET
 * /customer-links/branches`: the branches offered in «Copiar a» and the
 * linked-customer actions, with the CUSTOMER permissions of each branch.
 */
import { GUARDS_METADATA, HEADERS_METADATA } from '@nestjs/common/constants';
import { CaslAbilityFactory } from '../auth/authorization/casl-ability.factory';
import { PERMISSIONS_KEY } from '../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { BranchAuthority } from '../product-links/branch-authority';
import { fakeMembershipDb } from '../product-links/test-support/fake-membership-db';
import type { PrismaService } from '../shared/prisma/prisma.service';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { CustomerLinkBranches } from './customer-link-branches';
import { CustomerLinksController } from './customer-links.controller';

const db = fakeMembershipDb({
  tenants: [
    { id: 't-centro', name: 'Centro', isActive: true },
    { id: 't-norte', name: 'Norte', isActive: true },
    { id: 't-sur', name: 'Sur', isActive: true },
    { id: 't-oriente', name: 'Oriente', isActive: true },
    { id: 't-poniente', name: 'Poniente', isActive: true },
    { id: 't-cerrada', name: 'Cerrada', isActive: false },
    { id: 't-ajena', name: 'Ajena', isActive: true },
  ],
  memberships: [
    { userId: 'u1', tenantId: 't-centro', grants: [['read', 'Customer']] },
    {
      userId: 'u1',
      tenantId: 't-norte',
      grants: [
        ['read', 'Customer'],
        ['create', 'Customer'],
      ],
    },
    // Two memberships in Sur: grants merge, one entry.
    { userId: 'u1', tenantId: 't-sur', grants: [['read', 'Customer']] },
    { userId: 'u1', tenantId: 't-sur', grants: [['update', 'Customer']] },
    // Product permissions do not count for customers.
    {
      userId: 'u1',
      tenantId: 't-oriente',
      grants: [
        ['read', 'Product'],
        ['create', 'Product'],
        ['update', 'Product'],
      ],
    },
    // Member without any permission: listed (may still link, S5), flags false.
    { userId: 'u1', tenantId: 't-poniente', grants: [] },
    { userId: 'u1', tenantId: 't-cerrada', grants: [['read', 'Customer']] },
    { userId: 'u2', tenantId: 't-ajena', grants: [['manage', 'all']] },
  ],
}) as unknown as PrismaService;

const branches = () =>
  new CustomerLinkBranches(new BranchAuthority(db, new CaslAbilityFactory(db)));

const flags = (canRead: boolean, canCreate: boolean, canEdit: boolean) => ({
  canRead,
  canCreate,
  canEdit,
});

describe('CustomerLinkBranches.list (linked-customers T1, doc 76 §3.1)', () => {
  it('returns active member branches except the session one, with per-branch customer flags', async () => {
    await expect(branches().list('u1', 't-centro')).resolves.toEqual({
      items: [
        { tenantId: 't-norte', name: 'Norte', ...flags(true, true, false) },
        {
          tenantId: 't-oriente',
          name: 'Oriente',
          ...flags(false, false, false),
        },
        {
          tenantId: 't-poniente',
          name: 'Poniente',
          ...flags(false, false, false),
        },
        { tenantId: 't-sur', name: 'Sur', ...flags(true, false, true) },
      ],
    });
  });

  it('excludes the session branch, inactive branches and non-member branches', async () => {
    const ids = (await branches().list('u1', 't-centro')).items.map(
      (b) => b.tenantId,
    );
    expect(ids).not.toContain('t-centro');
    expect(ids).not.toContain('t-cerrada');
    expect(ids).not.toContain('t-ajena');
  });

  it('evaluates permissions in THAT branch, not the session one', async () => {
    const fromNorte = await branches().list('u1', 't-norte');
    expect(fromNorte.items.find((b) => b.tenantId === 't-centro')).toEqual({
      tenantId: 't-centro',
      name: 'Centro',
      ...flags(true, false, false),
    });
  });

  it('is empty for a person who belongs only to the session branch', async () => {
    await expect(branches().list('u2', 't-ajena')).resolves.toEqual({
      items: [],
    });
  });
});

describe('CustomerLinksController (doc 76 §3.1 guards)', () => {
  it('guards the class with JWT, tenant context and permissions', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, CustomerLinksController),
    ).toEqual([JwtAuthGuard, TenantContextGuard, PermissionsGuard]);
  });

  it('requires read:Customer in the session branch and is not cached', () => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- metadata read only.
    const handler = CustomerLinksController.prototype.branches;
    expect(Reflect.getMetadata(PERMISSIONS_KEY, handler)).toEqual([
      ['read', 'Customer'],
    ]);
    expect(Reflect.getMetadata(HEADERS_METADATA, handler)).toEqual([
      { name: 'Cache-Control', value: 'no-store' },
    ]);
  });

  it('lists for the JWT person and session branch', async () => {
    const list = jest.fn().mockResolvedValue({ items: [] });
    const controller = new CustomerLinksController({
      list,
    } as unknown as CustomerLinkBranches);
    const user: AuthenticatedUser = {
      userId: 'u1',
      email: 'u1@x.invalid',
      tenantId: 't-centro',
      tenantSlug: 'centro',
      isSuperAdmin: false,
    };
    await expect(controller.branches(user)).resolves.toEqual({ items: [] });
    expect(list).toHaveBeenCalledWith('u1', 't-centro');
  });

  it('refuses a token without a session branch', () => {
    const controller = new CustomerLinksController({
      list: jest.fn(),
    } as unknown as CustomerLinkBranches);
    expect(() =>
      controller.branches({
        userId: 'u1',
        email: 'u1@x.invalid',
        tenantId: null,
        tenantSlug: null,
        isSuperAdmin: false,
      }),
    ).toThrow('Tenant context required');
  });
});

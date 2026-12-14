/**
 * linked-products / T1 (S9, doc 75 §3.1) — `GET /product-links/branches`:
 * the branches offered in «También crear en» / «Aplicar también en».
 */
import { GUARDS_METADATA, HEADERS_METADATA } from '@nestjs/common/constants';
import { CaslAbilityFactory } from '../auth/authorization/casl-ability.factory';
import { PERMISSIONS_KEY } from '../auth/authorization/decorators/require-permissions.decorator';
import { PermissionsGuard } from '../auth/authorization/guards/permissions.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import type { PrismaService } from '../shared/prisma/prisma.service';
import { TenantContextGuard } from '../shared/tenant/tenant-context.guard';
import { BranchAuthority } from './branch-authority';
import { ProductLinkBranches } from './product-link-branches';
import { ProductLinksController } from './product-links.controller';
import { fakeMembershipDb } from './test-support/fake-membership-db';

const db = fakeMembershipDb({
  tenants: [
    { id: 't-centro', name: 'Centro', isActive: true },
    { id: 't-norte', name: 'Norte', isActive: true },
    { id: 't-sur', name: 'Sur', isActive: true },
    { id: 't-oriente', name: 'Oriente', isActive: true },
    { id: 't-cerrada', name: 'Cerrada', isActive: false },
    { id: 't-ajena', name: 'Ajena', isActive: true },
  ],
  memberships: [
    { userId: 'u1', tenantId: 't-centro', grants: [['read', 'Product']] },
    {
      userId: 'u1',
      tenantId: 't-norte',
      grants: [
        ['read', 'Product'],
        ['create', 'Product'],
      ],
    },
    {
      userId: 'u1',
      tenantId: 't-sur',
      grants: [
        ['read', 'Product'],
        ['update', 'Product'],
      ],
    },
    // Member without any product permission: listed, every flag false.
    { userId: 'u1', tenantId: 't-oriente', grants: [] },
    { userId: 'u1', tenantId: 't-cerrada', grants: [['read', 'Product']] },
    // Someone else's branch with full grants: u1 is not a member there.
    { userId: 'u2', tenantId: 't-ajena', grants: [['manage', 'all']] },
  ],
}) as unknown as PrismaService;

const branches = () =>
  new ProductLinkBranches(new BranchAuthority(db, new CaslAbilityFactory(db)));

describe('ProductLinkBranches.list (linked-products T1, doc 75 §3.1)', () => {
  it('returns active member branches except the session one, with per-branch flags', async () => {
    await expect(branches().list('u1', 't-centro')).resolves.toEqual({
      items: [
        {
          tenantId: 't-norte',
          name: 'Norte',
          canRead: true,
          canCreate: true,
          canEdit: false,
        },
        {
          tenantId: 't-oriente',
          name: 'Oriente',
          canRead: false,
          canCreate: false,
          canEdit: false,
        },
        {
          tenantId: 't-sur',
          name: 'Sur',
          canRead: true,
          canCreate: false,
          canEdit: true,
        },
      ],
    });
  });

  it('excludes an active branch where the user is not a member, and inactive ones', async () => {
    const ids = (await branches().list('u1', 't-centro')).items.map(
      (b) => b.tenantId,
    );
    expect(ids).not.toContain('t-ajena');
    expect(ids).not.toContain('t-cerrada');
    expect(ids).not.toContain('t-centro');
  });

  it('is empty for a person who belongs only to the session branch', async () => {
    await expect(branches().list('u2', 't-ajena')).resolves.toEqual({
      items: [],
    });
  });
});

describe('ProductLinksController (doc 75 §3.1 guards)', () => {
  it('guards the class with JWT, tenant context and permissions', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, ProductLinksController),
    ).toEqual([JwtAuthGuard, TenantContextGuard, PermissionsGuard]);
  });

  it('requires read:Product in the session branch and is not cached', () => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- metadata read only.
    const handler = ProductLinksController.prototype.branches;
    expect(Reflect.getMetadata(PERMISSIONS_KEY, handler)).toEqual([
      ['read', 'Product'],
    ]);
    expect(Reflect.getMetadata(HEADERS_METADATA, handler)).toEqual([
      { name: 'Cache-Control', value: 'no-store' },
    ]);
  });

  it('lists for the JWT person and session branch', async () => {
    const list = jest.fn().mockResolvedValue({ items: [] });
    const controller = new ProductLinksController({
      list,
    } as unknown as ProductLinkBranches);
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
});

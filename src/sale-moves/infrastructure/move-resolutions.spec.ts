/**
 * move-sale / T4b (doc 79 §11) — the explicit variant pick refuses without
 * `update:Product` in either branch (the `PUT /products/:id/linked/variants`
 * rule) before touching anything: 400 RESOLUTION_INVALID, field
 * `targetVariantId`, reason NO_PERMISSION; no lock, no read, no write.
 *
 * Over HTTP the link step (`linkProduct`, same permission, field
 * `productResolutions`) runs first for each product, so this refusal is the
 * defense in depth of the pairing itself (proved over HTTP in
 * sale-moves-variant-pick.integration.spec.ts).
 */
import { MoveRuleError } from '../domain/move-command';
import { MoveResolutions } from './move-resolutions';

type Can = (action: string, subject: string) => boolean;
const access = (grants: string[]) => ({
  kind: 'OK' as const,
  ability: {
    can: ((action: string, subject: string) =>
      grants.includes(`${subject}:${action}`)) as Can,
  },
});

function build(byTenant: Record<string, ReturnType<typeof access> | null>) {
  const runUnscoped = jest.fn();
  const accessIn = jest.fn((_userId: string, tenantId: string) =>
    Promise.resolve(byTenant[tenantId] ?? { kind: 'NOT_A_MEMBER' }),
  );
  const resolutions = new (MoveResolutions as unknown as new (
    ...a: unknown[]
  ) => MoveResolutions)(
    { runUnscoped, run: jest.fn() }, // scope
    {}, // store
    {}, // productCopies
    {}, // customerCopies
    {}, // linkStore
    { accessIn }, // authority
    {}, // sealer
    { getClient: jest.fn() }, // tenantPrisma
  );
  return { resolutions, runUnscoped, accessIn };
}

const parties = {
  actorId: 'u-ana',
  originTenantId: 'centro',
  targetTenantId: 'norte',
};
const pick = {
  originProductId: 'p-c',
  originVariantId: 'v-c-m',
  targetProductId: 'p-n',
  targetVariantId: 'v-n-m',
};
const EDIT = ['Product:read', 'Product:update'];

describe('MoveResolutions.pairVariant — NO_PERMISSION (move-sale T4b)', () => {
  it.each([
    [
      'no update:Product in the target',
      { centro: EDIT, norte: ['Product:read'] },
    ],
    [
      'no update:Product in the origin',
      { centro: ['Product:read'], norte: EDIT },
    ],
    ['not a member of the target', { centro: EDIT, norte: null }],
  ])(
    '%s → 400 RESOLUTION_INVALID (targetVariantId, NO_PERMISSION), nothing touched',
    async (_label, grants) => {
      const { resolutions, runUnscoped } = build({
        centro: grants.centro ? access(grants.centro) : null,
        norte: grants.norte ? access(grants.norte) : null,
      });
      const error: unknown = await resolutions
        .pairVariant(parties, pick)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MoveRuleError);
      expect(error).toMatchObject({
        status: 400,
        code: 'RESOLUTION_INVALID',
        details: { field: 'targetVariantId', reason: 'NO_PERMISSION' },
      });
      expect(runUnscoped).not.toHaveBeenCalled();
    },
  );
});

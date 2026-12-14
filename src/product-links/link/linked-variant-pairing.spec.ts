/**
 * linked-products / T10 (S9, S13, doc 75 §6.3, §6.4) — manual variant
 * pairing and unlink orchestration: 404 for a product of another branch,
 * 404 PRODUCT_NOT_LINKED without a real group, 403 without update:Product in
 * a target branch, 400 INVALID_ARGUMENT with nothing written, one
 * transaction under the product + group locks, the response map limited to
 * branches with read:Product; unlink removes the member, drops its variant
 * links, dissolves a singleton and audits op UNLINK.
 */
import { createMongoAbility } from '@casl/ability';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AppAbility } from '../../auth/authorization/domain/permission';
import {
  EntityNotFoundError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import type { BranchAccess, BranchAuthority } from '../branch-authority';
import { LinkedVariantPairing } from './linked-variant-pairing';
import type { ProductLinkStore } from './product-link.store';
import { ProductUnlinker } from './product-unlinker';

const TX = { tx: true } as unknown as Prisma.TransactionClient;
const ability = (...grants: Array<[string, string]>): AppAbility =>
  createMongoAbility(
    grants.map(([action, subject]) => ({ action, subject })),
  ) as unknown as AppAbility;
const EDIT: BranchAccess = {
  kind: 'OK',
  ability: ability(['update', 'Product'], ['read', 'Product']),
};

const members = [
  { tenantId: 'A', productId: 'pa' },
  { tenantId: 'B', productId: 'pb' },
  { tenantId: 'C', productId: 'pc' },
];

function setup(
  opts: {
    exists?: boolean;
    membership?: { groupId: string; members: typeof members } | null;
    access?: Record<string, BranchAccess>;
  } = {},
) {
  const membership =
    opts.membership === undefined
      ? { groupId: 'g1', members }
      : opts.membership;
  const store = {
    productExists: jest.fn(() => Promise.resolve(opts.exists ?? true)),
    membershipOf: jest.fn(() => Promise.resolve(membership)),
    transaction: jest.fn(
      <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => fn(TX),
    ),
    lockProducts: jest.fn(() => Promise.resolve()),
    lockedMembership: jest.fn(() => Promise.resolve(membership)),
    pairingState: jest.fn(() =>
      Promise.resolve({
        variants: new Map([
          [
            'A',
            [
              { id: 'a1', name: 'Rojo' },
              { id: 'a2', name: 'Azul' },
            ],
          ],
          ['B', [{ id: 'b1', name: 'Rojo' }]],
          ['C', [{ id: 'c1', name: 'Rojo' }]],
        ]),
        rows: [
          { variantLinkKey: 'k1', tenantId: 'A', variantId: 'a1' },
          { variantLinkKey: 'k1', tenantId: 'C', variantId: 'c1' },
        ],
      }),
    ),
    applyPairing: jest.fn(() => Promise.resolve()),
    removeMember: jest.fn(() => Promise.resolve(false)),
    recordEvents: jest.fn(() => Promise.resolve()),
  };
  const authority = {
    accessIn: jest.fn((_u: string, t: string) =>
      Promise.resolve(opts.access?.[t] ?? EDIT),
    ),
  };
  const deps = [
    store as unknown as ProductLinkStore,
    authority as unknown as BranchAuthority,
  ] as const;
  return {
    pairing: new LinkedVariantPairing(...deps),
    unlinker: new ProductUnlinker(store as unknown as ProductLinkStore),
    store,
    authority,
  };
}

const pairB = [{ variantId: 'a1', tenantId: 'B', targetVariantId: 'b1' }];

describe('LinkedVariantPairing.pair (doc 75 §6.3)', () => {
  it('pairs in one transaction and answers the updated map (only readable branches)', async () => {
    const { pairing, store } = setup({
      access: { C: { kind: 'OK', ability: ability(['update', 'Product']) } },
    });
    const out = await pairing.pair('u', 'A', 'pa', pairB);
    expect(store.lockProducts).toHaveBeenCalledWith(TX, [
      { tenantId: 'A', productId: 'pa' },
    ]);
    expect(store.applyPairing).toHaveBeenCalledWith(
      TX,
      'g1',
      [],
      [{ variantLinkKey: 'k1', tenantId: 'B', variantId: 'b1' }],
    );
    expect(out).toEqual({
      variants: [
        {
          variantId: 'a1',
          name: 'Rojo',
          variantLinkKey: 'k1',
          // C has a row but the person cannot read products there.
          linkedIn: [{ tenantId: 'B', variantId: 'b1' }],
        },
        { variantId: 'a2', name: 'Azul', variantLinkKey: null, linkedIn: [] },
      ],
    });
  });

  it('404 for a product that is not of the session branch', async () => {
    const { pairing } = setup({ exists: false });
    await expect(pairing.pair('u', 'A', 'pa', pairB)).rejects.toBeInstanceOf(
      EntityNotFoundError,
    );
  });

  it.each([
    ['no group', null],
    ['a group of one', { groupId: 'g1', members: [members[0]] }],
  ])('404 PRODUCT_NOT_LINKED with %s', async (_label, membership) => {
    const { pairing, store } = setup({ membership });
    const error = await pairing
      .pair('u', 'A', 'pa', pairB)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).getResponse()).toMatchObject({
      code: 'PRODUCT_NOT_LINKED',
    });
    expect(store.applyPairing).not.toHaveBeenCalled();
  });

  it.each([
    ['not a member', { kind: 'NOT_A_MEMBER' }],
    ['inactive', { kind: 'TENANT_INACTIVE' }],
    ['read only', { kind: 'OK', ability: ability(['read', 'Product']) }],
  ] as Array<[string, BranchAccess]>)(
    '403 when the target branch is %s',
    async (_label, access) => {
      const { pairing, store } = setup({ access: { B: access } });
      await expect(pairing.pair('u', 'A', 'pa', pairB)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(store.transaction).not.toHaveBeenCalled();
    },
  );

  describe('T11 — concurrent writers (unique index, serialization, deadlock)', () => {
    const known = (code: string) =>
      new Prisma.PrismaClientKnownRequestError(`conflict ${code}`, {
        code,
        clientVersion: 'test',
      });

    it.each([
      ['a unique violation (P2002)', known('P2002')],
      ['a serialization failure (P2034)', known('P2034')],
      ['a deadlock (40P01)', new Error('ERROR: deadlock detected (40P01)')],
    ])(
      'retries the transaction after %s and answers the new state',
      async (_label, error) => {
        const { pairing, store } = setup();
        store.applyPairing.mockRejectedValueOnce(error);
        const out = await pairing.pair('u', 'A', 'pa', pairB);
        expect(store.transaction).toHaveBeenCalledTimes(2);
        expect(out.variants[0].linkedIn).toEqual(
          expect.arrayContaining([{ tenantId: 'B', variantId: 'b1' }]),
        );
      },
    );

    it('after 3 attempts answers 409 LINKED_CONCURRENT_UPDATE', async () => {
      const { pairing, store } = setup();
      store.applyPairing.mockRejectedValue(known('P2002'));
      const error = await pairing
        .pair('u', 'A', 'pa', pairB)
        .catch((e: unknown) => e);
      expect(store.transaction).toHaveBeenCalledTimes(3);
      expect(error).toBeInstanceOf(ConflictException);
      expect((error as ConflictException).getResponse()).toMatchObject({
        statusCode: 409,
        code: 'LINKED_CONCURRENT_UPDATE',
      });
    });

    it('does not retry a 400 / 404 decided inside the transaction, nor an unknown error', async () => {
      const { pairing, store } = setup();
      await expect(
        pairing.pair('u', 'A', 'pa', [
          { variantId: 'a1', tenantId: 'B', targetVariantId: 'c1' },
        ]),
      ).rejects.toBeInstanceOf(InvalidArgumentError);
      expect(store.transaction).toHaveBeenCalledTimes(1);

      const boom = setup();
      boom.store.applyPairing.mockRejectedValue(new Error('boom'));
      await expect(boom.pairing.pair('u', 'A', 'pa', pairB)).rejects.toThrow(
        'boom',
      );
      expect(boom.store.transaction).toHaveBeenCalledTimes(1);
    });
  });

  describe('T12 — PAIR_VARIANTS audit (doc 75 §8.1)', () => {
    const pairEvent = (
      tenantId: string,
      productId: string,
      keys: string[],
    ) => ({
      groupId: 'g1',
      actorId: 'u',
      sourceTenantId: 'A',
      targetTenantId: tenantId,
      sourceProductId: 'pa',
      targetProductId: productId,
      op: 'PAIR_VARIANTS',
      fields: keys,
      excludedKeys: [],
      warnings: [],
      status: 'PAIRED',
      reason: null,
      code: null,
    });

    it('writes one PAIRED event per other branch of the body, in the same transaction, with the affected keys', async () => {
      const { pairing, store } = setup();
      await pairing.pair('u', 'A', 'pa', [
        ...pairB,
        { variantId: 'a1', tenantId: 'C', targetVariantId: null },
      ]);
      expect(store.recordEvents).toHaveBeenCalledTimes(1);
      expect(store.recordEvents).toHaveBeenCalledWith(TX, [
        pairEvent('B', 'pb', ['k1']),
        pairEvent('C', 'pc', ['k1']),
      ]);
    });

    it('a new key: both rows share it; the event of that branch lists it once', async () => {
      const { pairing, store } = setup();
      await pairing.pair('u', 'A', 'pa', [
        { variantId: 'a2', tenantId: 'B', targetVariantId: 'b1' },
      ]);
      const [, events] = store.recordEvents.mock.calls[0] as unknown as [
        unknown,
        Array<{ targetTenantId: string; fields: string[] }>,
      ];
      expect(events).toHaveLength(1);
      expect(events[0].targetTenantId).toBe('B');
      expect(events[0].fields).toHaveLength(1);
      expect(events[0].fields[0]).not.toBe('k1');
    });

    it('no event when the body is refused (400), nothing written', async () => {
      const { pairing, store } = setup();
      await expect(
        pairing.pair('u', 'A', 'pa', [
          { variantId: 'a1', tenantId: 'B', targetVariantId: 'c1' },
        ]),
      ).rejects.toBeInstanceOf(InvalidArgumentError);
      expect(store.recordEvents).not.toHaveBeenCalled();
    });
  });

  it('400 INVALID_ARGUMENT for a variant of another product, nothing written', async () => {
    const { pairing, store } = setup();
    await expect(
      pairing.pair('u', 'A', 'pa', [
        { variantId: 'a1', tenantId: 'B', targetVariantId: 'c1' },
      ]),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(store.applyPairing).not.toHaveBeenCalled();
  });
});

describe('ProductUnlinker.unlink (doc 75 §6.4)', () => {
  it('audits op UNLINK and removes the member under the locks', async () => {
    const { unlinker, store } = setup();
    await unlinker.unlink('u', 'A', 'pa');
    expect(store.lockProducts).toHaveBeenCalledWith(TX, [
      { tenantId: 'A', productId: 'pa' },
    ]);
    expect(store.recordEvents).toHaveBeenCalledWith(TX, [
      {
        groupId: 'g1',
        actorId: 'u',
        sourceTenantId: 'A',
        targetTenantId: 'A',
        sourceProductId: 'pa',
        targetProductId: 'pa',
        op: 'UNLINK',
        fields: [],
        excludedKeys: [],
        warnings: [],
        status: 'UNLINKED',
        reason: null,
        code: null,
      },
    ]);
    expect(store.removeMember).toHaveBeenCalledWith(TX, 'g1', {
      tenantId: 'A',
      productId: 'pa',
    });
  });

  it('404 for a product of another branch', async () => {
    const { unlinker } = setup({ exists: false });
    await expect(unlinker.unlink('u', 'A', 'pa')).rejects.toBeInstanceOf(
      EntityNotFoundError,
    );
  });

  it.each([
    ['no group', null],
    ['a group of one', { groupId: 'g1', members: [members[0]] }],
  ])(
    '404 PRODUCT_NOT_LINKED with %s, nothing written',
    async (_l, membership) => {
      const { unlinker, store } = setup({ membership });
      const error = await unlinker
        .unlink('u', 'A', 'pa')
        .catch((e: unknown) => e);
      expect((error as NotFoundException).getResponse()).toMatchObject({
        code: 'PRODUCT_NOT_LINKED',
      });
      expect(store.removeMember).not.toHaveBeenCalled();
      expect(store.recordEvents).not.toHaveBeenCalled();
    },
  );
});

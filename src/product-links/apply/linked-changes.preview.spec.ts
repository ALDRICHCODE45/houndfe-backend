/**
 * linked-products / T5 (S9, S11, S12, doc 75 §5.2) — POST
 * /products/:id/linked/preview: the saved source values of the keys and, per
 * linked branch, the person's access THERE and that branch's own values
 * (sameAsSource, missing variant, redacted cost) plus a token. Read-only.
 */
import {
  EntityNotFoundError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import { LinkedChangesPreview } from './linked-changes.preview';
import { linkedToken, fieldView } from './linked-change-view';
import { parseChangeKeys } from './linked-change-keys';
import {
  asRepo,
  authority,
  fakeRepo,
  type RepoOptions,
} from './test-support/apply-fixture';
import { KEY_1, LIST_MAYOREO } from './test-support/snapshot-fixture';

const service = (options: RepoOptions = {}) => {
  const repo = fakeRepo(options);
  return { repo, preview: new LinkedChangesPreview(asRepo(repo), authority()) };
};

const CHANGES = [
  'priceCents',
  'name',
  'purchaseCost',
  `variant:${KEY_1}:priceCents`,
];

describe('LinkedChangesPreview (linked-products T5, S9, S11, S12)', () => {
  it('shows the source values and each branch per its access, ordered by name', async () => {
    const { preview, repo } = service();
    const out = await preview.preview('u1', 't-centro', 'p-centro', CHANGES);

    expect(out.source).toEqual({
      values: {
        priceCents: 10000,
        name: 'Croquetas 2kg',
        purchaseCost: { mode: 'NET', netCents: 5000, grossCents: 5800 },
        [`variant:${KEY_1}:priceCents`]: 900,
      },
      redacted: [],
    });
    expect(out.branches.map((b) => [b.name, b.access])).toEqual([
      ['Ajena', 'NONE'],
      ['Cerrada', 'NONE'],
      ['Este', 'EDIT'],
      ['Norte', 'EDIT'],
      ['Oeste', 'NONE'],
      ['Sur', 'READ'],
    ]);

    const norte = out.branches.find((b) => b.tenantId === 't-norte');
    expect(norte).toEqual({
      tenantId: 't-norte',
      name: 'Norte',
      productId: 'p-norte',
      access: 'EDIT',
      token: expect.any(String) as string,
      fields: {
        priceCents: { value: 12000, sameAsSource: false },
        name: { value: 'Croquetas 2kg', sameAsSource: true },
        purchaseCost: {
          value: { mode: 'NET', netCents: 5000, grossCents: 5800 },
          sameAsSource: true,
        },
        [`variant:${KEY_1}:priceCents`]: { value: 900, sameAsSource: true },
      },
    });

    // Este: edits there, no read:ProductCost there, variant not linked.
    expect(out.branches.find((b) => b.tenantId === 't-este')).toMatchObject({
      access: 'EDIT',
      fields: {
        purchaseCost: { redacted: true },
        [`variant:${KEY_1}:priceCents`]: { missing: true },
      },
    });

    // NONE: name and reason only; nothing read there.
    expect(out.branches.find((b) => b.tenantId === 't-ajena')).toEqual({
      tenantId: 't-ajena',
      name: 'Ajena',
      access: 'NONE',
      skipReason: 'NOT_A_MEMBER',
    });
    expect(out.branches.find((b) => b.tenantId === 't-cerrada')).toEqual({
      tenantId: 't-cerrada',
      name: 'Cerrada',
      access: 'NONE',
      skipReason: 'TENANT_INACTIVE',
    });
    expect(out.branches.find((b) => b.tenantId === 't-oeste')).toEqual({
      tenantId: 't-oeste',
      name: 'Oeste',
      access: 'NONE',
      skipReason: 'NO_PERMISSION',
    });
    const read = repo.snapshot.mock.calls.map((c) => c[0]);
    expect(read).not.toContain('t-ajena');
    expect(read).not.toContain('t-cerrada');
    expect(read).not.toContain('t-oeste');

    // READ: values, but it cannot be applied there.
    expect(out.branches.find((b) => b.tenantId === 't-sur')).toMatchObject({
      access: 'READ',
      skipReason: 'NO_PERMISSION',
      productId: 'p-sur',
      fields: { name: { value: 'Croquetas Sur', sameAsSource: false } },
    });
  });

  it('gives each branch the token of its current values of exactly those keys', async () => {
    const { preview, repo } = service();
    const out = await preview.preview('u1', 't-centro', 'p-centro', CHANGES);
    const norte = out.branches.find((b) => b.tenantId === 't-norte');
    const changes = parseChangeKeys(CHANGES);
    const views = Object.fromEntries(
      changes.map((c) => [c.key, fieldView(c, repo.snaps['t-norte'], true)]),
    );
    expect(norte && 'token' in norte && norte.token).toBe(
      linkedToken('t-norte', 'p-norte', views),
    );

    const again = await preview.preview(
      'u1',
      't-centro',
      'p-centro',
      [...CHANGES].reverse(),
    );
    const norte2 = again.branches.find((b) => b.tenantId === 't-norte');
    expect(norte2 && 'token' in norte2 && norte2.token).toBe(
      norte && 'token' in norte && norte.token,
    );
  });

  it('redacts cost in the source without read:ProductCost in the session, and never compares it', async () => {
    const { preview } = service();
    const out = await preview.preview('u2', 't-centro', 'p-centro', [
      'name',
      'purchaseCost',
      `variant:${KEY_1}:purchaseCost`,
    ]);
    expect(out.source).toEqual({
      values: { name: 'Croquetas 2kg' },
      redacted: ['purchaseCost', `variant:${KEY_1}:purchaseCost`],
    });
    const norte = out.branches.find((b) => b.tenantId === 't-norte');
    expect(norte).toMatchObject({
      fields: {
        purchaseCost: {
          value: { mode: 'NET', netCents: 5000, grossCents: 5800 },
          sameAsSource: null,
        },
        [`variant:${KEY_1}:purchaseCost`]: { value: 300, sameAsSource: null },
      },
    });
  });

  it('answers no branches for a product without a real group (unlinked or alone)', async () => {
    const unlinked = service({ groupId: null });
    await expect(
      unlinked.preview.preview('u1', 't-centro', 'p-centro', ['name']),
    ).resolves.toEqual({
      groupId: null,
      source: { values: { name: 'Croquetas 2kg' }, redacted: [] },
      branches: [],
    });
    const alone = service({
      members: [
        { tenantId: 't-centro', productId: 'p-centro', name: 'Centro' },
      ],
    });
    await expect(
      alone.preview.preview('u1', 't-centro', 'p-centro', ['name']),
    ).resolves.toMatchObject({ groupId: null, branches: [] });
  });

  it('answers the product-detail 404 for a product outside the session branch', async () => {
    const { preview, repo } = service({ exists: false });
    await expect(
      preview.preview('u1', 't-centro', 'p-other', ['name']),
    ).rejects.toBeInstanceOf(EntityNotFoundError);
    expect(repo.groupOf).not.toHaveBeenCalled();
  });

  it('rejects stock and unknown keys before reading anything', async () => {
    const { preview, repo } = service();
    await expect(
      preview.preview('u1', 't-centro', 'p-centro', ['quantity']),
    ).rejects.toMatchObject({ code: 'LINKED_STOCK_NOT_PROPAGATED' });
    await expect(
      preview.preview('u1', 't-centro', 'p-centro', ['color']),
    ).rejects.toMatchObject({ code: 'LINKED_CHANGE_KEY_INVALID' });
    expect(repo.productExists).not.toHaveBeenCalled();
  });

  it('rejects a key the source cannot supply (no such price list / variant)', async () => {
    const { preview } = service();
    await expect(
      preview.preview('u1', 't-centro', 'p-centro', [
        `priceList:${LIST_MAYOREO}`,
      ]),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(
      preview.preview('u1', 't-centro', 'p-centro', [
        'variant:00000000-0000-4000-8000-000000000000:name',
      ]),
    ).rejects.toMatchObject({ code: 'LINKED_CHANGE_KEY_INVALID' });
  });

  describe('T6 structural keys', () => {
    it('shows the wanted value of operations as source and flags branches where a key needs more than update:Product', async () => {
      const { preview } = service();
      const keys = [`removeVariant:${KEY_1}`, 'archiveProduct'];
      const out = await preview.preview('u1', 't-centro', 'p-centro', keys);
      expect(out.source).toEqual({
        values: { [`removeVariant:${KEY_1}`]: null, archiveProduct: true },
        redacted: [],
      });
      const norte = out.branches.find((b) => b.tenantId === 't-norte');
      expect(norte).toMatchObject({
        access: 'EDIT',
        fields: {
          [`removeVariant:${KEY_1}`]: {
            value: {
              variantId: 'v-t-norte',
              name: 'Res',
              sku: 'RES-t-norte',
              barcode: null,
            },
            sameAsSource: false,
          },
          archiveProduct: { value: false, sameAsSource: false },
        },
      });
      expect(norte).not.toHaveProperty('skipReason');
      // Este edits but cannot delete: apply would skip it.
      const este = out.branches.find((b) => b.tenantId === 't-este');
      expect(este).toMatchObject({
        access: 'EDIT',
        skipReason: 'NO_PERMISSION',
      });
    });
  });

  describe('T7 — the same per-key permission check as apply', () => {
    it('removeVariant only: delete:Product without update:Product is not NO_PERMISSION; read only is', async () => {
      const { preview } = service();
      const out = await preview.preview('u3', 't-centro', 'p-centro', [
        `removeVariant:${KEY_1}`,
      ]);
      const norte = out.branches.find((b) => b.tenantId === 't-norte');
      expect(norte).toMatchObject({ access: 'READ' });
      expect(norte).not.toHaveProperty('skipReason');
      const sur = out.branches.find((b) => b.tenantId === 't-sur');
      expect(sur).toMatchObject({
        access: 'READ',
        skipReason: 'NO_PERMISSION',
      });
    });

    it('a field key needs update:Product: read + delete there → NO_PERMISSION; update without read → NONE without skipReason (apply would write)', async () => {
      const { preview } = service();
      const out = await preview.preview('u3', 't-centro', 'p-centro', ['name']);
      expect(out.branches.find((b) => b.tenantId === 't-norte')).toMatchObject({
        access: 'READ',
        skipReason: 'NO_PERMISSION',
      });
      expect(out.branches.find((b) => b.tenantId === 't-este')).toEqual({
        tenantId: 't-este',
        name: 'Este',
        access: 'NONE',
      });
    });
  });
});

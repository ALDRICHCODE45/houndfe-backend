/**
 * linked-products / T5 (S9, S10, S11, S12, doc 75 §5.3, §8, §10) — POST
 * /products/:id/linked/apply: request-level 400 / 404 before anything is
 * written; then per target, in order: membership / active branch, group
 * member, permissions there, and inside ONE transaction of that branch as
 * the person: token CONFLICT, VARIANT_NOT_LINKED, UNCHANGED, or the writes
 * of the normal edit routes + the APPLIED audit row. Every target gets one
 * ProductLinkEvent (op APPLY). Stock is never written.
 */
import { ForbiddenException, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  BusinessRuleViolationError,
  EntityAlreadyExistsError,
  EntityNotFoundError,
  InvalidArgumentError,
} from '../../shared/domain/domain-error';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantRunnerService } from '../../shared/tenant/tenant-runner.service';
import { parseChangeKeys } from './linked-change-keys';
import { fieldView, linkedToken } from './linked-change-view';
import type { LinkedApplyExecutor } from './linked-apply.executor';
import type { LinkedApplyImages } from './linked-apply-images';
import type { LinkedApplyStore } from './linked-apply.store';
import { LinkedChangesApply } from './linked-changes.apply';
import type { ApplyTargetInput } from './linked-changes.types';
import {
  asRepo,
  authority,
  fakeRepo,
  type RepoOptions,
} from './test-support/apply-fixture';
import {
  KEY_1,
  KEY_2,
  LIST_MAYOREO,
  variant,
} from './test-support/snapshot-fixture';

function harness(options: RepoOptions = {}) {
  const repo = fakeRepo(options);
  const scope: {
    tenantId: string | null;
    userId: string | null;
    inTx: boolean;
  } = { tenantId: null, userId: null, inTx: false };
  const runner = {
    runAsUser: jest.fn(
      async (tenantId: string, userId: string, fn: () => Promise<unknown>) => {
        scope.tenantId = tenantId;
        scope.userId = userId;
        try {
          return await fn();
        } finally {
          scope.tenantId = null;
          scope.userId = null;
        }
      },
    ),
  };
  const TX_CLIENT = { tx: true };
  const tenantPrisma = {
    runInTransaction: jest.fn(async (fn: () => Promise<unknown>) => {
      scope.inTx = true;
      try {
        return await fn();
      } finally {
        scope.inTx = false;
      }
    }),
    getClient: jest.fn(() => TX_CLIENT),
  };
  const writes: Array<{
    tenantId: string | null;
    inTx: boolean;
    productId: string;
    ops: unknown[];
  }> = [];
  const executor = {
    run: jest.fn((productId: string, ops: unknown[]): Promise<unknown> => {
      writes.push({
        tenantId: scope.tenantId,
        inTx: scope.inTx,
        productId,
        ops,
      });
      return Promise.resolve();
    }),
  };
  const events: Array<Record<string, unknown> & { inTx: boolean }> = [];
  const store = {
    // T11 — the target's link locks + member re-check (true: still member).
    lockMembershipInTx: jest.fn<
      Promise<boolean>,
      [groupId: string, tenantId: string, productId: string]
    >(() => {
      if (!scope.inTx) throw new Error('lock outside the transaction');
      return Promise.resolve(true);
    }),
    lockTargetInTx: jest.fn(() => {
      if (!scope.inTx) throw new Error('lock outside the transaction');
      return Promise.resolve();
    }),
    recordEvent: jest.fn((e: Record<string, unknown>) => {
      events.push({ ...e, inTx: scope.inTx });
      return Promise.resolve();
    }),
    recordEventInTx: jest.fn((e: Record<string, unknown>) => {
      events.push({ ...e, inTx: scope.inTx });
      return Promise.resolve();
    }),
  };
  // T6 — image copies prepared before the target transaction.
  const files: Array<{
    call: string;
    tenantId: string | null;
    inTx: boolean;
    ids?: string[];
  }> = [];
  const images = {
    prepare: jest.fn((tenantId: string) => {
      files.push({ call: 'prepare', tenantId, inTx: scope.inTx });
      return Promise.resolve({
        rows: [
          {
            variant: false,
            variantLinkKey: null,
            fileId: 'f-new',
            url: 'https://bucket.test/new.jpg',
            isMain: true,
            sortOrder: 0,
          },
        ],
        fileIds: ['f-new'],
      });
    }),
    deleteFiles: jest.fn((tenantId: string, _userId: string, ids: string[]) => {
      files.push({ call: 'deleteFiles', tenantId, inTx: scope.inTx, ids });
      return Promise.resolve();
    }),
  };
  const service = new LinkedChangesApply(
    asRepo(repo),
    authority(),
    runner as unknown as TenantRunnerService,
    tenantPrisma as unknown as TenantPrismaService,
    executor as unknown as LinkedApplyExecutor,
    store as unknown as LinkedApplyStore,
    images as unknown as LinkedApplyImages,
  );
  const apply = (
    changes: string[],
    targets: ApplyTargetInput[],
    userId = 'u1',
  ) => service.apply(userId, 't-centro', 'p-centro', { changes, targets });
  return {
    repo,
    runner,
    tenantPrisma,
    images,
    files,
    executor,
    store,
    events,
    writes,
    apply,
    TX_CLIENT,
  };
}

const tokenOf = (
  repo: ReturnType<typeof fakeRepo>,
  tenantId: string,
  changes: string[],
  canReadCost = true,
) =>
  linkedToken(
    tenantId,
    `p-${tenantId.slice(2)}`,
    Object.fromEntries(
      parseChangeKeys(changes).map((c) => [
        c.key,
        fieldView(c, repo.snaps[tenantId], canReadCost),
      ]),
    ),
  );

describe('LinkedChangesApply (linked-products T5, S9, S10, S11, S12)', () => {
  describe('request-level errors (nothing read in a target, nothing written)', () => {
    it.each([
      [['quantity'], [{ tenantId: 't-norte' }], 'LINKED_STOCK_NOT_PROPAGATED'],
      [
        [`variant:${KEY_1}:lots`],
        [{ tenantId: 't-norte' }],
        'LINKED_STOCK_NOT_PROPAGATED',
      ],
      [['color'], [{ tenantId: 't-norte' }], 'LINKED_CHANGE_KEY_INVALID'],
      [['name'], [{ tenantId: 't-centro' }], 'LINKED_TARGET_IS_SOURCE'],
      [
        ['name'],
        [{ tenantId: 't-norte' }, { tenantId: 't-norte' }],
        'LINKED_TARGET_DUPLICATE',
      ],
      [
        ['name'],
        [{ tenantId: 't-norte', excludeChanges: ['sku'] }],
        'LINKED_CHANGE_KEY_INVALID',
      ],
      [['name'], [], 'INVALID_ARGUMENT'],
    ])('%j → %j answers 400 %s', async (changes, targets, code) => {
      const h = harness();
      const error = await h.apply(changes, targets).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(InvalidArgumentError);
      expect(error).toMatchObject({ code });
      expect(h.runner.runAsUser).not.toHaveBeenCalled();
      expect(h.events).toEqual([]);
    });

    it('answers the product-detail 404 for a product outside the session branch', async () => {
      const h = harness({ exists: false });
      await expect(
        h.apply(['name'], [{ tenantId: 't-norte' }]),
      ).rejects.toBeInstanceOf(EntityNotFoundError);
    });

    it('answers 404 PRODUCT_NOT_LINKED without a group or with a group of one', async () => {
      for (const options of [
        { groupId: null },
        {
          members: [
            { tenantId: 't-centro', productId: 'p-centro', name: 'Centro' },
          ],
        },
      ] as RepoOptions[]) {
        const h = harness(options);
        const error = await h
          .apply(['name'], [{ tenantId: 't-norte' }])
          .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(NotFoundException);
        expect((error as NotFoundException).getResponse()).toMatchObject({
          statusCode: 404,
          error: 'PRODUCT_NOT_LINKED',
        });
        expect(h.events).toEqual([]);
      }
    });

    it('rejects a key the source cannot supply', async () => {
      const h = harness();
      await expect(
        h.apply([`priceList:${LIST_MAYOREO}`], [{ tenantId: 't-norte' }]),
      ).rejects.toMatchObject({ code: 'LINKED_CHANGE_KEY_INVALID' });
    });

    it('refuses to copy cost the person cannot read in the session branch (403)', async () => {
      const h = harness();
      const error = await h
        .apply(['name', 'purchaseCost'], [{ tenantId: 't-norte' }], 'u2')
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getResponse()).toMatchObject({
        error: 'LINKED_COST_NOT_READABLE',
      });
      expect(h.runner.runAsUser).not.toHaveBeenCalled();
    });
  });

  it('applies the SOURCE values in the target, as the person, in one transaction, with the APPLIED audit row inside it', async () => {
    const h = harness();
    const out = await h.apply(
      ['name', 'priceCents'],
      [{ tenantId: 't-norte' }],
    );

    expect(out).toEqual({
      results: [
        {
          tenantId: 't-norte',
          status: 'APPLIED',
          applied: ['name', 'priceCents'],
          excluded: [],
        },
      ],
    });
    expect(h.runner.runAsUser).toHaveBeenCalledWith(
      't-norte',
      'u1',
      expect.any(Function),
    );
    // Only the differing key is written; name already equals the source.
    expect(h.writes).toEqual([
      {
        tenantId: 't-norte',
        inTx: true,
        productId: 'p-norte',
        ops: [{ op: 'updateProduct', dto: { priceCents: 10000 } }],
      },
    ]);
    expect(h.store.lockTargetInTx).toHaveBeenCalledWith('t-norte', 'p-norte');
    // The target is re-read inside the transaction, on its client.
    expect(h.repo.snapshot).toHaveBeenCalledWith(
      't-norte',
      'p-norte',
      'g-1',
      h.TX_CLIENT,
    );
    expect(h.events).toEqual([
      {
        groupId: 'g-1',
        actorId: 'u1',
        sourceTenantId: 't-centro',
        targetTenantId: 't-norte',
        sourceProductId: 'p-centro',
        targetProductId: 'p-norte',
        fields: ['name', 'priceCents'],
        excludedKeys: [],
        warnings: [],
        status: 'APPLIED',
        reason: null,
        code: null,
        inTx: true,
      },
    ]);
  });

  describe('T12 — event columns (doc 75 §8.1)', () => {
    it('APPLIED: fields = applied keys, excludedKeys = excluded, warnings of the run', async () => {
      const h = harness();
      h.repo.snaps['t-norte'].fields.sku = 'OTRO';
      h.executor.run.mockImplementationOnce(() =>
        Promise.resolve({
          obsoleteFileIds: [],
          usedFileIds: [],
          warnings: ['COST_NOT_COPIED'],
        }),
      );
      await h.apply(
        ['name', 'priceCents', 'sku'],
        [{ tenantId: 't-norte', excludeChanges: ['priceCents'] }],
      );
      expect(h.events).toEqual([
        expect.objectContaining({
          status: 'APPLIED',
          fields: ['name', 'sku'],
          excludedKeys: ['priceCents'],
          warnings: ['COST_NOT_COPIED'],
          code: null,
          sourceProductId: 'p-centro',
          targetProductId: 'p-norte',
        }),
      ]);
    });

    it('UNCHANGED keeps the excluded keys too', async () => {
      const h = harness();
      await h.apply(
        ['name', 'priceCents'],
        [{ tenantId: 't-norte', excludeChanges: ['priceCents'] }],
      );
      expect(h.events).toEqual([
        expect.objectContaining({
          status: 'UNCHANGED',
          fields: ['name'],
          excludedKeys: ['priceCents'],
        }),
      ]);
    });

    it('SKIPPED VALIDATION records its code', async () => {
      const h = harness();
      h.repo.snaps['t-norte'].fields.sku = 'OTRO';
      h.executor.run.mockImplementationOnce(() =>
        Promise.reject(
          new InvalidArgumentError('Catalog price list selection is invalid'),
        ),
      );
      await h.apply(['sku'], [{ tenantId: 't-norte' }]);
      expect(h.events).toEqual([
        expect.objectContaining({
          status: 'SKIPPED',
          reason: 'VALIDATION',
          code: 'INVALID_ARGUMENT',
          targetProductId: 'p-norte',
          inTx: false,
        }),
      ]);
    });

    it('a branch outside the group has no target product', async () => {
      const h = harness();
      await h.apply(['name'], [{ tenantId: 't-libre' }]);
      expect(h.events).toEqual([
        expect.objectContaining({
          targetTenantId: 't-libre',
          sourceProductId: 'p-centro',
          targetProductId: null,
          code: null,
        }),
      ]);
    });
  });

  it('never writes the excluded keys and reports them', async () => {
    const h = harness();
    h.repo.snaps['t-norte'].fields.sku = 'OTRO';
    const out = await h.apply(
      ['name', 'priceCents', 'sku'],
      [{ tenantId: 't-norte', excludeChanges: ['priceCents'] }],
    );
    expect(out.results[0]).toEqual({
      tenantId: 't-norte',
      status: 'APPLIED',
      applied: ['name', 'sku'],
      excluded: ['priceCents'],
    });
    // Norte keeps its own price (12000); only the SKU differed.
    expect(h.writes[0].ops).toEqual([
      { op: 'updateProduct', dto: { sku: 'CRO-2' } },
    ]);
  });

  it('answers UNCHANGED (nothing written) when the target already has the source values', async () => {
    const h = harness();
    const out = await h.apply(
      ['name', 'priceCents'],
      [{ tenantId: 't-norte', excludeChanges: ['priceCents'] }],
    );
    expect(out.results[0]).toEqual({
      tenantId: 't-norte',
      status: 'UNCHANGED',
      excluded: ['priceCents'],
    });
    expect(h.executor.run).not.toHaveBeenCalled();
    expect(h.events).toEqual([
      expect.objectContaining({
        targetTenantId: 't-norte',
        status: 'UNCHANGED',
        fields: ['name'],
        inTx: false,
      }),
    ]);
  });

  it('writes a cost key the person cannot read there (never UNCHANGED, never compared)', async () => {
    const h = harness();
    const out = await h.apply(['purchaseCost'], [{ tenantId: 't-este' }]);
    expect(out.results[0]).toMatchObject({
      status: 'APPLIED',
      applied: ['purchaseCost'],
    });
    expect(h.writes[0].ops).toEqual([
      {
        op: 'updateProduct',
        dto: { purchaseCost: { mode: 'NET', valueCents: 5000 } },
      },
    ]);
  });

  it('accepts the preview token and refuses a stale one with CONFLICT and the current values, writing nothing', async () => {
    const changes = ['name', 'priceCents', 'purchaseCost'];
    const h = harness();
    const fresh = tokenOf(h.repo, 't-norte', changes);
    const ok = await h.apply(changes, [{ tenantId: 't-norte', token: fresh }]);
    expect(ok.results[0].status).toBe('APPLIED');

    const stale = harness();
    const token = tokenOf(stale.repo, 't-norte', changes);
    stale.repo.snaps['t-norte'].fields.name = 'Croqueta 2 kg';
    const out = await stale.apply(changes, [{ tenantId: 't-norte', token }]);
    expect(out.results[0]).toEqual({
      tenantId: 't-norte',
      status: 'SKIPPED',
      reason: 'CONFLICT',
      fields: {
        name: { value: 'Croqueta 2 kg' },
        priceCents: { value: 12000 },
        purchaseCost: {
          value: { mode: 'NET', netCents: 5000, grossCents: 5800 },
        },
      },
    });
    expect(stale.executor.run).not.toHaveBeenCalled();
    expect(stale.events).toEqual([
      expect.objectContaining({ status: 'SKIPPED', reason: 'CONFLICT' }),
    ]);
  });

  it('redacts cost in the CONFLICT values without read:ProductCost there', async () => {
    const h = harness();
    const out = await h.apply(
      ['purchaseCost', 'name'],
      [{ tenantId: 't-este', token: 'v1.stale' }],
    );
    expect(out.results[0]).toMatchObject({
      reason: 'CONFLICT',
      fields: {
        purchaseCost: { redacted: true },
        name: { value: 'Croquetas 2kg' },
      },
    });
  });

  it('skips the whole branch with VARIANT_NOT_LINKED when a variant key has no linked variant there', async () => {
    const h = harness();
    const out = await h.apply(
      ['priceCents', `variant:${KEY_1}:priceCents`],
      [{ tenantId: 't-este' }],
    );
    expect(out.results[0]).toEqual({
      tenantId: 't-este',
      status: 'SKIPPED',
      reason: 'VARIANT_NOT_LINKED',
    });
    expect(h.executor.run).not.toHaveBeenCalled();

    // Excluding the variant key applies the rest.
    const again = harness();
    const ok = await again.apply(
      ['name', `variant:${KEY_1}:priceCents`],
      [{ tenantId: 't-este', excludeChanges: [`variant:${KEY_1}:priceCents`] }],
    );
    expect(ok.results[0].status).toBe('UNCHANGED');
  });

  it('skips per branch: not a member, inactive, not in the group, no permission; each with its audit row', async () => {
    const h = harness();
    const out = await h.apply(
      ['name'],
      [
        { tenantId: 't-ajena' },
        { tenantId: 't-cerrada' },
        { tenantId: 't-libre' },
        { tenantId: 't-sur' },
        { tenantId: 't-oeste' },
      ],
    );
    expect(out.results).toEqual([
      { tenantId: 't-ajena', status: 'SKIPPED', reason: 'NOT_A_MEMBER' },
      { tenantId: 't-cerrada', status: 'SKIPPED', reason: 'TENANT_INACTIVE' },
      { tenantId: 't-libre', status: 'SKIPPED', reason: 'NOT_LINKED' },
      { tenantId: 't-sur', status: 'SKIPPED', reason: 'NO_PERMISSION' },
      { tenantId: 't-oeste', status: 'SKIPPED', reason: 'NO_PERMISSION' },
    ]);
    expect(h.runner.runAsUser).not.toHaveBeenCalled();
    expect(
      h.events.map((e) => [e.targetTenantId, e.status, e.reason, e.inTx]),
    ).toEqual([
      ['t-ajena', 'SKIPPED', 'NOT_A_MEMBER', false],
      ['t-cerrada', 'SKIPPED', 'TENANT_INACTIVE', false],
      ['t-libre', 'SKIPPED', 'NOT_LINKED', false],
      ['t-sur', 'SKIPPED', 'NO_PERMISSION', false],
      ['t-oeste', 'SKIPPED', 'NO_PERMISSION', false],
    ]);
  });

  it.each([
    ['a product field', 'name'],
    ['a barcode', 'barcode'],
    ['a cost', 'purchaseCost'],
    ['a price list', 'priceCents'],
    ['a variant field', `variant:${KEY_1}:sku`],
    ['a variant price', `variant:${KEY_1}:price:${LIST_MAYOREO}`],
  ])(
    'needs update:Product in the target for %s (read-only branch → NO_PERMISSION)',
    async (_label, key) => {
      const h = harness();
      const out = await h.apply([key], [{ tenantId: 't-sur' }]);
      expect(out.results[0]).toEqual({
        tenantId: 't-sur',
        status: 'SKIPPED',
        reason: 'NO_PERMISSION',
      });
    },
  );

  it('maps a taken SKU / barcode and a validation error of the edit routes; nothing is half-written', async () => {
    const cases: Array<[Error, Record<string, unknown>]> = [
      [
        new EntityAlreadyExistsError('SKU', 'CRO-2'),
        { status: 'SKIPPED', reason: 'SKU_TAKEN' },
      ],
      [
        new EntityAlreadyExistsError('Barcode', '7501234567890'),
        { status: 'SKIPPED', reason: 'BARCODE_TAKEN' },
      ],
      [
        new InvalidArgumentError('Catalog price list selection is invalid'),
        {
          status: 'SKIPPED',
          reason: 'VALIDATION',
          code: 'INVALID_ARGUMENT',
          message: 'Catalog price list selection is invalid',
        },
      ],
    ];
    for (const [error, expected] of cases) {
      const h = harness();
      h.repo.snaps['t-norte'].fields.sku = 'OTRO';
      h.executor.run.mockImplementationOnce(() => Promise.reject(error));
      const out = await h.apply(
        ['sku', 'priceCents'],
        [{ tenantId: 't-norte' }],
      );
      expect(out.results[0]).toEqual({ tenantId: 't-norte', ...expected });
      expect(h.store.recordEventInTx).not.toHaveBeenCalled();
      expect(h.events).toEqual([
        expect.objectContaining({
          status: 'SKIPPED',
          reason: expected.reason,
          inTx: false,
        }),
      ]);
    }
  });

  it('reports FAILED UNEXPECTED (logged) for an unknown error and goes on with the next branch', async () => {
    const log = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const h = harness();
    h.executor.run.mockImplementationOnce(() =>
      Promise.reject(
        new Prisma.PrismaClientUnknownRequestError('boom', {
          clientVersion: 'x',
        }),
      ),
    );
    const out = await h.apply(
      ['priceCents'],
      [{ tenantId: 't-norte' }, { tenantId: 't-este' }],
    );
    expect(out.results).toEqual([
      { tenantId: 't-norte', status: 'FAILED', reason: 'UNEXPECTED' },
      {
        tenantId: 't-este',
        status: 'UNCHANGED',
        excluded: [],
      },
    ]);
    expect(log).toHaveBeenCalled();
    expect(h.events.map((e) => [e.targetTenantId, e.status, e.reason])).toEqual(
      [
        ['t-norte', 'FAILED', 'UNEXPECTED'],
        ['t-este', 'UNCHANGED', null],
      ],
    );
    log.mockRestore();
  });

  it('never writes stock: no op touches quantity or lots', async () => {
    const h = harness();
    h.repo.snaps['t-norte'].fields.minQuantity = 9;
    h.repo.snaps['t-norte'].variants[0].fields.sku = 'OTRA';
    await h.apply(
      [
        'minQuantity',
        'useStock',
        `variant:${KEY_1}:sku`,
        `variant:${KEY_1}:minQuantity`,
      ],
      [{ tenantId: 't-norte' }],
    );
    const text = JSON.stringify(h.writes);
    expect(text).not.toMatch(/"quantity"|"lots"|initialStock|hasVariants/);
    expect(h.writes[0].ops).toEqual([
      { op: 'updateProduct', dto: { minQuantity: 0 } },
      {
        op: 'updateVariant',
        variantId: 'v-t-norte',
        dto: { sku: 'RES-t-centro' },
      },
    ]);
  });

  describe('T6 structural keys (S11, S12)', () => {
    it('removeVariant needs delete:Product there (update:Product alone → NO_PERMISSION)', async () => {
      const h = harness();
      h.repo.snaps['t-norte'].variants[0].quantity = 0;
      const out = await h.apply(
        [`removeVariant:${KEY_1}`],
        [{ tenantId: 't-este' }, { tenantId: 't-norte' }],
      );
      expect(out.results).toEqual([
        { tenantId: 't-este', status: 'SKIPPED', reason: 'NO_PERMISSION' },
        {
          tenantId: 't-norte',
          status: 'APPLIED',
          applied: [`removeVariant:${KEY_1}`],
          excluded: [],
        },
      ]);
      expect(h.writes).toEqual([
        {
          tenantId: 't-norte',
          inTx: true,
          productId: 'p-norte',
          ops: [{ op: 'removeVariant', variantId: 'v-t-norte' }],
        },
      ]);
    });

    it('removeVariant: already gone → UNCHANGED; the key lives elsewhere but not there → VARIANT_NOT_LINKED', async () => {
      const gone = harness();
      gone.repo.snaps['t-norte'].variants = [];
      gone.repo.snaps['t-norte'].groupVariantLinkKeys = [KEY_2];
      const a = await gone.apply(
        [`removeVariant:${KEY_1}`],
        [{ tenantId: 't-norte' }],
      );
      expect(a.results[0]).toEqual({
        tenantId: 't-norte',
        status: 'UNCHANGED',
        excluded: [],
      });

      const elsewhere = harness();
      elsewhere.repo.snaps['t-norte'].variants = [];
      elsewhere.repo.snaps['t-norte'].groupVariantLinkKeys = [KEY_1];
      const b = await elsewhere.apply(
        [`removeVariant:${KEY_1}`],
        [{ tenantId: 't-norte' }],
      );
      expect(b.results[0]).toEqual({
        tenantId: 't-norte',
        status: 'SKIPPED',
        reason: 'VARIANT_NOT_LINKED',
      });
      expect(elsewhere.executor.run).not.toHaveBeenCalled();
    });

    it('removeVariant blocked there (same guard as deleting it there) → VALIDATION with that code', async () => {
      const h = harness();
      h.repo.snaps['t-norte'].variants[0].quantity = 0;
      h.executor.run.mockImplementationOnce(() =>
        Promise.reject(
          new BusinessRuleViolationError(
            'Variant has backorders',
            'VARIANT_HAS_BACKORDERS',
          ),
        ),
      );
      const out = await h.apply(
        [`removeVariant:${KEY_1}`],
        [{ tenantId: 't-norte' }],
      );
      expect(out.results[0]).toEqual({
        tenantId: 't-norte',
        status: 'SKIPPED',
        reason: 'VALIDATION',
        code: 'VARIANT_HAS_BACKORDERS',
        message: 'Variant has backorders',
      });
      expect(h.store.recordEventInTx).not.toHaveBeenCalled();
    });

    it('addVariant: creates it when not linked there; UNCHANGED when already linked', async () => {
      const h = harness();
      h.repo.snaps['t-centro'].variants.push(
        variant('v-new', null, { name: 'Grande' }),
      );
      const out = await h.apply(
        ['addVariant:v-new'],
        [{ tenantId: 't-norte' }],
      );
      expect(out.results[0]).toEqual({
        tenantId: 't-norte',
        status: 'APPLIED',
        applied: ['addVariant:v-new'],
        excluded: [],
      });
      expect(h.writes[0].ops).toEqual([
        {
          op: 'addVariant',
          groupId: 'g-1',
          sourceTenantId: 't-centro',
          sourceProductId: 'p-centro',
          sourceVariantId: 'v-new',
          copyCost: true,
        },
      ]);

      const linked = harness();
      const again = await linked.apply(
        ['addVariant:v-t-centro'],
        [{ tenantId: 't-norte' }],
      );
      expect(again.results[0]).toEqual({
        tenantId: 't-norte',
        status: 'UNCHANGED',
        excluded: [],
      });
      expect(linked.executor.run).not.toHaveBeenCalled();
    });

    it('T11 — re-checks the membership under the link locks in the target transaction: unlinked (and another product linked) meanwhile → SKIPPED NOT_LINKED, nothing written', async () => {
      const h = harness();
      h.repo.snaps['t-centro'].variants.push(
        variant('v-new', null, { name: 'Grande' }),
      );
      // Between loading the group and the target transaction, p-norte left
      // the group (and another Norte product may have joined it).
      h.store.lockMembershipInTx.mockResolvedValue(false);
      const out = await h.apply(
        ['addVariant:v-new', 'name'],
        [{ tenantId: 't-norte' }],
      );
      expect(out.results[0]).toEqual({
        tenantId: 't-norte',
        status: 'SKIPPED',
        reason: 'NOT_LINKED',
      });
      expect(h.store.lockMembershipInTx).toHaveBeenCalledWith(
        'g-1',
        't-norte',
        'p-norte',
      );
      expect(h.executor.run).not.toHaveBeenCalled();
      expect(h.store.recordEventInTx).not.toHaveBeenCalled();
      expect(h.repo.snapshot).not.toHaveBeenCalledWith(
        't-norte',
        expect.anything(),
        expect.anything(),
        h.TX_CLIENT,
      );
      expect(h.events).toEqual([
        expect.objectContaining({
          targetTenantId: 't-norte',
          status: 'SKIPPED',
          reason: 'NOT_LINKED',
          inTx: false,
        }),
      ]);
    });

    it('T11 — the link locks come first in the target transaction (product advisory, group), then the edit locks', async () => {
      const h = harness();
      await h.apply(['name', 'priceCents'], [{ tenantId: 't-norte' }]);
      const [membership] = h.store.lockMembershipInTx.mock.invocationCallOrder;
      const [target] = h.store.lockTargetInTx.mock.invocationCallOrder;
      expect(membership).toBeLessThan(target);
    });

    it('addVariant of a variant the source does not have → 400 LINKED_CHANGE_KEY_INVALID', async () => {
      const h = harness();
      await expect(
        h.apply(['addVariant:v-nope'], [{ tenantId: 't-norte' }]),
      ).rejects.toMatchObject({ code: 'LINKED_CHANGE_KEY_INVALID' });
    });

    it('archiveProduct / restoreProduct: APPLIED or UNCHANGED by the target state', async () => {
      const h = harness();
      const out = await h.apply(['archiveProduct'], [{ tenantId: 't-norte' }]);
      expect(out.results[0].status).toBe('APPLIED');
      expect(h.writes[0].ops).toEqual([
        { op: 'archiveProduct', actorId: 'u1' },
      ]);

      const archived = harness();
      archived.repo.snaps['t-norte'].archived = true;
      const same = await archived.apply(
        ['archiveProduct'],
        [{ tenantId: 't-norte' }],
      );
      expect(same.results[0].status).toBe('UNCHANGED');
      const restored = await archived.apply(
        ['restoreProduct'],
        [{ tenantId: 't-norte' }],
      );
      expect(restored.results[0].status).toBe('APPLIED');
      expect(archived.writes[0].ops).toEqual([{ op: 'restoreProduct' }]);
    });

    it('images: copies the files BEFORE the transaction as the person there, swaps rows inside it, deletes the replaced files after commit', async () => {
      const h = harness();
      h.repo.snaps['t-centro'].images = [
        {
          variantId: null,
          variantLinkKey: null,
          url: 'https://bucket.test/a.jpg',
          isMain: true,
          file: {
            storageKey: 'Product/p/a.jpg',
            mimeType: 'image/jpeg',
            sizeBytes: 10,
          },
        },
      ];
      h.executor.run.mockImplementationOnce(
        (productId: string, ops: unknown[]) => {
          h.writes.push({ tenantId: 't-norte', inTx: true, productId, ops });
          return Promise.resolve({
            obsoleteFileIds: ['f-old'],
            usedFileIds: ['f-new'],
          });
        },
      );
      const out = await h.apply(['images'], [{ tenantId: 't-norte' }]);
      expect(out.results[0]).toMatchObject({
        status: 'APPLIED',
        applied: ['images'],
      });
      expect(h.images.prepare).toHaveBeenCalledWith(
        't-norte',
        'u1',
        'p-norte',
        h.repo.snaps['t-centro'].images,
      );
      expect(h.writes[0].ops).toEqual([
        {
          op: 'replaceImages',
          groupId: 'g-1',
          rows: [expect.objectContaining({ fileId: 'f-new' })],
        },
      ]);
      expect(h.files).toEqual([
        { call: 'prepare', tenantId: 't-norte', inTx: false },
        {
          call: 'deleteFiles',
          tenantId: 't-norte',
          inTx: false,
          ids: ['f-old'],
        },
      ]);
    });

    it('images: a storage failure leaves the target untouched → SKIPPED VALIDATION IMAGES_NOT_COPIED', async () => {
      const h = harness();
      h.images.prepare.mockImplementationOnce(() =>
        Promise.reject(
          new InvalidArgumentError(
            'images: the image files could not be copied to that branch',
            'IMAGES_NOT_COPIED',
          ),
        ),
      );
      const out = await h.apply(['images', 'name'], [{ tenantId: 't-norte' }]);
      expect(out.results[0]).toEqual({
        tenantId: 't-norte',
        status: 'SKIPPED',
        reason: 'VALIDATION',
        code: 'IMAGES_NOT_COPIED',
        message: 'images: the image files could not be copied to that branch',
      });
      expect(h.tenantPrisma.runInTransaction).not.toHaveBeenCalled();
      expect(h.executor.run).not.toHaveBeenCalled();
    });

    it('images: the prepared copies are deleted when the transaction fails or nothing differs', async () => {
      const failed = harness();
      failed.repo.snaps['t-norte'].fields.location = 'Otra';
      failed.executor.run.mockImplementationOnce(() =>
        Promise.reject(new InvalidArgumentError('nope')),
      );
      const a = await failed.apply(
        ['images', 'location'],
        [{ tenantId: 't-norte' }],
      );
      expect(a.results[0]).toMatchObject({ reason: 'VALIDATION' });
      expect(failed.files.at(-1)).toEqual({
        call: 'deleteFiles',
        tenantId: 't-norte',
        inTx: false,
        ids: ['f-new'],
      });

      const same = harness();
      const b = await same.apply(['images'], [{ tenantId: 't-norte' }]);
      expect(b.results[0].status).toBe('UNCHANGED');
      expect(same.files.at(-1)).toEqual({
        call: 'deleteFiles',
        tenantId: 't-norte',
        inTx: false,
        ids: ['f-new'],
      });
    });

    it('images: no copies for branches skipped before the transaction', async () => {
      const h = harness();
      await h.apply(
        ['images'],
        [{ tenantId: 't-sur' }, { tenantId: 't-ajena' }],
      );
      expect(h.images.prepare).not.toHaveBeenCalled();
    });
  });

  describe('T7 verify fixes (S9, S10, S12)', () => {
    it('addVariant copies the cost only with read:ProductCost in the session branch', async () => {
      const h = harness();
      h.repo.snaps['t-centro'].variants.push(
        variant('v-new', null, { name: 'Grande', purchaseCost: 300 }),
      );
      await h.apply(['addVariant:v-new'], [{ tenantId: 't-norte' }]);
      expect(h.writes[0].ops).toEqual([
        expect.objectContaining({ op: 'addVariant', copyCost: true }),
      ]);

      // u2 does not read cost in Centro: never moves it to Norte.
      const blind = harness();
      blind.repo.snaps['t-centro'].variants.push(
        variant('v-new', null, { name: 'Grande', purchaseCost: 300 }),
      );
      blind.executor.run.mockImplementationOnce(() =>
        Promise.resolve({
          obsoleteFileIds: [],
          usedFileIds: [],
          warnings: ['COST_NOT_COPIED'],
        }),
      );
      const out = await blind.apply(
        ['addVariant:v-new'],
        [{ tenantId: 't-norte' }],
        'u2',
      );
      expect(blind.executor.run.mock.calls[0][1]).toEqual([
        expect.objectContaining({ op: 'addVariant', copyCost: false }),
      ]);
      expect(out.results[0]).toEqual({
        tenantId: 't-norte',
        status: 'APPLIED',
        applied: ['addVariant:v-new'],
        excluded: [],
        warnings: ['COST_NOT_COPIED'],
      });
    });

    it('removeVariant of a variant with stock there → SKIPPED VALIDATION LINKED_VARIANT_HAS_STOCK, nothing written', async () => {
      for (const quantity of [4, -2]) {
        const h = harness();
        h.repo.snaps['t-norte'].variants[0].quantity = quantity;
        const out = await h.apply(
          [`removeVariant:${KEY_1}`],
          [{ tenantId: 't-norte' }],
        );
        expect(out.results[0]).toEqual({
          tenantId: 't-norte',
          status: 'SKIPPED',
          reason: 'VALIDATION',
          code: 'LINKED_VARIANT_HAS_STOCK',
          message: expect.stringMatching(/stock/) as unknown as string,
        });
        expect(h.executor.run).not.toHaveBeenCalled();
        expect(h.store.recordEventInTx).not.toHaveBeenCalled();
        expect(h.events).toEqual([
          expect.objectContaining({ status: 'SKIPPED', reason: 'VALIDATION' }),
        ]);
      }
    });

    it('CONFLICT shows the current values only with read:Product there', async () => {
      const h = harness();
      const out = await h.apply(
        ['name'],
        [{ tenantId: 't-este', token: 'v1.stale' }],
        'u3',
      );
      expect(out.results[0]).toEqual({
        tenantId: 't-este',
        status: 'SKIPPED',
        reason: 'CONFLICT',
      });
      expect(h.executor.run).not.toHaveBeenCalled();
    });
  });
});

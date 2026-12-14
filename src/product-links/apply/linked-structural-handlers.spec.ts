/**
 * linked-products / T6 (S11, S12, doc 75 §5.1, §5.3, §9) — the structural
 * keys: `images`, `addVariant:<source variantId>`,
 * `removeVariant:<variantLinkKey>`, `archiveProduct`, `restoreProduct`.
 * What each reads in a branch (preview value / sameAsSource), the value it
 * copies from the source, the permissions of the equivalent route in the
 * target, and the write it becomes there.
 */
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import type {
  LinkedImageSnapshot,
  LinkedProductSnapshot,
} from '../linked-read/linked-snapshot';
import { parseChangeKeys } from './linked-change-keys';
import { sourceView } from './linked-change-view';
import type {
  LinkedChange,
  LinkedWriteContext,
  PreparedImages,
} from './linked-change.types';
import {
  KEY_1,
  KEY_2,
  snapshot,
  variant,
} from './test-support/snapshot-fixture';

const one = (key: string): LinkedChange => parseChangeKeys([key])[0];

/** As loadLinkedSource does: the key bound to the source. */
const bound = (key: string, source: LinkedProductSnapshot): LinkedChange => {
  const c = one(key);
  return Object.assign(c, c.handler.bind?.(source, c) ?? {});
};

const value = (c: LinkedChange, s: LinkedProductSnapshot) =>
  c.handler.read(s, c);
const sourceValue = (c: LinkedChange, s: LinkedProductSnapshot) =>
  (c.handler.readSource ?? c.handler.read)(s, c);

const image = (
  over: Partial<LinkedImageSnapshot> = {},
): LinkedImageSnapshot => ({
  variantId: null,
  variantLinkKey: null,
  url: 'https://bucket.test/a.jpg',
  isMain: false,
  file: {
    storageKey: 'Product/p/a.jpg',
    mimeType: 'image/jpeg',
    sizeBytes: 10,
  },
  ...over,
});

function source(): LinkedProductSnapshot {
  return snapshot(
    't-centro',
    'p-centro',
    { hasVariants: true },
    {
      hasVariants: true,
      variants: [
        variant('v-linked', KEY_1, { name: 'Chica', sku: 'RES-CH' }),
        variant('v-new', null, { name: 'Grande', sku: 'RES-GR' }),
      ],
      groupVariantLinkKeys: [KEY_1],
      images: [
        image({ isMain: true }),
        image({
          variantId: 'v-linked',
          variantLinkKey: KEY_1,
          url: 'https://bucket.test/b.png',
          file: {
            storageKey: 'ProductVariant/v/b.png',
            mimeType: 'image/png',
            sizeBytes: 20,
          },
        }),
        image({ url: 'https://cdn.example/x.jpg', file: null }),
      ],
    },
  );
}

function target(over: Partial<LinkedProductSnapshot> = {}) {
  return snapshot(
    't-norte',
    'p-norte',
    { hasVariants: true },
    {
      hasVariants: true,
      variants: [variant('vn-linked', KEY_1, { name: 'Chica', sku: 'N-CH' })],
      groupVariantLinkKeys: [KEY_1],
      ...over,
    },
  );
}

const ctx = (over: Partial<LinkedWriteContext> = {}): LinkedWriteContext => ({
  groupId: 'g-1',
  actorId: 'u1',
  source: source(),
  copyCost: true,
  ...over,
});

describe('linked structural keys (linked-products T6, S11, S12)', () => {
  describe('parse', () => {
    it.each([
      ['images', 'images'],
      ['archiveProduct', 'archiveProduct'],
      ['restoreProduct', 'restoreProduct'],
      ['addVariant:v-new', 'addVariant'],
      [`removeVariant:${KEY_1}`, 'removeVariant'],
    ])('parses %s', (key, kind) => {
      expect(one(key)).toMatchObject({ key, kind });
    });

    it('keeps the source variant id and the link key', () => {
      expect(one('addVariant:v-new')).toMatchObject({ variantId: 'v-new' });
      expect(one(`removeVariant:${KEY_1}`)).toMatchObject({ linkKey: KEY_1 });
    });

    it('rejects archiveProduct together with restoreProduct', () => {
      let error: unknown;
      try {
        parseChangeKeys(['archiveProduct', 'restoreProduct']);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(InvalidArgumentError);
      expect(error).toMatchObject({ code: 'LINKED_CHANGE_KEY_INVALID' });
    });
  });

  describe('permissions in the target mirror the routes', () => {
    it.each([
      ['images', [['update', 'Product']]],
      ['addVariant:v-new', [['update', 'Product']]],
      [`removeVariant:${KEY_1}`, [['delete', 'Product']]],
      ['archiveProduct', [['update', 'Product']]],
      ['restoreProduct', [['update', 'Product']]],
    ])('%s needs %j', (key, permissions) => {
      const c = one(key);
      expect(c.handler.permissions(c)).toEqual(permissions);
      expect(c.handler.isCost(c)).toBe(false);
    });
  });

  describe('images', () => {
    it('reads an ordered fingerprint without storage keys or file URLs', () => {
      const c = one('images');
      expect(value(c, source())).toEqual({
        found: true,
        value: [
          {
            variant: false,
            variantLinkKey: null,
            isMain: true,
            file: { mimeType: 'image/jpeg', sizeBytes: 10 },
            url: null,
          },
          {
            variant: true,
            variantLinkKey: KEY_1,
            isMain: false,
            file: { mimeType: 'image/png', sizeBytes: 20 },
            url: null,
          },
          {
            variant: false,
            variantLinkKey: null,
            isMain: false,
            file: null,
            url: 'https://cdn.example/x.jpg',
          },
        ],
      });
      expect(value(c, target())).toEqual({ found: true, value: [] });
    });

    it('is the same across branches for copies (new files) and differs on order or main', () => {
      const c = one('images');
      const copied = target({
        images: source().images!.map((i) => ({
          ...i,
          url: i.file ? `https://bucket.test/copy-${i.url.length}` : i.url,
          variantId: i.variantId ? 'vn-linked' : null,
          file: i.file && { ...i.file, storageKey: `copy/${i.file.sizeBytes}` },
        })),
      });
      const a = value(c, source());
      const b = value(c, copied);
      expect(c.handler.same(c, a.found && a.value, b.found && b.value)).toBe(
        true,
      );

      const reordered = target({ images: [...copied.images!].reverse() });
      const r = value(c, reordered);
      expect(c.handler.same(c, a.found && a.value, r.found && r.value)).toBe(
        false,
      );
      const otherMain = target({
        images: copied.images!.map((i, n) => ({ ...i, isMain: n === 2 })),
      });
      const m = value(c, otherMain);
      expect(c.handler.same(c, a.found && a.value, m.found && m.value)).toBe(
        false,
      );
    });

    it('writes the prepared copies; refuses without them', () => {
      const c = one('images');
      const prepared: PreparedImages = {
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
      };
      expect(c.handler.write(c, [], target(), ctx({ prepared }))).toEqual([
        { op: 'replaceImages', groupId: 'g-1', rows: prepared.rows },
      ]);
      expect(() => c.handler.write(c, [], target(), ctx())).toThrow(/images/);
    });
  });

  describe('addVariant', () => {
    it('needs a variant of the source product', () => {
      const c = one('addVariant:v-nope');
      expect(c.handler.sourceProblem(source(), c)).toMatch(/v-nope/);
      const ok = one('addVariant:v-new');
      expect(ok.handler.sourceProblem(source(), ok)).toBeNull();
    });

    it('shows the variant in each branch; linked there = same as source', () => {
      const s = source();
      const linked = bound('addVariant:v-linked', s);
      expect(linked.linkKey).toBe(KEY_1);
      expect(sourceValue(linked, s)).toEqual({
        found: true,
        value: {
          variantId: 'v-linked',
          name: 'Chica',
          sku: 'RES-CH',
          barcode: null,
        },
      });
      const there = value(linked, target());
      expect(there).toEqual({
        found: true,
        value: {
          variantId: 'vn-linked',
          name: 'Chica',
          sku: 'N-CH',
          barcode: null,
        },
      });
      const shown = sourceView(linked, s, true);
      expect(shown).toEqual({
        value: {
          variantId: 'v-linked',
          name: 'Chica',
          sku: 'RES-CH',
          barcode: null,
        },
      });
      expect(
        linked.handler.same(
          linked,
          'value' in shown && shown.value,
          there.found && there.value,
        ),
      ).toBe(true);

      // Not linked anywhere yet: nothing there.
      const fresh = bound('addVariant:v-new', s);
      expect(fresh.linkKey).toBeUndefined();
      const none = value(fresh, target());
      expect(none).toEqual({ found: true, value: null });
      expect(
        fresh.handler.same(
          fresh,
          (sourceValue(fresh, s) as { value: unknown }).value,
          null,
        ),
      ).toBe(false);
    });

    it('writes the addVariant op of the source variant', () => {
      const s = source();
      const c = bound('addVariant:v-new', s);
      expect(c.handler.write(c, {}, target(), ctx({ source: s }))).toEqual([
        {
          op: 'addVariant',
          groupId: 'g-1',
          sourceTenantId: 't-centro',
          sourceProductId: 'p-centro',
          sourceVariantId: 'v-new',
          copyCost: true,
        },
      ]);
      // T7 — the session cannot read cost: the op carries it.
      expect(
        c.handler.write(c, {}, target(), ctx({ source: s, copyCost: false })),
      ).toEqual([expect.objectContaining({ copyCost: false })]);
    });

    it('refuses a target without variants (adding one would zero its stock)', () => {
      const s = source();
      const c = bound('addVariant:v-new', s);
      const plain = snapshot('t-norte', 'p-norte');
      let error: unknown;
      try {
        c.handler.write(c, {}, plain, ctx({ source: s }));
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(InvalidArgumentError);
      expect(error).toMatchObject({ code: 'LINKED_STOCK_NOT_PROPAGATED' });
    });
  });

  describe('removeVariant', () => {
    it('copies «gone»: linked there → its variant; elsewhere only → missing; nowhere → gone', () => {
      const c = one(`removeVariant:${KEY_1}`);
      expect(c.handler.sourceProblem(source(), c)).toBeNull();
      expect(sourceValue(c, source())).toEqual({ found: true, value: null });

      expect(value(c, target())).toEqual({
        found: true,
        value: {
          variantId: 'vn-linked',
          name: 'Chica',
          sku: 'N-CH',
          barcode: null,
        },
      });
      // The key lives in another branch but not here.
      expect(
        value(c, target({ variants: [], groupVariantLinkKeys: [KEY_1] })),
      ).toEqual({ found: false });
      // Already gone everywhere (retry after success).
      expect(
        value(c, target({ variants: [], groupVariantLinkKeys: [KEY_2] })),
      ).toEqual({ found: true, value: null });

      expect(c.handler.same(c, null, null)).toBe(true);
      expect(c.handler.same(c, null, { variantId: 'x' })).toBe(false);
    });

    it('writes the removeVariant op of the target variant', () => {
      const c = one(`removeVariant:${KEY_1}`);
      const empty = target();
      empty.variants[0].quantity = 0;
      expect(c.handler.write(c, null, empty, ctx())).toEqual([
        { op: 'removeVariant', variantId: 'vn-linked' },
      ]);
    });

    it('refuses a variant with stock there (stock never moves through links)', () => {
      const c = one(`removeVariant:${KEY_1}`);
      for (const quantity of [3, -1]) {
        const t = target();
        t.variants[0].quantity = quantity;
        let error: unknown;
        try {
          c.handler.write(c, null, t, ctx());
        } catch (e) {
          error = e;
        }
        expect(error).toMatchObject({ code: 'LINKED_VARIANT_HAS_STOCK' });
      }
    });
  });

  describe('archiveProduct / restoreProduct', () => {
    it('copy the wanted state and compare with the branch state', () => {
      const archive = one('archiveProduct');
      const restore = one('restoreProduct');
      const active = target();
      const archived = target({ archived: true });
      expect(sourceValue(archive, source())).toEqual({
        found: true,
        value: true,
      });
      expect(sourceValue(restore, source())).toEqual({
        found: true,
        value: false,
      });
      expect(value(archive, active)).toEqual({ found: true, value: false });
      expect(value(archive, archived)).toEqual({ found: true, value: true });
      expect(archive.handler.same(archive, true, true)).toBe(true);
      expect(archive.handler.same(archive, true, false)).toBe(false);
    });

    it('write the archive / restore ops', () => {
      const archive = one('archiveProduct');
      const restore = one('restoreProduct');
      expect(archive.handler.write(archive, true, target(), ctx())).toEqual([
        { op: 'archiveProduct', actorId: 'u1' },
      ]);
      expect(restore.handler.write(restore, false, target(), ctx())).toEqual([
        { op: 'restoreProduct' },
      ]);
    });
  });
});

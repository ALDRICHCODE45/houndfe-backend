/**
 * linked-products / T6 (S12, doc 75 §5.1 `images`) — images of one target:
 *
 *   - prepare (BEFORE the target transaction, as the person there): each
 *     stored source image is copied in storage as a NEW file of the target
 *     (FilesService.copyAndRegister, the phase-1 copy); external URLs are
 *     kept. Any failure deletes the copies already made and answers
 *     IMAGES_NOT_COPIED: the target's images are untouched;
 *   - replaceInTx (INSIDE it): the target's image rows are swapped for the
 *     prepared ones (source order, main flags), variant images on the target
 *     variant of the same variantLinkKey; the replaced files are returned to
 *     be deleted after commit;
 *   - deleteFiles: best effort, never throws.
 */
import { Logger } from '@nestjs/common';
import type { FilesService } from '../../files/files.service';
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import type { TenantPrismaService } from '../../shared/prisma/tenant-prisma.service';
import type { TenantRunnerService } from '../../shared/tenant/tenant-runner.service';
import type { LinkedImageSnapshot } from '../linked-read/linked-snapshot';
import { LinkedApplyImages } from './linked-apply-images';
import type { PreparedImageRow } from './linked-change.types';

const KEY = '5b0f6f43-3f1e-4b8e-9d55-2f5b6c1d7a10';

function harness(inTx = true) {
  const scope = {
    tenantId: null as string | null,
    userId: null as string | null,
  };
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
  let n = 0;
  const copies: Array<Record<string, unknown>> = [];
  const deleted: string[] = [];
  const files = {
    copyAndRegister: jest.fn((input: Record<string, unknown>) => {
      copies.push({ ...input, tenantId: scope.tenantId });
      n += 1;
      return Promise.resolve({
        id: `f-${n}`,
        url: `https://bucket.test/c${n}`,
      });
    }),
    delete: jest.fn((id: string) => {
      deleted.push(`${scope.tenantId}:${id}`);
      return Promise.resolve();
    }),
  };
  const db = {
    productVariantLink: {
      findMany: jest.fn(() =>
        Promise.resolve([{ variantLinkKey: KEY, variantId: 'vn-1' }]),
      ),
    },
    productImage: {
      findMany: jest.fn(() =>
        Promise.resolve([{ fileId: 'f-old' }, { fileId: null }]),
      ),
      deleteMany: jest.fn(() => Promise.resolve({ count: 2 })),
      createMany: jest.fn(() => Promise.resolve({ count: 2 })),
    },
    fileObject: { updateMany: jest.fn(() => Promise.resolve({ count: 1 })) },
  };
  const tenantPrisma = {
    isInTransaction: () => inTx,
    getTenantId: () => 't-norte',
    getClient: () => db,
  };
  const images = new LinkedApplyImages(
    files as unknown as FilesService,
    runner as unknown as TenantRunnerService,
    tenantPrisma as unknown as TenantPrismaService,
  );
  return { images, files, copies, deleted, db, runner };
}

const stored = (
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

describe('LinkedApplyImages (linked-products T6, S12)', () => {
  it('prepare copies every stored image as a new file of the target, as the person there, in source order', async () => {
    const h = harness();
    const out = await h.images.prepare('t-norte', 'u1', 'p-norte', [
      stored({ isMain: true }),
      stored({ url: 'https://cdn.example/x.jpg', file: null }),
      stored({
        variantId: 'v-src',
        variantLinkKey: KEY,
        file: {
          storageKey: 'ProductVariant/v/b.png',
          mimeType: 'image/png',
          sizeBytes: 20,
        },
      }),
    ]);
    expect(h.copies).toEqual([
      {
        sourceStorageKey: 'Product/p/a.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 10,
        ownerType: 'Product',
        ownerId: 'p-norte',
        uploadedBy: 'u1',
        tenantId: 't-norte',
      },
      {
        sourceStorageKey: 'ProductVariant/v/b.png',
        mimeType: 'image/png',
        sizeBytes: 20,
        ownerType: 'Product',
        ownerId: 'p-norte',
        uploadedBy: 'u1',
        tenantId: 't-norte',
      },
    ]);
    expect(out).toEqual({
      fileIds: ['f-1', 'f-2'],
      rows: [
        {
          variant: false,
          variantLinkKey: null,
          fileId: 'f-1',
          url: 'https://bucket.test/c1',
          isMain: true,
          sortOrder: 0,
        },
        {
          variant: false,
          variantLinkKey: null,
          fileId: null,
          url: 'https://cdn.example/x.jpg',
          isMain: false,
          sortOrder: 1,
        },
        {
          variant: true,
          variantLinkKey: KEY,
          fileId: 'f-2',
          url: 'https://bucket.test/c2',
          isMain: false,
          sortOrder: 2,
        },
      ],
    });
  });

  it('prepare: a storage failure deletes the copies already made and answers IMAGES_NOT_COPIED', async () => {
    const log = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const h = harness();
    h.files.copyAndRegister
      .mockImplementationOnce(() => Promise.resolve({ id: 'f-1', url: 'u1' }))
      .mockImplementationOnce(() => Promise.reject(new Error('NoSuchKey')));
    const error = await h.images
      .prepare('t-norte', 'u1', 'p-norte', [stored(), stored()])
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidArgumentError);
    expect(error).toMatchObject({ code: 'IMAGES_NOT_COPIED' });
    expect(h.deleted).toEqual(['t-norte:f-1']);
    log.mockRestore();
  });

  it('replaceInTx swaps the target rows for the prepared ones and returns the replaced files', async () => {
    const h = harness();
    const rows: PreparedImageRow[] = [
      {
        variant: false,
        variantLinkKey: null,
        fileId: 'f-1',
        url: 'c1',
        isMain: true,
        sortOrder: 0,
      },
      {
        variant: true,
        variantLinkKey: KEY,
        fileId: 'f-2',
        url: 'c2',
        isMain: true,
        sortOrder: 1,
      },
    ];
    const out = await h.images.replaceInTx('g-1', 'p-norte', rows);
    expect(h.db.productVariantLink.findMany).toHaveBeenCalledWith({
      where: {
        groupId: 'g-1',
        tenantId: 't-norte',
        variantLinkKey: { in: [KEY] },
      },
      select: { variantLinkKey: true, variantId: true },
    });
    expect(h.db.productImage.deleteMany).toHaveBeenCalledWith({
      where: { tenantId: 't-norte', productId: 'p-norte' },
    });
    expect(h.db.productImage.createMany).toHaveBeenCalledWith({
      data: [
        {
          tenantId: 't-norte',
          productId: 'p-norte',
          variantId: null,
          fileId: 'f-1',
          url: 'c1',
          isMain: true,
          sortOrder: 0,
        },
        {
          tenantId: 't-norte',
          productId: 'p-norte',
          variantId: 'vn-1',
          fileId: 'f-2',
          url: 'c2',
          isMain: true,
          sortOrder: 1,
        },
      ],
    });
    expect(h.db.fileObject.updateMany).toHaveBeenCalledWith({
      where: { tenantId: 't-norte', id: 'f-2' },
      data: { ownerType: 'ProductVariant', ownerId: 'vn-1' },
    });
    expect(out).toEqual({
      obsoleteFileIds: ['f-old'],
      usedFileIds: ['f-1', 'f-2'],
    });
  });

  it('replaceInTx refuses an image of a variant not linked there (nothing written)', async () => {
    const h = harness();
    h.db.productVariantLink.findMany.mockResolvedValueOnce([]);
    await expect(
      h.images.replaceInTx('g-1', 'p-norte', [
        {
          variant: true,
          variantLinkKey: KEY,
          fileId: 'f-2',
          url: 'c2',
          isMain: false,
          sortOrder: 0,
        },
      ]),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(
      h.images.replaceInTx('g-1', 'p-norte', [
        {
          variant: true,
          variantLinkKey: null,
          fileId: 'f-2',
          url: 'c2',
          isMain: false,
          sortOrder: 0,
        },
      ]),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
    expect(h.db.productImage.deleteMany).not.toHaveBeenCalled();
  });

  it('replaceInTx refuses to run outside the target transaction', async () => {
    const h = harness(false);
    await expect(h.images.replaceInTx('g-1', 'p-norte', [])).rejects.toThrow(
      /transaction/,
    );
  });

  it('deleteFiles is best effort as the person there and never throws', async () => {
    const log = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const h = harness();
    h.files.delete.mockImplementationOnce(() => Promise.reject(new Error('x')));
    await expect(
      h.images.deleteFiles('t-norte', 'u1', ['f-1', 'f-2']),
    ).resolves.toBeUndefined();
    expect(h.deleted).toEqual(['t-norte:f-2']);
    await h.images.deleteFiles('t-norte', 'u1', []);
    expect(h.runner.runAsUser).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });
});

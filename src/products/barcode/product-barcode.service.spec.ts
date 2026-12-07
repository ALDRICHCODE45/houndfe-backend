/**
 * barcode-assignment / T1 (S2, S4) — ProductBarcodeService orchestration
 * with a mocked repository. The PostgreSQL behavior (locks, unique indexes,
 * search, tenant isolation) is proven by product-barcode.integration.spec.ts;
 * this spec pins what a real database cannot provoke deterministically: a
 * unique-index violation (P2002) raised by the write — a writer that does not
 * take the advisory lock (the product edit path) won the race — maps to the
 * same 409 BARCODE_IN_USE with the owner.
 */
import { HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ProductBarcodeService } from './product-barcode.service';
import type { ProductBarcodeRepository } from './product-barcode.repository';

const EAN13 = '7501000000012';
const UPCA = '036000291452';

function makeRepo(overrides: Partial<jest.Mocked<ProductBarcodeRepository>> = {}) {
  const repo = {
    runInTransaction: jest.fn((work: () => Promise<unknown>) => work()),
    lockProduct: jest.fn().mockResolvedValue({
      id: 'p1',
      name: 'Plato',
      sku: 'PL-1',
      type: 'PRODUCT',
      hasVariants: false,
    }),
    findVariant: jest.fn().mockResolvedValue(null),
    lockCode: jest.fn().mockResolvedValue(undefined),
    findOwner: jest.fn().mockResolvedValue(null),
    setProductBarcode: jest.fn().mockResolvedValue(undefined),
    setVariantBarcode: jest.fn().mockResolvedValue(undefined),
    listQueue: jest.fn(),
    ...overrides,
  };
  return repo as unknown as jest.Mocked<ProductBarcodeRepository>;
}

const p2002 = () =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
  });

async function httpError(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(HttpException);
    const e = err as HttpException;
    return { status: e.getStatus(), body: e.getResponse() };
  }
  throw new Error('expected an HttpException');
}

describe('ProductBarcodeService', () => {
  it('locks the code (twins share the key) and checks every twin, excluding the target itself', async () => {
    const repo = makeRepo();
    const service = new ProductBarcodeService(repo);

    const res = await service.assignProductBarcode('p1', ` ${UPCA} `);

    expect(res).toEqual({
      productId: 'p1',
      variantId: null,
      name: 'Plato',
      variantName: null,
      sku: 'PL-1',
      barcode: UPCA,
      format: 'UPC_A',
    });
    expect(repo.lockCode).toHaveBeenCalledWith(UPCA);
    expect(repo.findOwner).toHaveBeenCalledWith([UPCA, `0${UPCA}`], {
      productId: 'p1',
    });
    expect(repo.setProductBarcode).toHaveBeenCalledWith('p1', UPCA);
  });

  it('S4: null removes the code without locking nor checking owners', async () => {
    const repo = makeRepo();
    const service = new ProductBarcodeService(repo);

    const res = await service.assignProductBarcode('p1', null);

    expect(res.barcode).toBeNull();
    expect(res.format).toBeNull();
    expect(repo.lockCode).not.toHaveBeenCalled();
    expect(repo.findOwner).not.toHaveBeenCalled();
    expect(repo.setProductBarcode).toHaveBeenCalledWith('p1', null);
  });

  it('an owner found under the lock → 409 BARCODE_IN_USE, nothing written', async () => {
    const owner = { productId: 'p2', variantId: null, name: 'Otro', variantName: null };
    const repo = makeRepo({ findOwner: jest.fn().mockResolvedValue(owner) });
    const service = new ProductBarcodeService(repo);

    const { status, body } = await httpError(
      service.assignProductBarcode('p1', EAN13),
    );

    expect(status).toBe(409);
    expect(body).toEqual({
      statusCode: 409,
      code: 'BARCODE_IN_USE',
      message: 'This barcode is already assigned to another product or variant',
      owner,
    });
    expect(repo.setProductBarcode).not.toHaveBeenCalled();
  });

  it('a unique-index violation (P2002) on the write → the same 409 with the owner read afterwards', async () => {
    const owner = { productId: 'p9', variantId: null, name: 'Rápido', variantName: null };
    const repo = makeRepo({
      findOwner: jest
        .fn()
        .mockResolvedValueOnce(null) // under the lock: nobody yet
        .mockResolvedValueOnce(owner), // after the violation
      setProductBarcode: jest.fn().mockRejectedValue(p2002()),
    });
    const service = new ProductBarcodeService(repo);

    const { status, body } = await httpError(
      service.assignProductBarcode('p1', EAN13),
    );

    expect(status).toBe(409);
    expect(body).toEqual({
      statusCode: 409,
      code: 'BARCODE_IN_USE',
      message: 'This barcode is already assigned to another product or variant',
      owner,
    });
    expect(repo.findOwner).toHaveBeenLastCalledWith([EAN13], { productId: 'p1' });
  });

  it('a variant write P2002 → 409 too (variant excluded from the owner lookup)', async () => {
    const owner = { productId: 'p3', variantId: 'v3', name: 'Arena', variantName: 'Chico' };
    const repo = makeRepo({
      lockProduct: jest.fn().mockResolvedValue({
        id: 'p1',
        name: 'Arena',
        sku: null,
        type: 'PRODUCT',
        hasVariants: true,
      }),
      findVariant: jest.fn().mockResolvedValue({ id: 'v1', name: 'Grande', sku: 'AR-G' }),
      findOwner: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(owner),
      setVariantBarcode: jest.fn().mockRejectedValue(p2002()),
    });
    const service = new ProductBarcodeService(repo);

    const { status, body } = await httpError(
      service.assignVariantBarcode('p1', 'v1', EAN13),
    );

    expect(status).toBe(409);
    expect((body as { owner: unknown }).owner).toEqual(owner);
    expect(repo.findOwner).toHaveBeenLastCalledWith([EAN13], { variantId: 'v1' });
  });

  it('other database errors are not masked as 409', async () => {
    const boom = new Error('connection reset');
    const repo = makeRepo({ setProductBarcode: jest.fn().mockRejectedValue(boom) });
    const service = new ProductBarcodeService(repo);

    await expect(service.assignProductBarcode('p1', EAN13)).rejects.toBe(boom);
  });

  it('format is checked before any database work', async () => {
    const repo = makeRepo();
    const service = new ProductBarcodeService(repo);

    const { status, body } = await httpError(
      service.assignProductBarcode('p1', '7501000000013'),
    );

    expect(status).toBe(400);
    expect(body).toEqual({
      statusCode: 400,
      code: 'BARCODE_INVALID',
      reason: 'CHECKSUM',
      message: 'Invalid barcode: wrong GS1 check digit',
    });
    expect(repo.runInTransaction).not.toHaveBeenCalled();
  });
});

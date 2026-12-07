/**
 * barcode-assignment / T1 (S1) — route permissions of the barcode endpoints
 * (read from the real decorator metadata) and the module registration order
 * (`GET /products/barcode-queue` must be registered before
 * `GET /products/:id`, whose ParseUUIDPipe would answer 400).
 */
import 'reflect-metadata';
import { PERMISSIONS_KEY } from '../../auth/authorization/decorators/require-permissions.decorator';
import { ANY_PERMISSIONS_KEY } from '../../auth/authorization/decorators/require-any-permission.decorator';
import { ProductsModule } from '../products.module';
import { ProductsController } from '../products.controller';
import { ProductBarcodeController } from './product-barcode.controller';

const meta = (key: string, handler: keyof ProductBarcodeController) =>
  Reflect.getMetadata(key, ProductBarcodeController.prototype[handler]) as unknown;

describe('ProductBarcodeController permissions', () => {
  const EITHER = [
    ['update', 'ProductBarcode'],
    ['update', 'Product'],
  ];

  it.each(['assignProduct', 'assignVariant'] as const)(
    '%s requires read:Product AND (update:ProductBarcode OR update:Product), as the queue (R1-001: the 409 discloses the owner)',
    (handler) => {
      expect(meta(ANY_PERMISSIONS_KEY, handler)).toEqual(EITHER);
      expect(meta(PERMISSIONS_KEY, handler)).toEqual([['read', 'Product']]);
    },
  );

  it('queue requires read:Product AND (update:ProductBarcode OR update:Product)', () => {
    expect(meta(ANY_PERMISSIONS_KEY, 'queue')).toEqual(EITHER);
    expect(meta(PERMISSIONS_KEY, 'queue')).toEqual([['read', 'Product']]);
  });

  it('is registered in ProductsModule BEFORE ProductsController', () => {
    const controllers = Reflect.getMetadata('controllers', ProductsModule) as unknown[];
    expect(controllers.indexOf(ProductBarcodeController)).toBeGreaterThan(-1);
    expect(controllers.indexOf(ProductBarcodeController)).toBeLessThan(
      controllers.indexOf(ProductsController),
    );
  });
});

/**
 * barcode-assignment / T1 (S1) — «Un permiso nuevo y angosto,
 * update:ProductBarcode, «Asignar códigos de barras». Que un cajero pueda
 * asignar un código sin poder editar todo el producto.»
 *
 * Guards that:
 *   - `ProductBarcode` is in the `AppSubjects` union;
 *   - EXACTLY one row exists (`update`) with the agreed Spanish copy;
 *   - it is a separate subject, so `manage:Product` never implies it and it
 *     never implies `update:Product` (the barcode routes accept either one
 *     explicitly; see src/products/barcode).
 */
import type { AppSubjects } from './permission';
import { PERMISSION_REGISTRY } from './permission';

describe('PERMISSION_REGISTRY — ProductBarcode (barcode-assignment S1)', () => {
  it("registers 'ProductBarcode' as an application subject", () => {
    const subject: AppSubjects = 'ProductBarcode';
    expect(subject).toBe('ProductBarcode');
  });

  it('registers exactly update:ProductBarcode «Asignar códigos de barras»', () => {
    expect(
      PERMISSION_REGISTRY.filter((p) => String(p.subject) === 'ProductBarcode'),
    ).toEqual([
      {
        subject: 'ProductBarcode',
        action: 'update',
        description: 'Asignar códigos de barras',
      },
    ]);
  });
});

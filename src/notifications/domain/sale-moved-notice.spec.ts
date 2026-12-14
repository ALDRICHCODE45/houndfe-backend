/**
 * move-sale / T4 (doc 79 §7) — the SALE_MOVED staff notice: written in the
 * move's transaction for EACH branch (origin and target), delivered to the
 * holders of `move:Sale` there and — origin only — to the cashier owning each
 * origin till the money left (open or closed), with an extra line when it
 * was a post-close correction. One notice per move and branch (dedupKey).
 */
import { toNotificationView } from './notification-view';
import {
  SALE_MOVED_NOTICE,
  asSaleMovedNotice,
  saleMovedDedupKey,
  saleMovedNoticeText,
  saleMovedRecipients,
  type SaleMovedNotice,
} from './sale-moved-notice';

const notice = (over: Partial<SaleMovedNotice> = {}): SaleMovedNotice => ({
  type: SALE_MOVED_NOTICE,
  side: 'ORIGIN',
  moveOriginSaleId: 'sale-c',
  saleId: 'sale-c',
  originTenantId: 'centro',
  originFolio: 'A-202612-000010',
  targetTenantId: 'norte',
  targetFolio: 'A-202612-000045',
  movedByUserId: 'u-ana',
  movedByName: 'Ana',
  reason: 'Se registró por error',
  tillOwners: [],
  dedupKey: saleMovedDedupKey('sale-c'),
  ...over,
});

describe('SALE_MOVED notice (move-sale T4)', () => {
  it('parses only its own type; a malformed one is a poison row', () => {
    expect(asSaleMovedNotice({ type: 'TRANSFER_SENT' })).toBeNull();
    expect(asSaleMovedNotice(null)).toBeNull();
    expect(asSaleMovedNotice(notice())).toEqual(notice());
    expect(() =>
      asSaleMovedNotice({ ...notice(), saleId: 1 } as unknown),
    ).toThrow('malformed sale moved notice payload');
  });

  it('one notice per move and branch (the dedup key of the move)', () => {
    expect(saleMovedDedupKey('sale-c')).toBe('sale-moved:sale-c');
  });

  it('recipients: move:Sale holders plus the origin till owners still members; one row per person, owners flagged', () => {
    expect(
      saleMovedRecipients(
        ['u-ana', 'u-gerente'],
        [
          { userId: 'u-cajera', postClose: true },
          { userId: 'u-gerente', postClose: false },
          { userId: 'u-ex', postClose: true },
        ],
        new Set(['u-cajera', 'u-gerente']),
      ),
    ).toEqual([
      { userId: 'u-ana', tillOwner: false, postClose: false },
      { userId: 'u-gerente', tillOwner: true, postClose: false },
      { userId: 'u-cajera', tillOwner: true, postClose: true },
    ]);
  });

  it('an owner of two origin tills (one closed) gets one notice with the correction line', () => {
    expect(
      saleMovedRecipients(
        [],
        [
          { userId: 'u-cajera', postClose: false },
          { userId: 'u-cajera', postClose: true },
        ],
        new Set(['u-cajera']),
      ),
    ).toEqual([{ userId: 'u-cajera', tillOwner: true, postClose: true }]);
  });

  it('text: «Venta A-… movida de Centro a Norte por Ana · Motivo: …» with the new folio; owner and correction lines', () => {
    const base = {
      side: 'ORIGIN' as const,
      saleId: 'sale-c',
      saleFolio: 'A-202612-000010',
      originFolio: 'A-202612-000010',
      originBranchName: 'Centro',
      targetFolio: 'A-202612-000045',
      targetBranchName: 'Norte',
      movedByName: 'Ana',
      reason: 'Se registró por error',
    };
    expect(saleMovedNoticeText(base)).toEqual({
      title: 'Venta movida a otra sucursal',
      body: 'Venta A-202612-000010 movida de Centro a Norte (folio nuevo A-202612-000045) por Ana · Motivo: Se registró por error',
    });
    expect(saleMovedNoticeText({ ...base, side: 'TARGET' }).title).toBe(
      'Venta movida desde otra sucursal',
    );
    expect(saleMovedNoticeText({ ...base, tillOwner: true }).body).toContain(
      ' · El dinero salió de tu caja.',
    );
    expect(
      saleMovedNoticeText({
        ...base,
        tillOwner: true,
        postCloseCorrection: true,
      }).body,
    ).toContain(
      ' · El dinero salió de tu caja ya cortada: corrección posterior al corte (el corte no cambia).',
    );
    // Odd payload: never throws, unknown parts read «—».
    expect(saleMovedNoticeText({}).body).toBe('Venta — movida de — a — por —');
  });

  it('the inbox view: type SALE_MOVED, this branch sale id and folio', () => {
    const view = toNotificationView({
      id: 'n-1',
      type: 'SALE_MOVED',
      payload: {
        side: 'TARGET',
        saleId: 'sale-n',
        saleFolio: 'A-202612-000045',
        originFolio: 'A-202612-000010',
        originBranchName: 'Centro',
        targetFolio: 'A-202612-000045',
        targetBranchName: 'Norte',
        movedByName: 'Ana',
        reason: 'x',
      },
      requestId: null,
      createdAt: new Date('2026-12-14T16:16:00.000Z'),
      readAt: null,
      requestStatus: null,
    });
    expect(view).toMatchObject({
      type: 'SALE_MOVED',
      title: 'Venta movida desde otra sucursal',
      saleId: 'sale-n',
      folio: 'A-202612-000045',
      requestId: null,
    });
  });
});

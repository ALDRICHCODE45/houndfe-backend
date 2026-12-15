/**
 * move-user-customer / T8 (doc 80 §4.3 step 6) — the CUSTOMER_MOVED notice:
 * written in the move's transaction for EACH branch (origin and target),
 * delivered to the holders of `move:Customer` there. One notice per move and
 * branch (dedupKey). The view points at THIS branch's customer.
 */
import { toNotificationView } from './notification-view';
import {
  CUSTOMER_MOVED_NOTICE,
  CUSTOMER_MOVED_GRANTS,
  asCustomerMovedNotice,
  customerMovedDedupKey,
  customerMovedNoticeText,
  type CustomerMovedNotice,
} from './customer-moved-notice';

const notice = (
  over: Partial<CustomerMovedNotice> = {},
): CustomerMovedNotice => ({
  type: CUSTOMER_MOVED_NOTICE,
  side: 'ORIGIN',
  moveId: 'move-1',
  customerId: 'c-centro',
  customerName: 'Juan Pérez',
  fromTenantId: 'centro',
  fromCustomerId: 'c-centro',
  toTenantId: 'norte',
  toCustomerId: 'c-norte',
  quotationsMoved: 2,
  movedByUserId: 'u-luis',
  movedByName: 'Luis',
  reason: 'Se dio de alta en Centro por error',
  dedupKey: customerMovedDedupKey('move-1'),
  ...over,
});

describe('CUSTOMER_MOVED notice (doc 80 §4.3)', () => {
  it('audience: move:Customer in the row branch', () => {
    expect(CUSTOMER_MOVED_GRANTS).toEqual([['move', 'Customer']]);
  });

  it('parses only its own type; a malformed one is a poison row', () => {
    expect(asCustomerMovedNotice({ type: 'STAFF_MOVED' })).toBeNull();
    expect(asCustomerMovedNotice(undefined)).toBeNull();
    expect(asCustomerMovedNotice(notice())).toEqual(notice());
    expect(() =>
      asCustomerMovedNotice({ ...notice(), quotationsMoved: '2' } as unknown),
    ).toThrow('malformed customer moved notice payload');
  });

  it('one notice per move and branch (the dedup key of the move)', () => {
    expect(customerMovedDedupKey('move-1')).toBe('customer-moved:move-1');
  });

  it('text (neutral «tú»): customer, branches, who, quotations and reason; odd payload never throws', () => {
    const base = {
      side: 'ORIGIN' as const,
      moveId: 'move-1',
      customerId: 'c-centro',
      customerName: 'Juan Pérez',
      fromBranchName: 'Centro',
      toBranchName: 'Norte',
      quotationsMoved: 2,
      movedByName: 'Luis',
      reason: 'Se dio de alta en Centro por error',
    };
    expect(customerMovedNoticeText(base)).toEqual({
      title: 'Cliente movido a otra sucursal',
      body: 'Juan Pérez: de Centro a Norte, por Luis · 2 cotizaciones pasaron con folio nuevo · Motivo: Se dio de alta en Centro por error',
    });
    expect(
      customerMovedNoticeText({ ...base, side: 'TARGET', quotationsMoved: 1 }),
    ).toEqual({
      title: 'Cliente movido desde otra sucursal',
      body: 'Juan Pérez: de Centro a Norte, por Luis · 1 cotización pasó con folio nuevo · Motivo: Se dio de alta en Centro por error',
    });
    expect(
      customerMovedNoticeText({ ...base, quotationsMoved: 0 }).body,
    ).not.toContain('cotizaci');
    expect(customerMovedNoticeText({}).body).toBe('—: de — a —, por —');
  });

  it('the inbox view: type CUSTOMER_MOVED and this branch customer id', () => {
    const view = toNotificationView({
      id: 'n-1',
      type: 'CUSTOMER_MOVED',
      payload: {
        side: 'TARGET',
        moveId: 'move-1',
        customerId: 'c-norte',
        customerName: 'Juan Pérez',
        fromBranchName: 'Centro',
        toBranchName: 'Norte',
        quotationsMoved: 0,
        movedByName: 'Luis',
        reason: 'x',
      },
      requestId: null,
      createdAt: new Date('2026-12-15T16:16:00.000Z'),
      readAt: null,
      requestStatus: null,
    });
    expect(view).toMatchObject({
      type: 'CUSTOMER_MOVED',
      title: 'Cliente movido desde otra sucursal',
      customerId: 'c-norte',
      saleId: null,
      requestId: null,
    });
  });
});

import { isValidElement, type ReactNode } from 'react';
import { Document, Page, Text, View } from '@react-pdf/renderer';
import type { IMailer } from '../../notifications/email/mailer.port';
import type { PurchaseOrder } from './po-contract';
import { PurchaseOrderContractError } from './po-contract';
import {
  formatPurchaseOrderAmount,
  PurchaseOrderA4Document,
  purchaseOrderFolio,
} from './po-pdf.document';
import {
  PurchaseOrderDocuments,
  renderPurchaseOrderPdf,
  type PurchaseOrderDocumentSource,
} from './po-documents';
import type { PurchaseOrderQueries } from './po-queries';

const id = '21463fd1-2c10-4507-800c-973c017dffd3';
const lineA = '50000000-0000-4000-8000-000000000001';
const lineB = '50000000-0000-4000-8000-000000000002';
function order(overrides: Partial<PurchaseOrder> = {}): PurchaseOrder {
  return {
    id,
    version: 2,
    status: 'CONFIRMED',
    supplierId: '9047b853-5591-4a30-baeb-b8f91e8b8dae',
    note: 'Entregar por la mañana',
    location: { detail: 'Bodega 2' },
    lines: [
      {
        lineId: lineA,
        productId: 'p1',
        variantId: null,
        orderedQuantity: '10',
        receivedQuantity: '0',
        pendingQuantity: '10',
        closedQuantity: '0',
        useLotsAndExpirations: false,
        soldInBulk: false,
        quantityScale: 1,
        displayUnit: null,
        informedUnitCost: {
          amount: '70.50',
          currency: 'MXN',
          unit: 'UNIDAD',
          taxBasis: 'EXCLUDES_TAX',
        },
      },
      {
        lineId: lineB,
        productId: 'p2',
        variantId: null,
        orderedQuantity: '3',
        receivedQuantity: '0',
        pendingQuantity: '3',
        closedQuantity: '0',
        useLotsAndExpirations: false,
        soldInBulk: false,
        quantityScale: 1,
        displayUnit: null,
        informedUnitCost: {
          amount: '28.3333',
          currency: 'MXN',
          unit: 'UNIDAD',
          taxBasis: 'EXCLUDES_TAX',
        },
      },
    ],
    createdAt: '2026-12-05T16:00:00.000Z',
    updatedAt: '2026-12-05T16:04:07.000Z',
    supplierDisplaySnapshot: {
      id: '9047b853-5591-4a30-baeb-b8f91e8b8dae',
      displayName: 'Audit Proveedor 1',
      status: 'ACTIVE',
    },
    lineDisplaySnapshots: [
      {
        lineId: lineA,
        productName: 'Acondicionador de Agua 250 ml',
        variantName: null,
        unit: 'UNIDAD',
      },
      {
        lineId: lineB,
        productName: 'Peine Antipulgas Metálico',
        variantName: null,
        unit: 'UNIDAD',
      },
    ],
    lineSubtotals: [
      {
        lineId: lineA,
        subtotal: { amount: '705', currency: 'MXN', taxBasis: 'EXCLUDES_TAX' },
      },
      {
        lineId: lineB,
        subtotal: {
          amount: '84.9999',
          currency: 'MXN',
          taxBasis: 'EXCLUDES_TAX',
        },
      },
    ],
    locationSnapshot: {
      tenantId: 't',
      tenantName: 'Sucursal Centro',
      detail: 'Bodega 2',
    },
    validation: { issues: [] },
    issueSummary: { lines: [], order: [] } as never,
    checklistItemCount: 0,
    supplierCurrentVersion: 3,
    referenceToken: null,
    canConfirm: false,
    confirmedAt: '2026-12-05T16:04:07.000Z',
    confirmedBy: { displayName: 'Audit Compras Total' },
    cancelledAt: null,
    cancelledBy: null,
    closedAt: null,
    closedBy: null,
    closeReason: null,
    ...overrides,
  };
}
function source(
  overrides: Partial<PurchaseOrderDocumentSource> = {},
): PurchaseOrderDocumentSource {
  return {
    order: order(),
    supplierContact: {
      contactName: 'Ana Pérez',
      phone: '55 1234 5678',
      email: 'ventas@proveedor.mx',
    },
    ...overrides,
  };
}

const HOST = new Set<unknown>([Document, Page, Text, View]);
function flatten(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(flatten).join('');
  if (!isValidElement<{ children?: ReactNode }>(node))
    return typeof node === 'string' ? `${node} ` : '';
  if (typeof node.type === 'function' && !HOST.has(node.type)) {
    const Component = node.type as (props: unknown) => ReactNode;
    return flatten(Component(node.props));
  }
  return flatten(node.props.children);
}

describe('purchase-order PDF document (D29)', () => {
  it('formats captured decimals without rounding them away (COMPRAS-11)', () => {
    expect(formatPurchaseOrderAmount('705')).toBe('$705.00');
    expect(formatPurchaseOrderAmount('28.3333')).toBe('$28.3333');
    expect(formatPurchaseOrderAmount('1234567.5')).toBe('$1,234,567.50');
    expect(purchaseOrderFolio(id)).toBe('OC-21463FD1');
  });
  it('renders a real PDF buffer with the shared A4 kit', async () => {
    const buffer = await renderPurchaseOrderPdf(source());
    expect(buffer.subarray(0, 4).toString('utf8')).toBe('%PDF');
  });
  it('prints supplier, contact, lines, exact costs, totals per tax basis and who confirmed', () => {
    const text = flatten(PurchaseOrderA4Document(source()));
    for (const expected of [
      'Orden de compra',
      'OC-21463FD1',
      'Audit Proveedor 1',
      'Ana Pérez',
      '55 1234 5678',
      'ventas@proveedor.mx',
      'Sucursal Centro',
      'Bodega 2',
      'Entregar por la mañana',
      'Acondicionador de Agua 250 ml',
      'Peine Antipulgas Metálico',
      '$70.50',
      '$28.3333',
      '$705.00',
      '$84.9999',
      '$789.9999',
      'Sin impuestos',
      'Audit Compras Total',
    ])
      expect(text).toContain(expected);
  });
});

describe('PurchaseOrderDocuments (D29 PDF + email)', () => {
  function harness(value = source()) {
    const documentSource = jest.fn().mockResolvedValue(value);
    const queries = { documentSource } as unknown as PurchaseOrderQueries;
    const send = jest.fn().mockResolvedValue(undefined);
    const mailer: IMailer = { send };
    const render = jest.fn().mockResolvedValue(Buffer.from('%PDF-1.4 fake'));
    const service = new PurchaseOrderDocuments(queries, mailer, render);
    return { service, documentSource, send, render };
  }
  it('renders the PDF of a CONFIRMED order with a safe filename', async () => {
    const h = harness();
    const result = await h.service.pdf(id);
    expect(h.documentSource).toHaveBeenCalledWith(id);
    expect(result.filename).toBe('orden-de-compra-OC-21463FD1.pdf');
    expect(result.buffer.subarray(0, 4).toString()).toBe('%PDF');
    expect(h.render).toHaveBeenCalledTimes(1);
  });
  it.each(['DRAFT', 'CANCELLED'] as const)(
    'refuses a %s order with ORDER_STATE_CONFLICT and sends nothing',
    async (status) => {
      const h = harness(source({ order: order({ status }) }));
      await expect(h.service.pdf(id)).rejects.toMatchObject({
        code: 'ORDER_STATE_CONFLICT',
      });
      await expect(h.service.email(id, {})).rejects.toMatchObject({
        code: 'ORDER_STATE_CONFLICT',
      });
      expect(h.render).not.toHaveBeenCalled();
      expect(h.send).not.toHaveBeenCalled();
    },
  );
  it('emails the PDF to the supplier email through the mailer port (mocked)', async () => {
    const h = harness();
    const result = await h.service.email(id, {});
    expect(h.send).toHaveBeenCalledTimes(1);
    const [mail] = h.send.mock.calls[0] as [Parameters<IMailer['send']>[0]];
    expect(mail.to).toEqual(['ventas@proveedor.mx']);
    expect(mail.subject).toBe('Orden de compra OC-21463FD1 · Sucursal Centro');
    expect(mail.html).toContain('Audit Proveedor 1');
    expect(mail.attachments).toEqual([
      {
        filename: 'orden-de-compra-OC-21463FD1.pdf',
        content: Buffer.from('%PDF-1.4 fake').toString('base64'),
        contentType: 'application/pdf',
      },
    ]);
    expect(result).toEqual({
      orderId: id,
      sentTo: ['ventas@proveedor.mx'],
      sentAt: expect.any(String) as string,
    });
  });
  it('uses an explicit recipient and escapes HTML in names', async () => {
    const h = harness(
      source({
        order: order({
          supplierDisplaySnapshot: {
            id: 's',
            displayName: '<b>Prov</b> & Co',
            status: 'ACTIVE',
          },
        }),
      }),
    );
    await h.service.email(id, { to: 'compras@otro.mx' });
    const [mail] = h.send.mock.calls[0] as [Parameters<IMailer['send']>[0]];
    expect(mail.to).toEqual(['compras@otro.mx']);
    expect(mail.html).toContain('&lt;b&gt;Prov&lt;/b&gt; &amp; Co');
    expect(mail.html).not.toContain('<b>Prov</b>');
  });
  it('requires a recipient: SUPPLIER_EMAIL_MISSING without supplier email or `to`', async () => {
    const h = harness(source({ supplierContact: null }));
    await expect(h.service.email(id, {})).rejects.toMatchObject({
      code: 'SUPPLIER_EMAIL_MISSING',
    });
    expect(h.send).not.toHaveBeenCalled();
  });
  it('maps a mailer rejection to EMAIL_DELIVERY_FAILED', async () => {
    const h = harness();
    h.send.mockRejectedValueOnce(new Error('resend 500'));
    const error: unknown = await h.service
      .email(id, {})
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PurchaseOrderContractError);
    expect(error).toMatchObject({ code: 'EMAIL_DELIVERY_FAILED' });
  });
  it('rejects malformed email bodies before reading the order', async () => {
    const h = harness();
    await expect(h.service.email(id, { to: 'nope' })).rejects.toMatchObject({
      code: 'MALFORMED',
    });
    expect(h.documentSource).not.toHaveBeenCalled();
  });
});

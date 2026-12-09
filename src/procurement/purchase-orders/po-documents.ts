/**
 * D29 — purchase-order PDF and "send to supplier by email".
 *
 * - Only CONFIRMED orders are printable/sendable (a DRAFT can still change and
 *   a CANCELLED order must not reach the supplier as if it were valid).
 * - The PDF is rendered from the frozen order (see po-pdf.document.tsx).
 * - Email goes through the shared MAILER port only; tests inject a mock. The
 *   recipient is the explicit `to` or the supplier's current email. Nothing is
 *   sent automatically on confirm.
 */
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { createElement } from 'react';
import { MAILER, type IMailer } from '../../notifications/email/mailer.port';
import {
  parsePurchaseOrderEmailRequest,
  parsePurchaseOrderId,
  PurchaseOrderContractError,
  type PurchaseOrder,
  type PurchaseOrderEmailResult,
} from './po-contract';
import {
  PurchaseOrderA4Document,
  purchaseOrderFolio,
  type PurchaseOrderPdfProps,
  type PurchaseOrderSupplierContact,
} from './po-pdf.document';
import { PurchaseOrderQueries } from './po-queries';

/** po-receiving: every status that comes from a confirmation stays printable. */
const PRINTABLE_STATUSES: ReadonlySet<PurchaseOrder['status']> = new Set([
  'CONFIRMED',
  'PARTIALLY_RECEIVED',
  'RECEIVED',
  'CLOSED',
]);

export interface PurchaseOrderDocumentSource {
  order: PurchaseOrder;
  supplierContact: PurchaseOrderSupplierContact | null;
}

export interface PurchaseOrderPdf {
  buffer: Buffer;
  filename: string;
  source: PurchaseOrderDocumentSource;
}

export type PurchaseOrderPdfRenderer = (
  props: PurchaseOrderPdfProps,
) => Promise<Buffer>;
export const PURCHASE_ORDER_PDF_RENDERER = Symbol.for(
  'PurchaseOrderPdfRenderer',
);

/** Lazy renderer import shares the process-wide react-pdf/Yoga instance. */
export const renderPurchaseOrderPdf: PurchaseOrderPdfRenderer = async (
  props,
) => {
  const { renderToBuffer } = await import('@react-pdf/renderer');
  // SAFETY: createElement builds the element at runtime; only the renderer's
  // nominal element type differs (same pattern as the other A4 documents).
  return renderToBuffer(
    createElement(PurchaseOrderA4Document, props) as unknown as Parameters<
      typeof renderToBuffer
    >[0],
  );
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

@Injectable()
export class PurchaseOrderDocuments {
  private readonly logger = new Logger(PurchaseOrderDocuments.name);
  private readonly render: PurchaseOrderPdfRenderer;

  constructor(
    private readonly queries: PurchaseOrderQueries,
    @Inject(MAILER) private readonly mailer: IMailer,
    @Optional()
    @Inject(PURCHASE_ORDER_PDF_RENDERER)
    render?: PurchaseOrderPdfRenderer,
  ) {
    this.render = render ?? renderPurchaseOrderPdf;
  }

  async pdf(value: unknown): Promise<PurchaseOrderPdf> {
    const id = parsePurchaseOrderId(value);
    const source = await this.queries.documentSource(id);
    if (!PRINTABLE_STATUSES.has(source.order.status))
      throw new PurchaseOrderContractError('ORDER_STATE_CONFLICT');
    let buffer: Buffer;
    try {
      buffer = await this.render(source);
    } catch (error) {
      this.logger.error(
        `PO PDF render failed for ${id}: ${(error as Error).message}`,
      );
      throw new PurchaseOrderContractError('INTERNAL_ERROR');
    }
    return {
      buffer,
      filename: `orden-de-compra-${purchaseOrderFolio(id)}.pdf`,
      source,
    };
  }

  async email(
    value: unknown,
    body: unknown,
  ): Promise<PurchaseOrderEmailResult> {
    const id = parsePurchaseOrderId(value);
    const request = parsePurchaseOrderEmailRequest(body);
    const { buffer, filename, source } = await this.pdf(id);
    const to = request.to ?? source.supplierContact?.email ?? null;
    if (!to) throw new PurchaseOrderContractError('SUPPLIER_EMAIL_MISSING');
    const folio = purchaseOrderFolio(id);
    const branch = source.order.locationSnapshot.tenantName;
    const supplier = source.order.supplierDisplaySnapshot?.displayName ?? '';
    const greeting = source.supplierContact?.contactName ?? supplier;
    try {
      await this.mailer.send({
        to: [to],
        subject: `Orden de compra ${folio} · ${branch}`,
        html: [
          `<p>Hola ${escapeHtml(greeting)}:</p>`,
          `<p>Adjuntamos la orden de compra <strong>${escapeHtml(folio)}</strong> de ${escapeHtml(branch)} para ${escapeHtml(supplier)}.</p>`,
          '<p>Gracias.</p>',
        ].join(''),
        attachments: [
          {
            filename,
            content: buffer.toString('base64'),
            contentType: 'application/pdf',
          },
        ],
      });
    } catch (error) {
      this.logger.error(
        `PO email failed for ${id}: ${(error as Error).message}`,
      );
      throw new PurchaseOrderContractError('EMAIL_DELIVERY_FAILED');
    }
    return { orderId: id, sentTo: [to], sentAt: new Date().toISOString() };
  }
}

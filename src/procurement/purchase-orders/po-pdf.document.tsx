/**
 * D29 — printable A4 purchase order for the supplier.
 *
 * Driven only by the frozen PurchaseOrder wire object of a CONFIRMED order
 * (supplier name, line names, costs and subtotals frozen at confirm) plus the
 * supplier's current contact data. Reuses the shared A4 kit; no live catalog
 * reads and no tax computation: amounts are printed exactly as captured
 * (COMPRAS-11) and totals are summed per tax basis, never mixed.
 */
import { Document } from '@react-pdf/renderer';
import {
  A4KeyValueColumns,
  A4MetaBar,
  A4Page,
  A4PageHeader,
  A4Section,
  A4TotalsBlock,
  formatA4DateTime,
  LedgerTable,
  type A4KeyValueItem,
  type LedgerColumn,
  type LedgerRowData,
} from '../../pdf-generation/templates/shared/a4-kit';
import type { PurchaseOrder, TaxBasis, UnitOfMeasure } from './po-contract';
import { computePurchaseOrderTotals } from './po-response';

export interface PurchaseOrderSupplierContact {
  contactName: string | null;
  phone: string | null;
  email: string | null;
}

export interface PurchaseOrderPdfProps {
  order: PurchaseOrder;
  supplierContact: PurchaseOrderSupplierContact | null;
}

const UNIT_LABELS: Record<UnitOfMeasure, string> = {
  UNIDAD: 'Unidad',
  CAJA: 'Caja',
  BOLSA: 'Bolsa',
  METRO: 'Metro',
  CENTIMETRO: 'Centímetro',
  KILOGRAMO: 'Kilogramo',
  GRAMO: 'Gramo',
  LITRO: 'Litro',
  HORA: 'Hora',
  SESION: 'Sesión',
  DIA: 'Día',
  CONSULTA: 'Consulta',
  CURSO: 'Curso',
  PAQUETE: 'Paquete',
};

const TAX_LABELS: Record<TaxBasis, string> = {
  EXCLUDES_TAX: 'Sin impuestos',
  INCLUDES_TAX: 'Con impuestos',
};

/** Short human folio derived from the order id (orders have no folio yet). */
export function purchaseOrderFolio(orderId: string): string {
  return `OC-${orderId.slice(0, 8).toUpperCase()}`;
}

/** Exact decimal text as MXN: thousands separators, at least two decimals. */
export function formatPurchaseOrderAmount(amount: string): string {
  const negative = amount.startsWith('-');
  const [whole, fraction = ''] = (negative ? amount.slice(1) : amount).split(
    '.',
  );
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}$${grouped}.${fraction.padEnd(2, '0')}`;
}

const LINE_COLUMNS: readonly LedgerColumn[] = [
  { key: 'product', label: 'Producto', flex: 3 },
  { key: 'quantity', label: 'Cantidad', flex: 1.3, align: 'right' },
  { key: 'cost', label: 'Costo unit.', flex: 1.3, align: 'right' },
  { key: 'tax', label: 'Impuestos', flex: 1.3 },
  { key: 'subtotal', label: 'Subtotal', flex: 1.4, align: 'right' },
];

export function PurchaseOrderA4Document({
  order,
  supplierContact,
}: PurchaseOrderPdfProps) {
  const folio = purchaseOrderFolio(order.id);
  const brandName = order.locationSnapshot.tenantName;
  const issuedAt = order.confirmedAt ?? order.updatedAt;
  const supplierName = order.supplierDisplaySnapshot?.displayName ?? '—';
  const supplierItems: A4KeyValueItem[] = [
    { label: 'Proveedor', value: supplierName },
    { label: 'Contacto', value: supplierContact?.contactName ?? '—' },
    { label: 'Teléfono', value: supplierContact?.phone ?? '—' },
    { label: 'Correo', value: supplierContact?.email ?? '—' },
  ];
  const deliveryItems: A4KeyValueItem[] = [
    { label: 'Sucursal', value: order.locationSnapshot.tenantName },
    { label: 'Detalle de ubicación', value: order.location.detail ?? '—' },
    { label: 'Nota', value: order.note ?? '—' },
  ];
  const displays = new Map(
    order.lineDisplaySnapshots.map((line) => [line.lineId, line]),
  );
  const subtotals = new Map(
    order.lineSubtotals.map((entry) => [entry.lineId, entry.subtotal]),
  );
  const rows: LedgerRowData[] = order.lines.map((line) => {
    const display = displays.get(line.lineId);
    const subtotal = subtotals.get(line.lineId) ?? null;
    const unit = display?.unit ?? line.informedUnitCost?.unit ?? null;
    const name = display?.productName ?? 'Producto sin nombre';
    return {
      key: line.lineId,
      cells: {
        product: display?.variantName
          ? { text: name, sub: display.variantName }
          : name,
        quantity:
          `${line.orderedQuantity ?? '—'} ${unit ? UNIT_LABELS[unit] : ''}`.trim(),
        cost:
          line.informedUnitCost?.amount != null
            ? formatPurchaseOrderAmount(line.informedUnitCost.amount)
            : '—',
        tax: line.informedUnitCost?.taxBasis
          ? TAX_LABELS[line.informedUnitCost.taxBasis]
          : '—',
        subtotal: subtotal ? formatPurchaseOrderAmount(subtotal.amount) : '—',
      },
    };
  });
  const totals = computePurchaseOrderTotals(order.lineSubtotals) ?? [];
  const last = totals.at(-1);
  return (
    <Document
      title={`Orden de compra ${folio}`}
      author={brandName}
      creator="HoundFe"
      producer="HoundFe"
      creationDate={new Date(issuedAt)}
      modificationDate={new Date(issuedAt)}
    >
      <A4Page
        brandName={brandName}
        footerLabel={`Orden de compra ${folio}`}
        continuation={{
          kicker: 'Orden de compra · continuación',
          folio,
          brandSubtitle: 'Orden de compra',
        }}
      >
        <A4PageHeader
          brandName={brandName}
          subtitle="Orden de compra a proveedor"
          kicker="Orden de compra"
          folio={folio}
        />
        <A4MetaBar
          items={[
            { label: 'Confirmada', value: formatA4DateTime(issuedAt) },
            {
              label: 'Confirmó',
              value: order.confirmedBy?.displayName ?? '—',
            },
            { label: 'Renglones', value: String(order.lines.length) },
          ]}
        />
        <A4Section title="Proveedor">
          <A4KeyValueColumns
            columns={[supplierItems.slice(0, 2), supplierItems.slice(2)]}
          />
        </A4Section>
        <A4Section title="Entrega">
          <A4KeyValueColumns columns={[deliveryItems]} />
        </A4Section>
        <A4Section title="Productos">
          <LedgerTable
            columns={LINE_COLUMNS}
            rows={rows}
            emptyText="Sin renglones"
          />
        </A4Section>
        {last ? (
          <A4TotalsBlock
            lines={totals.slice(0, -1).map((total) => ({
              label: `Total ${TAX_LABELS[total.taxBasis].toLowerCase()}`,
              value: formatPurchaseOrderAmount(total.amount),
            }))}
            total={{
              label: `Total ${TAX_LABELS[last.taxBasis].toLowerCase()}`,
              value: formatPurchaseOrderAmount(last.amount),
            }}
          />
        ) : null}
      </A4Page>
    </Document>
  );
}

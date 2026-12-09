import { summarizePurchaseOrderIssues } from './po-issue-summary';
import type {
  ProcurementPurchaseOrder,
  ProcurementPurchaseOrderLine,
} from '@prisma/client';
import type {
  LineSubtotal,
  OrderInput,
  OrderLine,
  PurchaseOrder,
  PurchaseOrderLineView,
  PurchaseOrderIssue,
  PurchaseOrderStatus,
  PurchaseOrderTotal,
  SupplierDisplaySnapshot,
} from './po-contract';
import { addDecimals, subtractDecimalsFloor } from './po-decimal';
import { computePurchaseOrderReferenceToken } from './po-reference-token';
import type { LiveLineProduct } from './po-references';
import {
  buildPurchaseOrderDiagnostics,
  type PurchaseOrderReferenceFacts,
} from './po-validation';

const INVALID_REFERENCE_CODES = new Set([
  'REFERENCE_UNAVAILABLE',
  'REFERENCE_INCOMPATIBLE',
  'UNIT_MISMATCH',
  'QUANTITY_FRACTION_NOT_ALLOWED',
]);

/** Live reads for a DRAFT; the caller decides how labels fall back to saved ones. */
export interface DraftResponseSource {
  order: OrderInput;
  facts: PurchaseOrderReferenceFacts;
  tenantName: string;
  displays: (invalidLines: ReadonlySet<number>) => {
    supplierDisplaySnapshot: PurchaseOrder['supplierDisplaySnapshot'];
    lineDisplaySnapshots: PurchaseOrder['lineDisplaySnapshots'];
  };
}
/** Stored columns only, for CONFIRMED/CANCELLED. */
export interface FrozenResponseSource {
  lines: ProcurementPurchaseOrderLine[];
}

/** S3: every clause is explicit so an archived supplier can never enable confirm. */
export function canConfirmPurchaseOrder(input: {
  status: PurchaseOrderStatus;
  issueCount: number;
  referenceToken: string | null;
  supplierCurrentVersion: number | null;
  supplierStatus: PurchaseOrderReferenceFacts['supplier'] | null;
}): boolean {
  return (
    input.status === 'DRAFT' &&
    input.issueCount === 0 &&
    input.referenceToken !== null &&
    input.supplierCurrentVersion !== null &&
    input.supplierStatus === 'ACTIVE'
  );
}

const TOTAL_BASES = ['EXCLUDES_TAX', 'INCLUDES_TAX'] as const;

/**
 * List-only summary: one exact sum per tax basis, never across bases and never
 * with tax computed. Null for zero lines or any missing subtotal.
 */
export function computePurchaseOrderTotals(
  lineSubtotals: readonly LineSubtotal[],
): PurchaseOrderTotal[] | null {
  if (!lineSubtotals.length) return null;
  const sums = new Map<string, string>();
  for (const { subtotal } of lineSubtotals) {
    if (!subtotal) return null;
    sums.set(
      subtotal.taxBasis,
      addDecimals(sums.get(subtotal.taxBasis) ?? '0', subtotal.amount),
    );
  }
  return TOTAL_BASES.flatMap((taxBasis) => {
    const amount = sums.get(taxBasis);
    return amount === undefined
      ? []
      : [{ amount, currency: 'MXN' as const, taxBasis }];
  });
}

export function storedOrderInput(
  row: Pick<ProcurementPurchaseOrder, 'supplierId' | 'note' | 'locationDetail'>,
  lines: ProcurementPurchaseOrderLine[],
): OrderInput {
  return {
    supplierId: row.supplierId,
    note: row.note,
    location: { detail: row.locationDetail },
    lines: lines.map((line) => ({
      lineId: line.lineId,
      productId: line.productId,
      variantId: line.variantId,
      orderedQuantity: line.orderedQuantity,
      informedUnitCost: line.informedUnitCostPresent
        ? {
            amount: line.costAmount,
            currency: line.currency as 'MXN' | null,
            unit: line.costUnit,
            taxBasis: line.taxBasis,
          }
        : null,
    })),
  };
}

/**
 * po-receiving (doc 69 §2): line progress. A DRAFT has received/closed "0";
 * stored lines carry their own columns. Lot and bulk flags are the product's,
 * read live (`lineProducts`); a line without a product row reads false / 1 /
 * null.
 */
export function purchaseOrderLineView(
  line: OrderLine,
  progress: Pick<
    ProcurementPurchaseOrderLine,
    'receivedQuantity' | 'closedQuantity'
  > = { receivedQuantity: '0', closedQuantity: '0' },
  lineProducts: ReadonlyMap<string, LiveLineProduct> = new Map(),
): PurchaseOrderLineView {
  const product =
    line.productId === null ? undefined : lineProducts.get(line.productId);
  return {
    ...line,
    useLotsAndExpirations:
      line.variantId === null && product?.useLotsAndExpirations === true,
    soldInBulk: product?.soldInBulk ?? false,
    quantityScale: product?.quantityScale ?? 1,
    displayUnit: product?.displayUnit ?? null,
    receivedQuantity: progress.receivedQuantity,
    pendingQuantity:
      line.orderedQuantity === null
        ? null
        : subtractDecimalsFloor(
            line.orderedQuantity,
            addDecimals(progress.receivedQuantity, progress.closedQuantity),
          ),
    closedQuantity: progress.closedQuantity,
  };
}

function invalidLineIndexes(issues: PurchaseOrderIssue[]): Set<number> {
  const indexes = new Set<number>();
  for (const issue of issues) {
    const match = /^\/lines\/(\d+)\//.exec(issue.path);
    if (match && INVALID_REFERENCE_CODES.has(issue.code))
      indexes.add(Number(match[1]));
  }
  return indexes;
}

/**
 * The only PurchaseOrder wire builder: queries and commands share it so POST,
 * PUT and GET (and later confirm/cancel) return identical shapes.
 * DRAFT reads live references; CONFIRMED/CANCELLED read stored columns only and
 * never consult live product/variant/supplier/tenant names. `supplierCurrentVersion`
 * is the one live value on closed orders (informational; canConfirm is false).
 * A CANCELLED-from-DRAFT order reads the subtotals frozen from its last saved
 * DRAFT version at cancel time (COMPRAS-03); legacy rows without them fall back
 * to one `subtotal: null` per line, never an unvalidated live-free recomputation.
 */
export function buildPurchaseOrder(
  row: ProcurementPurchaseOrder,
  supplierCurrentVersion: number | null,
  source: DraftResponseSource | FrozenResponseSource,
  lineProducts: ReadonlyMap<string, LiveLineProduct> = new Map(),
): PurchaseOrder {
  const common = {
    id: row.id,
    version: row.version,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    supplierCurrentVersion,
    confirmedAt: row.confirmedAt?.toISOString() ?? null,
    confirmedBy:
      row.confirmedByDisplayName === null
        ? null
        : { displayName: row.confirmedByDisplayName },
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
    cancelledBy:
      row.cancelledByDisplayName === null
        ? null
        : { displayName: row.cancelledByDisplayName },
    closedAt: row.closedAt?.toISOString() ?? null,
    closedBy:
      row.closedByDisplayName === null
        ? null
        : { displayName: row.closedByDisplayName },
    closeReason: row.closeReason,
  };
  if (row.status === 'DRAFT') {
    if (!('order' in source)) throw new Error('DRAFT needs live references');
    const { order, facts } = source;
    const diagnostics = buildPurchaseOrderDiagnostics(order, facts);
    const referenceToken = computePurchaseOrderReferenceToken(order, facts);
    const displays = source.displays(invalidLineIndexes(diagnostics.issues));
    return {
      ...order,
      lines: order.lines.map((line) =>
        purchaseOrderLineView(line, undefined, lineProducts),
      ),
      ...common,
      supplierDisplaySnapshot:
        order.supplierId === null ? null : displays.supplierDisplaySnapshot,
      lineDisplaySnapshots: displays.lineDisplaySnapshots,
      lineSubtotals: diagnostics.lineSubtotals,
      locationSnapshot: {
        tenantId: row.tenantId,
        tenantName: source.tenantName,
        detail: order.location.detail,
      },
      validation: { issues: diagnostics.issues },
      ...summarizePurchaseOrderIssues(diagnostics.issues),
      referenceToken,
      canConfirm: canConfirmPurchaseOrder({
        status: row.status,
        issueCount: diagnostics.issues.length,
        referenceToken,
        supplierCurrentVersion,
        supplierStatus: facts.supplier,
      }),
    };
  }
  if (!('lines' in source)) throw new Error('Closed order needs stored lines');
  const order = storedOrderInput(row, source.lines);
  // SAFETY: only this service writes these JSON columns, as wire objects.
  const frozenSupplier =
    row.supplierId === null
      ? null
      : (row.supplierDisplaySnapshot as unknown as SupplierDisplaySnapshot | null);
  // SAFETY: lineSubtotalsSnapshot is written by this service as LineSubtotal[].
  const stored = (row.lineSubtotalsSnapshot ?? []) as unknown as LineSubtotal[];
  const frozenSubtotals = new Map(stored.map((entry) => [entry.lineId, entry]));
  return {
    ...order,
    lines: order.lines.map((line, index) =>
      purchaseOrderLineView(line, source.lines[index], lineProducts),
    ),
    ...common,
    supplierDisplaySnapshot: frozenSupplier,
    lineDisplaySnapshots: source.lines.map((line) => ({
      lineId: line.lineId,
      productName: line.productName,
      variantName: line.variantName,
      unit: line.unitSnapshot,
    })),
    lineSubtotals: source.lines.map(
      (line): LineSubtotal =>
        frozenSubtotals.get(line.lineId) ?? {
          lineId: line.lineId,
          subtotal: null,
        },
    ),
    locationSnapshot: {
      tenantId: row.tenantId,
      tenantName: row.locationTenantName,
      detail: row.locationDetail,
    },
    validation: { issues: [] },
    ...summarizePurchaseOrderIssues([]),
    referenceToken: null,
    canConfirm: false,
  };
}

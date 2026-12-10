/**
 * bot-sale-cancel / T2 (doc 74 §5.1) — the refund object as the T2 routes
 * return it (`PATCH /sales/refunds/:id/deductions`). T3 completes it (sale,
 * customer, destination, settlements, history); the legacy doc 06 fields stay
 * (`saleId`, `method`, `amountCents` = net, `outstandingCents`, `reason`).
 */
import type { SaleRefund } from '@prisma/client';
import {
  readAppliedDeductions,
  type AppliedDeduction,
} from '../domain/refund-deductions';

export interface RefundView {
  id: string;
  version: number;
  origin: 'SALE_CANCEL';
  status: 'PENDING' | 'PARTIALLY_SETTLED' | 'SETTLED';
  grossCents: number;
  deductions: AppliedDeduction[];
  netCents: number;
  settledCents: number;
  remainingCents: number;
  createdAt: string;
  saleId: string;
  method: string;
  amountCents: number;
  outstandingCents: number;
  reason: string;
}

export function refundView(row: SaleRefund): RefundView {
  const grossCents = row.grossCents ?? row.amountCents;
  const remainingCents = Math.max(0, row.amountCents - row.settledCents);
  return {
    id: row.id,
    version: row.version,
    origin: 'SALE_CANCEL',
    status:
      remainingCents === 0
        ? 'SETTLED'
        : row.settledCents > 0
          ? 'PARTIALLY_SETTLED'
          : 'PENDING',
    grossCents,
    deductions: readAppliedDeductions(row.deductions),
    netCents: row.amountCents,
    settledCents: row.settledCents,
    remainingCents,
    createdAt: row.createdAt.toISOString(),
    saleId: row.saleId,
    method: row.method.toLowerCase(),
    amountCents: row.amountCents,
    outstandingCents: remainingCents,
    reason: row.reason,
  };
}

/**
 * audit-fixes D31 / D11 — closed vocabulary of the actual tenders a sale can
 * be paid with (API lower-case form). `credit` is NOT a tender (it is «queda
 * a deber»), so it lives only in {@link CHARGE_METHODS}.
 *
 *   cash         Efectivo — the ONLY physical drawer money
 *   card_credit  Tarjeta de crédito
 *   card_debit   Tarjeta de débito
 *   transfer     Transferencia
 *   voucher      Vales (D11 / D31) — non-cash
 *   other        Otro (D31: monederos, links de pago) — non-cash
 *
 * Non-cash tenders never produce change and are never counted as cash in a
 * cash session; they behave exactly like card / transfer (VENTAS-04: a
 * partial non-cash tender with a customer leaves debt).
 */
export const TENDER_METHODS = [
  'cash',
  'card_credit',
  'card_debit',
  'transfer',
  'voucher',
  'other',
] as const;

export type TenderMethod = (typeof TENDER_METHODS)[number];

/** Charge accepts every tender plus the credit-only («a crédito») charge. */
export const CHARGE_METHODS = [...TENDER_METHODS, 'credit'] as const;

export type ChargeMethod = (typeof CHARGE_METHODS)[number];

export function isTenderMethod(value: unknown): value is TenderMethod {
  return (
    typeof value === 'string' &&
    (TENDER_METHODS as readonly string[]).includes(value)
  );
}

export function isChargeMethod(value: unknown): value is ChargeMethod {
  return (
    typeof value === 'string' &&
    (CHARGE_METHODS as readonly string[]).includes(value)
  );
}

/** DB (`SalePaymentMethod`) upper-case form → API lower-case tender. */
export function tenderMethodFromDb(value: string): TenderMethod | null {
  const lower = value.toLowerCase();
  return isTenderMethod(lower) ? lower : null;
}

/** Spanish labels (statements, receipts, corte). */
export const TENDER_METHOD_LABELS: Readonly<Record<TenderMethod, string>> = {
  cash: 'Efectivo',
  card_credit: 'Tarjeta de crédito',
  card_debit: 'Tarjeta de débito',
  transfer: 'Transferencia',
  voucher: 'Vales',
  other: 'Otro',
};

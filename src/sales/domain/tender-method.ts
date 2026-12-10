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

/**
 * Charge accepts every tender plus the credit-only («a crédito») charge and
 * (bot-sale-cancel / T4, doc 74 §8.4) the fixed `store_credit` tender
 * («Saldo a favor»): only with a customer, debited from the customer's store
 * credit in the charge transaction, never cash, never change, never in the
 * payment-method catalog. Also a collection tender since the owner decision
 * of 2026-12-10 (see {@link COLLECTION_METHODS}).
 */
export const CHARGE_METHODS = [
  ...TENDER_METHODS,
  'credit',
  'store_credit',
] as const;

export type ChargeMethod = (typeof CHARGE_METHODS)[number];

/**
 * bot-sale-cancel / S11 follow-up (owner 2026-12-10: «¿El saldo a favor se
 * puede usar para abonar a una deuda? — Sí»; doc 74 §13-16) — the tenders of
 * a later payment: «Registrar pago» (`POST /sales/:id/payments`) and «Cobrar
 * todo» (`POST /customers/:id/collections`) accept every tender plus the
 * fixed `store_credit` (debited from the sale customer's balance in the same
 * transaction, never cash, never change, never in the payment-method
 * catalog). The pickup handover and the route-stop / receipt-review paths
 * share the DTO but refuse it in the service (PAYMENT_METHOD_NOT_SUPPORTED).
 */
export const COLLECTION_METHODS = [...TENDER_METHODS, 'store_credit'] as const;

export type CollectionMethod = (typeof COLLECTION_METHODS)[number];

export function isCollectionMethod(value: unknown): value is CollectionMethod {
  return (
    typeof value === 'string' &&
    (COLLECTION_METHODS as readonly string[]).includes(value)
  );
}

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

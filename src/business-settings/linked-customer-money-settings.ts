/**
 * linked-customers / T12 (S6, doc 76 §9.2, §9.4) — the business-wide
 * switches of shared money across linked customers. One row for the whole
 * business (`business_settings`, id 'default'); a missing row = both off.
 * Switching moves no money and rewrites nothing.
 */

/** The audit `key` of this settings group (business_settings_events). */
export const LINKED_CUSTOMERS_SETTINGS_KEY = 'linked-customers';

/** Fixed id of the one row (CHECK in the migration). */
export const BUSINESS_SETTINGS_ID = 'default';

/** 403 when the key is missing in some active sucursal (doc 76 §10). */
export const NO_PERMISSION_IN_ALL_BRANCHES = 'NO_PERMISSION_IN_ALL_BRANCHES';

export interface LinkedCustomerMoneyFlags {
  /** §9.7 (phase 5b) — use the store credit of another sucursal. */
  sharedStoreCredit: boolean;
  /** §9.6 (phase 5a) — the credit check counts the group's debt. */
  sharedCredit: boolean;
}

export const DEFAULT_LINKED_CUSTOMER_MONEY: LinkedCustomerMoneyFlags = {
  sharedStoreCredit: false,
  sharedCredit: false,
};

/** `GET|PUT /business-settings/linked-customers` body (§9.4). */
export interface LinkedCustomerMoneySettingsView extends LinkedCustomerMoneyFlags {
  /** ISO instant; null only when the row does not exist. */
  updatedAt: string | null;
  updatedBy: { userId: string; name: string } | null;
}

export type LinkedCustomerMoneyPatch = Partial<LinkedCustomerMoneyFlags>;

export const flagsOf = (
  row: LinkedCustomerMoneyFlags,
): LinkedCustomerMoneyFlags => ({
  sharedStoreCredit: row.sharedStoreCredit,
  sharedCredit: row.sharedCredit,
});

/**
 * pos-orders-shipping / T4 (S10, contract §11.6) — the purchase guard: one
 * test per branch of the rule, plus the fail-closed cases.
 */
import {
  assertPurchaseAllowed,
  isPurchaseAllowed,
  ProductionPurchaseBlockedError,
} from './purchase-guard';

const EP_STAGING = 'https://staging-app.enviosperros.com/api';
const EP_PRODUCTION = 'https://app.enviosperros.com/api';
const SKY_SANDBOX = 'https://sb-pro.skydropx.com';
const SKY_PRODUCTION = 'https://api-pro.skydropx.com';

describe('purchase guard (§11.6)', () => {
  const dev = { nodeEnv: 'development', allowProductionPurchases: null };

  it('allows a staging / sandbox provider from a non-production process', () => {
    expect(isPurchaseAllowed('ENVIOS_PERROS', EP_STAGING, dev)).toBe(true);
    expect(isPurchaseAllowed('SKYDROPX', SKY_SANDBOX, dev)).toBe(true);
    expect(() =>
      assertPurchaseAllowed('SKYDROPX', SKY_SANDBOX, dev),
    ).not.toThrow();
  });

  it('blocks a production provider from a non-production process', () => {
    expect(isPurchaseAllowed('ENVIOS_PERROS', EP_PRODUCTION, dev)).toBe(false);
    expect(isPurchaseAllowed('SKYDROPX', SKY_PRODUCTION, dev)).toBe(false);
    expect(() =>
      assertPurchaseAllowed('SKYDROPX', SKY_PRODUCTION, dev),
    ).toThrow(ProductionPurchaseBlockedError);
  });

  it('carries provider and environment on the refusal', () => {
    try {
      assertPurchaseAllowed('ENVIOS_PERROS', EP_PRODUCTION, dev);
      throw new Error('expected a refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(ProductionPurchaseBlockedError);
      const blocked = error as ProductionPurchaseBlockedError;
      expect(blocked.provider).toBe('ENVIOS_PERROS');
      expect(blocked.environment).toBe('production');
    }
  });

  it('treats a custom host as production (fails closed)', () => {
    expect(
      isPurchaseAllowed('ENVIOS_PERROS', 'https://ep.example.test/api', dev),
    ).toBe(false);
    expect(isPurchaseAllowed('SKYDROPX', 'not a url', dev)).toBe(false);
  });

  it('allows production when the process runs in production', () => {
    expect(
      isPurchaseAllowed('SKYDROPX', SKY_PRODUCTION, {
        nodeEnv: 'production',
        allowProductionPurchases: null,
      }),
    ).toBe(true);
  });

  it("allows production from dev only with the flag exactly 'true'", () => {
    const withFlag = (flag: string | null | undefined) =>
      isPurchaseAllowed('ENVIOS_PERROS', EP_PRODUCTION, {
        nodeEnv: 'development',
        allowProductionPurchases: flag,
      });
    expect(withFlag('true')).toBe(true);
    expect(withFlag('TRUE')).toBe(false);
    expect(withFlag('1')).toBe(false);
    expect(withFlag('')).toBe(false);
    expect(withFlag(undefined)).toBe(false);
  });

  it('a missing NODE_ENV counts as non-production', () => {
    expect(
      isPurchaseAllowed('SKYDROPX', SKY_PRODUCTION, {
        nodeEnv: undefined,
        allowProductionPurchases: undefined,
      }),
    ).toBe(false);
  });
});

/**
 * pos-orders-shipping / S10 (contract §11.6) — production-money guard rule,
 * shared by the read guard (slice 1/2) and the purchase guard (slice 4).
 */
import {
  isProductionCallAllowed,
  PRODUCTION_BLOCKED_IN_NON_PRODUCTION,
  PRODUCTION_PROVIDER_IN_NON_PRODUCTION,
} from './production-guard';

describe('isProductionCallAllowed (contract §11.6)', () => {
  it('allows a staging provider in any process, without the flag', () => {
    for (const nodeEnv of ['development', 'test', 'staging', undefined]) {
      expect(
        isProductionCallAllowed({
          providerEnvironment: 'staging',
          nodeEnv,
          allowFlag: undefined,
        }),
      ).toBe(true);
    }
  });

  it.each(['production', 'custom', null] as const)(
    'blocks a %s environment in a non-production process without the flag',
    (providerEnvironment) => {
      for (const nodeEnv of ['development', 'test', 'staging', '', undefined]) {
        expect(
          isProductionCallAllowed({
            providerEnvironment,
            nodeEnv,
            allowFlag: undefined,
          }),
        ).toBe(false);
      }
    },
  );

  it.each(['production', 'custom', null] as const)(
    'allows a %s environment when NODE_ENV is production',
    (providerEnvironment) => {
      expect(
        isProductionCallAllowed({
          providerEnvironment,
          nodeEnv: 'production',
          allowFlag: null,
        }),
      ).toBe(true);
    },
  );

  it.each(['production', 'custom', null] as const)(
    'allows a %s environment when the flag is exactly "true"',
    (providerEnvironment) => {
      expect(
        isProductionCallAllowed({
          providerEnvironment,
          nodeEnv: 'development',
          allowFlag: 'true',
        }),
      ).toBe(true);
    },
  );

  it.each(['TRUE', 'True', '1', 'yes', ' true', 'true ', 'false', ''])(
    'does not treat flag %j as enabled',
    (allowFlag) => {
      expect(
        isProductionCallAllowed({
          providerEnvironment: 'production',
          nodeEnv: 'development',
          allowFlag,
        }),
      ).toBe(false);
    },
  );

  it.each(['PRODUCTION', 'prod', ' production'])(
    'does not treat NODE_ENV %j as production',
    (nodeEnv) => {
      expect(
        isProductionCallAllowed({
          providerEnvironment: 'production',
          nodeEnv,
          allowFlag: undefined,
        }),
      ).toBe(false);
    },
  );

  it('exposes the stable codes of the contract', () => {
    expect(PRODUCTION_BLOCKED_IN_NON_PRODUCTION).toBe(
      'PRODUCTION_BLOCKED_IN_NON_PRODUCTION',
    );
    expect(PRODUCTION_PROVIDER_IN_NON_PRODUCTION).toBe(
      'PRODUCTION_PROVIDER_IN_NON_PRODUCTION',
    );
  });
});

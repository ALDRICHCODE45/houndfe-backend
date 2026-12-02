import {
  ENVIOS_PERROS_TRACKING_STATUS,
  mapProviderTrackingStatus,
  parseProviderTimestamp,
  SKYDROPX_TRACKING_STATUS,
  TRACKING_STATUSES,
} from './tracking-status';

describe('provider tracking status tables (contract §4.4, §5)', () => {
  it('Envíos Perros: every documented code (trackLabelV3 enum) has an explicit entry', () => {
    const documented = [
      'created',
      'documented',
      'traveling',
      'drop_off',
      'delivering',
      'delivered',
      'return',
      'canceled',
      'interrupted',
      'attempted',
      'inaccessible',
      'delayed',
      'confiscated',
      'unknown',
    ];
    expect(Object.keys(ENVIOS_PERROS_TRACKING_STATUS).sort()).toEqual(
      [...documented].sort(),
    );
    expect(ENVIOS_PERROS_TRACKING_STATUS).toMatchObject({
      created: 'PURCHASED',
      documented: 'IN_TRANSIT',
      traveling: 'IN_TRANSIT',
      drop_off: 'IN_TRANSIT',
      delivering: 'OUT_FOR_DELIVERY',
      delivered: 'DELIVERED',
      return: 'RETURNED',
      canceled: 'CANCELLED',
      interrupted: 'EXCEPTION',
      attempted: 'EXCEPTION',
      inaccessible: 'EXCEPTION',
      delayed: 'EXCEPTION',
      confiscated: 'EXCEPTION',
      unknown: null,
    });
  });

  it('Skydropx: every documented package status (webhook «Envíos» + tracking enum) has an entry', () => {
    expect(SKYDROPX_TRACKING_STATUS).toEqual({
      created: 'PURCHASED',
      picked_up: 'IN_TRANSIT',
      in_transit: 'IN_TRANSIT',
      last_mile: 'OUT_FOR_DELIVERY',
      delivered_to_branch: 'OUT_FOR_DELIVERY',
      delivery_attempt: 'EXCEPTION',
      exception: 'EXCEPTION',
      retained: 'EXCEPTION',
      destroyed: 'EXCEPTION',
      delivered: 'DELIVERED',
      in_return: 'RETURNED',
      canceled: 'CANCELLED',
      cancelled: 'CANCELLED',
      error: null,
    });
  });

  it('only normalized §4.4 statuses appear in the tables', () => {
    for (const table of [
      ENVIOS_PERROS_TRACKING_STATUS,
      SKYDROPX_TRACKING_STATUS,
    ]) {
      for (const value of Object.values(table)) {
        if (value !== null) expect(TRACKING_STATUSES).toContain(value);
      }
    }
  });

  it('maps case- and space-insensitively; unknown or empty raw → null (never throws)', () => {
    expect(mapProviderTrackingStatus('SKYDROPX', ' Last_Mile ')).toBe(
      'OUT_FOR_DELIVERY',
    );
    expect(mapProviderTrackingStatus('ENVIOS_PERROS', 'DELIVERED')).toBe(
      'DELIVERED',
    );
    expect(mapProviderTrackingStatus('SKYDROPX', 'teleported')).toBeNull();
    expect(mapProviderTrackingStatus('ENVIOS_PERROS', '')).toBeNull();
    expect(mapProviderTrackingStatus('ENVIOS_PERROS', null)).toBeNull();
    // Prototype keys are not statuses.
    expect(mapProviderTrackingStatus('SKYDROPX', 'constructor')).toBeNull();
  });
});

describe('parseProviderTimestamp', () => {
  it('keeps an explicit offset / Z', () => {
    expect(
      parseProviderTimestamp('2026-06-24T10:30:00.000000Z')?.toISOString(),
    ).toBe('2026-06-24T10:30:00.000Z');
    expect(
      parseProviderTimestamp('2026-02-27T14:30:00-06:00')?.toISOString(),
    ).toBe('2026-02-27T20:30:00.000Z');
  });

  it('a timestamp without offset is Mexico City time (UTC−6)', () => {
    expect(parseProviderTimestamp('2024-09-05T23:13:00')?.toISOString()).toBe(
      '2024-09-06T05:13:00.000Z',
    );
  });

  it('garbage, empty or non-strings → null', () => {
    expect(parseProviderTimestamp('ayer')).toBeNull();
    expect(parseProviderTimestamp('')).toBeNull();
    expect(parseProviderTimestamp(null)).toBeNull();
    expect(parseProviderTimestamp(1234)).toBeNull();
  });
});

/**
 * pos-orders-shipping / T2 (contract §2.1, D8b) — Envíos Perros insurable
 * goods catalog for the POS (`GET /shipping/insurance/commodities?q=`).
 */
import type { HttpException } from '@nestjs/common';
import { InsuranceCommoditiesService } from './insurance-commodities.service';

const CATALOG = [
  {
    id: 1631,
    description: 'MEDICAMENTOS DE PATENTE',
    category: 'FARMACÉUTICA',
  },
  { id: 1669, description: 'Alimento para perro', category: 'ALIMENTOS' },
  { id: 1700, description: 'Juguetes', category: 'MASCOTAS' },
];

const STAGING = 'https://staging-app.enviosperros.com/api';

function service(
  client: { insuranceCommodities: jest.Mock } | null,
  baseUrl: string | null = STAGING,
  extra: { nodeEnv?: string; allowProductionReads?: string | null } = {},
) {
  return new InsuranceCommoditiesService(client, {
    baseUrl,
    nodeEnv: extra.nodeEnv ?? 'test',
    allowProductionReads: extra.allowProductionReads ?? null,
  });
}

const body = (error: unknown) =>
  (error as HttpException).getResponse() as Record<string, unknown>;

describe('InsuranceCommoditiesService', () => {
  it('filters accent- and case-insensitively on description and category', async () => {
    const client = {
      insuranceCommodities: jest.fn().mockResolvedValue(CATALOG),
    };
    const s = service(client);
    expect(await s.list('farmaceutica')).toEqual({
      commodities: [CATALOG[0]],
      source: 'ENVIOS_PERROS',
    });
    expect((await s.list('PERRO')).commodities).toEqual([CATALOG[1]]);
    expect((await s.list(undefined)).commodities).toHaveLength(3);
    // Cached: one provider call for the three reads.
    expect(client.insuranceCommodities).toHaveBeenCalledTimes(1);
  });

  it('503 INSURANCE_COMMODITIES_UNAVAILABLE when Envíos Perros is not connected', async () => {
    const error = await service(null, null)
      .list('x')
      .catch((e: unknown) => e);
    expect((error as HttpException).getStatus()).toBe(503);
    expect(body(error)).toMatchObject({
      code: 'INSURANCE_COMMODITIES_UNAVAILABLE',
      details: { provider: 'ENVIOS_PERROS', reason: 'PROVIDER_NOT_CONNECTED' },
    });
  });

  it('honors the production read guard (contract §11.6)', async () => {
    const client = {
      insuranceCommodities: jest.fn().mockResolvedValue(CATALOG),
    };
    const error = await service(client, 'https://app.enviosperros.com/api')
      .list('x')
      .catch((e: unknown) => e);
    expect(client.insuranceCommodities).not.toHaveBeenCalled();
    expect(body(error)).toMatchObject({
      details: { reason: 'PRODUCTION_BLOCKED_IN_NON_PRODUCTION' },
    });
    await service(client, 'https://app.enviosperros.com/api', {
      allowProductionReads: 'true',
    }).list('x');
    expect(client.insuranceCommodities).toHaveBeenCalledTimes(1);
  });

  it('503 with PROVIDER_ERROR when the provider fails (not cached)', async () => {
    const client = {
      insuranceCommodities: jest
        .fn()
        .mockRejectedValueOnce(new Error('down'))
        .mockResolvedValueOnce(CATALOG),
    };
    const s = service(client);
    const error = await s.list('x').catch((e: unknown) => e);
    expect(body(error)).toMatchObject({
      details: { reason: 'PROVIDER_ERROR' },
    });
    expect((await s.list(undefined)).commodities).toHaveLength(3);
  });
});

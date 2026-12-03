/**
 * shipping-support-policy / T5 (S6; contract §10.1) — bot projection of a
 * `SHIPPING_CHARGE` requester: exact keys per state.
 */
import type { ShippingChargeRequestRecord } from '../../domain/shipping-charge.repository';
import { toBotShippingChargeResponse } from './bot-shipping-charge.response';

const CREATED = new Date('2026-12-03T10:00:00.000Z');
const RESOLVED = new Date('2026-12-03T11:00:00.000Z');

const pending: ShippingChargeRequestRecord = {
  id: 'req-1',
  sourceRequestId: 'src-1',
  branchName: 'Sucursal Centro',
  reasonCode: 'ORDER_OVER_LIMIT',
  expectedTotalCents: 600000,
  items: [{ productId: 'p1', variantId: null, quantity: 2 }],
  destination: {
    zipCode: '64000',
    state: 'Nuevo León',
    municipality: 'Monterrey',
    neighborhood: 'Centro',
  },
  zoneType: 'CARRIER_ONLY',
  costCents: 30000,
  computedSupportCents: 24000,
  supportPolicyVersion: 3,
  lastCustomerMessageAt: CREATED,
  status: 'PENDING',
  version: 1,
  createdAt: CREATED,
  outcome: null,
  approvedChargeCents: null,
  approvedCostCents: null,
  approvedSupportCents: null,
  approvedQuote: null,
  resolvedAt: null,
  resolvedByActorId: null,
  resolvedByDisplayName: null,
  applicationOutcome: null,
};

const approvedQuote = {
  quoteId: 'shq_x',
  expiresAt: '2026-12-03T11:30:00.000Z',
  zoneStatus: 'CARRIER_ONLY' as const,
  option: { carrier: 'Alpha', service: 'standard', etaDays: 4 },
  eta: { days: 4, reason: null },
  costCents: 30000,
  creditCents: 25000,
  customerChargeCents: 5000,
  currency: 'MXN' as const,
  support: null,
};

describe('toBotShippingChargeResponse', () => {
  it('PENDING: exact envelope and snapshot keys, no phone or ref', () => {
    const body = toBotShippingChargeResponse(pending);
    expect(body).toEqual({
      id: 'req-1',
      sourceRequestId: 'src-1',
      type: 'SHIPPING_CHARGE',
      status: 'PENDING',
      version: 1,
      createdAt: CREATED.toISOString(),
      decisionId: 'req-1',
      snapshot: {
        branchName: 'Sucursal Centro',
        reasonCode: 'ORDER_OVER_LIMIT',
        expectedTotalCents: 600000,
        items: [{ productId: 'p1', variantId: null, quantity: 2 }],
        destination: {
          zipCode: '64000',
          state: 'Nuevo León',
          municipality: 'Monterrey',
          neighborhood: 'Centro',
        },
      },
      resolution: null,
      applyBefore: null,
    });
    expect(JSON.stringify(body)).not.toMatch(/phone|conversationRef|cost/i);
  });

  it('APPROVED: exact resolution keys, applyBefore = resolvedAt + 24 h', () => {
    const body = toBotShippingChargeResponse({
      ...pending,
      status: 'RESOLVED',
      version: 2,
      outcome: 'APPROVED',
      approvedChargeCents: 5000,
      approvedCostCents: 30000,
      approvedSupportCents: 25000,
      approvedQuote,
      resolvedAt: RESOLVED,
      resolvedByActorId: 'u1',
      resolvedByDisplayName: 'Gerente',
    });
    expect(body.status).toBe('RESOLVED');
    expect(body.version).toBe(2);
    expect(body.applyBefore).toBe('2026-12-04T11:00:00.000Z');
    expect(body.resolution).toEqual({
      source: 'REVIEW',
      outcome: 'APPROVED',
      resolvedAt: RESOLVED.toISOString(),
      zoneStatus: 'CARRIER_ONLY',
      quoteId: 'shq_x',
      expiresAt: '2026-12-03T11:30:00.000Z',
      costCents: 30000,
      creditCents: 25000,
      customerChargeCents: 5000,
      currency: 'MXN',
      option: { carrier: 'Alpha', service: 'standard', etaDays: 4 },
      eta: { days: 4, reason: null },
      support: null,
    });
    expect(JSON.stringify(body)).not.toMatch(/Gerente|u1/);
  });

  it('REJECTED: money and quote keys omitted', () => {
    const body = toBotShippingChargeResponse({
      ...pending,
      status: 'RESOLVED',
      version: 2,
      outcome: 'REJECTED',
      resolvedAt: RESOLVED,
    });
    expect(body.resolution).toEqual({
      source: 'REVIEW',
      outcome: 'REJECTED',
      resolvedAt: RESOLVED.toISOString(),
    });
    expect(body.applyBefore).toBe('2026-12-04T11:00:00.000Z');
  });

  it('fails closed on malformed state', () => {
    expect(() =>
      toBotShippingChargeResponse({ ...pending, version: 2 }),
    ).toThrow();
    expect(() =>
      toBotShippingChargeResponse({
        ...pending,
        status: 'RESOLVED',
        version: 2,
        outcome: 'APPROVED',
        resolvedAt: RESOLVED,
      }),
    ).toThrow();
  });
});

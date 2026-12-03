/**
 * pos-orders-shipping / T2 (contract §2.3) — the bot quote repository reads
 * BOT rows only: a POS quote token (bound to a draft sale, no phone) must be
 * invisible to the bot checkout verifier, and new bot rows are written as
 * `source: BOT` exactly as before.
 */
import type { PrismaService } from '../../../shared/prisma/prisma.service';
import { PrismaShippingQuoteRepository } from './prisma-shipping-quote.repository';

function repo() {
  const shippingQuote = {
    findFirst: jest.fn().mockResolvedValue(null),
    create: jest.fn().mockResolvedValue({ id: 'q1' }),
  };
  const prisma = { shippingQuote } as unknown as PrismaService;
  return {
    repository: new PrismaShippingQuoteRepository(prisma),
    shippingQuote,
  };
}

describe('PrismaShippingQuoteRepository (bot quotes)', () => {
  it('looks a token up among BOT rows of the tenant only', async () => {
    const { repository, shippingQuote } = repo();
    await repository.findByTokenHash('t1', 'a'.repeat(64));
    expect(shippingQuote.findFirst).toHaveBeenCalledWith({
      where: { tenantId: 't1', tokenHash: 'a'.repeat(64), source: 'BOT' },
    });
  });

  it('writes bot rows with source BOT and the phone identity', async () => {
    const { repository, shippingQuote } = repo();
    await repository.create({
      tenantId: 't1',
      tokenHash: 'b'.repeat(64),
      customerId: null,
      phoneCountryCode: '52',
      phone: '5512345678',
      lines: [],
      destination: {
        source: 'INPUT',
        shippingAddressId: null,
        zipCode: '06000',
        state: 'CDMX',
        municipality: 'Cuauhtémoc',
        neighborhood: 'Centro',
      },
      zone: {
        zoneId: 'z',
        zipCode: '06000',
        type: 'FREE',
        surchargeCents: null,
        etaDays: 1,
      },
      option: null,
      box: null,
      etaDays: 1,
      etaReason: null,
      costCents: 0,
      creditCents: 0,
      customerChargeCents: 0,
      supportPolicyId: 'policy-1',
      supportPolicyVersion: 1,
      supportBreakdown: {
        breakdown: [{ type: 'PER_PIECE', amountCents: 0, applies: true }],
        winningRule: null,
        cappedBy: null,
        freeShippingRemainingCents: null,
      },
      expiresAt: new Date('2026-12-01T10:30:00Z'),
      createdAt: new Date('2026-12-01T10:00:00Z'),
    });
    const data = (
      shippingQuote.create.mock.calls[0] as [{ data: Record<string, unknown> }]
    )[0].data;
    expect(data).toMatchObject({
      source: 'BOT',
      phoneCountryCode: '52',
      phone: '5512345678',
      // shipping-support-policy / T1 (§4.1) — the policy snapshot.
      supportPolicyId: 'policy-1',
      supportPolicyVersion: 1,
      supportBreakdown: {
        breakdown: [{ type: 'PER_PIECE', amountCents: 0, applies: true }],
        winningRule: null,
        cappedBy: null,
        freeShippingRemainingCents: null,
      },
    });
    expect(data.saleId).toBeUndefined();
  });
});

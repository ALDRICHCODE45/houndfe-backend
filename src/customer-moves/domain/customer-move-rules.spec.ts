/**
 * move-user-customer / T7 (doc 80 §4) — pure rules of the customer move.
 */
import {
  MoveRuleError,
  customerMoveRequestHash,
  moveModeOf,
  movedQuotationNote,
  planTargetCustomer,
  quotationMovability,
  type QuotationLineTarget,
} from './customer-move-rules';
import {
  CustomerMoveTokenSigner,
  customerSectionHashes,
} from './customer-move-token';

const zero = { openDebtCents: 0, storeCreditCents: 0 };

const refused = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return error as MoveRuleError;
  }
  throw new Error('expected a refusal');
};

describe('moveModeOf (§4.1)', () => {
  it('MOVE without money and without a link there', () => {
    expect(moveModeOf(zero, null)).toBe('MOVE');
  });
  it('USE_LINKED when linked there and no money', () => {
    expect(moveModeOf(zero, 'c-2')).toBe('USE_LINKED');
  });
  it.each([
    [{ openDebtCents: 1, storeCreditCents: 0 }],
    [{ openDebtCents: 0, storeCreditCents: 1 }],
  ])('COPY_AND_LINK with debt or store credit (%p), linked or not', (m) => {
    expect(moveModeOf(m, null)).toBe('COPY_AND_LINK');
    expect(moveModeOf(m, 'c-2')).toBe('COPY_AND_LINK');
  });
});

describe('planTargetCustomer (§4.3 onDuplicate)', () => {
  it('USE_LINKED uses the linked customer and refuses onDuplicate (400)', () => {
    expect(planTargetCustomer('USE_LINKED', 'c-2', [], undefined)).toEqual({
      action: 'USE_LINKED',
      customerId: 'c-2',
    });
    const e = refused(() =>
      planTargetCustomer('USE_LINKED', 'c-2', [], { action: 'CREATE_NEW' }),
    );
    expect([e.status, e.code]).toEqual([400, 'INVALID_ARGUMENT']);
  });
  it('MOVE without matches creates; with matches the choice is required', () => {
    expect(planTargetCustomer('MOVE', null, [], undefined)).toEqual({
      action: 'CREATE_NEW',
    });
    const e = refused(() => planTargetCustomer('MOVE', null, ['m'], null));
    expect([e.status, e.code]).toEqual([400, 'INVALID_ARGUMENT']);
  });
  it('CREATE_NEW vs LINK_EXISTING (only a match of the preview)', () => {
    expect(
      planTargetCustomer('MOVE', null, ['m'], { action: 'CREATE_NEW' }),
    ).toEqual({ action: 'CREATE_NEW' });
    expect(
      planTargetCustomer('MOVE', null, ['m'], {
        action: 'LINK_EXISTING',
        customerId: 'm',
      }),
    ).toEqual({ action: 'LINK_EXISTING', customerId: 'm' });
    const e = refused(() =>
      planTargetCustomer('MOVE', null, ['m'], {
        action: 'LINK_EXISTING',
        customerId: 'x',
      }),
    );
    expect([e.status, e.code]).toEqual([400, 'INVALID_ARGUMENT']);
  });
});

describe('quotationMovability (§4.2)', () => {
  const line = (
    over: Partial<QuotationLineTarget> = {},
  ): QuotationLineTarget => ({
    productName: 'Croqueta X 20 kg',
    presentationId: null,
    quantityScale: 1,
    target: {
      productId: 'p',
      variantId: null,
      archived: false,
      soldInBulk: false,
    },
    ...over,
  });
  it('movable when every line has an active linked product', () => {
    expect(quotationMovability([line(), line()], 'Norte')).toEqual({
      movable: true,
    });
  });
  it.each([
    ['not linked', { target: null }],
    [
      'archived there',
      {
        target: {
          productId: 'p',
          variantId: null,
          archived: true,
          soldInBulk: false,
        },
      },
    ],
    ['a pack line', { presentationId: 'pres' }],
    ['by weight to a non-bulk product', { quantityScale: 1000 }],
  ])('PRODUCT_NOT_IN_TARGET: %s', (_label, over) => {
    expect(quotationMovability([line(over)], 'Norte')).toEqual({
      movable: false,
      reason: {
        code: 'PRODUCT_NOT_IN_TARGET',
        message: '«Croqueta X 20 kg» no está vinculada en Norte.',
      },
    });
  });
});

describe('request hash, cancel note and token', () => {
  it('the hash ignores the token and changes with the choice', () => {
    const base = { token: 'a', targetTenantId: 'n', reason: 'x' };
    const h = (b: object) =>
      customerMoveRequestHash('c', { ...base, ...b }, 'motivo');
    expect(h({ token: 'b' })).toBe(h({}));
    expect(h({ onDuplicate: { action: 'CREATE_NEW' } })).not.toBe(h({}));
  });
  it('«Movida a Norte — C-…»', () => {
    expect(movedQuotationNote('Norte', 'C-202612-000003')).toBe(
      'Movida a Norte — C-202612-000003',
    );
  });
  it('the token names the changed sections; expires after 10 minutes', () => {
    const signer = new CustomerMoveTokenSigner('secret');
    const state = {
      blockers: [],
      copies: { pets: 1 },
      targetMatches: [],
      quotations: [],
    };
    const now = new Date('2026-12-15T12:00:00Z');
    const token = signer.issue(customerSectionHashes(state), now);
    expect(signer.verify(token, customerSectionHashes(state), now).result).toBe(
      'OK',
    );
    expect(
      signer.verify(
        token,
        customerSectionHashes({ ...state, quotations: [{ id: 'q' }] }),
        now,
      ),
    ).toEqual({ result: 'MISMATCH', changed: ['quotations'] });
    expect(
      signer.verify(
        token,
        customerSectionHashes(state),
        new Date(now.getTime() + 10 * 60 * 1000 + 1),
      ).result,
    ).toBe('EXPIRED');
    expect(signer.verify('x.y', customerSectionHashes(state), now).result).toBe(
      'MALFORMED',
    );
  });
});

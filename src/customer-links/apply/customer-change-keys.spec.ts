/**
 * linked-customers / T8 (S2, S8, doc 76 §6.1, §10) — parsing of `changes`
 * for POST /customers/:id/linked/preview | apply.
 */
import { InvalidArgumentError } from '../../shared/domain/domain-error';
import {
  LINKED_CHANGE_KEY_INVALID,
  LINKED_MONEY_NOT_PROPAGATED,
  parseCustomerChangeKeys,
} from './customer-change-keys';

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(InvalidArgumentError);
    return (error as InvalidArgumentError).code;
  }
  return undefined;
};

describe('parseCustomerChangeKeys', () => {
  it('parses every §6.1 key class, keeps request order and drops repeats', () => {
    const changes = parseCustomerChangeKeys([
      'firstName',
      'lastName',
      'phone',
      'email',
      'businessName',
      'rfc',
      'fiscalRegime',
      'fiscalZipCode',
      'billingAddress',
      'comments',
      'globalPriceListId',
      'preferredPaymentMethod',
      'addAddress:a-1',
      'addPet:p-1',
      'archiveCustomer',
      'firstName',
    ]);
    expect(changes.map((c) => [c.key, c.kind])).toEqual([
      ['firstName', 'field'],
      ['lastName', 'field'],
      ['phone', 'field'],
      ['email', 'field'],
      ['businessName', 'field'],
      ['rfc', 'field'],
      ['fiscalRegime', 'field'],
      ['fiscalZipCode', 'field'],
      ['billingAddress', 'field'],
      ['comments', 'field'],
      ['globalPriceListId', 'field'],
      ['preferredPaymentMethod', 'field'],
      ['addAddress:a-1', 'addAddress'],
      ['addPet:p-1', 'addPet'],
      ['archiveCustomer', 'archiveCustomer'],
    ]);
    expect(changes.find((c) => c.kind === 'addAddress')?.sourceId).toBe('a-1');
    expect(changes.find((c) => c.kind === 'addPet')?.sourceId).toBe('p-1');
    expect(parseCustomerChangeKeys(['restoreCustomer'])[0].kind).toBe(
      'restoreCustomer',
    );
  });

  it.each([
    'creditEnabled',
    'creditLimitCents',
    'creditDays',
    'creditNote',
    'storeCreditBalanceCents',
    'storeCredit',
    'isTrusted',
    'sales',
    'sale:abc',
  ])(
    'rejects the money key %s with LINKED_MONEY_NOT_PROPAGATED (S8)',
    (key) => {
      expect(codeOf(() => parseCustomerChangeKeys(['firstName', key]))).toBe(
        LINKED_MONEY_NOT_PROPAGATED,
      );
    },
  );

  it.each([
    'nope',
    'billingStreet',
    'phoneCountryCode',
    'addAddress:',
    'addAddress',
    'addPet:',
    'addPet:a:b',
    'removeAddress:a-1',
    'archivedAt',
    '',
  ])('rejects the unknown key %j with LINKED_CHANGE_KEY_INVALID', (key) => {
    expect(codeOf(() => parseCustomerChangeKeys([key]))).toBe(
      LINKED_CHANGE_KEY_INVALID,
    );
  });

  it('rejects an empty list and a non-string key', () => {
    expect(codeOf(() => parseCustomerChangeKeys([]))).toBe(
      LINKED_CHANGE_KEY_INVALID,
    );
    expect(
      codeOf(() => parseCustomerChangeKeys([7 as unknown as string])),
    ).toBe(LINKED_CHANGE_KEY_INVALID);
  });

  it('rejects archiveCustomer together with restoreCustomer (400)', () => {
    expect(
      codeOf(() =>
        parseCustomerChangeKeys(['archiveCustomer', 'restoreCustomer']),
      ),
    ).toBe(LINKED_CHANGE_KEY_INVALID);
  });
});

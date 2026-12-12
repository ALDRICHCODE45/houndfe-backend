/**
 * linked-customers / T8 (S2, S8, doc 76 §6.1) — per-key reads, equality,
 * permissions and writes of the customer change handlers.
 */
import type { AppAbility } from '../../auth/authorization/domain/permission';
import {
  addressView,
  bindSource,
  identicalAddress,
  permittedIn,
  readSource,
  readTarget,
  sourceProblem,
  writeOps,
} from './customer-change-handlers';
import { parseCustomerChangeKeys } from './customer-change-keys';
import {
  address,
  applySnapshot,
  pet,
} from './test-support/customer-apply-fixture';

const ability = (grants: string[][]): AppAbility =>
  ({
    can: (action: string, subject: string) =>
      grants.some(([a, s]) => a === action && s === subject),
  }) as unknown as AppAbility;

const one = (key: string) => parseCustomerChangeKeys([key])[0];

describe('customer change handlers', () => {
  it('every key needs exactly update:Customer in the target (PATCH, addresses, pets, archive, restore routes)', () => {
    const changes = parseCustomerChangeKeys([
      'firstName',
      'phone',
      'preferredPaymentMethod',
      'addAddress:a-1',
      'addPet:p-1',
      'archiveCustomer',
    ]);
    expect(permittedIn(changes, ability([['update', 'Customer']]))).toBe(true);
    expect(
      permittedIn(
        changes,
        ability([
          ['read', 'Customer'],
          ['create', 'Customer'],
          ['delete', 'Customer'],
        ]),
      ),
    ).toBe(false);
    expect(
      permittedIn(
        parseCustomerChangeKeys(['restoreCustomer']),
        ability([['update', 'Customer']]),
      ),
    ).toBe(true);
  });

  it('reads scalar fields in the UpdateCustomerDto shapes and writes them as one PATCH body', () => {
    const snap = applySnapshot('t-1', { billingStreet: 'Reforma' });
    const phone = one('phone');
    expect(readTarget(phone, snap)).toEqual({
      phoneCountryCode: '52',
      phone: '5512345678',
    });
    expect(writeOps(phone, readSource(phone, snap), 'u1')).toEqual([
      { op: 'update', dto: { phoneCountryCode: '52', phone: '5512345678' } },
    ]);
    const billing = one('billingAddress');
    const [op] = writeOps(billing, readSource(billing, snap), 'u1');
    expect(op).toMatchObject({
      op: 'update',
      dto: { billingStreet: 'Reforma', billingCity: null },
    });
    expect(Object.keys((op as { dto: object }).dto)).toHaveLength(8);
  });

  it('preferredPaymentMethod is written by its own op (PATCH has no field for it)', () => {
    const snap = applySnapshot('t-1', { preferredPaymentMethod: 'CARD' });
    const c = one('preferredPaymentMethod');
    expect(writeOps(c, readSource(c, snap), 'u1')).toEqual([
      { op: 'paymentMethod', value: 'CARD' },
    ]);
  });

  it('archive / restore read the wanted state from the source and the archived flag from the target', () => {
    const active = applySnapshot('t-1');
    const archived = applySnapshot('t-1', { archivedAt: new Date() });
    const arch = one('archiveCustomer');
    const rest = one('restoreCustomer');
    expect(readSource(arch, active)).toBe(true);
    expect(readSource(rest, archived)).toBe(false);
    expect(readTarget(arch, archived)).toBe(true);
    expect(readTarget(rest, active)).toBe(false);
    expect(writeOps(arch, true, 'u1')).toEqual([
      { op: 'archive', actorId: 'u1' },
    ]);
    expect(writeOps(rest, false, 'u1')).toEqual([{ op: 'restore' }]);
  });

  describe('addAddress:<id>', () => {
    const source = applySnapshot('t-src', {}, { addresses: [address()] });

    it('must be an address of the source customer (400 otherwise)', () => {
      expect(sourceProblem(one('addAddress:a-1'), source)).toBeNull();
      expect(sourceProblem(one('addAddress:zzz'), source)).toMatch(
        /not an address/,
      );
    });

    it('copies the source address (never its id) and finds an identical one there', () => {
      const c = one('addAddress:a-1');
      bindSource(c, source);
      expect(readSource(c, source)).toEqual(addressView(address()));
      expect(readSource(c, source)).not.toHaveProperty('id');
      const there = applySnapshot(
        't-2',
        {},
        {
          addresses: [
            address({ id: 'x-1', street: 'Otra' }),
            address({
              id: 'x-2',
              street: '  calle   UNO ',
              label: 'casa',
              interiorNumber: '',
            }),
          ],
        },
      );
      expect(readTarget(c, there)).toMatchObject({ street: '  calle   UNO ' });
      expect(readTarget(c, applySnapshot('t-2'))).toBeNull();
      expect(writeOps(c, readSource(c, source), 'u1')).toEqual([
        { op: 'addAddress', address: addressView(address()) },
      ]);
    });

    it('identical = same text parts (trimmed, spaces collapsed, case-insensitive, blank = null) and same coordinates', () => {
      const a = addressView(address());
      expect(identicalAddress(a, addressView(address({ id: 'z' })))).toBe(true);
      expect(
        identicalAddress(a, addressView(address({ zipCode: '01001' }))),
      ).toBe(false);
      expect(
        identicalAddress(
          a,
          addressView(address({ carrierPhone: '5511111111' })),
        ),
      ).toBe(false);
      expect(
        identicalAddress(
          addressView(address({ latitude: 19.4, longitude: -99.1 })),
          a,
        ),
      ).toBe(false);
      expect(identicalAddress(a, null)).toBe(false);
    });
  });

  describe('addPet:<id>', () => {
    const source = applySnapshot('t-src', {}, { pets: [pet()] });

    it('must be an ACTIVE pet of the source customer (400 otherwise)', () => {
      expect(sourceProblem(one('addPet:p-1'), source)).toBeNull();
      expect(sourceProblem(one('addPet:p-9'), source)).toMatch(
        /not an active pet/,
      );
    });

    it('is already there when an ACTIVE pet has the same nameKey', () => {
      const c = one('addPet:p-1');
      bindSource(c, source);
      const there = applySnapshot(
        't-2',
        {},
        { pets: [pet({ id: 'q-1', name: '  FIRULÁIS ', species: 'CAT' })] },
      );
      expect(readTarget(c, there)).toMatchObject({ name: '  FIRULÁIS ' });
      expect(readTarget(c, applySnapshot('t-2'))).toBeNull();
      expect(writeOps(c, readSource(c, source), 'u1')).toEqual([
        {
          op: 'addPet',
          pet: expect.objectContaining({ name: 'Firulais' }) as unknown,
        },
      ]);
    });
  });
});

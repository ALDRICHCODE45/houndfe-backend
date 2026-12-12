/**
 * linked-customers / T8 — builders shared by the offline specs of
 * preview / apply.
 */
import {
  customerSnapshot,
  type LinkedCustomerRow,
} from '../../linked-read/linked-customer-fields';
import type {
  CustomerApplySnapshot,
  LinkedAddress,
  LinkedPet,
} from '../customer-change.types';

export const baseRow: LinkedCustomerRow = {
  id: 'c-src',
  firstName: 'Roberto',
  lastName: 'Pérez',
  phoneCountryCode: '52',
  phone: '5512345678',
  email: 'roberto@mail.mx',
  businessName: null,
  rfc: null,
  fiscalRegime: null,
  fiscalZipCode: null,
  billingStreet: null,
  billingExteriorNumber: null,
  billingInteriorNumber: null,
  billingZipCode: null,
  billingNeighborhood: null,
  billingMunicipality: null,
  billingCity: null,
  billingState: null,
  comments: null,
  globalPriceListId: null,
  preferredPaymentMethod: null,
  archivedAt: null,
};

export const address = (over: Partial<LinkedAddress> = {}): LinkedAddress => ({
  id: 'a-1',
  street: 'Calle Uno',
  exteriorNumber: '10',
  interiorNumber: null,
  zipCode: '01000',
  neighborhood: null,
  municipality: null,
  city: 'CDMX',
  state: null,
  visualReferences: null,
  carrierPhone: null,
  label: 'Casa',
  latitude: null,
  longitude: null,
  ...over,
});

export const pet = (over: Partial<LinkedPet> = {}): LinkedPet => ({
  id: 'p-1',
  name: 'Firulais',
  species: 'DOG',
  speciesOther: null,
  breed: 'Mestizo',
  size: null,
  birthDate: '2020-05-01',
  birthDatePrecision: 'MONTH',
  allergies: null,
  notes: null,
  ...over,
});

export function applySnapshot(
  tenantId: string,
  row: Partial<LinkedCustomerRow> = {},
  extras: { addresses?: LinkedAddress[]; pets?: LinkedPet[] } = {},
): CustomerApplySnapshot {
  return {
    customer: customerSnapshot(tenantId, { ...baseRow, ...row }),
    addresses: extras.addresses ?? [],
    pets: extras.pets ?? [],
  };
}

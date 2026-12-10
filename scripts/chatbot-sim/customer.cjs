// Chatbot simulator seed › the test customer through the bot routes: lookup
// by phone, PUT by-phone (with the delivery address) only when absent, and
// two pets with fixed X-Idempotency-Keys (a re-run replays them). The phone
// must not belong to anything else in the database (staff, sucursal, other
// customers, suppliers…), so the bot never mixes the customer with OPS.
'use strict';

const { CUSTOMER, PETS, phoneCollisions, simKey } = require('./config.cjs');
const { expectStatus, StepError } = require('./common.cjs');

/** Every stored phone that is not the sim customer's own row. */
async function otherPhones(prisma, ownCustomerId) {
  const [customers, employees, contacts, suppliers, tenants, origins] =
    await Promise.all([
      prisma.customer.findMany({
        where: { phone: { not: null }, NOT: { id: ownCustomerId ?? '' } },
        select: { id: true, phone: true, phoneCountryCode: true, tenantId: true },
      }),
      prisma.employee.findMany({
        where: { phone: { not: null } },
        select: { id: true, phone: true },
      }),
      prisma.employeeEmergencyContact.findMany({
        select: { id: true, phone: true },
      }),
      prisma.procurementSupplier.findMany({
        where: { phone: { not: null } },
        select: { id: true, phone: true },
      }),
      prisma.tenant.findMany({
        where: { phone: { not: null } },
        select: { id: true, phone: true },
      }),
      prisma.shippingOrigin.findMany({
        select: { tenantId: true, contactPhone: true },
      }),
    ]);
  const tag = (kind, rows, field = 'phone') =>
    rows.map((row) => ({ kind, id: row.id, phone: row[field] }));
  return [
    ...tag('customer', customers),
    ...tag('employee', employees),
    ...tag('emergencyContact', contacts),
    ...tag('supplier', suppliers),
    ...tag('tenant', tenants),
    ...origins.map((row) => ({
      kind: 'shippingOrigin',
      id: row.tenantId,
      phone: row.contactPhone,
    })),
  ];
}

async function run(ctx) {
  const { bot, prisma } = ctx;
  const phone = { phoneCountryCode: CUSTOMER.phoneCountryCode, phone: CUSTOMER.phone };
  const query = `phoneCountryCode=${phone.phoneCountryCode}&phone=${phone.phone}`;
  let lookup = expectStatus(
    await bot.call('GET', `/chatbot-api/customers/by-phone?${query}`),
    200,
    'GET customers/by-phone',
  );
  const collisions = phoneCollisions(
    CUSTOMER.phone,
    await otherPhones(prisma, lookup.customer?.customerId),
  );
  if (collisions.length > 0) {
    throw new StepError(
      `the sim customer phone ${CUSTOMER.phone} is already used by: ${collisions
        .map((row) => `${row.kind} ${row.id}`)
        .join(', ')}`,
    );
  }
  let created = false;
  if (!lookup.found) {
    expectStatus(
      await bot.call('PUT', '/chatbot-api/customers/by-phone', {
        body: {
          firstName: CUSTOMER.firstName,
          lastName: CUSTOMER.lastName,
          ...phone,
          preferredPaymentMethod: 'transferencia',
          address: CUSTOMER.address,
        },
      }),
      200,
      'PUT customers/by-phone',
    );
    created = true;
    lookup = expectStatus(
      await bot.call('GET', `/chatbot-api/customers/by-phone?${query}`),
      200,
      'GET customers/by-phone (after create)',
    );
  }
  const customerId = lookup.customer.customerId;
  const context = expectStatus(
    await bot.call('GET', `/chatbot-api/customers/checkout-context?${query}`),
    200,
    'GET checkout-context',
  );
  const address =
    context.addresses.find((row) => row.zipCode === CUSTOMER.address.zipCode) ??
    context.addresses[0];
  if (!address) throw new StepError('the sim customer has no address');

  const pets = [];
  for (const pet of PETS) {
    const res = expectStatus(
      await bot.call('POST', `/chatbot-api/customers/${customerId}/pets`, {
        headers: { 'x-idempotency-key': simKey('pet', customerId, pet.key) },
        body: pet.body,
      }),
      [200, 201],
      `pet ${pet.key}`,
    );
    const view = res.pet ?? res;
    pets.push({ id: view.id, name: view.name, species: view.species });
  }
  return {
    id: customerId,
    created,
    firstName: CUSTOMER.firstName,
    lastName: CUSTOMER.lastName,
    ...phone,
    address: { id: address.id, version: address.version, zipCode: address.zipCode },
    pets,
  };
}

module.exports = { run };

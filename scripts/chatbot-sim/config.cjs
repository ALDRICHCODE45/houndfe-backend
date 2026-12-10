// Chatbot simulator seed › constants and pure helpers (no I/O). Everything the
// other modules need to agree on lives here, so the offline tests
// (`node --test 'scripts/chatbot-sim/*.test.cjs'`) cover the contract without a database.
'use strict';

const crypto = require('node:crypto');

const TENANT_SLUG = 'centro';
const KEY_PREFIX = 'chatbot-sim:';
const CREDENTIAL_NAME = 'chatbot-sim';
// Local-only default: the seed refuses non-local databases, and the raw key
// is printed on purpose so the local chatbot can use it. Override with
// CHATBOT_SIM_KEY (must start with `svc_`).
const DEFAULT_RAW_KEY = 'svc_chatbot_sim_local_only_never_use_outside_dev';
const OUTPUT_FILE = '.tmp/chatbot-sim.json';

/**
 * Every scope the bot uses, verbatim as confirmed by the chatbot (26). Each
 * literal is checked against the `@RequiredScopes(...)` of the controllers
 * under src/ (see README › «Scopes»); the guard compares exact strings.
 */
const SIM_BOT_SCOPES = Object.freeze([
  'catalog:read',
  'pricing:evaluate',
  'shipping:quote',
  'customers:read',
  'customers:write',
  'sales:create',
  'sales:read',
  'sales:write',
  'payment-details:read',
  'media:read',
  'media:write',
  'conversation:write',
  'feed:read',
  'feed:ack',
  'requests:create',
  'requests:read',
  'requests:cancel',
  'human-decisions:create',
  'human-decisions:read',
  'human-decisions:ack',
  'pets:read',
  'pets:write',
  'pets:delete',
  'backorders:create',
  'backorders:read',
  'backorders:cancel',
]);

// Bot cashier: the POS user the bot sells as (`sale.cashierUserId`). The
// checkout only requires a membership in the sucursal.
const BOT_CASHIER = {
  email: 'bot.chatbot-sim@houndfe.com',
  name: 'Bot WhatsApp (simulador)',
  role: 'Bot cajero',
  roleDescription: 'Usuario técnico del chatbot: cajero de las ventas del bot',
  grants: [['Sale', 'read']],
};

// Map pin of the showcase shipping origin (Av. Insurgentes Sur 1458).
const ORIGIN_PIN = { latitude: 19.37461, longitude: -99.17817 };

// «Atención del chatbot»: wide hours every day so a simulation at any normal
// time finds staff «available». Edit from the POS (PUT /chatbot-settings).
const ATTENTION_RANGE = { open: '08:00', close: '22:00' };
const WEEKDAYS = [
  'MONDAY',
  'TUESDAY',
  'WEDNESDAY',
  'THURSDAY',
  'FRIDAY',
  'SATURDAY',
  'SUNDAY',
];

const PAYMENT_DETAIL = {
  clabe: '012180001234567897',
  accountNumber: '0123456789',
  bankName: 'BBVA México (prueba)',
  beneficiary: 'HoundFe Mascotas SA de CV (cuenta de prueba)',
};

const CUSTOMER = {
  firstName: 'Mariana',
  lastName: 'Simulación Robles',
  phoneCountryCode: '52',
  // 52 + 10 digits; checked against every other phone in the database.
  phone: '5590017701',
  address: {
    label: 'Casa',
    street: 'Calle Pilares',
    exteriorNumber: '1120',
    interiorNumber: '3',
    zipCode: '03100', // FREE same-day zone in the showcase
    neighborhood: 'Del Valle Centro',
    municipality: 'Benito Juárez',
    city: 'Ciudad de México',
    state: 'Ciudad de México',
    visualReferences: 'Portón negro junto a la papelería',
  },
};

const PETS = [
  {
    key: 'canela',
    body: {
      name: 'Canela',
      species: 'DOG',
      breed: 'Beagle',
      size: 'MEDIUM',
      birthDate: '2022-04-01',
      birthDatePrecision: 'MONTH',
    },
  },
  {
    key: 'michi',
    body: {
      name: 'Michi',
      species: 'CAT',
      breed: 'Doméstico de pelo corto',
      size: 'SMALL',
      birthDate: '2024-01-01',
      birthDatePrecision: 'YEAR',
    },
  },
];

const IMAGE = (label, color) =>
  `https://placehold.co/600x600/${color}/ffffff.png?text=${encodeURIComponent(label)}`;

/**
 * Catalog cases. `stock` is the target sellable stock the seed restores on
 * every run (`min` = refill to `quantity` once below `refillBelow`, default
 * `quantity`; `exact` = set it exactly).
 * Bulk quantities are kilograms here; the API stores grams.
 */
const PRODUCTS = [
  {
    key: 'simple',
    sku: 'SIM-CROQ-4KG',
    name: 'Croquetas Adulto Pollo 4 kg (sim)',
    category: 'Alimento para perro',
    priceCents: 45_900,
    image: IMAGE('Croquetas 4 kg', '8d6e63'),
    // Seed sales consume it: refilled to 40 only once it drops below 10.
    stock: { mode: 'min', quantity: 40, refillBelow: 10 },
  },
  {
    key: 'variants',
    sku: 'SIM-ARNES',
    name: 'Arnés Reflejante Ajustable (sim)',
    category: 'Accesorios y correas',
    priceCents: 28_900,
    image: IMAGE('Arnés', '1e88e5'),
    variants: [
      { name: 'Chico', quantity: 8 },
      { name: 'Mediano', quantity: 0 },
      { name: 'Grande', quantity: 5 },
    ],
  },
  {
    key: 'bulk',
    sku: 'SIM-GRANEL',
    name: 'Croqueta a Granel Cachorro (sim)',
    category: 'Alimento para perro',
    priceCents: 8_500, // per kg
    image: IMAGE('Granel cachorro', 'fb8c00'),
    unit: 'KILOGRAMO',
    bulk: true,
    stock: { mode: 'exact', quantity: 3 }, // kg: the 5 kg pack cannot be sold
    presentations: [
      { name: 'Bolsa 1 kg', baseQuantityKg: '1', sku: 'SIM-GRANEL-1KG' },
      {
        name: 'Bolsa 2 kg',
        baseQuantityKg: '2',
        sku: 'SIM-GRANEL-2KG',
        fixedPriceCents: 16_500,
      },
      { name: 'Costal 5 kg', baseQuantityKg: '5', sku: 'SIM-GRANEL-5KG' },
    ],
  },
  {
    key: 'outOfStock',
    sku: 'SIM-SHAMPOO-AGOTADO',
    name: 'Shampoo Hipoalergénico 500 ml (sim)',
    category: 'Higiene y cuidado',
    priceCents: 15_900,
    image: IMAGE('Shampoo', '43a047'),
    stock: { mode: 'exact', quantity: 0 },
  },
  {
    key: 'promo',
    sku: 'SIM-SNACK-PROMO',
    name: 'Snack Dental Mediano 7 piezas (sim)',
    category: 'Alimento para perro',
    priceCents: 12_900,
    image: IMAGE('Snack dental', '8e24aa'),
    stock: { mode: 'min', quantity: 25, refillBelow: 5 },
  },
  {
    key: 'backorderWaiting',
    sku: 'SIM-BO-HUMEDO',
    name: 'Alimento Húmedo Gato Salmón 12 latas (sim)',
    category: 'Alimento para gato',
    priceCents: 39_900,
    image: IMAGE('Húmedo gato', '00897b'),
    backorder: { slug: 'waiting', status: 'WAITING', quantity: 3 },
  },
  {
    key: 'backorderReserved',
    sku: 'SIM-BO-ARENA',
    name: 'Arena Aglomerante Lavanda 10 kg (sim)',
    category: 'Higiene y cuidado',
    priceCents: 21_900,
    image: IMAGE('Arena lavanda', '5e35b1'),
    backorder: { slug: 'reserved', status: 'RESERVED', quantity: 2 },
  },
];

const PROMOTION = {
  title: 'Simulador chatbot: 20% en Snack Dental',
  type: 'PRODUCT_DISCOUNT',
  method: 'AUTOMATIC',
  discountType: 'PERCENTAGE',
  discountValue: 20,
  appliesTo: 'PRODUCTS',
  botEligible: true,
};

/** Sales the bot creates; the predicate says whether an earlier one still fits. */
const SALES = [
  { slug: 'delivery-unpaid', mode: 'delivery' },
  { slug: 'pickup-unpaid', mode: 'pickup' },
  { slug: 'pickup-pay-in-store', mode: 'pickup', payInStore: true },
  { slug: 'paid-pending-delivery', mode: 'delivery', staffPays: true },
  { slug: 'receipt-under-review', mode: 'pickup', receipt: true },
];

const HOUR = 3_600_000;

// ── Pure helpers ───────────────────────────────────────────────────────────

/** `chatbot-sim:<part>:<part>…` */
const simKey = (...parts) => `${KEY_PREFIX}${parts.join(':')}`;

/** Deterministic UUID (v5 layout) for a seed string: stable sourceRequestIds. */
function stableUuid(seed) {
  const hash = crypto.createHash('sha1').update(simKey(seed)).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

/** What ServiceCredential.hashedKey stores (same as ServiceAuthGuard). */
function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function resolveRawKey(env = process.env) {
  const key = env.CHATBOT_SIM_KEY || DEFAULT_RAW_KEY;
  if (!key.startsWith('svc_') || key.length < 20 || /\s/.test(key)) {
    throw new Error(
      'CHATBOT_SIM_KEY must start with svc_, be at least 20 characters and have no spaces',
    );
  }
  return key;
}

/**
 * How to make the «chatbot-sim» credential match (pure). `rows` are the
 * tenant's credentials with that name; `sameHashOwner` is a credential with
 * the wanted hash under ANOTHER name (the hash is globally unique).
 */
function planCredential(rows, hashedKey, scopes, sameHashOwner = null) {
  if (sameHashOwner) {
    throw new Error(
      `the sim key is already used by credential "${sameHashOwner.name}"; set another CHATBOT_SIM_KEY`,
    );
  }
  const wanted = [...scopes].sort();
  if (rows.length === 0) return { action: 'create', scopes: wanted };
  const [keep, ...rest] = [...rows].sort((a, b) =>
    a.hashedKey === hashedKey ? -1 : b.hashedKey === hashedKey ? 1 : 0,
  );
  const same =
    keep.hashedKey === hashedKey &&
    keep.isActive &&
    !keep.revokedAt &&
    JSON.stringify([...keep.scopes].sort()) === JSON.stringify(wanted);
  const deactivate = rest.filter((row) => row.isActive).map((row) => row.id);
  if (same && deactivate.length === 0) {
    return { action: 'none', id: keep.id, scopes: wanted };
  }
  return { action: 'update', id: keep.id, scopes: wanted, deactivate };
}

/** Last 10 digits of a phone in any format («+52 55 1000 0101» → 5510000101). */
function last10(phone) {
  const digits = String(phone ?? '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

/** Phones (from other people/places) that collide with the sim customer's. */
function phoneCollisions(phone, rows) {
  const wanted = last10(phone);
  return rows.filter((row) => row.phone && last10(row.phone) === wanted);
}

/** The opening-hours week the attention settings should carry. */
function attentionDays() {
  return WEEKDAYS.map((day) => ({ day, ranges: [{ ...ATTENTION_RANGE }] }));
}

/**
 * PUT body for /chatbot-settings from the GET answer, or null when the
 * settings already are what the simulator needs (wide hours, every subtype
 * enabled, scheduling on). Everything else is sent back unchanged.
 */
function settingsUpdate(current) {
  const days = attentionDays();
  const subtypes = current.slas.map((entry) => entry.subtype);
  const sameDays =
    JSON.stringify(
      current.openingHours.days.map(({ day, ranges }) => ({ day, ranges })),
    ) === JSON.stringify(days);
  const sameSubtypes =
    JSON.stringify([...current.enabledSubtypes].sort()) ===
    JSON.stringify([...subtypes].sort());
  if (sameDays && sameSubtypes && current.scheduling.enabled) return null;
  return {
    expectedVersion: current.version,
    openingHours: { timeZone: current.openingHours.timeZone, days },
    closedDates: current.closedDates,
    closedDateReasons: current.closedDateReasons ?? {},
    slas: current.slas,
    windowWarningMinutes: current.windowWarningMinutes,
    templateName: current.templateName,
    templateCostText: current.templateCostText,
    enabledSubtypes: subtypes,
    receiptCloseMarginMinutes: current.receiptCloseMarginMinutes,
    startTimeoutSeconds: current.startTimeoutSeconds,
    templateLanguageCode: current.templateLanguageCode,
    scheduling: { ...current.scheduling, enabled: true },
    paymentDeadlineHours: current.paymentDeadlineHours,
    paymentRemindersEnabled: current.paymentRemindersEnabled,
  };
}

/** PUT body for the shipping origin: keeps the address, adds the pin. Null = already pinned. */
function originUpdate(current, fallback, pin = ORIGIN_PIN) {
  const origin = current?.configured ? current.origin : null;
  if (
    origin &&
    origin.latitude === pin.latitude &&
    origin.longitude === pin.longitude
  ) {
    return null;
  }
  const base = origin ?? fallback;
  return {
    addressLine1: base.addressLine1,
    addressLine2: base.addressLine2 ?? null,
    neighborhood: base.neighborhood,
    municipality: base.municipality,
    state: base.state,
    postalCode: base.postalCode,
    contactPhone: base.contactPhone,
    latitude: pin.latitude,
    longitude: pin.longitude,
  };
}

/** Delta that brings `current` to the stock target (0 = nothing to do). */
function stockDelta(current, target) {
  if (!target) return 0;
  if (target.mode === 'min') {
    const threshold = target.refillBelow ?? target.quantity;
    return current < threshold ? target.quantity - current : 0;
  }
  return target.quantity - current;
}

/** Product body for POST /products (pure). */
function productBody(spec, categoryId) {
  const body = {
    name: spec.name,
    sku: spec.sku,
    categoryId,
    priceCents: spec.priceCents,
    ivaRate: 'IVA_16',
    sellInPos: true,
    includeInOnlineCatalog: true,
    useStock: true,
    images: [{ url: spec.image, isMain: true }],
  };
  if (spec.unit) body.unit = spec.unit;
  if (spec.variants) {
    body.hasVariants = true;
    body.variants = spec.variants.map((variant) => ({
      name: variant.name,
      quantity: variant.quantity,
      minQuantity: 0,
    }));
  } else {
    // Bulk products are created in whole kg and converted to grams after.
    body.quantity = spec.stock?.quantity ?? 0;
    body.minQuantity = 0;
  }
  return body;
}

/** Whether an earlier sale of a scenario is still in the state it shows. */
function saleStillFits(spec, sale, now = new Date()) {
  if (!sale || sale.status !== 'CONFIRMED') return false;
  const wantedMode = spec.mode === 'delivery' ? 'DELIVERY' : 'PICKUP';
  if (sale.fulfillmentMode !== wantedMode) return false;
  if (sale.deliveryStatus && sale.deliveryStatus !== 'PENDING') return false;
  if (spec.staffPays) return sale.paymentStatus === 'PAID';
  if (sale.paidCents > 0) return false;
  if (spec.payInStore) {
    return (
      sale.paymentIntent === 'IN_STORE' &&
      sale.holdExpiresAt instanceof Date &&
      sale.holdExpiresAt.getTime() > now.getTime() + HOUR
    );
  }
  if (sale.paymentIntent) return false;
  if (spec.receipt) return (sale.pendingReceipts ?? 0) > 0;
  return true;
}

/**
 * Next run key for a scenario: `chatbot-sim:<kind>:<slug>:<n>`. `keys` are
 * the keys already used (any order); a new run takes the highest n + 1.
 */
function nextRunKey(kind, slug, keys) {
  const prefix = simKey(kind, slug, '');
  let highest = 0;
  for (const key of keys) {
    if (!key.startsWith(prefix)) continue;
    const n = Number(key.slice(prefix.length));
    if (Number.isInteger(n) && n > highest) highest = n;
  }
  return `${prefix}${highest + 1}`;
}

/** Whether a backorder still shows its scenario (a live hold for RESERVED). */
function backorderStillFits(spec, row, now = new Date()) {
  if (!row || row.status !== spec.status) return false;
  if (spec.status !== 'RESERVED') return true;
  return (
    row.reservedUntil instanceof Date &&
    row.reservedUntil.getTime() > now.getTime() + HOUR
  );
}

/** Total the bot must send: sum of the evaluated line totals (+ shipping). */
function cartTotal(evaluation, shippingCents = 0) {
  return (
    evaluation.items.reduce((sum, item) => sum + item.finalPriceCents, 0) +
    shippingCents
  );
}

/** A tiny valid PNG (1×1) — the receipt upload checks the magic bytes only. */
function receiptPng() {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
}

// ── Local MinIO (compose profile `chatbot-sim`) ────────────────────────────

const MINIO = {
  port: 9010,
  accessKey: 'houndfe-sim',
  secretKey: 'houndfe-sim-secret',
  region: 'us-east-1',
  publicBucket: 'houndfe-sim',
  receiptsBucket: 'houndfe-sim-receipts',
  privateBucket: 'houndfe-sim-private',
  caFile: '.tmp/chatbot-sim/minio-certs/public.crt',
};

/** Env for an app that stores receipts / private media in the local MinIO. */
function minioEnv(caPath, port = MINIO.port) {
  const endpoint = `https://localhost:${port}`;
  return {
    SPACES_ENDPOINT: endpoint,
    SPACES_REGION: MINIO.region,
    SPACES_BUCKET: MINIO.publicBucket,
    SPACES_ACCESS_KEY_ID: MINIO.accessKey,
    SPACES_SECRET_ACCESS_KEY: MINIO.secretKey,
    SPACES_PUBLIC_BASE_URL: `https://${MINIO.publicBucket}.localhost:${port}`,
    RECEIPTS_SPACES_BUCKET: MINIO.receiptsBucket,
    PRIVATE_MEDIA_ENDPOINT: endpoint,
    PRIVATE_MEDIA_REGION: MINIO.region,
    PRIVATE_MEDIA_BUCKET: MINIO.privateBucket,
    PRIVATE_MEDIA_ACCESS_KEY_ID: MINIO.accessKey,
    PRIVATE_MEDIA_SECRET_ACCESS_KEY: MINIO.secretKey,
    NODE_EXTRA_CA_CERTS: caPath,
  };
}

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1', '[::1]'];

/** True when an endpoint URL points at this machine (never upload elsewhere). */
function isLocalEndpoint(url) {
  try {
    const host = new URL(url).hostname;
    return LOCAL_HOSTS.includes(host) || host.endsWith('.localhost');
  } catch {
    return false;
  }
}

module.exports = {
  TENANT_SLUG,
  KEY_PREFIX,
  CREDENTIAL_NAME,
  DEFAULT_RAW_KEY,
  OUTPUT_FILE,
  SIM_BOT_SCOPES,
  BOT_CASHIER,
  ORIGIN_PIN,
  PAYMENT_DETAIL,
  CUSTOMER,
  PETS,
  PRODUCTS,
  PROMOTION,
  SALES,
  MINIO,
  simKey,
  stableUuid,
  hashToken,
  resolveRawKey,
  planCredential,
  last10,
  phoneCollisions,
  attentionDays,
  settingsUpdate,
  originUpdate,
  stockDelta,
  productBody,
  saleStillFits,
  nextRunKey,
  backorderStillFits,
  cartTotal,
  receiptPng,
  minioEnv,
  isLocalEndpoint,
};

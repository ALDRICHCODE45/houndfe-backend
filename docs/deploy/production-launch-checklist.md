# Checklist del backend de producción para el lanzamiento del chatbot

Lista corta de lo que tiene que quedar listo en el backend de **producción** antes de probar el bot por WhatsApp. Nada de esto se ejecutó contra producción; cada paso lo corre el dueño.

Antes de empezar: el código de producción sale de GitHub `main` (Dokploy construye desde ahí). Hacé `git push origin main` desde el backend local; hoy el `main` local tiene commits que no están en GitHub.

## 1. Migraciones

El contenedor corre `npx prisma migrate deploy` solo al arrancar (`docker-entrypoint.sh`). No hay un paso aparte. Lo que sí hay que hacer **antes** del deploy:

1. **Backup de la base de producción.** Es la única vuelta atrás completa.
2. **Revisá la migración de inventario `20261104020000_inventory_journal_storage`.** Escribe datos (sube cantidades y crea movimientos `OPENING`) y falla si hay stock negativo. Seguí [inventory-journal-o1-rollout.md](inventory-journal-o1-rollout.md):
   - corré las consultas de pre-flight y resolvé cada fila;
   - durante el deploy no puede haber ventas ni cambios de stock: apagá el chatbot y no uses el POS, y que no queden corriendo la versión vieja y la nueva a la vez;
   - después corré los post-checks y dá los permisos nuevos (sección «Permissions» del runbook).
3. **Teléfonos de clientes (`20261018000100_normalize_customer_phone_digits`).** Deja los teléfonos solo con dígitos y no une duplicados. Antes corré el reporte de duplicados que trae el comentario de la migración.
4. Las demás migraciones nuevas (editorial, proveedores, compras, zonas, envíos, comprobantes) son aditivas o agregan valores a enums en migraciones separadas. No necesitan nada a mano.
5. **Deuda abierta de ventas (`20261108090000_sales_open_debt_cents`).** Agrega a `sales` una columna generada; al aplicarse, Postgres reescribe toda la tabla y la bloquea (ni lecturas ni escrituras) hasta terminar. Con pocas ventas es instantáneo; mirá «Para tener siempre en mente».
6. **Mascotas de clientes (`20261123000000_customer_pets` y `20261123010000_customer_pet_bot_receipt_kind`).** Son aditivas y van en ese orden. La primera crea la tabla `customer_pets` y agrega tres columnas nulas y un índice a `sale_items`; el índice bloquea las escrituras de `sale_items` mientras se construye, así que desplegá con poco tráfico. La segunda amplía el CHECK `chatbot_bot_receipts_kind_chk` con `CUSTOMER_PET_CREATE` y no cambia datos: **no despliegues el bot con el alta de mascotas antes de que corra**, porque con el CHECK viejo el alta responde 500. No necesitan nada a mano. Los permisos de las rutas del POS (`read`/`update`/`delete` sobre `Customer`) ya existen: no hay permisos nuevos.
7. **«Cobrar todo» (`20261126000000_customer_collections`).** Es aditiva: crea la tabla `sale_collections` y agrega a `sale_payments` la columna nula `collectionId`, su índice y su FK. Prisma corre todo el archivo en **una sola transacción**: el `ADD COLUMN` toma un lock `ACCESS EXCLUSIVE` sobre `sale_payments` y lo mantiene hasta el commit, así que mientras se construye el índice y se valida la FK nadie puede leer ni escribir pagos de ventas (cobros, consultas de ventas, comprobantes). El comentario de la migración dice que el lock es breve: no lo es, dura todo el archivo. Con pocos pagos es instantáneo; desplegá con poco tráfico. No necesita nada a mano y no trae permisos nuevos.
8. **Datos de contacto del origen de envíos (`20261201100000_shipping_origin_contact_fields`).** Es aditiva: agrega a `shipping_origins` seis columnas nulas (`contactName`, `contactEmail`, `rfc`, `defaultSatProductCode`, `defaultSatUnitCode`, `defaultSkydropxPackageType`), sin reescribir la tabla. No necesita nada a mano. Trae permisos nuevos (`read`/`create`/`delete`/`manage:Shipment`, `update:ShippingCharge`): el backend crea las filas al arrancar, pero **asignarlos a los roles** (Gerente todos; Cajero `read` + `create:Shipment`) se hace aparte.
9. **Rastreo de guías (`20261202300000_pos_orders_shipment_tracking`).** Es aditiva: agrega a `shipments` la columna nula `lastTrackedAt` y tres índices (dos para resolver el webhook por id de envío / número de guía y uno parcial para la consulta periódica). La tabla `shipments` es nueva y chica: instantáneo. No necesita nada a mano ni trae permisos nuevos (el refresh usa `read:Shipment`).

Después del deploy: **resincronizá Inngest Cloud** con `https://api.houndfe.com/api/inngest`, así registra las funciones nuevas (correos de validación de zona y de comprobantes, purga de comprobantes).

## 2. Variables de entorno

Revisá que estén en Dokploy. Las marcadas con ★ son nuevas para este lanzamiento.

| Variable | Valor | Para qué |
| --- | --- | --- |
| `NODE_ENV` | `production` | Obligatoria. |
| `DATABASE_URL`, `JWT_SECRET`, `JWT_REFRESH_SECRET` | ya existentes | Obligatorias (JWT ≥ 32 caracteres). |
| `SPACES_ENDPOINT`, `SPACES_REGION`, `SPACES_BUCKET`, `SPACES_ACCESS_KEY_ID`, `SPACES_SECRET_ACCESS_KEY`, `SPACES_PUBLIC_BASE_URL` | ya existentes | DigitalOcean Spaces. Los comprobantes usan este bucket con permiso privado. |
| ★ `RECEIPTS_SPACES_BUCKET` | opcional | Solo si querés los comprobantes en un bucket privado aparte. Si no está, usan `SPACES_BUCKET` con ACL privada. |
| `INNGEST_SIGNING_KEY`, `INNGEST_EVENT_KEY` | de Inngest Cloud | Obligatorias en producción. `INNGEST_DEV` no debe estar o debe ser `false`. |
| `RESEND_API_KEY`, `MAIL_FROM`, `APP_WEB_URL` | ya existentes | Obligatorias en producción; los correos del staff las usan. |
| `CORS_ORIGINS` | dominio(s) del frontend | Si queda vacía, CORS queda abierto a cualquier origen. |
| ★ `SKYDROPX_CLIENT_ID`, `SKYDROPX_CLIENT_SECRET` | credenciales **de producción** de Skydropx | Sin las dos, no se cotiza por paquetería (CARRIER_ONLY da 503). No uses las del sandbox. |
| ★ `SKYDROPX_BASE_URL` | no la pongas | Por defecto es `https://api-pro.skydropx.com` (producción). El `sb-pro` del `.env` local es el sandbox. |
| ★ `SKYDROPX_QUOTE_DEADLINE_MS` | `30000` | Skydropx tarda unos 15 s en completar una cotización; el default (12 s) la corta. |
| ★ `SHIPPING_CARRIER_TIMEOUT_MS` | `35000` | Tiene que ser mayor que el anterior. |
| ★ `ENVIOS_PERROS_API_TOKEN` | token **de producción** de Envíos Perros (Integraciones › «Conexión vía API REST») | Sin él, Envíos Perros sale «no conectado» en `GET /shipping/providers` y `GET /shipping/locations` da 503. Cada ambiente (staging / producción) tiene su propio token. Todavía no cotiza para el bot. |
| ★ `ENVIOS_PERROS_BASE_URL` | no la pongas | Por defecto `https://app.enviosperros.com/api` (producción), **sin** `/v3`. Staging: `https://staging-app.enviosperros.com/api`. Tiene que ser `https`; si no, Envíos Perros queda «no conectado». |
| ★ `ENVIOS_PERROS_LABEL_TIMEOUT_MS` | opcional, no la pongas | Default `60000` (60 s). Tiempo máximo de las llamadas a Envíos Perros que **mueven dinero**: comprar guía, cancelarla y pedir recolección (las lecturas siguen en 10 s y las cotizaciones usan `ENVIOS_PERROS_QUOTE_TIMEOUT_MS`). Entero entre 5000 y 180000; un valor inválido usa 60000 y deja un aviso en el log. Subila solo si ves compras que terminan en «compra incierta» (`PURCHASE_UNKNOWN`) por timeout: Envíos Perros cotiza, cobra y genera la guía en una sola llamada (incidente 2026-12-02, con 10 s se cobró una guía que quedó incierta). |
| ★ `ENVIOS_PERROS_QUOTE_TIMEOUT_MS` | opcional, no la pongas | Default `25000` (25 s). Tiempo máximo de cada cotización a Envíos Perros (`POST /v3/rates`); las demás lecturas siguen en 10 s. Entero entre 5000 y 60000; un valor inválido usa 25000 y deja un aviso en el log (solo el nombre de la variable). Por qué: en staging verificado (2026-12-02) Envíos Perros tarda ~7–7.6 s en cotizar y a veces pasaba los 10 s, y el POS lo mostraba como no disponible (`PROVIDER_TIMEOUT`). En el bot manda igual `SHIPPING_CARRIER_TIMEOUT_MS`. |
| ★ `POS_SHIPPING_PROVIDER_TIMEOUT_MS` | `35000` | Default `30000` (30 s). Tiempo máximo que el POS espera a **cada** paquetería al cotizar un pedido (y al re-cotizar antes de comprar la guía); el bot no la usa. Entero entre 5000 y 90000; un valor inválido usa 30000 y deja un aviso en el log. Tiene que ser mayor que `ENVIOS_PERROS_QUOTE_TIMEOUT_MS` y que `SKYDROPX_QUOTE_DEADLINE_MS` (con `30000` de arriba, poné `35000`, igual que `SHIPPING_CARRIER_TIMEOUT_MS`, para que el POS no corte a Skydropx justo en su límite). Es también la espera máxima de una cotización del POS. |
| ★ `SKYDROPX_WEBHOOK_SECRET` | opcional (recomendado) | Secreto HMAC del webhook de rastreo de Skydropx `POST /webhooks/skydropx` (slice 5). Con él, `GET /shipping/providers` muestra `webhookConfigured: true` y los cambios de estado de las guías Skydropx llegan al momento; sin él la ruta responde 404 y el rastreo queda solo por consulta periódica (cada ~2 h) y el botón «actualizar rastreo». Hay que crear el webhook en el panel: sección 6. |
| ★ `SKYDROPX_WEBHOOK_HEADER` | no la pongas | Nombre del encabezado con la firma; por defecto `Authorization`. Solo si en el panel de Skydropx le cambiaste el nombre (3–25 caracteres, sin espacios). |
| ★ `SHIPPING_ALLOW_PRODUCTION_READS`, `SHIPPING_ALLOW_PRODUCTION_PURCHASES` | no las pongas | Producción no necesita ninguna: con `NODE_ENV=production` los proveedores de producción se usan normalmente. Solo sirven en dev/staging para autorizar a propósito lecturas (`…_READS=true`: saldo, colonias, cotizaciones, rastreo) o compras de guías (`…_PURCHASES=true`; desde el slice 4: compra de guía, y con el slice 6 recolección y seguro) contra las cuentas de producción; sin ellas, un backend que no es de producción con URLs de producción no llama al proveedor (lecturas: `PRODUCTION_BLOCKED_IN_NON_PRODUCTION`; compras: `403 PRODUCTION_PURCHASE_BLOCKED` sin crear nada). **Nunca pongas `SHIPPING_ALLOW_PRODUCTION_PURCHASES=true` en dev/staging sin autorización explícita del owner: cada guía cuesta dinero real.** |
| `PROMOTIONS_BUSINESS_TIMEZONE` | opcional | Default `America/Mexico_City`. |
| `SHIPPING_CREDIT_PER_UNIT_CENTS`, `SHIPPING_CREDIT_UNIT_PRICE_THRESHOLD_CENTS`, `SHIPPING_CREDIT_APPLIES_TO_SURCHARGE` | opcionales | Defaults 12000 / 50000 / `true`. El último está «por confirmar» con tu cliente. |

`BOT_SHIPPING_CHARGE_MAX_CENTS` no hace falta: el chatbot ya manda el envío por `quoteId` o pickup, no por el formato viejo.

## 3. Credencial del bot (ServiceCredential con 15 scopes: los 12 de siempre y `pets:*`)

No hay endpoint ni pantalla para crearla, y el script de rotación del showcase se niega a correr contra producción. Se crea en dos pasos y el token **nunca** pasa por producción ni se imprime: en producción solo se guarda su hash.

**Paso A, en tu máquina** (desde la raíz del backend). Genera el token, lo guarda en un archivo que solo vos podés leer e imprime solo el hash:

```sh
node -e '
const c=require("crypto"),fs=require("fs");
const t="svc_"+c.randomBytes(32).toString("base64url");
fs.mkdirSync(".tmp",{recursive:true});
fs.writeFileSync(".tmp/prod-bot-token","SERVICE_KEY="+t+"\n",{mode:0o600});
console.log(c.createHash("sha256").update(t).digest("hex"));'
```

**Paso B, en la base de producción** (psql desde Dokploy). Pegá el hash del paso A y el slug de la sucursal del bot:

```sql
INSERT INTO "service_credentials" ("id","tenantId","name","hashedKey","scopes","isActive","rateLimit","createdAt")
SELECT gen_random_uuid()::text, t."id", 'chatbot-whatsapp', '<HASH_DEL_PASO_A>',
  ARRAY['catalog:read','customers:read','customers:write','human-decisions:ack','human-decisions:create','human-decisions:read','payment-details:read','pets:delete','pets:read','pets:write','pricing:evaluate','sales:create','sales:read','sales:write','shipping:quote'],
  true, 60, now()
FROM "Tenant" t WHERE t."slug" = '<SLUG_DE_LA_SUCURSAL>';
```

Tiene que decir `INSERT 0 1`. Después copiá la línea de `.tmp/prod-bot-token` al entorno del chatbot en producción (`SERVICE_KEY`) y borrá el archivo (`rm .tmp/prod-bot-token`).

Notas:
- `pets:read`, `pets:write` y `pets:delete` son los scopes de las mascotas de los clientes (`docs/chatbot-handoff/customer-pets-bot-contract.md`). Sin `pets:read` el bot no ve `customer.pets` en `GET customers/by-phone` (que además pide `customers:read`). Una credencial que ya existe se rota o se actualiza con esos tres scopes antes de desplegar el bot nuevo.
- El bot queda atado a esa sucursal. Si manda `x-branch-id`, tiene que ser el id de esa misma sucursal; si no, da 403.
- El checkout pide un `cashierUserId`: tiene que ser un usuario **miembro de esa sucursal** en producción (si no, 404 `CASHIER_NOT_FOUND`). Pasale ese id al chatbot.
- Para revocarla: `UPDATE "service_credentials" SET "isActive"=false, "revokedAt"=now() WHERE "name"='chatbot-whatsapp';`

## 4. Datos para cotizar y cobrar

Primero dale al rol que va a cargar esto los permisos que faltan. **Los permisos de roles solo vienen en el seed, no en las migraciones**, así que en producción el Manager no los tiene. Desde Roles, o con un usuario Super Admin (`manage:all`), que ya puede hacer todo:

- `manage:DeliveryZone` y `validate:DeliveryZone` (zonas y validaciones)
- `read:ShippingSettings` y `update:ShippingSettings` (cajas, origen, horario)
- `update:Product` (empaque)
- `update:NotificationConfig` (correos)
- `update:ReceiptEvidence` (revisar comprobantes; también filtra quién recibe ese correo)
- `create:PaymentDetail` (datos de transferencia)

Después cargá, en este orden (todo con JWT de un usuario de esa sucursal):

| Qué | Endpoint | Cuerpo mínimo | ¿Hace falta? |
| --- | --- | --- | --- |
| Zonas | `PUT /delivery-zones/:zipCode` | `{"type":"FREE","etaDays":1,"state":"…","municipality":"…","neighborhood":"…"}`; SURCHARGE agrega `"surchargeCents"`; CARRIER_ONLY y DENIED van sin recargo ni ETA | Al menos una. Un CP sin zona da `PENDING` y abre una validación. |
| Origen de envío (también es la dirección de pickup) | `PUT /tenants/:tenantId/shipping-origin` | `{"addressLine1","neighborhood","municipality","state","postalCode","contactPhone"}` | Obligatorio para CARRIER_ONLY (si no, 422 `SHIPPING_ORIGIN_NOT_CONFIGURED`). Para pickup es recomendado: sin él, el bot muestra la dirección de la sucursal o ninguna. |
| Horario de la sucursal | `PUT /tenants/:tenantId/opening-hours` | `{"days":[…los 7 días con sus rangos…]}` | Recomendado: el bot lo muestra en pickup. |
| Cajas | `POST /tenants/:tenantId/shipping-boxes` | `{"name","innerLengthCm","innerWidthCm","innerHeightCm","weightG","maxContentWeightG"}` | Obligatorio para CARRIER_ONLY (si no, 422 `NO_SHIPPING_BOX_FITS`). Tiene que haber una caja donde entre el producto más grande que vendas por paquetería. |
| Empaque por producto | `PUT /products/:id/packaging` (o `/variants/:id/packaging`) | `{"weightG","lengthCm","widthCm","heightCm"}` | Obligatorio para CARRIER_ONLY, por cada producto que se envíe así (si no, 422 `PACKAGING_DATA_MISSING`). |
| Datos de transferencia | `POST /admin/payment-details` | banco, titular, CLABE… | Obligatorio para cobrar por transferencia (si no, el bot recibe 404). |

Para que un producto aparezca en el bot: `includeInOnlineCatalog = true`, que tenga precio en la lista de precios por defecto y, si tiene variantes, al menos una variante publicada (`catalogPublishMode` distinto de OFF).

Las zonas FREE y SURCHARGE funcionan solo con la zona. Pickup no necesita nada obligatorio.

## 5. Correo de validación de zona (y el de comprobantes)

Vienen apagados. Se activan con:

```http
PUT /notification-config
{
  "enabled": true,
  "recipientUserIds": ["<id del usuario que recibe>"],
  "enabledActions": ["DELIVERY_ZONE_VALIDATION_REQUESTED", "RECEIPT_REVIEW_REQUESTED"]
}
```

- **Reemplaza todo:** si ya tenías otras acciones activadas, incluilas en `enabledActions` o se apagan. Mirá antes con `GET /notification-config`.
- Los destinatarios tienen que ser usuarios de esa sucursal. Además, solo reciben el correo de zonas los que tienen `validate:DeliveryZone`, `manage:DeliveryZone` o `manage:all`; el de comprobantes, los que tienen `update:ReceiptEvidence` (o manage).
- Para que el correo salga hacen falta `RESEND_API_KEY`, `MAIL_FROM`, `APP_WEB_URL`, las claves de Inngest y Inngest Cloud resincronizado (sección 1).

## 6. Webhook de rastreo de Skydropx (opcional, recomendado)

Sin esto el rastreo funciona igual por consulta periódica (cada ~2 h por guía) y con el botón «actualizar rastreo»; el webhook solo lo hace inmediato. Envíos Perros no tiene webhooks.

1. Generá un secreto largo (`openssl rand -hex 32`), ponelo en `SKYDROPX_WEBHOOK_SECRET` y reiniciá. `GET /shipping/providers` debe mostrar `webhookConfigured: true` en Skydropx.
2. En el panel de Skydropx de la **misma cuenta de producción** que `SKYDROPX_CLIENT_ID`: **Conexiones → Webhooks → crear** (si la cuenta no tiene webhooks, pedilos a hola@skydropx.com).
3. URL: `https://api.houndfe.com/webhooks/skydropx` (HTTPS, sin JWT).
4. Autenticación: **HMAC** (no «Bearer token») con el secreto del paso 1; encabezado `Authorization` (o el mismo nombre en `SKYDROPX_WEBHOOK_HEADER`).
5. Eventos: los de **Envíos** (rastreo): `created`, `picked_up`, `in_transit`, `last_mile`, `delivery_attempt`, `delivered`, `delivered_to_branch`, `exception`, `in_return`, `canceled`, `error`. No hace falta suscribir órdenes, cotizaciones, tarifas, cargos extra ni recolecciones (se responden 200 y se ignoran).
6. Comprobación: en el próximo movimiento de una guía, `GET /shipments/:id` muestra un evento con `source: "WEBHOOK"`. Si el log de entregas de Skydropx muestra `401`, el secreto o el nombre del encabezado no coinciden.

**Por confirmar en la primera entrega real:** el formato exacto de la firma (`HMAC <hex>`, documentado; también se acepta el hex solo) y que los eventos no traen fecha (se usa la hora de recepción).

## Para tener siempre en mente

No son pasos de este lanzamiento: valen para cada deploy y cada migración futura.

- **Columnas generadas y tablas grandes.** El contenedor aplica las migraciones al arrancar y la app no responde hasta que terminan. Una migración que agrega una columna generada (`GENERATED ALWAYS … STORED`, como `sales.openDebtCents`) o que reescribe una tabla la bloquea por completo mientras dura. Hoy `sales` es chica y no se nota; cuando tenga muchas filas, hacé ese deploy en una ventana de mantenimiento (chatbot apagado, sin usar el POS) y con backup.
- **Prisma no maneja columnas generadas.** `sales.openDebtCents` está en `schema.prisma` como `@default(dbgenerated(…))` y nunca se escribe desde el código (Postgres rechaza cualquier escritura). Si un `prisma migrate dev` genera un `ALTER COLUMN "openDebtCents" SET DEFAULT …` o algo parecido sobre esa columna, borrá esa línea de la migración antes de commitearla. Y nunca copies una venta completa (`...sale`) dentro de un `create`/`update`.

## Prueba rápida después del deploy

Con el token del bot:

1. `GET /chatbot-api/catalog/search?q=<algo>` → 200 (sin token, 401).
2. `POST /chatbot-api/shipping/quotes` con un CP de una zona FREE → trae `quoteId`.
3. El mismo pedido con un CP CARRIER_ONLY → tarda unos 15 s y trae tarifas. Si da 503, revisá las variables de Skydropx.
4. Un CP sin zona → `PENDING`, y le llega el correo de validación al destinatario.

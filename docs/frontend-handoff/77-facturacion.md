# 77 — Facturación electrónica (CFDI 4.0)

Estado: **diseño (contrato propuesto)**, sin implementar. Origen: respuestas del cliente del 2026-12-12 (`odd/tasks/client-questions-pending.md`) e investigación `odd/tasks/cfdi-research.md`.

## 0. Decisiones tomadas y abiertas

Tomadas:
- Proveedor: **Facturapi** (API: arma, sella y timbra; PDF con marca). **La cuenta es del cliente** (a su nombre, la paga él); el sistema guarda su llave.
- **Dos emisores**: CEDIS (régimen 601) e IKAAN (626, RESICO). Cada sucursal tiene un emisor **por defecto** y al facturar se puede elegir el otro (con permiso).
- Venta pagada completa al facturar → **PUE** (contado, sin complemento). Venta con saldo → **PPD** y **complemento de pago** automático al cobrar.
- Ventas de marketplace (Mercado Libre, Amazon…): se registran como venta; la factura la emite el marketplace y se **sube** al sistema.
- Se puede **adjuntar a una venta una factura emitida en otro lado** (XML + PDF).
- Sin Carta Porte. Sin portal de autofactura para arrancar. Los complementos de facturas a crédito viejas **siguen en Pulpos**. Servicios (grooming, placas) se facturan más adelante como cualquier producto de tipo servicio.

Abiertas (contador):
1. Ventas en las que el cliente no pide factura: **una factura por venta a público en general** o **global periódica**. El sistema soporta las dos (§6); se elige por emisor. Dato: en Pulpos, CEDIS tiene ~$19.9 M de 2026 sin factura global y sin factura individual, así que hoy no se está facturando todo.
2. ¿Se puede facturar una venta de una sucursal con el RFC de la otra empresa? El sistema lo permite con permiso (§3); el contador dice si y cuándo.
3. Retención de ISR de IKAAN (RESICO) al venderle a empresas (tarea de Cassiel). Se configura por emisor (§2).
4. Forma de pago SAT del saldo a favor (¿30 «aplicación de anticipos» o 99?). Configurable (§2.3).

## 1. Requisito previo: impuestos guardados en la venta

Hoy la venta **no guarda impuestos**: solo totales con IVA incluido. Las cotizaciones sí (base gravable por línea y tasa). Antes de facturar, cada línea de venta guarda, al confirmar:
- base gravable, tasa de IVA (16 / 8 / 0 / exento) e IEPS, objeto de impuesto (01/02), clave SAT del producto y **clave de unidad SAT**;
- el descuento de pedido repartido entre líneas (como en cotizaciones);
- el envío como concepto propio (clave SAT configurable).

Solo se pueden facturar ventas confirmadas **después** de este cambio (las anteriores no tienen el desglose). Los productos suman `satUnitKey` (clave de unidad SAT; por defecto derivada de la unidad: pieza → H87, kilo → KGM, litro → LTR…).

## 2. Emisores y ajustes

### 2.1 Emisores (de todo el negocio)
`GET/POST/PATCH /invoicing/issuers`:
```json
{ "id": "…", "rfc": "XAXX…", "legalName": "…", "taxRegime": "601", "expeditionZipCode": "…",
  "series": { "invoice": "F", "payment": "P", "creditNote": "NC" },
  "retentions": { "isrToCompanies": null },
  "provider": { "status": "CONNECTED" | "NOT_CONNECTED" | "ERROR", "mode": "TEST" | "LIVE" },
  "publicSalesMode": "NONE" | "PER_SALE" | "GLOBAL", "globalPeriodicity": "DAILY" | "WEEKLY" | "BIWEEKLY" | "MONTHLY" | "BIMONTHLY" }
```
- La llave de Facturapi se manda una vez (`PUT /invoicing/issuers/:id/provider-key`) y nunca se devuelve. Los CSD se suben en Facturapi (guía para el cliente).
- `retentions.isrToCompanies`: porcentaje o `null` (pendiente del contador, §0.3).

### 2.2 Por sucursal
`GET/PUT /invoicing/settings` (sucursal actual): `{ "defaultIssuerId", "shippingSatKey", "defaultUsoCfdi": "G03", "emailOnStamp": true }`.

### 2.3 Forma de pago SAT por método
En el catálogo de métodos de pago, cada método tiene `satPaymentForm` (01 efectivo, 03 transferencia, 04 crédito, 28 débito, 99 por definir…). Por defecto se deriva de su categoría; se puede cambiar. Saldo a favor: configurable (§0.4).

## 3. Facturar una venta

`POST /sales/:id/invoice`
```json
{ "issuerId": "…", "customer": { "rfc": "…", "legalName": "…", "taxRegime": "612", "zipCode": "…", "usoCfdi": "G03" },
  "email": "cliente@…" }
```
- `issuerId` opcional: por defecto el de la sucursal. Usar otro emisor pide `create:InvoiceOtherIssuer`.
- Receptor: por defecto los datos fiscales del cliente de la venta; lo que se mande en `customer` los completa o reemplaza **solo para esta factura** (opción «guardar en el cliente»).
- Venta sin cliente o sin RFC → «público en general» (RFC genérico), si el emisor lo permite.
- `PUE` si la venta está pagada completa al facturar; si no, `PPD`.
- Respuesta `202` con la factura en `QUEUED`; el timbrado corre en segundo plano (reintentos e idempotencia). Estados: `QUEUED` → `STAMPED` | `FAILED` (con el motivo del SAT/Facturapi, para corregir y reintentar).
- Una venta tiene a lo más **una factura de ingreso vigente**. Errores: 409 `SALE_ALREADY_INVOICED`, 422 `SALE_NOT_INVOICEABLE` (borrador, cancelada, sin desglose de impuestos, marketplace).

Lecturas:
- `GET /sales/:id/invoices` y `GET /invoices?status=&issuerId=&from=&to=&cursor=` (lista con folio, UUID, receptor, total, estado).
- `GET /invoices/:id/pdf`, `GET /invoices/:id/xml`, `POST /invoices/:id/send` (`{ "email" }`).
- En la venta: `invoice: { id, status, uuid, series, folio, issuer: { rfc, legalName }, source: "SYSTEM" | "EXTERNAL" } | null`.

## 4. Complementos de pago (PPD)

Automáticos: cuando un abono o «Cobrar todo» paga una venta con factura PPD timbrada, se emite un **complemento de pago** por cobro (un «Cobrar todo» que paga varias facturas del mismo emisor y cliente lleva un solo complemento con todas). Se ven en `GET /invoices?type=PAYMENT` y en la venta (`paymentComplements[]`). Si falla, queda `FAILED` y se reintenta; nunca bloquea el cobro.

## 5. Cancelar

`POST /invoices/:id/cancel` `{ "motive": "01" | "02" | "03" | "04", "replacementInvoiceId"? }` (motivo 01 exige la factura que la sustituye). Estados `CANCEL_PENDING` (si el receptor debe aceptar) → `CANCELED` | `CANCEL_REJECTED`. Permiso propio `cancel:Invoice`.
- Cancelar la **venta** no cancela la factura sola: la pantalla avisa y ofrece cancelarla (o, más adelante, una nota de crédito).

## 6. Ventas sin factura: global o una por venta

Según `publicSalesMode` del emisor:
- `GLOBAL`: `GET /invoicing/unbilled?issuerId=&from=&to=` muestra ventas confirmadas sin factura; `POST /invoicing/global` `{ issuerId, period }` (y una tarea programada según `globalPeriodicity`) emite **una factura global** con esas ventas. Las ventas incluidas quedan marcadas.
- `PER_SALE`: al confirmar una venta sin factura pedida, se factura sola a público en general.
- `NONE`: no se hace nada automático.
Las ventas de marketplace y las que tienen factura externa nunca entran.

## 7. Factura externa y marketplace

- `POST /sales/:id/external-invoice` (multipart: `xml`, `pdf` opcional): el sistema lee el XML y valida que sea CFDI 4.0 timbrado, que el **total** coincida con la venta (tolerancia de redondeo configurable) y que el **UUID** no esté usado. La venta queda facturada (`source: "EXTERNAL"`), sin timbrar nada. Se puede quitar (`DELETE`) si se subió mal.
- Canal de marketplace: la venta lleva `marketplace: "MERCADO_LIBRE" | "AMAZON" | "OTHER" | null` (se elige al registrarla). Con marketplace, no se puede facturar desde el sistema (solo subir la externa) y no entra en globales.

## 8. Permisos (claves nuevas)

| Clave | Para |
|---|---|
| `read:Invoice` | ver facturas, descargar PDF/XML |
| `create:Invoice` | facturar una venta, subir factura externa, reenviar |
| `create:InvoiceOtherIssuer` | facturar con un emisor distinto al de la sucursal |
| `cancel:Invoice` | cancelar facturas |
| `create:GlobalInvoice` | emitir globales y ver ventas sin facturar |
| `update:InvoicingSettings` | ajustes de la sucursal y forma de pago SAT por método |
| `manage:FiscalIssuer` | emisores y llave del proveedor (en todas las sucursales activas, como el ajuste de dinero compartido) |

## 9. Fases

1. **Impuestos en la venta** (§1) + clave de unidad SAT en productos. Sin esto no se puede facturar.
2. Emisores, ajustes, conexión con Facturapi (modo prueba), facturar una venta (PUE/PPD), PDF/XML guardados, envío por correo.
3. Complementos de pago automáticos.
4. Cancelación.
5. Factura externa + marketplace.
6. Global / una por venta (después de la respuesta del contador).
7. Más adelante: notas de crédito por devoluciones, retenciones RESICO, portal de autofactura.

Estimado: fases 1-5 ≈ 3 semanas de desarrollo; la 6, unos días más. El reloj real depende de que el cliente abra su cuenta de Facturapi y suba sus CSD.

# 71 — Traspasos entre sucursales

**Estado:** backend T1 y T2 implementados en la rama `feat/branch-transfers` (sin merge). T1: borradores, envío, cancelación y recuperación, lista y detalle, directorio de sucursales, configuración, permisos y kardex. T2: propuesta de recepción, recepción en el destino (vínculo / código de barras / SKU / copia / elección), lotes, costo, sobrantes y faltantes, resolución de faltantes y avisos (§10). Falta la verificación independiente (T3). Migraciones: `20261224000000_branch_transfer_enums`, `20261224000100_branch_transfer_storage` y `20261224000200_branch_transfer_receive`. **Huecos de lectura** (rama `feat/transfers-read-gaps`, solo campos nuevos): `linkedFromFolio` en la propuesta (§10.1), `destinationProductName` / `destinationVariantName` y `availableAtSource` en las líneas (§4.2), `staleDays` en la lista y el detalle (§3.4, §4.1) y `counts` en la lista (§3.4); migración `20261231000000_branch_transfer_read_gaps`.
**Por qué:** en Pulpos hay 234 traspasos, siempre de CEDIS a IKAAN PETS, con el flujo borrador → enviado → recibido, con faltantes y sobrantes. Algunos se quedan atorados en «Enviado».
**Criterio del dueño:** configurable y reversible. Las decisiones marcadas *(agente)* en la §12 las tomó el agente y el dueño las confirma.

## 1. Conceptos

- **Traspaso:** mercancía que sale de una sucursal (**origen**) y entra en otra (**destino**) de la misma instalación. Cada sucursal es un tenant.
- **La sucursal de la sesión es la que actúa.** El origen crea, envía, cancela y resuelve faltantes. El destino recibe.
- **Cada paso escribe solo en su sucursal:** enviar descuenta stock solo en el origen; recibir suma stock solo en el destino (y, si hace falta, crea ahí la copia del producto). No hay una operación que mueva stock en las dos sucursales a la vez. La única escritura hacia la otra sucursal es el aviso (§10.4).
- **Un mismo traspaso lo ven las dos sucursales,** cada una con su `direction`:
  - `OUTGOING`: la sesión es el origen.
  - `INCOMING`: la sesión es el destino.
  - El destino **no ve borradores**: un traspaso aparece en el destino solo cuando ya se envió. Un borrador cancelado antes de enviarse nunca lo ve.
  - Cualquier otra sucursal recibe `404 NOT_FOUND`, aunque conozca el id.
- **Productos:** las líneas usan los ids de producto, variante y lote **del origen** (`sourceProductId`, `sourceVariantId`). En el destino el producto puede tener otro id, o no existir todavía; eso se resuelve al recibir (§10).
- **Cantidades:** enteras, como en la recepción de compras (doc 69). En el cuerpo van como número JSON (`3`) o como string entero (`"3"`).

## 2. Estados

`DRAFT → SENT → RECEIVED | RECEIVED_WITH_DIFFERENCES`, más `CANCELLED`.

| Estado | Significado | Stock | ¿Quién lo ve? |
|---|---|---|---|
| `DRAFT` | Borrador editable | No se mueve | Solo el origen |
| `SENT` | Enviado, en tránsito | Ya salió del origen (`TRANSFER_OUT`) | Origen y destino |
| `RECEIVED` | Recibido completo, o con todos sus faltantes resueltos | Entró al destino (`TRANSFER_IN`) | Los dos |
| `RECEIVED_WITH_DIFFERENCES` | Recibido con faltante pendiente de resolver | Entró lo recibido | Los dos |
| `CANCELLED` | Cancelado | Si estaba `SENT`, el stock regresó al origen (`TRANSFER_OUT_REVERSAL`) | El origen; el destino solo si se había enviado |

- Desde `DRAFT`: editar, eliminar, enviar o cancelar.
- Desde `SENT`: el origen puede **recuperarlo** (cancelar): el stock vuelve exactamente a los mismos lotes y cubetas de donde salió. El destino lo recibe (§10).
- Desde `RECEIVED_WITH_DIFFERENCES`: el origen resuelve cada faltante (§10.3); al resolver el último pasa a `RECEIVED`.
- Desde `RECEIVED` o `RECEIVED_WITH_DIFFERENCES` ya no se puede cancelar (`409 TRANSFER_ALREADY_RECEIVED`).
- Cada comando sube la `version` del traspaso. Los comandos sobre un traspaso existente llevan `expectedVersion`.

## 3. Endpoints

Todos los comandos llevan el header `Idempotency-Key`. Reenviar el mismo key con el mismo cuerpo devuelve la misma respuesta (sin repetir el efecto: un envío reintentado no descuenta dos veces). El mismo key con otro cuerpo devuelve `409 IDEMPOTENCY_KEY_REUSED`.

| Método | Ruta | Permiso | Qué hace |
|---|---|---|---|
| GET | `/inventory/transfers?role&status&stale&page&limit` | `read:BranchTransfer` | Lista paginada: `{ items, total, page, limit, staleDays, counts }` |
| GET | `/inventory/transfers/:id` | `read:BranchTransfer` | Detalle |
| POST | `/inventory/transfers` | `create:BranchTransfer` | Crea un borrador (origen = sucursal de la sesión) |
| PUT | `/inventory/transfers/:id/draft` | `create:BranchTransfer` | Reemplaza el borrador completo |
| DELETE | `/inventory/transfers/:id` | `create:BranchTransfer` | Elimina un borrador (`204`) |
| POST | `/inventory/transfers/:id/send` | `send:BranchTransfer` | Envía: descuenta el stock del origen |
| POST | `/inventory/transfers/:id/cancel` | `cancel:BranchTransfer` | Cancela un borrador o recupera un enviado |
| GET | `/inventory/branches` | `read:BranchTransfer` | Directorio de sucursales destino (§5) |
| GET / PUT | `/inventory/transfer-settings` | `read` / `update:BranchTransferSettings` | Configuración de la sucursal (§6) |
| GET | `/inventory/transfers/:id/receive-preview` | `receive:BranchTransfer` | Propuesta de recepción (§10.1) |
| POST | `/inventory/transfers/:id/receive` | `receive:BranchTransfer` | Recibe en el destino (§10.2) |
| POST | `/inventory/transfers/:id/resolve-shortage` | `resolve:BranchTransfer` | El origen resuelve un faltante (§10.3) |

Todas las respuestas llevan `Cache-Control: no-store`.

### 3.1 Borrador

```json
POST /inventory/transfers
{
  "destTenantId": "uuid",
  "notes": "Para el fin de semana",
  "lines": [
    { "productId": "uuid", "variantId": null, "quantity": 6 },
    { "productId": "uuid", "variantId": "uuid", "quantity": 2 },
    { "productId": "uuid", "quantity": 4, "lots": [{ "lotId": "uuid", "quantity": 4 }] }
  ]
}
```

- **Obligatorios:** `destTenantId` y `lines` (1 a 200). `notes` es opcional (hasta 2000 caracteres; vacío = `null`).
- **Destino:** otra sucursal **activa** de la instalación, nunca la de la sesión. Si no, `400 TRANSFER_DESTINATION_INVALID`. Usar el directorio (§5) para elegirla.
- **Líneas:**
  - El producto tiene que existir en el origen (`404 NOT_FOUND`), ser de tipo producto y controlar stock (`400 TRANSFER_PRODUCT_NOT_STOCKED` para servicios o productos sin stock).
  - Un producto con variantes exige `variantId` (`400 TRANSFER_VARIANT_REQUIRED`). Una variante que no es del producto responde `404 NOT_FOUND`.
  - El mismo producto con la misma variante no puede repetirse (`400 TRANSFER_LINE_DUPLICATE`). El mismo producto con variantes distintas sí.
  - `quantity`: entero > 0 (`400 TRANSFER_QUANTITY_INVALID`; con decimales, `400 TRANSFER_DECIMAL_QUANTITY_UNSUPPORTED`).
- **Lotes (opcional):**
  - Sin `lots`, al enviar se toma por **FEFO**: primero los lotes que caducan antes, nunca los caducados, y al final el stock sin lote.
  - Con `lots`, se envían esos lotes. La suma de sus `quantity` tiene que ser igual a `quantity` (`400 LOTS_QUANTITY_MISMATCH`). Un `lotId` no puede repetirse (`400 MALFORMED`).
  - Solo para productos con lotes y sin variantes (`400 LOTS_NOT_ENABLED`). Un lote que no es del producto responde `404 NOT_FOUND`.
- **Folio:** se asigna al crear el borrador, con el prefijo y el número de la configuración del origen (`T1`, `T2`…). Eliminar un borrador deja el hueco en la numeración.
- **Respuesta:** `201` con el traspaso completo (§4).
- **Editar:** `PUT /inventory/transfers/:id/draft` con el mismo cuerpo más `expectedVersion`. Reemplaza todo: destino, notas y líneas. Solo en `DRAFT` (`409 TRANSFER_STATE_CONFLICT`) y solo el origen.
- **Eliminar:** `DELETE /inventory/transfers/:id` con `{ "expectedVersion": 1 }`. Solo en `DRAFT`. Responde `204` sin cuerpo.
- Crear, editar o eliminar un borrador **no mueve stock**.

### 3.2 Enviar

```json
POST /inventory/transfers/:id/send
{ "expectedVersion": 1 }
```

- Solo el origen (`403 TRANSFER_NOT_SOURCE` si lo intenta el destino) y solo desde `DRAFT` (`409 TRANSFER_STATE_CONFLICT`).
- El destino tiene que seguir activo (`400 TRANSFER_DESTINATION_INVALID`).
- **Solo sale stock disponible:**
  - Lo apartado para ventas diferidas y para pedidos por reposición **no** se puede enviar (doc 70: el disponible ya lo descuenta).
  - Los lotes caducados **nunca** salen. FEFO los salta. Un lote elegido a mano que ya caducó responde `409 TRANSFER_LOT_EXPIRED`.
- **Si no alcanza**, nada se escribe y la respuesta lista **todas** las líneas cortas:

```json
{
  "statusCode": 409,
  "error": "TRANSFER_INSUFFICIENT_STOCK",
  "details": {
    "shortages": [
      {
        "lineId": "uuid", "productId": "uuid", "variantId": null, "lotId": null,
        "required": 4, "available": 3,
        "quantityScale": 1, "displayUnit": null,
        "requiredDisplay": "4", "availableDisplay": "3"
      }
    ]
  }
}
```

  - `lotId` va con valor cuando la línea pidió ese lote a mano; si no, es `null` y `available` es lo disponible para FEFO (lotes vigentes + stock sin lote) o de la variante.
  - `required` y `available` van en unidad base (gramos / mililitros si la línea es a granel). `quantityScale` (la de la línea), `displayUnit`, `requiredDisplay` y `availableDisplay` siempre vienen: a granel `1000`, `"kg"` / `"l"` y 3 decimales (`"0.800"`); en productos normales `1`, `null` y el entero como texto.
  - Si la escala del producto de alguna línea cambió desde el borrador, responde antes `409 TRANSFER_SCALE_MISMATCH` con `details.mismatches` (§9).
  - Para corregir: editar el borrador (§3.1) y volver a enviar.
- **Efecto:**
  - El stock sale del origen: una fila `TRANSFER_OUT` por cubeta en el kardex (§8).
  - Las líneas quedan con `sentLots` y `untrackedQuantity` (§4.2).
  - El traspaso queda `SENT`, con `sentAt` y `sentBy`, y aparece en la lista del destino.
- **Respuesta:** `200` con el traspaso completo.

### 3.3 Cancelar o recuperar

```json
POST /inventory/transfers/:id/cancel
{ "expectedVersion": 2, "reason": "Se equivocó de sucursal" }
```

- Solo el origen (`403 TRANSFER_NOT_SOURCE`).
- **Desde `DRAFT`:** queda `CANCELLED`. `reason` es opcional. No mueve stock.
- **Desde `SENT` (recuperar):** `reason` es obligatorio (1 a 500 caracteres; si falta, `400 TRANSFER_CANCEL_REASON_REQUIRED`).
  - El stock regresa **exactamente** a donde estaba: los mismos lotes, la misma variante o el stock sin lote, con filas `TRANSFER_OUT_REVERSAL`.
  - Si un lote se borró mientras tanto, esas unidades vuelven al stock sin lote del producto. Si el producto o la variante ya no existen, esas unidades no se pueden devolver y se omiten.
  - Si hay pedidos por reposición esperando, el stock devuelto se les puede apartar (filas `BACKORDER_RESERVE` después).
- **Después de recibido:** `409 TRANSFER_ALREADY_RECEIVED`. Un traspaso ya cancelado: `409 TRANSFER_STATE_CONFLICT`.
- **Respuesta:** `200` con el traspaso: `status: CANCELLED`, `cancelledAt`, `cancelledBy`, `cancelReason`. Si se había enviado, conserva `sentAt` y `sentBy`.

### 3.4 Lista y detalle

- `role`:
  - `sent`: los que envía la sucursal (todos sus estados, borradores incluidos).
  - `incoming`: los que recibe (desde que se enviaron).
  - `all` (por defecto): los dos.
- `status`: uno de los cinco estados.
- `stale=true`: solo los `SENT` con más de `staleDays` días desde el envío (§6). `stale=false`: todo lo demás.
- `page` empieza en 1 (por defecto 1). `limit` va de 1 a 100 (por defecto 25).
- Orden: fecha de creación descendente.
- Cada item es el mismo objeto que el detalle.
- Un filtro inválido o repetido responde `400 MALFORMED`.
- **`staleDays`**: los `staleDays` de la sucursal de la sesión (por defecto 3). Viene con `read:BranchTransfer`; **no** hace falta `read:BranchTransferSettings`. Sirve para el texto «atorado: más de N días».
- **`counts`** `{ sent, incoming, stale }`: los totales de las pestañas para la sucursal de la sesión, **sin** aplicar `role`, `status`, `stale`, `page` ni `limit`:
  - `sent`: todo lo que envía, borradores incluidos (= `total` de `role=sent`).
  - `incoming`: solo los `SENT` que le enviaron y siguen **pendientes de recibir** (= `total` de `role=incoming&status=SENT`). Los `RECEIVED`, `RECEIVED_WITH_DIFFERENCES` y `CANCELLED` siguen apareciendo en `role=incoming`, pero no cuentan.
  - `stale`: los `SENT` desde hace más de `staleDays` días que ve en **cualquiera** de los dos roles (los suyos atorados y los que le llegan atorados) (= `total` de `stale=true`).
  - Una sucursal sin traspasos recibe `{ "sent": 0, "incoming": 0, "stale": 0 }`.

```json
{
  "items": [ ... ],
  "total": 4,
  "page": 1,
  "limit": 25,
  "staleDays": 3,
  "counts": { "sent": 3, "incoming": 1, "stale": 1 }
}
```

## 4. El objeto traspaso

```json
{
  "id": "uuid",
  "folio": "T12",
  "status": "SENT",
  "version": 2,
  "direction": "OUTGOING",
  "source": { "tenantId": "uuid", "name": "CEDIS" },
  "destination": { "tenantId": "uuid", "name": "IKAAN PETS" },
  "notes": "Para el fin de semana",
  "stale": false,
  "staleDays": 3,
  "totalQuantity": 9,
  "lines": [
    {
      "id": "uuid",
      "position": 0,
      "sourceProductId": "uuid",
      "sourceVariantId": null,
      "productName": "Croquetas Adulto 15 kg",
      "variantName": null,
      "sku": "CRO-15",
      "unit": "UNIDAD",
      "quantity": 7,
      "requestedLots": null,
      "sentLots": [
        { "lotId": "uuid", "lotNumber": "L-ENE", "expirationDate": "2027-01-31", "quantity": 2 },
        { "lotId": "uuid", "lotNumber": "L-JUN", "expirationDate": "2027-06-30", "quantity": 4 }
      ],
      "untrackedQuantity": 1,
      "receivedQuantity": null,
      "shortageQuantity": null,
      "surplusQuantity": null,
      "surplusNote": null,
      "destinationProductId": null,
      "destinationVariantId": null,
      "destinationProductName": null,
      "destinationVariantName": null,
      "shortageResolution": null,
      "warnings": [],
      "availableAtSource": null
    }
  ],
  "createdBy": { "displayName": "Rita" },
  "createdAt": "2026-12-09T15:00:00.000Z",
  "updatedAt": "2026-12-09T15:05:00.000Z",
  "sentAt": "2026-12-09T15:05:00.000Z",
  "sentBy": { "displayName": "Rita" },
  "cancelledAt": null,
  "cancelledBy": null,
  "cancelReason": null,
  "receivedAt": null,
  "receivedBy": null
}
```

### 4.1 Cabecera

- `direction`, `stale`, `staleDays` y `availableAtSource` (§4.2) dependen de la sucursal de la sesión. El resto es igual para las dos.
- `source.name` y `destination.name` son los nombres actuales de las sucursales.
- `stale`: `true` cuando está `SENT` desde hace más de `staleDays` días de la configuración **de la sucursal que mira**. Sirve para resaltar los traspasos atorados en «Enviado».
- `staleDays`: esos días (por defecto 3), sin necesitar `read:BranchTransferSettings`.
- `totalQuantity`: suma de `quantity` de las líneas.

### 4.2 Líneas

- `productName`, `variantName`, `sku` y `unit` se toman del producto del origen al guardar el borrador y se congelan al enviar.
- `requestedLots`: los lotes elegidos a mano en el borrador (`[{ lotId, quantity, quantityDisplay }]`), o `null` = FEFO. `quantity` va en unidad base; `quantityDisplay` en la escala de la línea (`"0.800"` a granel, `"2"` si no).
- `sentLots`: `null` mientras no se envíe. Después del envío, los lotes que realmente salieron (`[]` si no salió de ningún lote).
- `untrackedQuantity`: `null` mientras no se envíe. Después, las unidades que no salieron de un lote: del stock sin lote o, en una línea con variante, de la variante. Siempre `sentLots` + `untrackedQuantity` = `quantity`.
- Los ids son del **origen**; en el destino sirven solo como referencia.
- **Campos de la recepción** (`null` y `warnings: []` hasta que se recibe):
  - `receivedQuantity`: lo que llegó. `shortageQuantity` = `quantity` − recibido (o 0) y `surplusQuantity` = recibido − `quantity` (o 0).
  - `surplusNote`: la nota del sobrante (solo si hubo sobrante).
  - `destinationProductId` / `destinationVariantId`: el producto (y variante) **del destino** donde entraron las unidades. `null` en una línea recibida con 0 (`NOT_RECEIVED`, §10.2).
  - `destinationProductName` / `destinationVariantName`: sus nombres, **congelados al recibir** (renombrar después el producto no los cambia). Los ven las dos sucursales; sirven para «Se guardó en …». `null` antes de recibir, en líneas recibidas con 0 (y en líneas recibidas antes de este campo).
  - `shortageResolution`: `null`, o `{ "action": "RETURN_TO_SOURCE" | "WRITE_OFF", "reason": "...", "resolvedAt": "ISO", "resolvedBy": { "displayName": "Rita" } }`.
  - `warnings`: avisos de la recepción (§10.2): `DESTINATION_WITHOUT_LOTS`, `LOT_EXPIRATION_DIFFERS`, `COPY_CODE_DROPPED`, `NOT_RECEIVED`.
- **`availableAtSource`** («Disponible en CEDIS»): solo cuando la sesión es el **origen** y el traspaso está en `DRAFT`; en cualquier otro caso `null` (el destino nunca lo recibe). Se lee en vivo en cada respuesta (detalle, lista y las respuestas de crear / editar el borrador):

```json
{ "quantity": 9, "quantityScale": 1, "displayUnit": null, "quantityDisplay": "9" }
```

  - Es lo que el envío podría sacar hoy: en una línea con variante, la existencia de la variante; en las demás, los lotes **no caducados** más el stock sin lote (lo que toma FEFO). No se reduce a los lotes elegidos a mano. Ya descuenta lo apartado (doc 70). Nunca es negativo; un producto o variante que ya no existe da 0.
  - `quantity` en unidades base (gramos / mililitros con `quantityScale: 1000`), con `displayUnit` y `quantityDisplay` como en el resto de la línea.
  - Un reintento con el mismo `Idempotency-Key` devuelve la respuesta guardada (con el disponible de ese momento); el `GET` siempre trae el actual.

### 4.3 Foto del producto (interna)

Al enviar, cada línea guarda internamente una foto del producto del origen: nombre, descripción, SKU, código de barras, unidad, clave SAT, impuestos, categoría y marca, ejes y variantes con sus valores, listas de precios con escalones, URLs de imágenes, banderas de visibilidad, costo neto y los lotes enviados con caducidad. La recepción la usa para buscar el producto en el destino o crear la copia. No se expone en la respuesta.

## 5. Directorio de sucursales

```json
GET /inventory/branches
{
  "items": [
    { "id": "uuid", "name": "IKAAN PETS", "slug": "ikaan-pets" }
  ]
}
```

- Las sucursales **activas** de la instalación, **sin** la de la sesión, ordenadas por nombre.
- Requiere `read:BranchTransfer`. No depende de que el usuario tenga acceso a esas sucursales: es solo para elegir el destino.

## 6. Configuración por sucursal

| Método | Ruta | Permiso |
|---|---|---|
| GET | `/inventory/transfer-settings` | `read:BranchTransferSettings` |
| PUT | `/inventory/transfer-settings` | `update:BranchTransferSettings` (lleva `Idempotency-Key`) |

```json
{
  "folioPrefix": "T",
  "nextFolioNumber": 1,
  "staleDays": 3,
  "copyPolicy": "ASK",
  "copyPrices": true,
  "costPolicy": "LAST_COST",
  "version": 1
}
```

| Campo | Qué es | Por defecto |
|---|---|---|
| `folioPrefix` | Prefijo del folio de los traspasos que **envía** la sucursal. 0 a 10 caracteres `A-Z a-z 0-9 -`, sin terminar en número | `T` |
| `nextFolioNumber` | Número del siguiente borrador | `1` |
| `staleDays` | Días en `SENT` para marcar un traspaso como atorado (1 a 365) | `3` |
| `copyPolicy` | Al **recibir**: `ASK` exige el destino de cada línea; `AUTO` permite omitirlo y aplica la propuesta (§10.2) | `ASK` |
| `copyPrices` | Al **recibir**: si una copia nueva del producto trae los precios del origen (listas, escalones y precios de variante) | `true` |
| `costPolicy` | Al **recibir**: `LAST_COST`, `WEIGHTED_AVERAGE` o `KEEP`, con el costo neto del origen (como en el doc 69 §4) | `LAST_COST` |

- **PUT:** el mismo objeto con `expectedVersion` en lugar de `version`; todos los campos son obligatorios (reemplazo completo). Responde la configuración guardada.
- Sin fila guardada, el GET devuelve los valores por defecto con `version: 1`.
- Un `nextFolioNumber` que volvería a emitir un folio que la sucursal ya usó responde `409 FOLIO_NUMBER_IN_USE`.
- Crear un borrador avanza `nextFolioNumber` pero no la `version` de la configuración.
- `copyPolicy`, `copyPrices` y `costPolicy` son los de la sucursal **destino** (la que recibe).

## 7. Permisos nuevos

| Permiso | Uso |
|---|---|
| `read:BranchTransfer` | Ver traspasos enviados y por recibir, y el directorio de sucursales |
| `create:BranchTransfer` | Crear, editar y eliminar borradores |
| `send:BranchTransfer` | Enviar (descuenta stock del origen) |
| `receive:BranchTransfer` | Ver la propuesta y recibir en el destino; recibe el aviso de traspaso enviado |
| `cancel:BranchTransfer` | Cancelar un borrador o recuperar un enviado |
| `resolve:BranchTransfer` | Resolver el faltante de un traspaso recibido con diferencias |
| `read`/`update:BranchTransferSettings` | Ver y cambiar la configuración de traspasos |

- `send`, `receive`, `cancel` y `resolve` son **verbos nuevos**. El editor de roles tiene que mostrarlos.
- El **Manager de fábrica** los tiene todos (sucursales nuevas y `prisma/seed.ts`). Para sucursales existentes, el despliegue corre `scripts/ops/grant-branch-transfer-permissions.cjs`. Ningún otro rol los recibe por defecto.
- Cada ruta revisa su propio permiso: sin él, `403 FORBIDDEN`.

## 8. Kardex

| Tipo | Etiqueta | Dónde | Cuándo |
|---|---|---|---|
| `TRANSFER_OUT` | «Salida por traspaso» | Origen | Al enviar (`delta` negativo) |
| `TRANSFER_IN` | «Entrada por traspaso» | Destino | Al recibir (`delta` positivo) |
| `TRANSFER_OUT_REVERSAL` | «Reversa de traspaso» | Origen | Al recuperar un enviado (`delta` positivo) |
| `TRANSFER_SHORTAGE_RETURN` | «Devolución de faltante» | Origen | Al resolver un faltante devolviéndolo (`delta` positivo) |

- **Grupo:** `TRANSFER`, con `groupId` igual al id del traspaso (sirve para enlazar al traspaso). La `note` de las filas es el folio.
- Una fila por cubeta: lote, variante o stock sin lote.
- El backend no traduce tipos de movimiento: las etiquetas viven en el frontend, como las del doc 01.

## 9. Errores

| Código | HTTP | Cuándo |
|---|---|---|
| `MALFORMED` | 400 | Cuerpo, query o header `Idempotency-Key` inválidos o ausentes |
| `UNAUTHORIZED` | 401 | Sin sesión |
| `FORBIDDEN` | 403 | Falta el permiso |
| `NOT_FOUND` | 404 | Traspaso inexistente **o de otra sucursal** (para el destino, también un borrador), o producto / variante / lote inexistente en el origen |
| `TRANSFER_DESTINATION_INVALID` | 400 | El destino es la sucursal de la sesión, no existe o está inactivo |
| `TRANSFER_LINE_DUPLICATE` | 400 | Mismo producto y variante en dos líneas |
| `TRANSFER_QUANTITY_INVALID` | 400 | Cantidad ≤ 0 |
| `TRANSFER_DECIMAL_QUANTITY_UNSUPPORTED` | 400 | Cantidad no entera |
| `TRANSFER_VARIANT_REQUIRED` | 400 | El producto tiene variantes y la línea no trae `variantId` |
| `TRANSFER_PRODUCT_NOT_STOCKED` | 400 | Servicio o producto sin control de stock |
| `LOTS_NOT_ENABLED` / `LOTS_QUANTITY_MISMATCH` | 400 | Reglas de lotes elegidos a mano |
| `TRANSFER_CANCEL_REASON_REQUIRED` | 400 | Recuperar un enviado sin `reason` |
| `TRANSFER_NOT_SOURCE` | 403 | El destino intentó editar, enviar, cancelar, eliminar o resolver un faltante |
| `TRANSFER_NOT_DESTINATION` | 403 | El origen pidió la propuesta o intentó recibir |
| `TRANSFER_LINE_NOT_FOUND` | 400 | La recepción no trae exactamente las líneas del traspaso, o `lineId` no es del traspaso |
| `TRANSFER_SURPLUS_NOTE_REQUIRED` | 400 | Sobrante sin `surplusNote` |
| `TRANSFER_DESTINATION_REQUIRED` | 400 | Con `copyPolicy: ASK`, una línea sin `destination` |
| `TRANSFER_DESTINATION_PRODUCT_INVALID` | 400 | `PICK` de algo que no es un producto con stock, activo y de la sucursal (o sin la variante que hace falta); `MATCH` sin propuesta o distinto de la propuesta actual |
| `TRANSFER_LOT_EXPIRED` | 409 | Un lote elegido a mano ya caducó |
| `TRANSFER_INSUFFICIENT_STOCK` | 409 | No alcanza el stock disponible; trae `details.shortages` |
| `TRANSFER_SCALE_MISMATCH` | 409 | Granel contra unidades (doc 73 §10.2): al recibir, el producto destino de una línea (MATCH, PICK o el que ya tiene el código al copiar) tiene otra escala; al enviar, el producto del origen cambió de escala desde el borrador. Trae `details.mismatches` |
| `TRANSFER_STATE_CONFLICT` | 409 | La acción no aplica al estado (editar o enviar algo que no es borrador, cancelar algo cancelado, recibir algo que no está `SENT`, resolver algo que no está `RECEIVED_WITH_DIFFERENCES`) |
| `TRANSFER_NO_SHORTAGE` | 409 | La línea no tiene faltante o ya se resolvió |
| `TRANSFER_COPY_FAILED` | 409 | La copia del producto no se pudo crear en el destino (datos del origen que el destino rechaza) |
| `TRANSFER_ALREADY_RECEIVED` | 409 | Cancelar un traspaso ya recibido |
| `FOLIO_NUMBER_IN_USE` | 409 | La configuración volvería a emitir un folio que ya existe |
| `VERSION_CONFLICT` | 409 | `expectedVersion` desactualizada |
| `IDEMPOTENCY_KEY_REUSED` | 409 | Mismo key con otro cuerpo |
| `IDEMPOTENCY_KEY_IN_FLIGHT` | 409 | El mismo key se está procesando en otra petición; reintentar |

- El cuerpo de error es `{ statusCode, error }`, más `details` solo en `TRANSFER_INSUFFICIENT_STOCK` (`shortages`) y `TRANSFER_SCALE_MISMATCH` (`mismatches`).
- `details.mismatches` nombra **todas** las líneas con otra escala, en el orden de las líneas:

  ```json
  {
    "statusCode": 409,
    "error": "TRANSFER_SCALE_MISMATCH",
    "details": {
      "mismatches": [
        {
          "lineId": "uuid", "productId": "uuid", "variantId": null,
          "destinationProductId": "uuid | null",
          "quantityScale": 1000, "productQuantityScale": 1
        }
      ]
    }
  }
  ```

  - `productId` / `variantId` son los del origen (los de la línea); `destinationProductId` es el producto del destino con el que choca (`null` al enviar). `quantityScale` es la de la línea y `productQuantityScale` la de ese producto.
  - Al recibir, los demás errores de validación (`400`) de cualquier línea ganan: el `409` sale después de revisar todas las líneas. Al enviar, gana sobre `TRANSFER_INSUFFICIENT_STOCK`. Nada se escribe.
- Los campos de lectura nuevos (`linkedFromFolio`, `destinationProductName` / `destinationVariantName`, `availableAtSource`, `staleDays`, `counts`) **no agregan errores**: `staleDays` y `counts` vienen con `read:BranchTransfer`, sin `read:BranchTransferSettings`.
- El estado gana sobre la versión: enviar un traspaso ya enviado responde `TRANSFER_STATE_CONFLICT` aunque la `expectedVersion` también esté vieja.
- En la recepción, una cantidad negativa es `TRANSFER_QUANTITY_INVALID` y una con decimales `TRANSFER_DECIMAL_QUANTITY_UNSUPPORTED` (0 sí se permite).

## 10. Recepción en el destino

- Solo el destino recibe (`403 TRANSFER_NOT_DESTINATION` si lo intenta el origen; otra sucursal recibe `404 NOT_FOUND`), y solo desde `SENT` (`409 TRANSFER_STATE_CONFLICT`).
- **Una sola recepción por traspaso**, con la cantidad recibida de cada línea.
- Todo pasa en la sucursal destino, en una sola operación: si algo falla, no se crea ninguna copia ni entra stock.

### 10.1 Propuesta: `GET /inventory/transfers/:id/receive-preview`

Permiso `receive:BranchTransfer`. No escribe nada. Devuelve, por línea, qué producto del destino se propone y por qué:

```json
{
  "transferId": "uuid",
  "version": 2,
  "copyPolicy": "ASK",
  "lines": [
    {
      "lineId": "uuid",
      "quantity": 7,
      "proposal": {
        "mode": "MATCH",
        "matchedBy": "BARCODE",
        "productId": "uuid",
        "variantId": null,
        "productName": "Croquetas Adulto 15 kg",
        "variantName": null,
        "linkedFromFolio": null
      },
      "lots": [{ "lotNumber": "L-ENE", "expirationDate": "2027-01-31", "quantity": 2 }],
      "untrackedQuantity": 5,
      "warnings": ["DESTINATION_WITHOUT_LOTS"]
    }
  ]
}
```

- `matchedBy`: `LINK | BARCODE | SKU | NONE`. Orden de búsqueda:
  1. **Vínculo guardado** (producto / variante del origen → destino, de recepciones anteriores).
  2. **Código de barras**, contando su gemelo UPC-A ↔ EAN-13 (el mismo código con un 0 adelante), en productos y variantes.
  3. **SKU**, sin distinguir mayúsculas, en productos y variantes.
  4. Nada: `mode: COPY`, `matchedBy: NONE`, `productId: null` (se creará una copia). `productName` / `variantName` son entonces los del origen.
- `linkedFromFolio`: con `matchedBy: LINK`, el folio del traspaso cuya recepción guardó o actualizó por última vez el vínculo («Vinculado en T231»). `null` en los demás `matchedBy`, en vínculos guardados antes de este campo («Vinculado en un traspaso anterior») y si ese traspaso no es visible para la sucursal.
- Solo se proponen productos del destino de tipo producto, con control de stock y **no archivados**. Un producto con variantes se propone con una de sus variantes; uno sin variantes, solo.
- **Líneas con variante:** primero se busca la variante por su propio código. Si el producto encontrado por SU código es otro, se usa la variante de ese producto con los mismos valores de ejes (sin distinguir acentos ni mayúsculas) o, si no, con el mismo nombre.
- `lots` / `untrackedQuantity`: lo que salió del origen (lotes con su caducidad y unidades sin lote).
- `warnings`: `DESTINATION_WITHOUT_LOTS` cuando se enviaron lotes y el producto propuesto (o la copia) no maneja lotes.
- La copia lleva nombre, descripción, categoría, marca, unidad, clave SAT, impuestos, ejes y variantes (con SKU, código y costo), precios (si `copyPrices`: listas, escalones y precios de variante), costo e imágenes del producto (por URL), empieza con cantidad 0 y conserva las banderas de visibilidad (`sellInPos`, `includeInOnlineCatalog`, `requiresPrescription`, `hidePriceInOnlineCatalog`). Las imágenes propias de una variante no se copian.
- `copyPolicy` es el de la sucursal destino (§6).

### 10.2 Recibir: `POST /inventory/transfers/:id/receive`

Permiso `receive:BranchTransfer`, header `Idempotency-Key`.

```json
{
  "expectedVersion": 2,
  "lines": [
    {
      "lineId": "uuid",
      "receivedQuantity": 6,
      "surplusNote": null,
      "destination": { "mode": "MATCH", "productId": "uuid", "variantId": null }
    }
  ]
}
```

- **Exactamente una entrada por cada línea** del traspaso (`400 TRANSFER_LINE_NOT_FOUND` si falta o sobra alguna; un `lineId` repetido es `400 MALFORMED`).
- `receivedQuantity`: entero ≥ 0 (número o string). 0 = no llegó nada de esa línea.
- **Línea con `receivedQuantity: 0`** (con `ASK` o `AUTO`): no necesita `destination` y, si va, **se ignora** (un `PICK` a un producto que no sirve tampoco da error; solo un `destination` mal formado sigue siendo `400 MALFORMED`). No se crea copia, no se guarda ni actualiza el vínculo, no hay `TRANSFER_IN` ni cambia el costo. La línea queda con `destinationProductId`, `destinationVariantId`, `destinationProductName` y `destinationVariantName` en `null`, `warnings: ["NOT_RECEIVED"]` y todo `quantity` como faltante (`shortageQuantity`), que el origen resuelve como cualquier otro (§10.3). El preview (§10.1) sigue mostrando la propuesta de esa línea.
- `destination` en líneas con `receivedQuantity` > 0 (opcional con `copyPolicy: AUTO`, obligatorio con `ASK`: `400 TRANSFER_DESTINATION_REQUIRED`):
  - `MATCH`: el producto propuesto por el preview. `productId` / `variantId` son opcionales; si van, tienen que ser los de la propuesta actual (si no, o si no hay propuesta, `400 TRANSFER_DESTINATION_PRODUCT_INVALID`).
  - `COPY`: crear la copia (sin `productId` ni `variantId`; si van, `400 MALFORMED`). Si el SKU o el código de barras de la copia ya es de un producto válido del destino, las unidades entran a ese producto (no se crea otra copia ni hay 409). Dos líneas del mismo producto del origen comparten una sola copia.
  - `PICK`: otro producto del destino (`productId` obligatorio, y `variantId` si tiene variantes). Si no es un producto con stock, activo y de la sucursal, `400 TRANSFER_DESTINATION_PRODUCT_INVALID`.
  - Sin `destination` (solo `AUTO`): se aplica la propuesta; `NONE` → `COPY`.
- La elección (de una línea que recibió algo) se guarda como **vínculo** para el próximo traspaso del mismo producto (también el de la copia), junto con el traspaso que lo guardó (`linkedFromFolio` en el siguiente preview). Recibir otra vez el mismo producto actualiza el vínculo y ese traspaso.
- **Lotes:** las unidades recibidas llenan los lotes enviados en su orden y después lo enviado sin lote. Cada lote se suma al lote del producto destino con el mismo número, o se crea con la caducidad (y fecha de fabricación) del origen. Si ese lote ya existe con otra caducidad, se suma igual y la línea lleva `LOT_EXPIRATION_DIFFERS`. Si el producto destino no maneja lotes (o la unidad entra a una variante), todo entra como stock sin lote y la línea lleva `DESTINATION_WITHOUT_LOTS`.
- **Costo:** se aplica `costPolicy` del destino con el costo neto del origen por unidad, sobre el producto o la variante destino: `LAST_COST` lo reemplaza; `WEIGHTED_AVERAGE` promedia con lo que había (sin existencia o sin costo previo, igual a `LAST_COST`); `KEEP` no lo toca. Un costo de origen 0 (desconocido) no cambia nada.
- **Diferencias:**
  - **Sobrante** (`receivedQuantity` > `quantity`): permitido, con `surplusNote` obligatorio (1 a 500 caracteres; si falta, `400 TRANSFER_SURPLUS_NOTE_REQUIRED`). Las unidades de más entran sin lote.
  - **Faltante** (`receivedQuantity` < `quantity`): queda en la línea (`shortageQuantity`) y el traspaso queda `RECEIVED_WITH_DIFFERENCES` hasta que el origen lo resuelva (§10.3).
  - Sin faltantes: `RECEIVED`.
- **Efecto:** filas `TRANSFER_IN` en el kardex del destino (grupo `TRANSFER`, nota = folio), `receivedAt` / `receivedBy` en el traspaso y `version` + 1. En el origen no se escribe stock.
- **Respuesta:** `200` con el traspaso completo (§4); cada línea con `receivedQuantity`, `shortageQuantity`, `surplusQuantity`, `surplusNote`, `destinationProductId`, `destinationVariantId`, `shortageResolution` y `warnings`. `warnings` puede traer también `COPY_CODE_DROPPED`: la copia se creó sin un SKU o código de barras que en el destino ya usaba algo que no sirve como destino, y `NOT_RECEIVED`: no llegó nada de esa línea (sin producto destino).

### 10.3 Resolver un faltante: `POST /inventory/transfers/:id/resolve-shortage`

Permiso `resolve:BranchTransfer`, header `Idempotency-Key`.

```json
{ "expectedVersion": 3, "lineId": "uuid", "action": "RETURN_TO_SOURCE", "reason": "Se quedó en el camión" }
```

- Solo el origen (`403 TRANSFER_NOT_SOURCE`), en un traspaso `RECEIVED_WITH_DIFFERENCES` (`409 TRANSFER_STATE_CONFLICT`). Una línea por petición.
- `lineId` de otro traspaso: `400 TRANSFER_LINE_NOT_FOUND`. Una línea sin faltante o ya resuelta: `409 TRANSFER_NO_SHORTAGE`.
- `reason` es obligatorio (1 a 500 caracteres; vacío o ausente es `400 MALFORMED`).
- `RETURN_TO_SOURCE`: las unidades faltantes vuelven al stock del origen, a las mismas cubetas de donde salieron (las últimas de la línea según el reparto de §10.2), con filas `TRANSFER_SHORTAGE_RETURN`. Un lote borrado mientras tanto devuelve a stock sin lote; un producto o variante que ya no existe se omite. Si hay pedidos por reposición esperando, se les puede apartar.
- `WRITE_OFF`: se dan por perdidas. No mueve stock (ya salió al enviar); la línea guarda quién, cuándo y el motivo en `shortageResolution`.
- Cuando no queda ningún faltante sin resolver, el traspaso pasa a `RECEIVED`. Cada resolución sube la `version`.
- **Respuesta:** `200` con el traspaso completo.

### 10.4 Avisos

Avisos en la bandeja (doc de notificaciones), solo en la app, sin correo:

| Tipo | Para | Cuándo | `title` |
|---|---|---|---|
| `TRANSFER_SENT` | Quienes tienen `receive:BranchTransfer` en el **destino** | Al enviar | «Traspaso por recibir» |
| `TRANSFER_RECEIVED_WITH_DIFFERENCES` | Quienes tienen `send:BranchTransfer` en el **origen** | Al recibir con faltante | «Traspaso recibido con diferencias» |

- El item de la bandeja trae **`transferId`** (campo nuevo, `null` en los demás tipos) y `folio` = folio del traspaso (`T12`). `body`: «Traspaso T12 · De CEDIS · 9 unidades» o «Traspaso T12 · En IKAAN PETS · Faltan 2 unidades».
- Un aviso por traspaso y tipo.

## 11. Notas para el frontend

- **Menú:** «Traspasos» dentro de Inventario, con dos pestañas: «Enviados» (`role=sent`) y «Por recibir» (`role=incoming`).
- **Atorados:** resaltar las filas con `stale: true` (o filtrar con `stale=true`), por ejemplo «Enviado hace 5 días». La franja usa `staleDays` de la lista o del detalle («más de 3 días»).
- **Pestañas:** `counts.sent`, `counts.incoming` y `counts.stale` dan el total de cada pestaña en una sola petición (`counts.incoming` = solo los pendientes de recibir, ver §3.4).
- **Borrador:** mostrar «Disponible en CEDIS» con `availableAtSource.quantityDisplay` por línea; avisar antes de enviar si `quantity` > `availableAtSource.quantity`.
- **Recibido:** «Se guardó en {destinationProductName}{ / destinationVariantName}». Con `NOT_RECEIVED` (`destinationProductName: null`): «No llegó».
- **Recibir 0:** en una línea con cantidad recibida 0 no hace falta elegir destino (se puede ocultar o deshabilitar el selector); si se manda, se ignora.
- **Nuevo traspaso:** elegir el destino con `GET /inventory/branches` y los productos con el buscador de productos de la sucursal. Para lotes a mano, `GET /inventory/products/:id/stock` trae los lotes y su caducidad.
- **Al enviar,** si llega `TRANSFER_INSUFFICIENT_STOCK`, marcar cada línea de `details.shortages` con su disponible (`availableDisplay` + `displayUnit`) y dejar editar el borrador.
- **Al recibir,** si llega `TRANSFER_SCALE_MISMATCH`, marcar cada `details.mismatches[].lineId` («El producto destino se vende por otra unidad») y dejar elegir otro destino (`PICK`) o convertir el producto destino.
- **Recuperar:** el botón «Cancelar envío» en un traspaso `SENT` propio pide el motivo.
- **Destino:** un traspaso `INCOMING` en `SENT` muestra «Recibir»: pedir `GET …/receive-preview`, mostrar por línea la propuesta (`matchedBy`: «Vinculado en {linkedFromFolio}» o «Vinculado en un traspaso anterior» si es `null`, «Por código de barras», «Por SKU», «Se creará una copia») y dejar cambiarla por otro producto del buscador de la sucursal (`PICK`) o por la copia (`COPY`). Con `copyPolicy: AUTO` se puede recibir sin tocar nada. Pedir la cantidad recibida por línea (por defecto `quantity`) y la nota si recibe de más. Mostrar `warnings`.
- **Origen:** un traspaso `OUTGOING` en `RECEIVED_WITH_DIFFERENCES` muestra, en cada línea con `shortageQuantity > 0` y sin `shortageResolution`, los botones «Regresar a mi stock» (`RETURN_TO_SOURCE`) y «Dar por perdido» (`WRITE_OFF`), los dos con motivo.
- **Avisos:** los tipos `TRANSFER_SENT` y `TRANSFER_RECEIVED_WITH_DIFFERENCES` llegan a la bandeja con `transferId` y `folio`; enlazar al detalle del traspaso.
- `direction` decide qué acciones mostrar: el destino nunca ve editar, enviar ni cancelar.

## 12. Decisiones por confirmar con el dueño *(agente)*

1. **Folio al crear el borrador**, no al enviar (como Pulpos y como la recepción de compras). Un borrador eliminado deja hueco.
2. **El destino no ve borradores.** Solo ve el traspaso desde que se envía.
3. **Motivo obligatorio solo para recuperar un enviado**; cancelar un borrador no lo pide.
4. **Recuperar devuelve exactamente lo enviado**: mismos lotes y cubetas. Un lote borrado mientras tanto devuelve a stock sin lote.
5. **Lotes a mano opcionales;** por defecto FEFO. Un lote caducado nunca sale.
6. **Directorio = todas las sucursales activas** de la instalación (no hay organizaciones; una empresa por instalación).
7. **`stale`** usa los `staleDays` de la sucursal que mira.
8. **No se puede repetir** el mismo producto + variante en dos líneas.
9. **(T2) Reparto de lo recibido:** las unidades recibidas llenan los lotes enviados en su orden (FEFO) y al final lo enviado sin lote; el faltante es lo último. Lo que llega de más (sobrante) entra sin lote.
10. **(T2) Devolver un faltante** regresa exactamente esas cubetas del origen (lote borrado → stock sin lote; producto o variante borrados → se omite). **Darlo por perdido** no mueve stock (ya salió al enviar) y deja quién, cuándo y el motivo en la línea; no escribe una fila de ajuste en el kardex.
11. **(T2) Lote con el mismo número y otra caducidad** en el destino: se suma a ese lote y la línea lleva `LOT_EXPIRATION_DIFFERS` (no se rechaza).
12. **(T2) Copia con un código ocupado:** si el SKU o código de barras de la copia ya es de un producto válido del destino, se recibe en ese producto (no hay 409). Si lo ocupa algo que no sirve como destino (p. ej. otra variante), la copia se crea sin ese código y la línea lleva `COPY_CODE_DROPPED`.
13. **(T2) Costo desconocido:** si el costo neto del origen es 0, la recepción no cambia el costo del destino.
14. **(T2) Productos archivados** nunca se proponen ni se pueden elegir como destino.
15. **(T2) Vínculos:** cada recepción guarda el vínculo de la variante y, para productos con variantes, también el del producto, para que otra variante del mismo producto encuentre la copia la próxima vez. Un vínculo que ya no sirve (producto borrado o archivado) se ignora y se reemplaza al recibir.
16. **(T2) `TRANSFER_DESTINATION_REQUIRED` y `TRANSFER_COPY_FAILED`** son códigos nuevos que el borrador del contrato no tenía; `reason` vacío al resolver es `MALFORMED` (sin código propio).
17. **(Huecos de lectura) `counts.stale`** cuenta los `SENT` atorados que la sucursal ve en los dos roles (enviados por ella y por recibir), con sus propios `staleDays`; es el `total` de `stale=true`. `counts` ignora los filtros de la petición.
   - **Confirmado por el dueño (L3, 2026-12-09):** `counts.incoming` cuenta solo los `SENT` pendientes de recibir (antes contaba todo lo enviado a la sucursal). `counts.sent` y `counts.stale` no cambian.
18. **(Huecos de lectura) `availableAtSource`** solo existe para el origen en `DRAFT` y se lee en vivo; es la disponibilidad del producto / variante para FEFO (lotes vigentes + sin lote), aunque la línea tenga lotes elegidos a mano. El destino nunca la recibe.
19. **(Huecos de lectura) `linkedFromFolio`** es el último traspaso que guardó o actualizó el vínculo; los vínculos anteriores a la migración dan `null`. Los nombres del destino en la línea se congelan al recibir.
20. **(Recibir 0) Línea que no llegó:** con `receivedQuantity: 0` no se pide destino (ni con `ASK`) y el que se mande se ignora: no se crea un producto vacío en el destino ni se guarda vínculo. La línea lleva `NOT_RECEIVED` y destino `null`; las líneas recibidas en 0 antes de este cambio conservan el producto que se eligió entonces.
21. **(Huecos de lectura de compras) `TRANSFER_SCALE_MISMATCH` con detalle:** nombra todas las líneas con otra escala (§9). Una vez detectado un choque no se crean más copias en esa recepción: solo se revisan los códigos de las demás líneas `COPY` para nombrarlas también (todo se deshace con el `409`). Una copia que no se llegó a crear no puede detectar un choque contra otra copia de la misma recepción; en ese caso, raro, el choque sale en el siguiente intento.

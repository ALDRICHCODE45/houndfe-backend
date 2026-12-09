# 71 — Traspasos entre sucursales

**Estado:** backend T1 implementado en la rama `feat/branch-transfers` (sin merge): borradores, envío, cancelación y recuperación, lista y detalle, directorio de sucursales, configuración, permisos y kardex. La recepción en la sucursal destino (§10) está **en desarrollo** (T2): ese contrato está acordado y puede cambiar en detalles al implementarse. Migraciones: `20261224000000_branch_transfer_enums` y `20261224000100_branch_transfer_storage`.
**Por qué:** en Pulpos hay 234 traspasos, siempre de CEDIS a IKAAN PETS, con el flujo borrador → enviado → recibido, con faltantes y sobrantes. Algunos se quedan atorados en «Enviado».
**Criterio del dueño:** configurable y reversible. Las decisiones marcadas *(agente)* en la §12 las tomó el agente y el dueño las confirma.

## 1. Conceptos

- **Traspaso:** mercancía que sale de una sucursal (**origen**) y entra en otra (**destino**) de la misma instalación. Cada sucursal es un tenant.
- **La sucursal de la sesión es la que actúa.** El origen crea, envía y cancela. El destino recibe (T2).
- **Cada paso escribe solo en su sucursal:** enviar descuenta stock solo en el origen; recibir suma stock solo en el destino. No hay una operación que toque las dos sucursales a la vez.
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
| `RECEIVED` | Recibido completo (T2) | Entró al destino (`TRANSFER_IN`) | Los dos |
| `RECEIVED_WITH_DIFFERENCES` | Recibido con faltante pendiente de resolver (T2) | Entró lo recibido | Los dos |
| `CANCELLED` | Cancelado | Si estaba `SENT`, el stock regresó al origen (`TRANSFER_OUT_REVERSAL`) | El origen; el destino solo si se había enviado |

- Desde `DRAFT`: editar, eliminar, enviar o cancelar.
- Desde `SENT`: el origen puede **recuperarlo** (cancelar): el stock vuelve exactamente a los mismos lotes y cubetas de donde salió. El destino lo recibe (T2).
- Desde `RECEIVED` o `RECEIVED_WITH_DIFFERENCES` ya no se puede cancelar (`409 TRANSFER_ALREADY_RECEIVED`).
- Cada comando sube la `version` del traspaso. Los comandos sobre un traspaso existente llevan `expectedVersion`.

## 3. Endpoints

Todos los comandos llevan el header `Idempotency-Key`. Reenviar el mismo key con el mismo cuerpo devuelve la misma respuesta (sin repetir el efecto: un envío reintentado no descuenta dos veces). El mismo key con otro cuerpo devuelve `409 IDEMPOTENCY_KEY_REUSED`.

| Método | Ruta | Permiso | Qué hace |
|---|---|---|---|
| GET | `/inventory/transfers?role&status&stale&page&limit` | `read:BranchTransfer` | Lista paginada: `{ items, total, page, limit }` |
| GET | `/inventory/transfers/:id` | `read:BranchTransfer` | Detalle |
| POST | `/inventory/transfers` | `create:BranchTransfer` | Crea un borrador (origen = sucursal de la sesión) |
| PUT | `/inventory/transfers/:id/draft` | `create:BranchTransfer` | Reemplaza el borrador completo |
| DELETE | `/inventory/transfers/:id` | `create:BranchTransfer` | Elimina un borrador (`204`) |
| POST | `/inventory/transfers/:id/send` | `send:BranchTransfer` | Envía: descuenta el stock del origen |
| POST | `/inventory/transfers/:id/cancel` | `cancel:BranchTransfer` | Cancela un borrador o recupera un enviado |
| GET | `/inventory/branches` | `read:BranchTransfer` | Directorio de sucursales destino (§5) |
| GET / PUT | `/inventory/transfer-settings` | `read` / `update:BranchTransferSettings` | Configuración de la sucursal (§6) |
| GET | `/inventory/transfers/:id/receive-preview` | `receive:BranchTransfer` | **En desarrollo (T2).** Propuesta de recepción (§10.1) |
| POST | `/inventory/transfers/:id/receive` | `receive:BranchTransfer` | **En desarrollo (T2).** Recibe en el destino (§10.2) |
| POST | `/inventory/transfers/:id/resolve-shortage` | `resolve:BranchTransfer` | **En desarrollo (T2).** El origen resuelve un faltante (§10.3) |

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
      { "lineId": "uuid", "productId": "uuid", "variantId": null, "lotId": null, "required": 4, "available": 3 }
    ]
  }
}
```

  - `lotId` va con valor cuando la línea pidió ese lote a mano; si no, es `null` y `available` es lo disponible para FEFO (lotes vigentes + stock sin lote) o de la variante.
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
      "untrackedQuantity": 1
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

- `direction` y `stale` dependen de la sucursal de la sesión. El resto es igual para las dos.
- `source.name` y `destination.name` son los nombres actuales de las sucursales.
- `stale`: `true` cuando está `SENT` desde hace más de `staleDays` días de la configuración **de la sucursal que mira**. Sirve para resaltar los traspasos atorados en «Enviado».
- `totalQuantity`: suma de `quantity` de las líneas.

### 4.2 Líneas

- `productName`, `variantName`, `sku` y `unit` se toman del producto del origen al guardar el borrador y se congelan al enviar.
- `requestedLots`: los lotes elegidos a mano en el borrador (`[{ lotId, quantity }]`), o `null` = FEFO.
- `sentLots`: `null` mientras no se envíe. Después del envío, los lotes que realmente salieron (`[]` si no salió de ningún lote).
- `untrackedQuantity`: `null` mientras no se envíe. Después, las unidades que no salieron de un lote: del stock sin lote o, en una línea con variante, de la variante. Siempre `sentLots` + `untrackedQuantity` = `quantity`.
- Los ids son del **origen**; en el destino sirven solo como referencia.

### 4.3 Foto del producto (interna)

Al enviar, cada línea guarda internamente una foto del producto del origen: nombre, descripción, SKU, código de barras, unidad, clave SAT, impuestos, categoría y marca, ejes y variantes con sus valores, listas de precios con escalones, URLs de imágenes, banderas de visibilidad, costo neto y los lotes enviados con caducidad. La recepción (T2) la usa para buscar el producto en el destino o crear la copia. No se expone en la respuesta.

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
| `copyPolicy` | Al **recibir** (T2): `ASK` propone y el usuario confirma; `AUTO` aplica la propuesta | `ASK` |
| `copyPrices` | Al **recibir** (T2): si una copia nueva del producto trae las listas de precios del origen | `true` |
| `costPolicy` | Al **recibir** (T2): `LAST_COST`, `WEIGHTED_AVERAGE` o `KEEP`, con el costo neto del origen (como en el doc 69 §4) | `LAST_COST` |

- **PUT:** el mismo objeto con `expectedVersion` en lugar de `version`; todos los campos son obligatorios (reemplazo completo). Responde la configuración guardada.
- Sin fila guardada, el GET devuelve los valores por defecto con `version: 1`.
- Un `nextFolioNumber` que volvería a emitir un folio que la sucursal ya usó responde `409 FOLIO_NUMBER_IN_USE`.
- Crear un borrador avanza `nextFolioNumber` pero no la `version` de la configuración.
- `copyPolicy`, `copyPrices` y `costPolicy` ya se guardan; se aplican cuando llegue la recepción (T2).

## 7. Permisos nuevos

| Permiso | Uso |
|---|---|
| `read:BranchTransfer` | Ver traspasos enviados y por recibir, y el directorio de sucursales |
| `create:BranchTransfer` | Crear, editar y eliminar borradores |
| `send:BranchTransfer` | Enviar (descuenta stock del origen) |
| `receive:BranchTransfer` | Recibir en el destino (T2) |
| `cancel:BranchTransfer` | Cancelar un borrador o recuperar un enviado |
| `resolve:BranchTransfer` | Resolver el faltante de un traspaso recibido con diferencias (T2) |
| `read`/`update:BranchTransferSettings` | Ver y cambiar la configuración de traspasos |

- `send`, `receive`, `cancel` y `resolve` son **verbos nuevos**. El editor de roles tiene que mostrarlos.
- El **Manager de fábrica** los tiene todos (sucursales nuevas y `prisma/seed.ts`). Para sucursales existentes, el despliegue corre `scripts/ops/grant-branch-transfer-permissions.cjs`. Ningún otro rol los recibe por defecto.
- Cada ruta revisa su propio permiso: sin él, `403 FORBIDDEN`.

## 8. Kardex

| Tipo | Etiqueta | Dónde | Cuándo |
|---|---|---|---|
| `TRANSFER_OUT` | «Salida por traspaso» | Origen | Al enviar (`delta` negativo) |
| `TRANSFER_IN` | «Entrada por traspaso» | Destino | Al recibir (T2) |
| `TRANSFER_OUT_REVERSAL` | «Reversa de traspaso» | Origen | Al recuperar un enviado (`delta` positivo) |
| `TRANSFER_SHORTAGE_RETURN` | «Devolución de faltante» | Origen | Al resolver un faltante devolviéndolo (T2) |

- **Grupo:** `TRANSFER`, con `groupId` igual al id del traspaso (sirve para enlazar al traspaso). La `note` de las filas es el folio.
- Una fila por cubeta: lote, variante o stock sin lote.
- El backend no traduce tipos de movimiento: las etiquetas viven en el frontend, como las del doc 01.

## 9. Errores

| Código | HTTP | Cuándo |
|---|---|---|
| `MALFORMED` | 400 | Cuerpo, query o header `Idempotency-Key` inválidos o ausentes |
| `UNAUTHORIZED` | 401 | Sin sesión |
| `FORBIDDEN` | 403 | Falta el permiso |
| `NOT_FOUND` | 404 | Traspaso inexistente **o de otra sucursal**, o producto / variante / lote inexistente en el origen |
| `TRANSFER_DESTINATION_INVALID` | 400 | El destino es la sucursal de la sesión, no existe o está inactivo |
| `TRANSFER_LINE_DUPLICATE` | 400 | Mismo producto y variante en dos líneas |
| `TRANSFER_QUANTITY_INVALID` | 400 | Cantidad ≤ 0 |
| `TRANSFER_DECIMAL_QUANTITY_UNSUPPORTED` | 400 | Cantidad no entera |
| `TRANSFER_VARIANT_REQUIRED` | 400 | El producto tiene variantes y la línea no trae `variantId` |
| `TRANSFER_PRODUCT_NOT_STOCKED` | 400 | Servicio o producto sin control de stock |
| `LOTS_NOT_ENABLED` / `LOTS_QUANTITY_MISMATCH` | 400 | Reglas de lotes elegidos a mano |
| `TRANSFER_CANCEL_REASON_REQUIRED` | 400 | Recuperar un enviado sin `reason` |
| `TRANSFER_NOT_SOURCE` | 403 | El destino intentó editar, enviar, cancelar o eliminar |
| `TRANSFER_LOT_EXPIRED` | 409 | Un lote elegido a mano ya caducó |
| `TRANSFER_INSUFFICIENT_STOCK` | 409 | No alcanza el stock disponible; trae `details.shortages` |
| `TRANSFER_STATE_CONFLICT` | 409 | La acción no aplica al estado (editar o enviar algo que no es borrador, cancelar algo cancelado) |
| `TRANSFER_ALREADY_RECEIVED` | 409 | Cancelar un traspaso ya recibido |
| `FOLIO_NUMBER_IN_USE` | 409 | La configuración volvería a emitir un folio que ya existe |
| `VERSION_CONFLICT` | 409 | `expectedVersion` desactualizada |
| `IDEMPOTENCY_KEY_REUSED` | 409 | Mismo key con otro cuerpo |
| `IDEMPOTENCY_KEY_IN_FLIGHT` | 409 | El mismo key se está procesando en otra petición; reintentar |

- El cuerpo de error es `{ statusCode, error }`, más `details` solo en `TRANSFER_INSUFFICIENT_STOCK`.
- El estado gana sobre la versión: enviar un traspaso ya enviado responde `TRANSFER_STATE_CONFLICT` aunque la `expectedVersion` también esté vieja.
- Códigos de T2 (en desarrollo): `TRANSFER_NOT_DESTINATION` (403), `TRANSFER_LINE_NOT_FOUND` (400), `TRANSFER_SURPLUS_NOTE_REQUIRED` (400), `TRANSFER_DESTINATION_PRODUCT_INVALID` (400), `TRANSFER_NO_SHORTAGE` (409).

## 10. Recepción en el destino — **en desarrollo (T2)**

Esta sección es el contrato acordado para T2. Todavía no está implementado.

- Solo el destino recibe (`403 TRANSFER_NOT_DESTINATION` si lo intenta el origen), y solo desde `SENT`.
- **Una sola recepción por traspaso**, con la cantidad recibida de cada línea.

### 10.1 Propuesta: `GET /inventory/transfers/:id/receive-preview`

Devuelve, por línea, qué producto del destino se propone y por qué:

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
        "matchedBy": "LINK | BARCODE | SKU | NONE",
        "productId": "uuid | null",
        "variantId": "uuid | null",
        "productName": "Croquetas Adulto 15 kg"
      },
      "lots": [{ "lotNumber": "L-ENE", "expirationDate": "2027-01-31", "quantity": 2 }],
      "warnings": ["DESTINATION_WITHOUT_LOTS"]
    }
  ]
}
```

- Orden de búsqueda: un **vínculo guardado** (producto / variante del origen → destino) → **código de barras** → **SKU** → si nada coincide, `mode: COPY` con `matchedBy: NONE` (se creará una copia).
- La copia lleva nombre, descripción, categoría, marca, unidad, clave SAT, impuestos, ejes y variantes, listas de precios (si `copyPrices`), costo e imágenes (por URL), empieza con cantidad 0 y conserva las banderas de visibilidad del origen.
- El usuario puede elegir otro producto del destino (`mode: PICK`).
- Con `copyPolicy: AUTO` la recepción puede enviarse directamente con la propuesta.

### 10.2 Recibir: `POST /inventory/transfers/:id/receive`

```json
{
  "expectedVersion": 2,
  "lines": [
    {
      "lineId": "uuid",
      "receivedQuantity": 6,
      "surplusNote": null,
      "destination": { "mode": "MATCH | COPY | PICK", "productId": "uuid", "variantId": null }
    }
  ]
}
```

- Una entrada por cada línea del traspaso.
- `destination.mode`:
  - `MATCH`: el producto propuesto por el preview (`productId` / `variantId` del preview).
  - `COPY`: crear la copia (sin `productId`).
  - `PICK`: otro producto del destino elegido por el usuario (`productId`, y `variantId` si tiene variantes).
- La elección se guarda como **vínculo** para el próximo traspaso del mismo producto.
- **Lotes:** el número de lote y la caducidad viajan con la línea. Se suman al lote del destino con el mismo número, o se crea. Si el producto del destino no maneja lotes, las unidades entran como stock sin lote y la respuesta trae un aviso.
- **Costo:** se aplica `costPolicy` del destino con el costo neto del origen.
- **Diferencias:**
  - **Sobrante** (`receivedQuantity` > `quantity`): permitido, con `surplusNote` obligatorio (`400 TRANSFER_SURPLUS_NOTE_REQUIRED`).
  - **Faltante** (`receivedQuantity` < `quantity`): queda como faltante en la línea y el traspaso queda `RECEIVED_WITH_DIFFERENCES` hasta que el origen lo resuelva.
  - Sin diferencias: `RECEIVED`.
- **Efecto:** filas `TRANSFER_IN` en el destino; `receivedAt` y `receivedBy` en el traspaso.
- La respuesta es el traspaso completo; cada línea suma `receivedQuantity`, `shortageQuantity`, `surplusQuantity`, `surplusNote`, `destinationProductId`, `destinationVariantId` y `shortageResolution`.

### 10.3 Resolver un faltante: `POST /inventory/transfers/:id/resolve-shortage`

```json
{ "expectedVersion": 3, "lineId": "uuid", "action": "RETURN_TO_SOURCE | WRITE_OFF", "reason": "Se quedó en el camión" }
```

- Solo el origen, con `resolve:BranchTransfer`, en un traspaso `RECEIVED_WITH_DIFFERENCES`.
- `RETURN_TO_SOURCE`: las unidades faltantes vuelven al stock del origen (`TRANSFER_SHORTAGE_RETURN`).
- `WRITE_OFF`: se dan por perdidas (un ajuste con motivo, sin regresar stock).
- `reason` es obligatorio.
- Cuando no queda ningún faltante sin resolver, el traspaso pasa a `RECEIVED`.

### 10.4 Avisos

- Al enviar, se avisa a quienes tienen `receive:BranchTransfer` en el destino.
- Al recibir con diferencias, se avisa a quienes tienen `send:BranchTransfer` en el origen.

## 11. Notas para el frontend

- **Menú:** «Traspasos» dentro de Inventario, con dos pestañas: «Enviados» (`role=sent`) y «Por recibir» (`role=incoming`).
- **Atorados:** resaltar las filas con `stale: true` (o filtrar con `stale=true`), por ejemplo «Enviado hace 5 días».
- **Nuevo traspaso:** elegir el destino con `GET /inventory/branches` y los productos con el buscador de productos de la sucursal. Para lotes a mano, `GET /inventory/products/:id/stock` trae los lotes y su caducidad.
- **Al enviar,** si llega `TRANSFER_INSUFFICIENT_STOCK`, marcar cada línea de `details.shortages` con su disponible y dejar editar el borrador.
- **Recuperar:** el botón «Cancelar envío» en un traspaso `SENT` propio pide el motivo.
- **Destino:** un traspaso `INCOMING` en `SENT` muestra «Recibir» (T2). Mientras T2 no esté, solo lectura.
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

# 79 — Mover una venta a otra sucursal

Estado: **fases 1, 2 y 3 implementadas** (elegibilidad, vista previa, búsqueda de productos del destino para «Vincular con uno existente» (§3.1), mover con la caja de origen abierta (detalle en §11, con cancelar o volver a mover una venta que llegó movida) y **con la caja de origen ya en arqueo o cerrada** como corrección posterior al corte, con su vista en el corte y en la caja (§6, §7.1, §11)). **Fase 4 implementada** (§7.2): `movedTo` / `movedFrom`, lista con estado y filtro `MOVED`, reportes sin doble conteo, ticket de la venta movida, aviso `SALE_MOVED`, eventos `SALE_MOVED_OUT` / `SALE_MOVED_IN` en el historial (`timeline`) de la venta, otra sucursal en los movimientos de caja, el límite de días para corregir una caja cerrada (`CLOSED_TILL_TOO_OLD`, ajuste `saleMoveClosedTillCorrectionMaxDays` de `/tenants/:tenantId/pos-settings`) y la variante del destino elegida a mano en «Vincular con uno existente» (`targetVariantId`, §4, §11). Origen: `frontend-houndfe-move-sale/odd/tasks/move-sale.md` (S1-S8, decisiones del dueño del 2026-12-11 y 2026-12-14).

Para corregir una venta registrada en la sucursal equivocada. Decisiones del dueño: **se corrige todo** (stock, dinero, folio, cliente) en una sola operación de todo o nada; el dinero entra a una **caja abierta del destino** que elige la persona; **folio nuevo** en el destino y la venta original queda como «Movida a…»; un producto no vinculado se **copia o se vincula** ahí mismo; el stock del destino **puede quedar negativo con aviso**; las ventas complejas se **bloquean con el motivo en palabras**; motivo obligatorio y rastro visible en las dos sucursales.

## 1. Cómo funciona

Mover **no cambia de sucursal la venta original** (cada sucursal es independiente): en una sola transacción,
1. la venta original pasa al estado nuevo `MOVED` («Movida a Norte — folio A-202612-000045»), con su stock devuelto a la sucursal de origen y su dinero sacado de la caja de origen;
2. se crea en el destino una venta **confirmada** nueva, con folio del destino, las mismas líneas (con los productos de allá), **los mismos precios, descuentos y pagos**, y el dinero entra a la caja abierta elegida;
3. las dos ventas quedan ligadas (`movedTo` / `movedFrom`) y se registra quién, cuándo y por qué.

Si cualquier paso falla, no cambia nada.

## 2. Elegibilidad

`GET /sales/:id/move/eligibility?targetTenantId=` (sin `targetTenantId`: solo los bloqueos propios de la venta y la lista de destinos).

```json
{
  "canMove": false,
  "blockers": [ { "code": "HAS_REFUNDS", "message": "La venta tiene un reembolso registrado." } ],
  "targets": [ { "tenantId": "norte", "name": "Norte", "canMoveHere": true, "blockers": [] },
               { "tenantId": "sur", "name": "Sur", "canMoveHere": false, "blockers": [ { "code": "NO_OPEN_TILL_AT_TARGET", "message": "…" } ] } ]
}
```

- `targets`: sucursales activas donde la persona es miembro con el permiso `move:Sale`, sin contar la actual.
- Bloqueos de la venta (no dependen del destino):

| Código | Motivo |
|---|---|
| `NOT_CONFIRMED` | borrador |
| `CANCELED` / `ALREADY_MOVED` | cancelada o ya movida |
| `INVOICED` | tiene factura (cuando exista facturación, doc 77) |
| `HAS_REFUNDS` | tiene reembolsos o devoluciones |
| `NOT_FULLY_PAID` | tiene saldo pendiente (crédito o pago parcial) |
| `HAS_LATER_PAYMENTS` | tiene abonos o «Cobrar todo» posteriores al cobro |
| `STORE_CREDIT_PAID` | se pagó (en parte) con saldo a favor |
| `IN_FULFILLMENT` | es pedido con envío, entrega a domicilio, ruta, «recoger en tienda» o apartado (stock al entregar) |
| `HAS_LOTS` / `HAS_BULK` | lleva productos con lotes o a granel |
| `HAS_BACKORDERS` | usó pedidos por reposición |
| `PENDING_REQUESTS` | tiene comprobantes o solicitudes del bot sin resolver |
| `CLOSED_TILL_TOO_OLD` | (fase 4) el dinero está en una caja cuyo corte (o arqueo) es más viejo que el límite de la sucursal de origen (`saleMove.closedTillCorrectionMaxDays`, 30 días por omisión; §7.2). El mensaje dice el límite: «… hace más de 30 días (límite de la sucursal) …» |
| `NO_PERMISSION` | falta `move:Sale` en la sucursal actual |

Respuestas del FE (2026-12-14) incorporadas: folios en el kardex, `expiresAt`, `changed` en `CONFLICT`, `LINK_EXISTING` libre, candidatos de cliente, idempotencia, ticket, aviso y diferencia informativa.

- Bloqueos del destino: `NOT_A_MEMBER`, `NO_PERMISSION` (falta `move:Sale` allá), `TARGET_INACTIVE`, `SAME_BRANCH`, `NO_OPEN_TILL_AT_TARGET` (ninguna caja abierta en el destino donde la persona pueda registrar).
- **Avisos** (fase 3; nunca bloquean): `warnings: [{ "code": "POST_CLOSE_CORRECTION", "message": "…" }]` (misma forma que un bloqueo) cuando alguna caja que guarda el dinero de la venta ya está **en arqueo o con el corte cerrado**: el dinero saldrá de ella como corrección posterior al corte (§6). Sin aviso: `warnings: []`. La caja de origen cerrada **no es un bloqueo** (no existe código de bloqueo para eso).

## 3. Vista previa

`POST /sales/:id/move/preview` `{ "targetTenantId": "norte" }` → sin efectos:

```json
{
  "token": "…",
  "expiresAt": "2026-12-14T20:10:00.000Z",
  "nextFolio": "A-202612-000045",
  "lines": [
    { "lineId": "…", "name": "Croquetas 2kg", "quantity": 2, "totalCents": 50000,
      "target": { "status": "LINKED", "productId": "…", "variantId": null, "stockOnHand": 1, "stockAfter": -1, "negativeWarning": true } },
    { "lineId": "…", "name": "Collar M",
      "target": { "status": "NOT_LINKED", "options": ["COPY", "LINK_EXISTING"],
                  "candidates": [ { "productId": "…", "name": "Collar M", "sku": "…", "matchedBy": ["SKU"] } ] } }
  ],
  "customer": { "status": "LINKED" | "NOT_LINKED" | "NONE", "targetCustomerId": "…" | null, "name": "Roberto Pérez",
                "options": ["LINK_EXISTING", "COPY", "NO_CUSTOMER"],
                "candidates": [ { "customerId": "…" | null, "customerName": "Roberto P.", "matchedBy": ["PHONE"], "linkable": true, "matchToken": "…" } ] },
  "payments": [
    { "paymentId": "…", "method": "CARD_DEBIT", "amountCents": 50000, "originMethodName": "Terminal EVO",
      "targetMethodOptions": [ { "paymentMethodId": "…", "name": "Terminal EVO", "type": "CARD_DEBIT", "suggested": true },
                               { "paymentMethodId": "…", "name": "Clip", "type": "CARD_DEBIT", "suggested": false } ] },
    { "paymentId": "…", "method": "CASH", "amountCents": 20000 }
  ],
  "originTill": { "cashSessionId": "…", "status": "OPEN" | "CLOSED", "registerName": "Caja 1" },
  "warnings": ["NEGATIVE_STOCK", "POST_CLOSE_CORRECTION"],
  "targetTills": [ { "cashSessionId": "…", "registerName": "Caja 1", "openedBy": "Ana" } ],
  "totals": { "totalCents": 70000 }
}
```
- Productos: vinculados por el grupo de productos vinculados (doc 75); si no, `NOT_LINKED` con `COPY` (copia vinculada, **sin stock**, doc 75 §4) o `LINK_EXISTING` (candidatos por SKU y código de barras, §6.1 del doc 75). Variantes: se usa el vínculo de variantes; si la variante no está vinculada, mismo tratamiento.
- Stock: lo que hay en el destino y cómo queda; si queda negativo, `negativeWarning: true` (se permite).
- Cliente: el vinculado allá (doc 76), o `COPY` (copia vinculada, doc 76 §4) o `NO_CUSTOMER`.
- Pagos: el efectivo va al efectivo de la caja destino; cada pago con tarjeta o transferencia necesita un método del catálogo del destino. `targetMethodOptions` trae **todos** los métodos activos del destino que se pueden elegir para ese pago (id, nombre, tipo) y marca uno `suggested` (mismo nombre, si no, mismo tipo), para mostrar el selector sin otra llamada.
- Cliente: `candidates` usa la misma regla que la revisión de duplicados (doc 76 §5.1: teléfono o correo, con `linkable` y `matchToken`; sin acceso allá, nombre y sucursal). Con `LINK_EXISTING` se vincula a uno de ellos.
- `LINK_EXISTING` de productos acepta **cualquier** producto del destino que la persona pueda leer (no solo `candidates`); se valida con las reglas de vínculo del doc 75 §6.2 (si no se puede, 400 `RESOLUTION_INVALID` con el motivo). Para buscarlo: §3.1.
- Tarjeta y transferencia (**decidido por el dueño, 2026-12-14:** «Pasa a un método de Norte, elegible (Recomendado)»): el pago queda registrado con el método del destino que elija la persona (viene preseleccionado el equivalente sugerido). El FE agrega una nota de que el depósito llegó donde se cobró.
- `originTill.status`: `CLOSED` también cuando la caja está en arqueo (congelada) aunque todavía no se haya cerrado el corte. `warnings` (orden alfabético): `NEGATIVE_STOCK` (algún stock del destino queda negativo) y `POST_CLOSE_CORRECTION` (fase 3: alguna caja que guarda el dinero de la venta ya está en arqueo o cerrada — la de `originTill` u otra, si el dinero quedó en dos cajas —; el dinero saldrá de ella como corrección posterior al corte, §6). Ninguno bloquea.
- `token`: cambia si cambia algo de lo mostrado (venta, stock, vínculos, cliente, cajas, métodos). Válido 15 minutos; `expiresAt` dice hasta cuándo, para mostrar «Revisar de nuevo» antes de mover. Si la caja de origen empieza su arqueo (o se cierra) después de la vista previa, mover responde 409 `CONFLICT` con `changed: ["TILLS"]`: la nueva vista previa ya trae `CLOSED` y el aviso.

## 3.1 Buscar un producto del destino («Vincular con uno existente»)

`GET /sales/:id/move/target-products?targetTenantId=norte&q=croq&cursor=&limit=20` → sin efectos, `Cache-Control: no-store`.

- **Permisos**: `move:Sale` en la sucursal de la sesión (origen, ruta) y, en el destino, ser miembro activo con `read:Product`. La venta debe ser de la sucursal de la sesión.
- **`q`** (obligatorio): se recorta; de 1 a 100 caracteres. Busca como «contiene», sin distinguir mayúsculas ni acentos (`champu` encuentra «Champú»), en el **nombre del producto**, el **nombre de la variante**, el **SKU** y el **código de barras**. `%` y `_` son literales.
- **`limit`**: entero de 1 a 50 (por omisión 20). **`cursor`**: el `nextCursor` de la página anterior (opaco; mandar el mismo `q`, `targetTenantId` y `limit`).
- **Qué filas salen**: solo productos del destino que una resolución `LINK_EXISTING` acepta: no archivados, sin lotes y que no se venden a granel (los mismos que bloquearían con `TARGET_ARCHIVED` / `TARGET_LOTS` / `TARGET_BULK`). Un producto **sin variantes** es una fila (`variantId: null`); un producto **con variantes** sale como una fila **por variante** (nunca como fila propia), con el SKU, código y stock de la variante. Nunca salen productos de la sucursal de origen ni de otra sucursal.
- **Orden estable**: nombre del producto, luego nombre de la variante (la fila sin variante primero), luego id.

```json
{
  "items": [
    { "productId": "…", "name": "Croquetas 2kg", "variantId": null, "variantName": null,
      "sku": "CRO-2", "barcode": "7501000000001", "linked": true, "stock": 3 },
    { "productId": "…", "name": "Collar", "variantId": "…", "variantName": "M",
      "sku": "COL-M", "barcode": null, "linked": false, "stock": 5 }
  ],
  "nextCursor": "WyJDb2xsYXIiLCJNIiwi4oCmIl0" | null
}
```

- **`linked`** (misma regla que `candidates[].linked` de la vista previa): `true` si ese producto (fila sin variante) ya pertenece a un grupo de productos vinculados del doc 75, o si esa variante (fila de variante) ya tiene vínculo de variante — con cualquier sucursal, no solo con el origen. Es un aviso: elegirlo puede terminar en 400 `RESOLUTION_INVALID` con `GROUP_CONFLICT` / `ALREADY_LINKED` al mover (reglas del doc 75 §6.2) si su grupo ya tiene otro producto de la sucursal de origen. Si es el mismo grupo del producto de la línea, la línea ya habría salido `LINKED` en la vista previa.
- **`stock`**: existencia actual en el destino (con signo: puede ser negativa); `null` si el producto no lleva stock (servicio o «no usar stock»).
- `nextCursor: null` = última página.

**Errores** (misma forma que el resto: `{ statusCode, error, code, message }`, con `error` = `code`):

| HTTP | `code` | Cuándo |
|---|---|---|
| 400 | `INVALID_ARGUMENT` | `q` vacío (tras recortar) o de más de 100, `limit` fuera de 1–50 o no entero, `cursor` inválido |
| 400 | (validación) | falta `targetTenantId`, o valores crudos muy largos (`q` > 500, `cursor` > 2048, `limit` > 8 caracteres) |
| 400 | `SAME_BRANCH` | `targetTenantId` es la sucursal de la sesión |
| 403 | — | falta `move:Sale` en la sucursal de la sesión (guard) |
| 403 | `NOT_A_MEMBER` | la persona no es miembro del destino (o no existe; no se revela) |
| 403 | `TARGET_INACTIVE` | la sucursal destino está inactiva |
| 403 | `NO_PERMISSION` | falta `read:Product` en el destino |
| 404 | `SALE_NOT_FOUND` | la venta no es de la sucursal de la sesión |

Orden de las comprobaciones: `q`/`limit`/`cursor` → venta → misma sucursal → acceso al destino; no se lee nada del destino antes de pasar todas.

## 4. Mover

`POST /sales/:id/move` (con `Idempotency-Key`):
```json
{ "targetTenantId": "norte", "targetCashSessionId": "…", "reason": "Se registró en Centro por error",
  "token": "…",
  "productResolutions": [ { "lineId": "…", "mode": "COPY" }, { "lineId": "…", "mode": "LINK_EXISTING", "targetProductId": "…", "targetVariantId"?: "…" } ],
  "customerResolution": { "mode": "LINKED" | "LINK_EXISTING" | "COPY" | "NO_CUSTOMER", "targetCustomerId"?: "…", "matchToken"?: "…" },
  "paymentMethodResolutions": [ { "paymentId": "…", "targetPaymentMethodId": "…" } ] }
```
- `reason` obligatorio (3–500 caracteres).
- `targetVariantId` (opcional, fase 4): solo con `LINK_EXISTING` en una línea **con variante**: la variante de `targetProductId` con la que se empareja la variante de la línea (como `PUT /products/:id/linked/variants`). Sin él, todo igual que antes (la variante debe quedar emparejada por el vínculo automático; si no, `VARIANT_NOT_LINKED`). Reglas en §11.
- Todo en una transacción: copias o vínculos de productos y cliente pedidos, stock (§5), dinero (§6), folio, venta nueva, estado `MOVED`, auditoría. `201` → `{ "originSaleId", "targetSaleId", "targetFolio", "warnings": ["NEGATIVE_STOCK"] }`.
- Idempotencia: repetir con el mismo `Idempotency-Key` después de un movimiento exitoso devuelve **el mismo `201`**. Tras un corte de red, la forma de confirmar es `GET /sales/:id` (`movedTo`).
- Errores: 409 `CONFLICT` con `changed: ["SALE" | "STOCK" | "LINKS" | "CUSTOMER" | "TILLS" | "METHODS"]` (qué parte cambió, para marcar esas secciones «Cambió»; la persona vuelve a ver la vista previa), 409 `TARGET_TILL_CLOSED`, 409 `ALREADY_MOVED`, 422 con los códigos de §2, 400 `RESOLUTION_REQUIRED` (falta resolver una línea, el cliente o un método de pago), 409 `CONCURRENT_UPDATE_CONFLICT` (reintentar). Lista completa y formas exactas en §11.

## 5. Stock y kardex
- Origen: cada línea **devuelve** su stock (como al cancelar), con movimiento nuevo `SALE_MOVE_RETURN` («Venta movida a Norte · A-…»).
- Destino: se descuenta con movimiento `SALE_MOVE_SALE` («Venta movida desde Centro · A-…»). **Puede quedar negativo** (solo en esta operación); queda el aviso en la respuesta y en el kardex.
- Cada fila del kardex (de los dos lados) trae `move: { originTenantId, originBranchName, originFolio, targetTenantId, targetBranchName, targetFolio }` para mostrar el otro folio como línea secundaria.
- Al devolver stock en el origen corren las reglas de siempre (p. ej. asignar pedidos por reposición pendientes).

## 6. Dinero y cajas
- Destino: entra a la caja abierta elegida, por método, con un movimiento nuevo `SALE_MOVED_IN` (aparece en el corte del destino como «Venta movida desde Centro»).
- Origen, **caja abierta**: sale con `SALE_MOVED_OUT` por método («Venta movida a Norte»).
- Origen, **caja ya cerrada** («Corrige todo»): el corte no se reabre ni cambia su foto. La salida se registra como **corrección posterior al corte** ligada a esa caja (`SALE_MOVED_OUT` con `afterClose: true`), con motivo, quién y cuándo. El corte muestra su foto original más una sección «Correcciones después del corte», así la diferencia que se vio al cerrar queda explicada sin reescribir la historia.
- **Fase 3 (implementada):** «caja ya cerrada» incluye la caja **en arqueo** (conteo empezado, declarada o lista para cerrar): su efectivo esperado ya se congeló al empezar el conteo, así que también recibe la salida como corrección posterior. Se decide por caja, bajo el bloqueo de la caja: el dinero de cada pago sale de la caja donde está (la del cobro, o — venta que llegó movida — la caja donde entró con `SALE_MOVED_IN`); si la venta tiene dinero en una caja abierta y en otra cerrada, cada fila va a la suya (normal en la abierta, corrección en la cerrada). No cambia: la foto guardada del corte (esperado, declarado, verificado, diferencias, folio, líneas de venta, datos del PDF), el estado y las fechas de la caja ni su efectivo esperado. El destino no cambia: entra a una caja **abierta** de la persona.
- **Permisos (fase 3):** los mismos que con la caja abierta (§8, §11): `move:Sale` en las dos sucursales; ningún permiso extra para corregir una caja cerrada (puede ser de otro cajero, como con la caja abierta).
- **Límite de días (fase 4, decisión del dueño 2026-12-14):** cada sucursal decide cuántos días después del corte se puede todavía corregir una caja moviendo una venta: `saleMove.closedTillCorrectionMaxDays`, **30 por omisión**, `null` = sin límite (0–3650). Cuenta el límite de la sucursal **de origen** (la de la caja), desde el `closedAt` de la caja (o su `frozenAt` si sigue en arqueo), en bloques de 24 horas (§7.2). Más viejo → bloqueo `CLOSED_TILL_TOO_OLD` en elegibilidad, vista previa (422 `MOVE_BLOCKED`) y otra vez al mover, bajo los bloqueos (si el dueño baja el límite entre la vista previa y el movimiento, el movimiento responde 422). Quien puede corregir: cualquiera con `move:Sale` (sin permiso extra).
- **Mover y cerrar a la vez:** empezar el conteo, cerrar el corte y mover toman el mismo bloqueo de la caja, así que van uno después del otro: si el movimiento va primero en una caja abierta, sus filas son normales y el conteo las incluye; si el conteo empieza primero, la vista previa anterior ya no vale (`CONFLICT` `TILLS`) y el siguiente movimiento es corrección. Con la caja ya en arqueo, cerrar antes o después del movimiento da lo mismo: la fila es corrección, la foto del corte no la incluye y la lectura del corte la muestra.
- **Efectivo esperado:** con la caja de origen abierta, el efectivo esperado del origen baja y el del destino sube por el monto en efectivo movido (decisión del dueño: el dinero pasa a la caja del destino). La persona que mueve debe asegurarse de que el efectivo físico esté donde dice el registro: si quedó en el cajón del origen, se lleva al del destino. Con la caja de origen cerrada, la corrección posterior no cambia el efectivo esperado de ese corte (la foto queda igual) y solo suma en el destino.
- En el corte cerrado se devuelven las dos cosas: la lista de correcciones y una «diferencia con correcciones», marcada como **informativa** (la diferencia oficial del corte no cambia).

## 7. Lecturas
- **Venta original `MOVED`**: `GET /sales/:id` sigue devolviendo sus líneas y pagos tal como eran, **solo lectura** (no se puede editar, cobrar, cancelar ni volver a mover). Su deuda queda en 0 (solo se mueven ventas pagadas completas).
- **Reportes que cambian**: las ventas `MOVED` quedan fuera de los totales e indicadores del origen (resumen de ventas de la sucursal, serie de ventas, reporte del vendedor y analíticas que hoy cuentan `CONFIRMED`/`CANCELED`); la venta nueva cuenta en el destino. La lista de ventas las muestra con estado `MOVED` y filtro propio.
- **Correcciones en el corte**: se leen en el detalle de la caja y del corte existentes (fase 3, forma exacta en §7.1).
- `GET /sales/:id`: `movedTo` (en la original) / `movedFrom` (en la nueva): `{ tenantId, branchName, saleId|null, folio, by: { userId, name }, at, reason }`. `saleId` solo con `read:Sale` en esa sucursal. Forma exacta y reglas: §7.2.
- Estado `MOVED` en la lista de ventas y en el filtro de estado. Las ventas `MOVED` no cuentan en reportes de ventas del origen (como las canceladas, pero aparte); la venta nueva cuenta en el destino con su **fecha original de venta** (`confirmedAt` original) y la fecha de movimiento aparte.
- Historial (`timeline` de `GET /sales/:id`): evento `SALE_MOVED_OUT` en la venta original (a dónde se fue) y `SALE_MOVED_IN` en la venta nueva (de dónde vino); una venta que llegó movida y se volvió a mover trae los dos, en orden de hora. Cada evento: `{ type, at, by: { userId, name }, reason, to | from: { tenantId, branchName, folio, saleId|null } }`, con los mismos datos y reglas que `movedTo` / `movedFrom` (`saleId` solo con `read:Sale` allá). Forma exacta: §7.2.
- Aviso interno tipo `SALE_MOVED` a quienes tienen `move:Sale` en cada una de las dos sucursales (por defecto, gerentes) y, en el origen, a la persona dueña de la caja de la que salió el dinero: «Venta A-… movida de Centro a Norte (folio nuevo A-…) por Ana · Motivo: …». Reglas exactas: §7.2.
- Ticket: la venta original se puede seguir imprimiendo, con la marca «Movida a Norte — folio A-…»; la venta nueva tiene su propio ticket con su folio y «Movida desde Centro — folio A-…».

## 7.1 Correcciones después del corte (fase 3)

Sin endpoints nuevos: los de siempre traen dos campos nuevos **al lado** de la foto del corte (nunca dentro de `snapshot`, que sale tal como se guardó).

`GET /cash-closings/:id` (`read:CashClosing`, mismas reglas de visibilidad):

```json
{
  "id": "…", "sessionId": "…", "folio": "CC-000124", "createdAt": "…",
  "snapshot": { "…": "la foto del corte, sin cambios" },
  "postCloseCorrections": [
    { "movementId": "…", "kind": "SALE_MOVED_OUT",
      "saleId": "…", "saleFolio": "A-202612-000010",
      "target": { "tenantId": "…", "branchName": "Norte", "saleFolio": "A-202612-000045" },
      "method": "CASH", "channelKey": "CASH", "channelLabel": "Efectivo",
      "amountCents": 39000, "deltaCents": -39000,
      "by": { "userId": "…", "name": "Ana" },
      "at": "2026-12-14T20:05:00.000Z",
      "reason": "Se registró en Centro por error" }
  ],
  "differenceWithCorrections": {
    "informative": true,
    "expectedCashCents": 39000,
    "correctionsCashCents": -39000,
    "expectedCashWithCorrectionsCents": 0,
    "differenceCents": -39000,
    "differenceWithCorrectionsCents": 0,
    "channels": [
      { "channelKey": "CASH", "channelLabel": "Efectivo", "method": "CASH",
        "differenceCents": -39000, "correctionsCents": -39000, "differenceWithCorrectionsCents": 0 }
    ]
  }
}
```

- `postCloseCorrections`: una fila **por pago** movido (una venta con tarjeta y efectivo da dos filas), de la más antigua a la más nueva. `saleId` / `saleFolio`: la venta de **esta** sucursal (ahora `MOVED`). `target`: sucursal destino y el folio nuevo allá (sin id de la venta del destino; eso llega con `movedTo` en la fase 4). `amountCents` positivo (lo que salió de la caja, efectivo ya sin el cambio); `deltaCents` como se registró (negativo). `method` / `channelKey` / `channelLabel`: el canal del pago en el corte. `by`: quién movió; `at`: cuándo; `reason`: el motivo del movimiento. Cualquier dato que no se pueda resolver sale `null` (nunca se inventa). Sin correcciones: `[]`.
- `differenceWithCorrections` (**informativa**, la diferencia oficial del corte no cambia): `differenceCents` = declarado − esperado del efectivo tal como se cerró; `correctionsCashCents` = suma de las correcciones en efectivo (negativa); `differenceWithCorrectionsCents` = `differenceCents − correctionsCashCents` (p. ej. faltaron $390 al cerrar porque el efectivo estaba en Norte → con la corrección, sin diferencia). `channels`: lo mismo por canal del corte (y una fila más por un canal que solo aparece en las correcciones, con `differenceCents: 0`). `null` cuando no hay correcciones.
- `GET /cash-closings/:id/pdf`: el PDF del corte imprime la foto igual que antes y, solo si hay correcciones, una sección «Correcciones después del corte» (venta, «Movida a Norte · A-…», hora, método, quién, motivo, monto) con la fila «Diferencia con correcciones» marcada informativa.
- `GET /cash-sessions/:id` (detalle de la caja): `postCloseCorrections` con la misma forma (`[]` en la vista a ciegas del cajero durante su conteo), y cada movimiento que es corrección trae `afterClose: true` (los demás no traen la clave). El efectivo esperado de la caja sigue siendo el congelado.
- La foto del corte (`snapshot.sales`) nunca incluye una corrección, aunque la caja se cierre después del movimiento (caja en arqueo): la línea de la venta queda como se cobró y la corrección aparece aparte.

## 7.2 Fase 4 implementada — lecturas, lista, reportes, ticket, avisos

**`GET /sales/:id`** — dos llaves nuevas, siempre presentes (`null` si la venta nunca se movió):

```json
"movedTo":   { "tenantId": "norte", "branchName": "Norte", "saleId": "…" | null, "folio": "A-202612-000045",
               "by": { "userId": "…", "name": "Ana" }, "at": "2026-12-14T20:05:00.000Z", "reason": "Se registró en Centro por error" },
"movedFrom": null
```
- `movedTo` en la venta original (`MOVED`): a dónde se fue; `movedFrom` en la venta nueva: de dónde vino. Una venta que llegó movida y se volvió a mover (Centro → Norte → Sur) trae **las dos** en Norte.
- De la otra sucursal solo salen su id y nombre, el folio de la otra venta, quién, cuándo y el motivo; nunca otros datos de esa venta. `saleId` (para «Ver en Norte») solo si la persona es miembro de esa sucursal con `read:Sale` **allá**; si no, `null` (el nombre y el folio sí salen). `name` de quién movió y `branchName`: `null` si no se pueden resolver.

**Historial** (`timeline` de `GET /sales/:id`, T4b) — dos tipos de evento nuevos, armados con los mismos `movedTo` / `movedFrom` (mismos datos, mismo `saleId` / `null`, sin otra lectura de la otra sucursal):

```json
{ "type": "SALE_MOVED_OUT", "at": "2026-12-14T20:05:00.000Z",
  "by": { "userId": "…", "name": "Ana" }, "reason": "Se registró en Centro por error",
  "to": { "tenantId": "norte", "branchName": "Norte", "folio": "A-202612-000045", "saleId": "…" | null } }
{ "type": "SALE_MOVED_IN", "at": "2026-12-14T20:05:00.000Z",
  "by": { "userId": "…", "name": "Ana" }, "reason": "Se registró en Centro por error",
  "from": { "tenantId": "centro", "branchName": "Centro", "folio": "A-202612-000010", "saleId": "…" | null } }
```
- `SALE_MOVED_OUT` en la venta original (`MOVED`, cuando hay `movedTo`); `SALE_MOVED_IN` en la venta nueva (cuando hay `movedFrom`); Centro → Norte → Sur: Norte trae los dos. Van ordenados por `at` con el resto de los eventos (como siempre); si `SALE_MOVED_IN` tiene la misma hora que `SALE_REGISTERED` de la venta nueva, va después.
- Quién movió va en `by` (`name` puede ser `null`), no en `actor` como los demás eventos. Sin movimiento, no hay eventos nuevos.

**`GET /sales`** — las ventas `MOVED` siguen la regla de las canceladas: **no salen en la lista por omisión** (que solo trae `CONFIRMED`) y salen con `?status=MOVED` (se puede combinar: `?status=CANCELED,MOVED`), cada fila con `status: "MOVED"`. Nunca cuentan en `summary` / `counts` (KPIs de ventas confirmadas), ni siquiera con el filtro; `filterSummary` sí describe las filas filtradas (como con `CANCELED`). Un valor de estado desconocido → 400.

**Reportes (una venta movida cuenta una sola vez: en el destino, con su fecha original)** — revisados todos los totales de ventas:

| Total | Dónde | Venta `MOVED` (origen) | Venta nueva (destino) |
|---|---|---|---|
| Resumen y serie de ventas de la sucursal (`/analytics/sales/summary`, `/timeseries`) | cohorte `status IN (CONFIRMED, CANCELED)` | fuera (tampoco como devolución) | cuenta (es `CONFIRMED`, `confirmedAt` original) |
| Reporte del vendedor y su PDF (ventas, productos más vendidos, periodo anterior) | `status = CONFIRMED` / `CANCELED` aparte | fuera | cuenta si el vendedor es miembro del destino |
| KPIs de la lista de ventas, ventas por mes del cliente, métricas del cliente | `status = CONFIRMED` | fuera | cuenta |
| Estado de cuenta del cliente (PDF y masivo) | ventas `CONFIRMED`; **pagos: ahora sin los de ventas `MOVED`** (corregido en fase 4: antes el dinero salía en las dos sucursales) | fuera (ventas y pagos) | cuenta (sus pagos con la fecha del movimiento) |
| Corte de caja | movimientos de la caja (`SALE_MOVED_OUT` / `IN`, §6) | su dinero sale de la caja | entra a la caja del destino |
| Historial de pagos del cliente (`/customers/:id/payments`) | lista (no total), con el estado de cada venta | sale con `status: "MOVED"` y su `receiptPath` (ya se imprime) | sale normal |

**Ticket** — `GET /sales/:id/pdf` de una venta `MOVED` ya no responde 400: se imprime (A4 y ticket) con la marca **«Movida a Norte — folio A-202612-000045»**; la venta nueva lleva **«Movida desde Centro — folio A-202612-000010»** (las dos, en ese orden, si se volvió a mover). Borradores y canceladas siguen en 400 `SALE_NOT_CONFIRMED`.

**Aviso `SALE_MOVED`** (en la bandeja de avisos, sin correo): uno por sucursal y por movimiento (se escribe en la misma transacción del movimiento; repetir no duplica).
- Lo reciben quienes tienen `move:Sale` en esa sucursal (por omisión, gerentes) y, en el **origen**, la persona dueña de cada caja de la que salió el dinero (abierta o cerrada), aunque no tenga `move:Sale`, **solo mientras siga siendo miembro activo** de esa sucursal (miembro de la sucursal y usuario activo) cuando se escribe el aviso; si ya no lo es, no lo recibe.
- `title`: «Venta movida a otra sucursal» (origen) / «Venta movida desde otra sucursal» (destino). `body`: «Venta A-202612-000010 movida de Centro a Norte (folio nuevo A-202612-000045) por Ana · Motivo: …»; a la dueña de la caja se le agrega « · El dinero salió de tu caja.» o, si la caja ya estaba en arqueo o cerrada, « · El dinero salió de tu caja ya cortada: corrección posterior al corte (el corte no cambia).».
- `saleId` y `folio`: la venta de **esa** sucursal (la original en el origen, la nueva en el destino).

**Movimientos de caja** (`GET /cash-sessions/:id`, `movements[]`): cada fila `SALE_MOVED_OUT` / `SALE_MOVED_IN` trae `otherBranch: { tenantId, name }` (a dónde se fue / de dónde vino) y `otherFolio` (el folio de la venta allá); `null` si no se puede resolver. Las demás filas no traen esas llaves. Una caja abierta (sin arqueo) responde `postCloseCorrections: []` sin consultarlas (no puede tener).

**Foto del corte** (`snapshot.sales[].saleStatus`): queda el estado **como se cobró en esa caja**: `MOVED` solo si su salida (`SALE_MOVED_OUT`) entró en el corte; una venta movida mientras la caja estaba en arqueo y luego cerrada queda `CONFIRMED` en la foto (su salida es una corrección, §7.1).

**Ajuste de la sucursal** `saleMove.closedTillCorrectionMaxDays` (§6): en la API de ajustes del POS de cada sucursal, con la llave plana **`saleMoveClosedTillCorrectionMaxDays`**:
- `GET /tenants/:tenantId/pos-settings` (`read:PosSettings`) la trae siempre: `30` por omisión (también si la sucursal nunca guardó ajustes), `null` = sin límite.
- `PUT /tenants/:tenantId/pos-settings` (`update:PosSettings`, el de siempre): entero 0–3650 o `null`; si no se manda, no cambia. Cualquier otro valor (negativo, > 3650, decimal, texto) → 400.
- Se aplica en elegibilidad, vista previa y movimiento con el valor de la sucursal **de origen** de la caja.
- Los días se cuentan como **bloques de 24 horas** desde el `closedAt` de la caja (o su `frozenAt` si sigue en arqueo), no por fecha de calendario: con `30`, se puede corregir hasta exactamente 30 × 24 h después del corte; un instante más → `CLOSED_TILL_TOO_OLD`. Con `0`, solo en el mismo instante del corte (en la práctica, una caja ya cortada no se corrige).

## 8. Permisos
Clave nueva `move:Sale` (acción `move`, sujeto `Sale`), en **las dos** sucursales (origen y destino), más ser miembro de ambas. Se asigna de fábrica al rol Gerente.

## 9. Puntos abiertos (con propuesta)
1. **Precios y promociones distintos en el destino:** se conservan los precios, descuentos y promociones tal como se cobraron (propuesta del FE, aceptada). El uso de capacidad de una promoción queda en el origen.
2. **Impuestos:** se copian con las líneas (no hay factura posible: `INVOICED` bloquea).
3. **Pedidos con entrega, envío o «recoger en tienda»:** bloqueados en la primera versión (`IN_FULFILLMENT`), aunque no tengan guía comprada; se puede abrir después para pedidos sin guía.
4. **Caja de origen cerrada:** §6 (corrección posterior, sin reescribir el corte).
5. **Fecha de la venta nueva:** la original (la venta ocurrió ese día); el dinero entra a la caja de hoy como `SALE_MOVED_IN`.

## 10. Fases
1. Modelo (`SaleMove`, estado `MOVED`, movimientos de stock y caja nuevos), permiso, elegibilidad y vista previa.
2. Mover (todo o nada) con caja de origen abierta.
3. Caja de origen cerrada (corrección posterior al corte) y su vista en el corte.
4. Lecturas, lista y filtro, historial y avisos.

Riesgo alto (stock, dinero, folios): cada fase con verificación independiente y pruebas de concurrencia.

## 11. Fase 2 implementada — `POST /sales/:id/move`

Permiso de la ruta: `move:Sale` en la sucursal de la sesión (origen). Dentro de la transacción se vuelve a comprobar todo: ser miembro activo y tener `move:Sale` en **las dos** sucursales, y cada bloqueo de §2.

**Cuerpo y respuesta**: como §4. `reason` se recorta y debe quedar entre 3 y 500 caracteres. `201` → `{ "originSaleId", "targetSaleId", "targetFolio", "warnings": [] }`, con `warnings` ⊂ `["IMAGES_NOT_COPIED", "NEGATIVE_STOCK"]` (orden alfabético; `IMAGES_NOT_COPIED`: un producto copiado tenía imágenes y la copia se hizo sin ellas, se pueden subir después). Cabecera `Cache-Control: no-store`.

**Resoluciones** (se validan contra lo que mostraría la vista previa en ese momento):
- Líneas `NOT_LINKED`: `COPY` (copia vinculada **sin stock y sin imágenes**, necesita `read:Product` en la sucursal actual y `create:Product` en el destino, como «Copiar a»; el costo solo con `read:ProductCost` en el origen) o `LINK_EXISTING` + `targetProductId` (cualquier producto del destino; necesita `read:Product` en el destino y `update:Product` en cada sucursal cuyo vínculo cambia, reglas del doc 75 §6.2). Las líneas de un mismo producto llevan la misma resolución. Una línea con variante necesita su variante emparejada en el destino.
- **Variante elegida a mano (fase 4)**: `LINK_EXISTING` acepta `targetVariantId` opcional. Al mover, después de vincular los productos, la variante de la línea se empareja con esa variante del destino **igual que `PUT /products/:id/linked/variants`** (doc 75 §6.3: mismas reglas de emparejado, `update:Product` en las dos sucursales, en la misma transacción del movimiento, con su registro `PAIR_VARIANTS` en el historial del vínculo); el stock se descuenta de esa variante. Si la variante de la línea ya estaba emparejada con otra variante del destino, el par se cambia a la elegida (como el PUT). Ya emparejadas entre sí: no cambia nada. Las líneas de una misma variante llevan el mismo `targetVariantId`. Rechazos, todos 400 `RESOLUTION_INVALID` con `field: "targetVariantId"` y `reason`:
  - `NOT_A_VARIANT_OF_TARGET`: no es una variante de `targetProductId` en el destino;
  - `NOT_A_VARIANT_LINE`: la línea no lleva variante;
  - `ONLY_WITH_LINK_EXISTING`: se mandó con `COPY`;
  - `VARIANT_ALREADY_LINKED_ELSEWHERE`: esa variante del destino ya está emparejada con otra variante del grupo (de esta u otra sucursal); el movimiento nunca le quita su par;
  - `CONFLICTING`: dos líneas de la misma variante con distinto `targetVariantId`; `INVALID`: valor vacío; `NO_PERMISSION`: falta `update:Product` en alguna de las dos sucursales; `NOT_LINKED` / `INVALID_PAIRING`: los productos no quedaron vinculados o el emparejado no es válido.
  Si algo se rechaza no queda nada escrito (ni el vínculo de productos). La vista previa y su `token` no cambian de forma; `targetVariantId` sí cuenta para la idempotencia (otro valor con la misma `Idempotency-Key` → 409 `IDEMPOTENCY_KEY_REUSED`).
- Líneas `LINKED`: no llevan resolución (si se manda → `RESOLUTION_INVALID`).
- Cliente `NOT_LINKED`: `COPY` (copia vinculada sin mascotas, necesita `read:Customer` en la sucursal actual y `create:Customer` en el destino, como «Copiar a»; los parecidos que mostró la vista previa quedan como «es otro cliente»), `LINK_EXISTING` + `targetCustomerId` **o** `matchToken` de los `candidates` (necesita `update:Customer` en el origen, doc 76 §5.2) o `NO_CUSTOMER`. Cliente `LINKED`: `LINKED` (por omisión) o `NO_CUSTOMER`. Sin cliente: nada o `NO_CUSTOMER`.
- Pagos: cada pago que no es efectivo necesita uno de **sus** `targetMethodOptions`; si no hay ninguno (o la persona no puede ver el catálogo del destino) → `RESOLUTION_REQUIRED`. El efectivo no lleva método.

**Errores**:

| HTTP | `code` | Cuándo / campos extra |
|---|---|---|
| 400 | `IDEMPOTENCY_KEY_REQUIRED` / `IDEMPOTENCY_KEY_TOO_LONG` | falta la cabecera `Idempotency-Key` / más de 200 caracteres |
| 400 | `INVALID_ARGUMENT` | `reason` fuera de 3–500 (o el cuerpo no cumple la forma) |
| 400 | `MOVE_TOKEN_INVALID` | el `token` no es de una vista previa |
| 400 | `RESOLUTION_REQUIRED` | `missing: { lines: [lineId…], customer: bool, payments: [paymentId…] }` — todo lo que falta de una vez |
| 400 | `RESOLUTION_INVALID` | `field` (`productResolutions` / `customerResolution` / `paymentMethodResolutions`) y `reason` (p. ej. `NO_PERMISSION`, `SKU_TAKEN`, `GROUP_CONFLICT`, `ALREADY_LINKED`, `TARGET_ARCHIVED`, `TARGET_LOTS`, `TARGET_BULK`, `VARIANT_NOT_LINKED`, `MATCH_TOKEN_EXPIRED`) |
| 404 | `SALE_NOT_FOUND` | la venta no es de la sucursal de la sesión |
| 409 | `ALREADY_MOVED` | ya se movió |
| 409 | `CONFLICT` | `changed: [...]` (§4) |
| 409 | `MOVE_TOKEN_EXPIRED` | pasaron los 15 minutos de `expiresAt` |
| 409 | `TARGET_TILL_CLOSED` | la caja elegida ya no está abierta o no es de la persona |
| — | ~~`ORIGIN_TILL_CLOSED_NOT_YET_SUPPORTED`~~ | **eliminado en la fase 3**: la caja de origen en arqueo o cerrada ya no se rechaza; el dinero sale como corrección posterior al corte (§6, §7.1). Ningún endpoint responde este código |
| 409 | `IDEMPOTENCY_KEY_REUSED` | esa `Idempotency-Key` ya se usó para otro movimiento (otra venta, otra persona u otro cuerpo), también si los dos envíos llegan a la vez |
| 409 | `CONCURRENT_UPDATE_CONFLICT` | otro cambio a la vez (bloqueo, interbloqueo, tiempo de espera de la transacción o del pool de conexiones); reintentar |
| 422 | `MOVE_BLOCKED` | `codes` / `blockers` de §2 |

**Idempotencia**: la misma `Idempotency-Key` con el mismo cuerpo (el `token` no cuenta) después de un éxito devuelve **el mismo `201`**; dos envíos simultáneos con la misma clave: uno mueve y el otro recibe el mismo `201`.

**Vista previa (cambios de la fase 2)**:
- Un producto vinculado del destino que está archivado, lleva lotes o se vende a granel bloquea con 422 `MOVE_BLOCKED` y `TARGET_PRODUCT_INACTIVE` / `TARGET_PRODUCT_HAS_LOTS` / `TARGET_PRODUCT_BULK` (mensaje con el nombre del producto). Esos productos tampoco salen como `candidates`.
- Sin `read:Product` en el destino: `stockOnHand` / `stockAfter` en `null` (sin aviso) y `candidates: []`. Sin `read:Sale` en el destino (la regla del catálogo del POS): `targetMethodOptions: []`.
- Los `candidates` de cliente se buscan solo en el destino (antes del tope de 20).

**Qué escribe** (una sola transacción en las dos sucursales; si algo falla no queda nada, ni copias ni vínculos):
- Venta nueva del destino: `CONFIRMED`, folio nuevo del destino, `confirmedAt` original, el mismo canal (`POS` / `ONLINE`), mismas líneas (precio, descuento, cantidad, nombre como se cobró), mismos totales, cambio y pagos (cada pago conserva los datos que traía; en tarjeta/transferencia solo cambia el método del catálogo por el del destino elegido); la registra la persona que mueve; el vendedor se conserva si es miembro del destino; sin promoción, mascota ni lista de precios del origen (una línea de recompensa 2x1 conserva su promoción para que su importe se siga leyendo igual).
- Stock: §5. Los movimientos `SALE_MOVE_RETURN` / `SALE_MOVE_SALE` traen en el kardex (`GET /inventory/movements`) `move: { originTenantId, originBranchName, originFolio, targetTenantId, targetBranchName, targetFolio }` **del movimiento de esa fila** (una venta que llegó movida y se vuelve a mover tiene las dos: la fila `SALE_MOVE_SALE` con el movimiento por el que llegó y la `SALE_MOVE_RETURN` con el que se fue); las demás filas no traen `move`. Las alertas de stock bajo corren de los dos lados como en una venta y una cancelación: la devolución del origen puede re-armar su alerta y el descuento del destino puede dispararla (`stock.low.detected`). Stock negativo en lecturas: las cantidades salen con signo (`quantity: -1`, `quantityDisplay: "-1"`, `sellable: -1`, `stockOnHand: -1`); cualquier entrada posterior (recepción, ajuste, traspaso) lo recupera aunque siga negativo; una venta normal no vende de un stock negativo.
- Dinero (§6): un `SALE_MOVED_OUT` por pago en la caja de origen donde está ese dinero y un `SALE_MOVED_IN` por pago en la caja elegida, con el canal de cada pago (el del método del destino en tarjeta/transferencia) y el motivo. En efectivo se mueve lo que quedó en el cajón (pagado menos cambio). Si la venta no dejó movimientos en ninguna caja, no se mueve dinero de caja. Fase 3: si esa caja de origen ya está en arqueo o cerrada, su `SALE_MOVED_OUT` lleva `afterClose: true` (corrección posterior al corte, §6, §7.1) y el registro del movimiento queda con `originSessionClosed: true`.
- La venta original queda `MOVED` (solo lectura: cambiar vendedor o vencimiento, editar la referencia de un pago (`PATCH /sales/:saleId/payments/:paymentId/reference`), crear, editar o borrar comentarios (`/sales/:id/comments`) y `POST /sales/:id/stock/re-reserve` → 422 `SALE_MOVED`; cobrar, abonar o cancelar ya lo rechazaban; también lo rechazan, con su código de siempre, «cotización desde venta» (`POST /quotations/from-sale/:saleId`, solo borradores: 409 `SALE_NOT_DRAFT`), y el bot en `PATCH /chatbot-api/sales/:saleId/delivery` (422 `SALE_DELIVERY_NOT_READY`) y `PATCH …/:saleId/payment-intent` (409 `PAY_IN_STORE_SALE_NOT_CONFIRMED`), que exigen `CONFIRMED`). En una venta cancelada estas ediciones (referencia, comentarios) siguen permitidas como hasta ahora. `GET /sales/:id` la sigue mostrando con `status: "MOVED"`, con `movedTo` / `movedFrom` (fase 4, §7.2).
- Aviso: queda el evento `sale.moved` en las dos sucursales y (fase 4) el aviso `SALE_MOVED` de cada sucursal (§7.2), en la misma transacción.
- Corte: la línea de la venta en el detalle del corte trae `saleStatus: "MOVED"` y `movedOutCents` (origen) / `movedInCents` (destino) cuando hay dinero movido; el PDF del corte la marca «Movida a otra sucursal» / «Movida desde otra sucursal».

**Venta que llegó movida** (la venta nueva del destino; verificación de la fase 2):
- **Cancelarla** en el destino funciona como cualquier venta: su stock vuelve a esa sucursal (se revierten sus filas `SALE_MOVE_SALE` con filas `SALE_CANCELLATION`, una sola vez aunque se repita la cancelación), corren las reglas de siempre (pedidos por reposición pendientes, alerta de stock bajo) y el reembolso sigue la política de la sucursal. Su `confirmedAt` es el de la venta original, pero nunca se trata como venta anterior al kardex: lo que el movimiento no descontó (p. ej. un producto que no llevaba stock entonces) no se devuelve. La venta original sigue `MOVED`.
- **Venta en línea entregada**: una venta que llegó movida conserva su canal (`ONLINE` / `POS`) y queda entregada (`deliveryStatus: "DELIVERED"`; las que tienen entrega pendiente no se mueven, `IN_FULFILLMENT`), así que al cancelarla en el destino sigue las reglas de cancelación de **su canal**: una venta `ONLINE` (del bot) entregada **no se puede cancelar** (`SALE_DELIVERED_CANNOT_CANCEL`, doc 52), igual que si se hubiera registrado ahí; una venta de mostrador (`POS`) entregada sí. El movimiento no cambia esa regla.
- **Reembolso al cancelarla** (verificado): la obligación de reembolso queda **en el destino** por lo cobrado (`paidCents`, ya sin el cambio) menos las deducciones de la política del destino; el origen no recibe reembolso ni movimientos de caja. Si se paga en efectivo desde la caja del destino, el efectivo esperado de esa caja queda en: lo que entró con `SALE_MOVED_IN` (neto del cambio) menos lo pagado (`REFUND_SETTLEMENT`); la caja del origen no cambia.
- **Volver a moverla** (p. ej. Centro → Norte → Sur) está permitido con las mismas reglas: el stock vuelve a Norte (`SALE_MOVE_RETURN`), el dinero sale de la caja de Norte en la que entró (por pago, lo que entró con `SALE_MOVED_IN`, ya sin el cambio) con `SALE_MOVED_OUT` y entra a la caja elegida de Sur; Norte queda `MOVED` y cada fila del kardex muestra su propio movimiento (ver «Stock» arriba). Fase 3: si la caja de Norte ya está en arqueo o cerrada, la salida es una corrección posterior al corte de esa caja (§6, §7.1); su corte no cambia.
- **Cancelar una venta que llegó desde una caja cerrada** (fase 3, verificado): igual que arriba (stock y reembolso en el destino); la corrección de la caja de origen no cambia.

**Riesgo aceptado (M3):** la línea de recompensa de una promoción (2x1 / avanzada) del destino conserva el `promotionId` del origen para que su importe se lea igual; esa promoción es de otra sucursal (no se puede leer allá ni cuenta capacidad en el destino). Se acepta y queda anotado.

**Lecturas dentro de la transacción:** las comprobaciones bajo los bloqueos (venta, bloqueos de §2, vínculos, cajas, métodos, folio) se leen en la misma transacción del movimiento. La pertenencia y los permisos de la persona y los candidatos de cliente se leen aparte (sin efecto en la respuesta; si el pool de conexiones no responde a tiempo → 409 `CONCURRENT_UPDATE_CONFLICT`).


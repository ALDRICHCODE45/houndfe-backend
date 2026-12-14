# 79 — Mover una venta a otra sucursal

Estado: **fases 1 y 2 implementadas** (elegibilidad, vista previa, búsqueda de productos del destino para «Vincular con uno existente» (§3.1) y mover con la caja de origen abierta; detalle de la fase 2 en §11, con cancelar o volver a mover una venta que llegó movida). Fases 3 y 4 pendientes. Origen: `frontend-houndfe-move-sale/odd/tasks/move-sale.md` (S1-S8, decisiones del dueño del 2026-12-11 y 2026-12-14).

Para corregir una venta registrada en la sucursal equivocada. Decisiones del dueño: **se corrige todo** (stock, dinero, folio, cliente) en una sola operación de todo o nada; el dinero entra a una **caja abierta del destino** que elige la persona; **folio nuevo** en el destino y la venta original queda como «Movida a…»; un producto no vinculado se **copia o se vincula** ahí mismo; el stock del destino **puede quedar negativo con aviso**; las ventas complejas se **bloquean con el motivo en palabras**; motivo obligatorio y rastro visible en las dos sucursales.

## 1. Cómo funciona

Mover **no cambia de sucursal la venta original** (cada sucursal es independiente): en una sola transacción,
1. la venta original pasa al estado nuevo `MOVED` («Movida a Norte · A-202612-000045»), con su stock devuelto a la sucursal de origen y su dinero sacado de la caja de origen;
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
| `NO_PERMISSION` | falta `move:Sale` en la sucursal actual |

Respuestas del FE (2026-12-14) incorporadas: folios en el kardex, `expiresAt`, `changed` en `CONFLICT`, `LINK_EXISTING` libre, candidatos de cliente, idempotencia, ticket, aviso y diferencia informativa.

- Bloqueos del destino: `NOT_A_MEMBER`, `NO_PERMISSION` (falta `move:Sale` allá), `TARGET_INACTIVE`, `SAME_BRANCH`, `NO_OPEN_TILL_AT_TARGET` (ninguna caja abierta en el destino donde la persona pueda registrar).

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
- `token`: cambia si cambia algo de lo mostrado (venta, stock, vínculos, cliente, cajas, métodos). Válido 15 minutos; `expiresAt` dice hasta cuándo, para mostrar «Revisar de nuevo» antes de mover.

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
  "productResolutions": [ { "lineId": "…", "mode": "COPY" }, { "lineId": "…", "mode": "LINK_EXISTING", "targetProductId": "…" } ],
  "customerResolution": { "mode": "LINKED" | "LINK_EXISTING" | "COPY" | "NO_CUSTOMER", "targetCustomerId"?: "…", "matchToken"?: "…" },
  "paymentMethodResolutions": [ { "paymentId": "…", "targetPaymentMethodId": "…" } ] }
```
- `reason` obligatorio (3–500 caracteres).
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
- **Efectivo esperado:** con la caja de origen abierta, el efectivo esperado del origen baja y el del destino sube por el monto en efectivo movido (decisión del dueño: el dinero pasa a la caja del destino). La persona que mueve debe asegurarse de que el efectivo físico esté donde dice el registro: si quedó en el cajón del origen, se lleva al del destino. Con la caja de origen cerrada, la corrección posterior no cambia el efectivo esperado de ese corte (la foto queda igual) y solo suma en el destino.
- En el corte cerrado se devuelven las dos cosas: la lista de correcciones y una «diferencia con correcciones», marcada como **informativa** (la diferencia oficial del corte no cambia).

## 7. Lecturas
- **Venta original `MOVED`**: `GET /sales/:id` sigue devolviendo sus líneas y pagos tal como eran, **solo lectura** (no se puede editar, cobrar, cancelar ni volver a mover). Su deuda queda en 0 (solo se mueven ventas pagadas completas).
- **Reportes que cambian**: las ventas `MOVED` quedan fuera de los totales e indicadores del origen (resumen de ventas de la sucursal, serie de ventas, reporte del vendedor y analíticas que hoy cuentan `CONFIRMED`/`CANCELED`); la venta nueva cuenta en el destino. La lista de ventas las muestra con estado `MOVED` y filtro propio.
- **Correcciones en el corte**: se leen en el detalle de la caja y del corte existentes (el endpoint exacto y la forma de cada fila — folio de la venta, sucursal destino, monto por método, quién, cuándo, motivo — se fijan en la fase 3 y quedan en este doc).
- `GET /sales/:id`: `movedTo` (en la original) / `movedFrom` (en la nueva): `{ tenantId, branchName, saleId|null, folio, by: { userId, name }, at, reason }`. `saleId` solo con `read:Sale` en esa sucursal.
- Estado `MOVED` en la lista de ventas y en el filtro de estado. Las ventas `MOVED` no cuentan en reportes de ventas del origen (como las canceladas, pero aparte); la venta nueva cuenta en el destino con su **fecha original de venta** (`confirmedAt` original) y la fecha de movimiento aparte.
- Historial: evento en las dos ventas.
- Aviso interno tipo `SALE_MOVED` a quienes tienen `move:Sale` en cada una de las dos sucursales (por defecto, gerentes): «Venta A-… movida de Centro a Norte por Ana · Motivo: …».
- Ticket: la venta original se puede seguir imprimiendo, con la marca «Movida a Norte · A-…»; la venta nueva tiene su propio ticket con su folio y «Movida desde Centro · A-…».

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
| 409 | `ORIGIN_TILL_CLOSED_NOT_YET_SUPPORTED` | la caja donde se cobró ya está en arqueo o cerrada (llega en la fase 3) |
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
- Dinero (§6, caja de origen abierta): un `SALE_MOVED_OUT` por pago en la caja de origen y un `SALE_MOVED_IN` por pago en la caja elegida, con el canal de cada pago (el del método del destino en tarjeta/transferencia) y el motivo. En efectivo se mueve lo que quedó en el cajón (pagado menos cambio). Si la venta no dejó movimientos en ninguna caja, no se mueve dinero de caja.
- La venta original queda `MOVED` (solo lectura: cambiar vendedor o vencimiento, editar la referencia de un pago (`PATCH /sales/:saleId/payments/:paymentId/reference`), crear, editar o borrar comentarios (`/sales/:id/comments`) y `POST /sales/:id/stock/re-reserve` → 422 `SALE_MOVED`; cobrar, abonar o cancelar ya lo rechazaban; también lo rechazan, con su código de siempre, «cotización desde venta» (`POST /quotations/from-sale/:saleId`, solo borradores: 409 `SALE_NOT_DRAFT`), y el bot en `PATCH /chatbot-api/sales/:saleId/delivery` (422 `SALE_DELIVERY_NOT_READY`) y `PATCH …/:saleId/payment-intent` (409 `PAY_IN_STORE_SALE_NOT_CONFIRMED`), que exigen `CONFIRMED`). En una venta cancelada estas ediciones (referencia, comentarios) siguen permitidas como hasta ahora. `GET /sales/:id` la sigue mostrando con `status: "MOVED"`; `movedTo` / `movedFrom` llegan en la fase 4.
- Aviso: queda el evento `sale.moved` en las dos sucursales; el aviso a quienes tienen `move:Sale` llega en la fase 4.
- Corte: la línea de la venta en el detalle del corte trae `saleStatus: "MOVED"` y `movedOutCents` (origen) / `movedInCents` (destino) cuando hay dinero movido; el PDF del corte la marca «Movida a otra sucursal» / «Movida desde otra sucursal».

**Venta que llegó movida** (la venta nueva del destino; verificación de la fase 2):
- **Cancelarla** en el destino funciona como cualquier venta: su stock vuelve a esa sucursal (se revierten sus filas `SALE_MOVE_SALE` con filas `SALE_CANCELLATION`, una sola vez aunque se repita la cancelación), corren las reglas de siempre (pedidos por reposición pendientes, alerta de stock bajo) y el reembolso sigue la política de la sucursal. Su `confirmedAt` es el de la venta original, pero nunca se trata como venta anterior al kardex: lo que el movimiento no descontó (p. ej. un producto que no llevaba stock entonces) no se devuelve. La venta original sigue `MOVED`.
- **Venta en línea entregada**: una venta que llegó movida conserva su canal (`ONLINE` / `POS`) y queda entregada (`deliveryStatus: "DELIVERED"`; las que tienen entrega pendiente no se mueven, `IN_FULFILLMENT`), así que al cancelarla en el destino sigue las reglas de cancelación de **su canal**: una venta `ONLINE` (del bot) entregada **no se puede cancelar** (`SALE_DELIVERED_CANNOT_CANCEL`, doc 52), igual que si se hubiera registrado ahí; una venta de mostrador (`POS`) entregada sí. El movimiento no cambia esa regla.
- **Reembolso al cancelarla** (verificado): la obligación de reembolso queda **en el destino** por lo cobrado (`paidCents`, ya sin el cambio) menos las deducciones de la política del destino; el origen no recibe reembolso ni movimientos de caja. Si se paga en efectivo desde la caja del destino, el efectivo esperado de esa caja queda en: lo que entró con `SALE_MOVED_IN` (neto del cambio) menos lo pagado (`REFUND_SETTLEMENT`); la caja del origen no cambia.
- **Volver a moverla** (p. ej. Centro → Norte → Sur) está permitido con las mismas reglas: el stock vuelve a Norte (`SALE_MOVE_RETURN`), el dinero sale de la caja de Norte en la que entró (por pago, lo que entró con `SALE_MOVED_IN`, ya sin el cambio) con `SALE_MOVED_OUT` y entra a la caja elegida de Sur; Norte queda `MOVED` y cada fila del kardex muestra su propio movimiento (ver «Stock» arriba). La caja de Norte debe seguir abierta (si no, 409 `ORIGIN_TILL_CLOSED_NOT_YET_SUPPORTED`, fase 3).

**Riesgo aceptado (M3):** la línea de recompensa de una promoción (2x1 / avanzada) del destino conserva el `promotionId` del origen para que su importe se lea igual; esa promoción es de otra sucursal (no se puede leer allá ni cuenta capacidad en el destino). Se acepta y queda anotado.

**Lecturas dentro de la transacción:** las comprobaciones bajo los bloqueos (venta, bloqueos de §2, vínculos, cajas, métodos, folio) se leen en la misma transacción del movimiento. La pertenencia y los permisos de la persona y los candidatos de cliente se leen aparte (sin efecto en la respuesta; si el pool de conexiones no responde a tiempo → 409 `CONCURRENT_UPDATE_CONFLICT`).


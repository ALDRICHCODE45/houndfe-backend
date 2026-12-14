# 79 — Mover una venta a otra sucursal

Estado: **contrato propuesto (diseño)**, sin implementar. Origen: `frontend-houndfe-move-sale/odd/tasks/move-sale.md` (S1-S8, decisiones del dueño del 2026-12-11 y 2026-12-14).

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
- `LINK_EXISTING` de productos acepta **cualquier** producto del destino que la persona pueda leer (no solo `candidates`); se valida con las reglas de vínculo del doc 75 §6.2 (si no se puede, 400 `RESOLUTION_INVALID` con el motivo).
- Tarjeta y transferencia (**decidido por el dueño, 2026-12-14:** «Pasa a un método de Norte, elegible (Recomendado)»): el pago queda registrado con el método del destino que elija la persona (viene preseleccionado el equivalente sugerido). El FE agrega una nota de que el depósito llegó donde se cobró.
- `token`: cambia si cambia algo de lo mostrado (venta, stock, vínculos, cliente, cajas, métodos). Válido 15 minutos; `expiresAt` dice hasta cuándo, para mostrar «Revisar de nuevo» antes de mover.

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
- Errores: 409 `CONFLICT` con `changed: ["SALE" | "STOCK" | "LINKS" | "CUSTOMER" | "TILLS" | "METHODS"]` (qué parte cambió, para marcar esas secciones «Cambió»; la persona vuelve a ver la vista previa), 409 `TARGET_TILL_CLOSED`, 409 `ALREADY_MOVED`, 422 con los códigos de §2, 400 `RESOLUTION_REQUIRED` (falta resolver una línea, el cliente o un método de pago), 409 `CONCURRENT_UPDATE_CONFLICT` (reintentar).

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

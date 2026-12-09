# 67 · Líneas en $0.00: precio del producto principal y error `LINE_PRICE_MISSING` (backend, 2026-12-08)

Branch `fix/zero-price-lines` (solo local: sin push, sin deploy). Specs de `odd/tasks/zero-price-lines.md` (mensaje FE 3f973ab1). **Parte 1** (T1: S1, S2, S6) y **parte 2** (T2: aprobación por línea S3, «Regalar» S4, S5 — actualizado por la decisión del dueño del 2026-12-09), más abajo.

## El problema (S1)

La variante «Arnés Acolchado para Paseo · Mediano» no tiene precio propio y su producto principal cuesta $389.00. Un build anterior a la regla D15 la guardó en el borrador a $0.00. Al cobrar, el backend calculaba $389.00, veía que no coincidía con la línea y respondía **409 `PRICE_OUT_OF_DATE`**. El FE recargaba el borrador, pero la recarga seguía devolviendo $0.00, así que el ciclo 409 → recarga → 409 no terminaba nunca.

## S2 · La variante sin precio toma el precio del producto principal

Decisión D15 del dueño: «Que tome el precio del producto principal». Hay **una sola regla**, la del resolutor de precios compartido (`ProductsService`). La usan agregar o actualizar una línea en el POS, el cambio de lista, las cotizaciones, la vista previa y el checkout del bot, y la validación del cobro:

1. **Precio propio de la variante en la lista efectiva** (la lista de la línea, si no la de la venta, y si no PUBLICO). Si es mayor que 0, se usa ese.
2. **Si no hay precio propio** (no hay fila o la fila está en 0) **y la variante tampoco tiene precio propio positivo en PUBLICO**, se usa **el precio del producto principal en esa misma lista**.
3. **Si esa lista tampoco tiene precio** (ni la variante ni el padre), aplica el respaldo de siempre: la lista **PUBLICO**, con los mismos pasos 1 y 2. Es decir, el precio PUBLICO de la variante, y si no tiene, el precio PUBLICO del padre. Esa línea lleva el marcador `priceFallback` de siempre (handoff 43).

Cómo interactúan las listas y los precios por volumen:

- **Una variante con precio PUBLICO propio (> 0) nunca hereda.** En una lista donde no tiene precio, cae a su propio PUBLICO, no al precio del padre en esa lista.
- **Un precio propio positivo de la variante en una lista gana** sobre el del padre en esa lista, aunque su PUBLICO esté en 0.
- **Precios por volumen:** cada fila usa sus propios niveles para la cantidad de la línea. La variante usa los suyos; si hereda, usa la fila del padre **con los niveles del padre**. Ejemplo: padre $389.00, y $350.00 desde 3 piezas; la variante sin precio se cotiza a $350.00 con 3 piezas. Si la variante tiene una fila base en 0 con un nivel positivo que aplica a esa cantidad, ese nivel cuenta como precio propio para esa cantidad.

No hay cambios de contrato para S2. Las respuestas del borrador, de la cotización y del bot ya traen el precio correcto en `unitPriceCents`.

### Borradores viejos con una línea en $0.00

**Cambio:** al **leer** un borrador (`GET /sales/drafts/:id` y `GET /sales/drafts`), una línea que cumple estas condiciones se vuelve a cotizar y se guarda:

- no es precio manual (`priceSource !== 'custom'`);
- no tiene descuento manual;
- su precio base está en $0.00;
- el catálogo hoy sí le da precio.

Solo cambia el precio base de **esas** líneas. Las demás líneas conservan su precio tal cual. Como cambió el precio de una línea, las promociones se vuelven a evaluar sobre los precios del borrador: pueden cambiar los descuentos de promociones de línea o de pedido, pero ningún otro precio base. La respuesta ya trae el precio nuevo.

Detalles de la lectura:

- **Nunca falla por esto.** Si la corrección no se puede hacer, el `GET` responde **200** con el borrador tal como está guardado y se reintenta en la siguiente lectura. Pasa, por ejemplo, si el catálogo da un error, si la venta está bloqueada porque se está cobrando o editando en ese momento, o si se agota el tiempo de espera. La lectura no espera a un cobro en curso.
- **Costo acotado:** una sola consulta de precios por borrador, aunque tenga varias líneas en $0.00. Una línea que el catálogo no puede cotizar se queda en $0.00 (`LINE_PRICE_MISSING` al cobrar).
- **Quién escribe:** es la única escritura posible en una lectura. Solo sube a su precio de catálogo una línea en $0.00 sin precio manual y sin descuento manual. Solo pasa al leer **sus propios** borradores: si un gerente abre el borrador de otro usuario, lo recibe tal como está guardado. No cambia ningún permiso.

Para el FE, el flujo que ya tienen converge solo:

1. Cobrar → **409 `PRICE_OUT_OF_DATE`** («Los precios cambiaron»). Solo pasa si el cajero tenía abierto el borrador viejo.
2. Recargar el borrador → la línea ya trae su precio real (ej. $389.00).
3. Cobrar con el total nuevo → **201**.

Normalmente ni siquiera hay 409: al abrir el borrador, el `GET` ya lo corrige antes de que el cajero lo vea. El cobro **nunca** cambia un precio en silencio: el cajero siempre ve el precio que va a cobrar.

Lo que **no** cambia:

- Una línea con precio distinto de 0 cuyo precio cambió en el catálogo sigue respondiendo **409 `PRICE_OUT_OF_DATE`** al cobrar, igual que hoy. La lectura **no** la vuelve a cotizar; se corrige con cualquier edición del borrador (por ejemplo, volver a elegir la lista). Esto vale también cuando el mismo borrador tiene una línea en $0.00 que la lectura sí corrige.
- Las líneas con precio manual no se tocan.

## S6 · Error nuevo: `422 LINE_PRICE_MISSING`

Una línea sin precio manual a la que **nada le da precio**: ni la variante ni el padre tienen precio > 0 en la lista de la línea, en la de la venta ni en PUBLICO. Una fila en 0 cuenta como sin precio, porque el catálogo crea en 0 las filas sin precio. Esa línea ya **no** se puede cobrar.

`POST /sales/drafts/:id/charge` responde:

```json
HTTP 422
{
  "statusCode": 422,
  "error": "LINE_PRICE_MISSING",
  "message": "LINE_PRICE_MISSING",
  "timestamp": "2026-12-08T17:06:37.190Z",
  "items": [
    {
      "itemId": "f6231455-f3b5-4ce8-8a5d-920418da5311",
      "productName": "Arnés Acolchado para Paseo",
      "variantName": "Mediano"
    }
  ]
}
```

- `items` trae **todas** las líneas sin precio del borrador, en el orden del borrador. `itemId` es el `id` de la línea (`items[].id` del borrador). `variantName` es `null` en productos sin variantes.
- **Nunca** responde `PRICE_OUT_OF_DATE` por este caso. Recargar no lo arregla. Las opciones son poner un precio manual a la línea (`PATCH /sales/drafts/:id/items/:itemId/price`), quitarla, o darle precio en el catálogo. En T2 se suma la aprobación por línea (S3).
- Se revisa **antes** de la aprobación de total en $0.00. Un borrador hecho solo de líneas sin precio responde `LINE_PRICE_MISSING` aunque mande `approval` y `reason`, y no se valida ningún PIN.
- En el cobro, primero se revisan los cambios de precio. Si el borrador tiene a la vez una línea con precio cambiado y una sin precio, la respuesta es **409** `PRICE_OUT_OF_DATE`. Después de recargar, el siguiente cobro responde **422** `LINE_PRICE_MISSING`.
- Si falla, no se escribe nada: el borrador queda en `DRAFT`, sin folio, sin stock ni pagos.
- Una línea que tenía precio y cuyo producto **se quedó sin precio** en el catálogo también responde `LINE_PRICE_MISSING`. Antes respondía 409. Las líneas regaladas (parte 2) son la excepción: nunca responden `LINE_PRICE_MISSING`.

Lo que **no** cambia:

- Las líneas con precio manual (incluido $0.00 manual) no pasan por esta revisión.
- La aprobación de total en $0.00 (S5, `ZERO_TOTAL_APPROVAL_REQUIRED`, `approval` + `reason`) funciona igual, salvo la excepción de la decisión del dueño del 2026-12-09 (ver S5).
- `PRICE_OUT_OF_DATE` sigue siendo **409** y tiene el mismo significado: el precio cambió, hay que recargar.

### Sugerencia de UI

Con `LINE_PRICE_MISSING`, marcar las líneas de `items[]` en el carrito, por ejemplo con «Sin precio en catálogo», y ofrecer «Poner precio» o «Quitar». No recargar ni mostrar «Los precios cambiaron».

## Alcance y notas

- La alta de líneas no cambia. Una variante sin precio en ningún lado sigue entrando al borrador a $0.00; el bloqueo es al cobrar.
- El bot (`/chatbot-api` checkout y vista previa) usa la misma regla de herencia y **sus contratos de error no cambian**.
- El catálogo público ya aplicaba D15 en su propia consulta; no cambia.

---

# Parte 2 · Línea en $0.00 aprobada (S3), «Regalar» (S4) y total en $0.00 (S5)

Las dos aprobaciones usan la **misma maquinaria** que la aprobación de precio manual y la de total en $0.00:

- mismo cuerpo `approval: { approverUserId, pin }`;
- quien aprueba debe ser miembro activo de la sucursal con el permiso **`validate:PriceOverride`** (permisos, nunca roles);
- mismo PIN con bloqueo: 5 PIN incorrectos seguidos bloquean el PIN 15 minutos;
- mismos errores: `APPROVAL_NOT_ALLOWED`, `APPROVAL_PIN_NOT_SET`, `APPROVAL_PIN_INVALID {remainingAttempts}`, `APPROVAL_PIN_LOCKED {unlockAt}` (todos 422). Un intento fallido cuenta aunque la petición falle.

Cada aprobación deja un registro de auditoría (`sale_manual_price_audits`) con quién cobró, quién aprobó y el motivo. Además la línea queda marcada con quién aprobó.

## Campo nuevo en las líneas: `zeroPriceApproval`

Aparece en todas las líneas de:

- el borrador (`GET /sales/drafts/:id`, `GET /sales/drafts` y todas las respuestas de edición);
- el detalle de la venta (`GET /sales/:id`, `items[]`).

```json
"zeroPriceApproval": {
  "kind": "gift",
  "approverUserId": "8c3f…",
  "approverName": "Gerente Uno",
  "reason": "Cliente frecuente"
}
```

- `kind`: `"gift"` = **Regalo** (S4); `"unpriced_approved"` = **Sin precio, aprobado** (S3).
- `approverName`: el nombre de quien aprobó **en el momento de aprobar**. No cambia si después le cambian el nombre al usuario. **Nunca viene vacío**: si el usuario no tiene nombre se guarda «Usuario sin nombre», y si no se puede leer, «Usuario eliminado». Nunca se usa el correo, porque el nombre se imprime en el ticket del cliente.
- `reason`: el motivo, o `null`.
- `null` en cualquier otra línea.

Texto sugerido en la UI: «Regalo · aprobó Gerente Uno» y «Sin precio · aprobó Gerente Uno».

## S3 · Cobrar en $0.00 una línea sin precio

Es la salida a `422 LINE_PRICE_MISSING` (parte 1): con la aprobación de un gerente, la línea se cobra en $0.00.

**Contrato:** un campo opcional nuevo en el cuerpo del cobro, `unpricedLineApprovals`, con **una aprobación por línea**.

```http
POST /sales/drafts/:id/charge
Idempotency-Key: …

{
  "payments": [{ "method": "cash", "amountCents": 1000 }],
  "unpricedLineApprovals": [
    {
      "itemId": "f6231455-f3b5-4ce8-8a5d-920418da5311",
      "approval": { "approverUserId": "8c3f…", "pin": "2468" },
      "reason": "Muestra sin precio"
    }
  ]
}
```

- `itemId`: el `id` de la línea, tal como llega en `LINE_PRICE_MISSING.items[].itemId`. No se puede repetir.
- `approval`: obligatorio en cada entrada. Puede ser el mismo gerente para varias líneas; el mismo `approverUserId` + PIN se valida una sola vez por cobro.
- `reason`: **opcional**. Si se manda, de 3 a 200 caracteres (se recortan los espacios de los extremos).
- Máximo 100 entradas.

Respuesta: la misma `201` de siempre. La línea queda en $0.00 con `zeroPriceApproval.kind = "unpriced_approved"`.

**La línea aprobada se cobra siempre en $0.00.** Esto aplica aunque la línea todavía traiga un precio viejo. Por ejemplo, el producto se borró del catálogo y la línea conservó su precio anterior. También aplica si la línea tenía un descuento manual. Al aprobarla, el precio unitario queda en $0.00 y se quita cualquier descuento de esa línea. Después se recalcula la venta. En la auditoría `UNPRICED_LINE_ZERO`, el precio «antes» es el precio unitario que tenía la línea antes de aprobarla (por ejemplo $9.00 si era $10.00 con 10 % de descuento) y el «después» es $0.00.

Las líneas regaladas (S4) **nunca** aparecen en `LINE_PRICE_MISSING`, aunque su producto se quede sin precio en el catálogo, porque ya están aprobadas en $0.00. Mandar una entrada de `unpricedLineApprovals` para una línea regalada responde `UNPRICED_LINE_APPROVAL_NOT_APPLICABLE` con `cause: "LINE_HAS_PRICE"`, y la marca de regalo no se toca.

### Flujo sugerido

1. Cobrar → `422 LINE_PRICE_MISSING { items }`.
2. Para cada línea de `items`, ofrecer «Cobrar en $0.00 con autorización». El gerente elige su usuario y escribe su PIN. El motivo es opcional.
3. Reintentar el cobro con `unpricedLineApprovals`. Usa una `Idempotency-Key` nueva, porque el cobro anterior falló.

### Orden de las revisiones

Ningún PIN se valida mientras el cobro no pueda pasar esta revisión, así que no se gastan intentos:

1. **409 `PRICE_OUT_OF_DATE`**, igual que antes.
2. **422 `UNPRICED_LINE_APPROVAL_NOT_APPLICABLE`**: hay una entrada para una línea que no está en el borrador o que sí tiene precio. Se listan todas las entradas inválidas:

   ```json
   {
     "statusCode": 422,
     "error": "UNPRICED_LINE_APPROVAL_NOT_APPLICABLE",
     "message": "UNPRICED_LINE_APPROVAL_NOT_APPLICABLE",
     "items": [
       { "itemId": "…", "cause": "LINE_HAS_PRICE" },
       { "itemId": "…", "cause": "ITEM_NOT_FOUND" }
     ]
   }
   ```

   `LINE_HAS_PRICE` también aplica a líneas con precio manual o con regalo.
3. **422 `LINE_PRICE_MISSING`**: quedan líneas sin precio y sin aprobación. `items` trae **solo esas** (la aprobación parcial no basta).
4. Se valida cada aprobación. Si falla, se devuelven los errores de aprobación de siempre, con `approvalTarget: "LINE"`, `lineId` (la línea cuya aprobación falló) y `lineIds` (todas las líneas con el mismo aprobador + PIN, que se valida una sola vez). Ver abajo.
5. **422 `ZERO_TOTAL_APPROVAL_REQUIRED`** si el total queda en $0.00 por otra causa además de las líneas aprobadas (S5, ver abajo); su PIN falla con `approvalTarget: "ZERO_TOTAL"`. Si **todas** las líneas son regalos o líneas sin precio aprobadas, no se pide.

Después siguen los pagos, el crédito (doc 72) y el stock (doc 70). Orden completo del cobro: doc 72 §13.

### ¿Qué PIN falló? `approvalTarget`

Un cobro puede llevar varias aprobaciones (líneas sin precio, total en $0.00, stock apartado, crédito). Los errores `APPROVAL_NOT_ALLOWED`, `APPROVAL_PIN_NOT_SET`, `APPROVAL_PIN_INVALID` y `APPROVAL_PIN_LOCKED` del cobro dicen cuál falló (código y HTTP sin cambios):

```json
{
  "statusCode": 422,
  "error": "APPROVAL_PIN_INVALID",
  "remainingAttempts": 4,
  "approvalTarget": "LINE",
  "lineId": "f6231455-f3b5-4ce8-8a5d-920418da5311",
  "lineIds": ["f6231455-f3b5-4ce8-8a5d-920418da5311"]
}
```

- `approvalTarget`: `LINE` (una entrada de `unpricedLineApprovals`), `ZERO_TOTAL` (`approval` + `reason`), `RESERVED_STOCK` (`reservedStockApproval`) o `CREDIT_LIMIT` (`creditApproval`).
- `lineId` / `lineIds` solo con `LINE`.
- La ruta de «Regalar» (S4) tiene una sola aprobación y sus errores **no** traen `approvalTarget`.
- Detalle completo: doc 72 §14.

Si cualquier paso falla no se escribe nada: el borrador queda en `DRAFT`, sin folio, sin stock, sin pagos y sin auditoría. Solo queda registrado el intento de PIN fallido.

**Idempotencia:** igual que el resto del cobro. `unpricedLineApprovals` **no** entra en el hash de la `Idempotency-Key`, igual que `approval` y `reason`. Un reintento con la misma llave después de un `201` devuelve el mismo resultado y no crea otra auditoría.

## S4 · «Regalar» una línea

### `POST /sales/drafts/:id/items/:itemId/gift`

```http
POST /sales/drafts/:id/items/:itemId/gift
{ "approval": { "approverUserId": "8c3f…", "pin": "2468" }, "reason": "Cliente frecuente" }
```

- Permiso de quien llama: `update:Sale` (el mismo que para editar el borrador). Quien aprueba necesita `validate:PriceOverride`.
- `approval`: **obligatorio**. Si falta → 400.
- `reason`: **opcional**. Si se manda, de 3 a 200 caracteres.
- Respuesta **200**: el borrador completo, igual que en las otras ediciones. La línea regalada queda así:

```json
{
  "id": "…",
  "unitPriceCents": 0,
  "prePriceCentsBeforeDiscount": 38900,
  "discountType": "percentage",
  "discountValue": 100,
  "discountAmountCents": 38900,
  "discountTitle": "Regalo",
  "promotionId": null,
  "subtotalCents": 0,
  "appliedPromotion": { "promotionId": null, "title": "Regalo", "discountCents": 38900 },
  "zeroPriceApproval": { "kind": "gift", "approverUserId": "8c3f…", "approverName": "Gerente Uno", "reason": "Cliente frecuente" }
}
```

Errores:

| Código | HTTP | Cuándo |
| --- | --- | --- |
| `GIFT_NOT_APPLICABLE` `{itemId, cause: "LINE_HAS_NO_PRICE"}` | 422 | La línea ya está en $0.00 (para esas está S3). |
| `GIFT_NOT_APPLICABLE` `{itemId, cause: "ALREADY_GIFTED"}` | 422 | La línea ya es regalo. |
| `SALE_ITEM_NOT_FOUND` | 404 | La línea no existe. |
| `SALE_NOT_DRAFT` | 409 | La venta ya no es borrador. |
| `SALE_UPDATE_FORBIDDEN` | 403 | El borrador es de otro usuario. |
| errores de aprobación | 422 | Los de siempre (ver arriba). |

Las validaciones de la línea van antes del PIN, así que no gastan intentos.

### `DELETE /sales/drafts/:id/items/:itemId/gift`

Deshace el regalo. **No pide PIN**, porque deshacerlo sube el precio. La línea vuelve a cotizarse normalmente (precio actual del catálogo y promociones). Responde **200** con el borrador. Es idempotente: si la línea no es regalo, devuelve el borrador sin cambios. Mismos errores 404/409/403.

### Cómo se comporta un regalo

- **Mecanismo:** el regalo es un **descuento manual del 100 %** sobre el precio de la línea antes de descuentos y promociones, marcado con `zeroPriceApproval.kind = "gift"`. Se eligió así porque las líneas con descuento manual ya tienen todo resuelto: totales, el desglose subtotal/descuento, el ticket y las devoluciones. El regalo se comporta igual en todos esos lugares.
- **Promociones:** igual que con cualquier descuento manual, la línea regalada **no participa en promociones**. Si tenía una promoción de línea, el regalo la reemplaza. Al deshacer el regalo, las promociones vuelven a evaluarse.
- **Recotizar no lo pisa:** cambiar la lista de precios de la venta, abrir el borrador o que cambie el catálogo no tocan la línea regalada.
- **Descuento global:** `PATCH /sales/drafts/:id/discount` **se salta** la línea regalada. Aparece en `skippedItems` con `reason: "GIFT"`. `DELETE /sales/drafts/:id/discount` **no** quita el regalo.
- **Descuento o precio manual sobre la línea:** `PATCH …/items/:itemId/discount`, `DELETE …/items/:itemId/discount` o `PATCH …/items/:itemId/price` reemplazan el regalo y le quitan la marca. Todos suben el precio, y el descuento nuevo pasa por la aprobación de siempre si corresponde. Para deshacer un regalo, usar el `DELETE …/gift`.
- **Cantidad:** el regalo cubre solo sus piezas.
  - Subir la cantidad de una línea regalada → **422 `GIFT_QUANTITY_LOCKED` `{itemId}`**. Para dar más piezas: deshacer, cambiar la cantidad y volver a regalar.
  - Bajar la cantidad sí se puede.
  - Volver a agregar el mismo producto abre **otra línea con su precio normal**; no se suma al regalo.
- **Cobro:** la línea regalada **no pasa por la revisión de precios del cobro**, porque ya está aprobada en $0.00. Si después de regalarla cambia la lista de precios de la venta (por ejemplo, el cliente pasa a MAYOREO) o cambia el catálogo, el cobro **no** responde `409 PRICE_OUT_OF_DATE` por esa línea. Tampoco responde `LINE_PRICE_MISSING` si el producto se queda sin precio. Si el total queda en $0.00 solo por regalos (y líneas sin precio aprobadas), **no** se pide la aprobación de total en $0.00; si hay otra causa, sí (S5).
  - **Precio de referencia:** se **conserva** el precio con el que se regaló (`prePriceCentsBeforeDiscount`, `discountAmountCents`). No se actualiza al cambiar la lista o el catálogo. Es el valor que muestran el ticket («Regalo -$389.00») y el reporte (`listUnitPriceCents`).
  - Esto cambia lo que decía la versión anterior de este documento, que prometía un 409 si cambiaba el precio de catálogo de un regalo.
  - Las líneas con **descuento manual** (que no son regalo) siguen igual: si el precio de catálogo cambió, el cobro responde `409 PRICE_OUT_OF_DATE`.

## S5 · Total en $0.00: no se pide si cada línea en $0.00 ya está aprobada (decisión del dueño, 2026-12-09)

Decisión del dueño (2026-12-09): «NO pedir la aprobación de total cero (`ZERO_TOTAL_APPROVAL_REQUIRED`) cuando el total es $0 solo porque todas las líneas en $0 ya tienen su aprobación (regalo con PIN o `unpricedLineApprovals`). Se sigue pidiendo si el $0 viene de otra causa (ej. descuento 100 %, precio manual en 0).»

Regla del cobro cuando el total es $0.00:

| Líneas del borrador | ¿Se pide `approval` + `reason` del total? |
| --- | --- |
| Todas regaladas (cada una ya aprobada con PIN al regalarla) | **No.** `201` sin `approval`. |
| Todas sin precio, aprobadas en el mismo cobro con `unpricedLineApprovals` | **No.** Basta `unpricedLineApprovals`. |
| Mezcla de regalos y líneas sin precio aprobadas | **No.** |
| Cualquier línea que no sea regalo ni línea sin precio aprobada y que quede en $0.00 (descuento o promoción del 100 %, precio manual en $0.00, precio de lista en $0.00) | **Sí**, igual que antes: `422 ZERO_TOTAL_APPROVAL_REQUIRED`. |
| Regalo + otra línea con descuento del 100 % | **Sí.** |

- Cuando no se pide, `approval` y `reason` del cuerpo se **ignoran** (igual que con un total mayor a $0.00): no se valida ningún PIN y no se escribe la fila de auditoría `ZERO_TOTAL` ni el evento `sale.zero_total_approved`. Las filas `GIFT` / `UNPRICED_LINE_ZERO` siguen siendo el registro de quién aprobó cada línea.
- FE: antes de cobrar en $0.00, abrir el diálogo de PIN del total solo si alguna línea del borrador **no** tiene `zeroPriceApproval` (o si el backend responde `422 ZERO_TOTAL_APPROVAL_REQUIRED`). Para las líneas sin precio, el FE ya sabe cuáles van en `unpricedLineApprovals`. Si el FE manda `approval` + `reason` de todos modos, no pasa nada.
- Antes de esta decisión, el backend pedía siempre la aprobación del total en $0.00, aunque cada línea ya estuviera aprobada.

## Ticket y reportes

- **Ticket y PDF A4 de la venta:** debajo de la línea se imprime una nota con quién aprobó. El motivo **no** se imprime, porque el ticket lo recibe el cliente; queda en el detalle de la venta, en la auditoría y en el reporte.
  - **Regalo:** `1 × $389.00 $389.00`, luego `Regalo -$389.00` y luego **«Regalo · Aprobó: Gerente Uno»**.
  - **Sin precio:** `1 × $0.00 $0.00` y luego **«Sin precio · Aprobó: Gerente Uno»**.
- **Reporte de ventas por vendedor** (`GET /analytics/sales/sellers/:id/report` y su PDF): bloque nuevo **`zeroPriceLines`**, con las líneas regaladas o aprobadas sin precio de las ventas confirmadas del periodo, de la más antigua a la más nueva. El PDF agrega la sección «Regalos y líneas sin precio» solo si hay líneas.

  ```json
  "zeroPriceLines": [
    {
      "saleId": "…",
      "folio": "V-0007",
      "confirmedAt": "2026-01-02T18:00:00.000Z",
      "productName": "Arnés",
      "variantName": "Mediano",
      "quantity": 2,
      "kind": "gift",
      "approverUserId": "8c3f…",
      "approverName": "Gerente Uno",
      "reason": "Cliente frecuente",
      "listUnitPriceCents": 38900
    }
  ]
  ```

  `listUnitPriceCents` es el precio unitario antes del regalo; es `null` en las líneas sin precio. En `topProducts`, el regalo cuenta sus piezas con venta neta $0.00.

  - **Granel (doc 73 §9.8, solo se agregan campos):** cada fila de `zeroPriceLines` y de `topProducts` trae también **`quantityScale`** (`1` o `1000`), **`displayUnit`** (`"kg"` / `"l"` en una línea por peso, si no `null`) y **`quantityDisplay`** (`"0.400"` en granel, `"2"` en los demás). Cuando `quantityScale` es 1000, `quantity` va en gramos / mililitros: mostrar «0.400 kg» con `quantityDisplay` + `displayUnit`. `listUnitPriceCents` de un regalo por peso es el precio **por kg / l**.

  - **Límite:** solo trae líneas de las ventas que vienen en `confirmed.rows`, y como máximo `rowLimit` (1000) líneas. Campo nuevo **`zeroPriceLinesTruncated`** (boolean): es `true` cuando el periodo tenía más líneas y la lista viene recortada a las primeras `rowLimit`, de la más antigua a la más nueva. En ese caso el PDF agrega la nota «Lista recortada: solo las primeras 1000 líneas del periodo.».
  - Si una línea guardada tiene el nombre de quien aprobó vacío (datos viejos), el reporte muestra «Usuario sin nombre» en lugar de fallar.

## Por qué el motivo es opcional (S3 y S4)

- La auditoría ya guarda quién cobró, quién aprobó (con su PIN) y la línea.
- En S3 el motivo ya se conoce: el producto no tiene precio en el catálogo. Exigirlo solo agregaría fricción en la caja.
- Cuando se manda, sigue la regla de todos los motivos de aprobación: de 3 a 200 caracteres, con los espacios de los extremos recortados.
- Lo que sí sigue obligatorio es el motivo de la aprobación de total en $0.00 (S5 sin cambios).

## Alcance y notas (parte 2)

- La migración `20261221000000_zero_price_gift` agrega:
  - los tipos de auditoría `UNPRICED_LINE_ZERO` y `GIFT`;
  - cuatro columnas a `sale_items`, todas aceptan nulo;
  - un ajuste al CHECK de auditoría: el aprobador sigue siendo obligatorio, pero el motivo es opcional solo para esos dos tipos.
- **Revertir la migración** pierde las marcas de regalo y de «sin precio» en las ventas confirmadas. El regalo conserva su descuento manual del 100 % («Regalo»), así que los totales, tickets y devoluciones no cambian, pero se lee como un descuento manual cualquiera y deja de salir en el reporte. Antes de revertir hay que deshacer los regalos de los borradores (`DELETE …/gift`) o borrar esos borradores.
- **Concurrencia:** regalar, deshacer el regalo y cambiar la cantidad toman el candado de la venta, igual que agregar una línea. Si dos ediciones llegan a la vez, se aplican una después de la otra y ninguna pisa a la otra. No hay cambio de contrato.
- Las cotizaciones no tienen regalo.
- El bot no cambia.

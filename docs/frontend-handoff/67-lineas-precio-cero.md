# 67 · Líneas en $0.00: precio del producto principal y error `LINE_PRICE_MISSING` (backend, 2026-12-08)

Branch `fix/zero-price-lines` (solo local: sin push, sin deploy). Specs de `odd/tasks/zero-price-lines.md` (mensaje FE 3f973ab1). Esta es la **parte 1** (T1: S1, S2, S6). La parte 2 (T2: aprobación por línea S3, «Regalar» S4, S5 sin cambios) se agrega a este mismo archivo después.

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

El borrador se recalcula igual que en cualquier edición (promociones incluidas). La respuesta ya trae el precio nuevo.

Para el FE, el flujo que ya tienen converge solo:

1. Cobrar → **409 `PRICE_OUT_OF_DATE`** («Los precios cambiaron»). Solo pasa si el cajero tenía abierto el borrador viejo.
2. Recargar el borrador → la línea ya trae su precio real (ej. $389.00).
3. Cobrar con el total nuevo → **201**.

Normalmente ni siquiera hay 409: al abrir el borrador, el `GET` ya lo corrige antes de que el cajero lo vea. El cobro **nunca** cambia un precio en silencio: el cajero siempre ve el precio que va a cobrar.

Lo que **no** cambia:

- Una línea con precio distinto de 0 cuyo precio cambió en el catálogo sigue respondiendo **409 `PRICE_OUT_OF_DATE`** al cobrar, igual que hoy. La lectura **no** la vuelve a cotizar; se corrige con cualquier edición del borrador (por ejemplo, volver a elegir la lista).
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
- Una línea que tenía precio y cuyo producto **se quedó sin precio** en el catálogo también responde `LINE_PRICE_MISSING`. Antes respondía 409.

Lo que **no** cambia:

- Las líneas con precio manual (incluido $0.00 manual) no pasan por esta revisión.
- La aprobación de total en $0.00 (S5, `ZERO_TOTAL_APPROVAL_REQUIRED`, `approval` + `reason`) funciona igual.
- `PRICE_OUT_OF_DATE` sigue siendo **409** y tiene el mismo significado: el precio cambió, hay que recargar.

### Sugerencia de UI

Con `LINE_PRICE_MISSING`, marcar las líneas de `items[]` en el carrito, por ejemplo con «Sin precio en catálogo», y ofrecer «Poner precio» o «Quitar». No recargar ni mostrar «Los precios cambiaron».

## Alcance y notas

- La alta de líneas no cambia. Una variante sin precio en ningún lado sigue entrando al borrador a $0.00; el bloqueo es al cobrar.
- El bot (`/chatbot-api` checkout y vista previa) usa la misma regla de herencia y **sus contratos de error no cambian**.
- El catálogo público ya aplicaba D15 en su propia consulta; no cambia.

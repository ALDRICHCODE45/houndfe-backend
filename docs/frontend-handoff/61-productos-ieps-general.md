# 61 — Productos: IEPS fuera del margen (S6) y familia «General» en español (S7)

Fuente: `odd/tasks/audit-decisions-r2.md` S6 y S7 (decisiones del dueño, ítems 3 y 1 del mensaje del FE 56c19755).

**Estado:** hecho en la rama `feat/audit-decisions-r2`. **Sin push y sin deploy.**
Migración: `prisma/migrations/20261216000000_general_family_spanish` (solo datos, idempotente; no se aplicó a ninguna base).

---

## S6 — Margen y ganancia sin IEPS (igual que el IVA)

Dueño: «IEPS fuera del margen del servidor, igual que el IVA.»

Con D7 (handoff 50, §8) el servidor ya quitaba el IVA del precio antes de calcular el margen. Ahora también quita el IEPS. Usa la misma suma de tasas con la que el backend ya pasa el costo de neto a bruto (`PurchaseCost`: bruto = neto × (1 + IVA + IEPS)):

```
precioNeto = round(precio / (1 + tasa IVA + tasa IEPS))
monto      = precioNeto − costo neto de compra   (el costo de la variante si tiene; si no, el del producto)
porcentaje = round(monto / precioNeto × 100)     (0 si precioNeto ≤ 0)
```

- **Dónde:** los mismos campos que en D7: `margin` y `tierPrices[].margin` de las listas de precios del producto (`GET /products/:id` → `priceLists[]`, `GET /products/:id/price-lists`, `PATCH /products/:id/price-lists/:priceListId`) y de los precios por variante (`variants[].variantPrices[]`, `GET/PUT /products/:productId/variants/:variantId/prices[/:priceListId]`).
- **Tasa IEPS:** el `iepsRate` del producto (`IEPS_8` = 8 %, `IEPS_160` = 160 %, `IEPS_30_4` = 30.4 %, …). `NO_APLICA` e `IEPS_0` valen 0.
- **Productos sin IEPS** (`NO_APLICA` / `IEPS_0`): **los mismos números que hoy**, sin ningún cambio.
- **`chargeProductTaxes = false`:** el precio no trae impuestos, así que precio neto = precio (ni IVA ni IEPS).
- **Ejemplos:**
  - $199.90 con IVA 16 % + IEPS 8 % y costo neto $100.00: 19990 / 1.24 = $161.21 neto → `{ amountCents: 6121, amountDecimal: 61.21, percent: 38 }`. Con solo el IVA salía `7233 / 42 %`. El mayoreo de $180.00 da `4516 / 31 %`.
  - $199.90 con IVA 0 % + IEPS 8 %: 19990 / 1.08 = $185.09 → `8509 / 46 %`.
  - El mismo producto con IVA 16 % y sin IEPS: `7233 / 42 %` (igual que antes).
- **La forma del contrato no cambia** (`{ amountCents, amountDecimal, percent }`). Solo cambian los valores de los productos con IEPS. Los precios no se tocan.
- **Para el FE:** si calculan el margen en el cliente, el divisor ahora es `1 + IVA + IEPS` (suma, no producto). Así el cálculo del cliente coincide con el del servidor. También pueden usar directamente el `margin` que manda el servidor.

---

## S7 — Familia «Starter: General» → «General»

Dueño: «traducir la familia «Starter: General» al español → «General» (con Características, Acabado, Notas, Reutilizable, Peso) y dejarla como comodín. No tocar los productos que la usan.»

| `code` (no cambia) | Antes | Ahora |
| --- | --- | --- |
| `starter.general` (familia, id `starter-v1-general`) | Starter: General | **General** |
| `starter.features` (multi) | Features | **Características** |
| `starter.finish` (single) | Finish | **Acabado** |
| `starter.notes` (text) | Notes | **Notas** |
| `starter.reusable` (boolean) | Reusable | **Reutilizable** |
| `starter.weight` (number) | Weight | **Peso** |

- **Solo cambian los textos (`label`).** No cambian los ids, `code`, tipos, vínculos, orden ni dueño (producto/vendible). Tampoco se tocan los borradores ni las publicaciones de los productos que usan la familia. Por ejemplo, «Audit Producto 1» sigue apuntando a la misma familia y a los mismos atributos.
- **Sigue siendo el comodín:** no se archiva ni se oculta, y se sigue ofreciendo como hasta ahora.
- **Instalaciones nuevas:** el seed (`prisma/editorial-vocabulary-seed.data.ts`, `STARTER_V1`) ya crea los textos en español.
- **Bases existentes:** la migración cambia el texto buscando por `code`, y **solo si el texto todavía es el original en inglés**. Si alguien ya le puso otro nombre, no se pisa. Correrla dos veces no cambia nada.
- **Cambia el contenido de las respuestas, no su forma:** los endpoints del vocabulario editorial devuelven los textos nuevos. Si el FE tenía «Starter: General» o los nombres en inglés fijos en el código (para filtrar, ocultar o traducir), que use el `code` (`starter.general`, `starter.*`).
- **No se tradujo (fuera de lo que pidió el dueño):** la opción de Acabado «Matte» (`matte`), la de Características «Washable» (`washable`) y la unidad de Peso «Kilograms» (`kg`) siguen en inglés. Si las quieren en español (por ejemplo «Mate», «Lavable», «Kilogramos»), avisen y se agregan al seed y a la migración con la misma regla.

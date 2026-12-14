# 78 — Listas calculadas, mayoreo por monto y comisionistas

Estado: **diseño (propuesta)**, sin implementar. Origen: respuestas del cliente del 2026-12-12 (`odd/tasks/client-questions-pending.md`, preguntas 1 y 2 y «temas nuevos»). Faltan las **reglas de porcentajes de Cassiel**.

## 1. Cómo funciona hoy (relevante)
- Las listas de precios son **globales** (las mismas para todas las sucursales); cada producto tiene su precio por lista en cada sucursal, con escalonados por cantidad.
- **Público** está fijada como la lista «de venta» por defecto: el POS, el bot, la búsqueda y el catálogo caen a Público cuando no hay otra.
- No hay precios calculados (cada precio se captura a mano), no hay reglas por monto de compra, no hay comisiones ni revendedores.

## 2. Lista de venta por defecto, por sucursal
- Ajuste por sucursal `defaultSaleListId` (en CEDIS e IKAAN: «precio houndfe»). Reemplaza a Público como caída por defecto en POS, bot, cotizaciones, búsqueda y catálogo.
- Público sigue existiendo como **lista de referencia** (precio sugerido de la marca). Se puede seguir usando para vender si una sucursal la elige.

## 3. Listas calculadas
Cada lista puede ser **manual** (como hoy) o **calculada**:

```json
{ "mode": "COMPUTED", "baseListId": "<Público>", "adjustmentPercent": -15.0,
  "rounding": { "mode": "NONE" | "UP_TO_PESO" | "NEAREST_PESO" | "ENDING", "ending": 90 } }
```
- El precio de cada producto en esa lista = precio en la lista base × (1 + %), redondeado según la regla. Aplica a productos, variantes y escalonados.
- Se recalcula sola cuando cambia el precio base o la regla (y se puede «recalcular todo» a mano). Los precios se guardan calculados, así que vender no cambia de velocidad.
- **Precio propio:** un producto puede tener un precio fijo en una lista calculada (excepción); queda marcado y no se pisa al recalcular, hasta que se lo devuelva a «calculado».
- La base puede ser cualquier lista (p. ej. Veterinario sobre Público, y otra sobre Veterinario), sin ciclos.
- Las reglas concretas (qué % y qué redondeo por lista) las define Cassiel; el sistema no las fija.

## 4. Mayoreo por monto de compra
Regla por sucursal (y por canal: POS, bot, cotizaciones):

```json
{ "listId": "<Mayoreo>", "thresholdCents": 500000, "basis": "DEFAULT_LIST_SUBTOTAL", "channels": ["POS", "BOT", "QUOTATION"] }
```
- Si el subtotal de la venta, calculado con la lista por defecto, llega al monto, las líneas pasan al precio de Mayoreo; si baja, vuelven. La pantalla muestra «Precio de mayoreo aplicado (desde $5,000)».
- No toca líneas con precio manual ni ventas con lista elegida a mano.
- **Clientes con mayoreo siempre:** ya funciona hoy (lista asignada al cliente) y gana sobre la regla.
- Se puede tener más de un escalón (p. ej. $5,000 → Mayoreo, $20,000 → Distribuidor) si lo piden.

## 5. Comisionistas (revendedores) con portal propio
Reemplaza el «atajo» de hoy: a cada comisionista se le manda un PDF del catálogo con los precios de su lista «Comisionista», porque **no debe ver los precios normales**; él avisa por mensaje qué vendió y a dónde enviarlo, el equipo lo registra a mano, y al final del periodo se calculan y pagan las comisiones. Mucho rollo y poco registro (dueño, 2026-12-12/13).

- **Comisionista**: persona externa con su propio acceso al sistema (portal), con: nombre, teléfono, correo, **lista de precios asignada** (la que ve y a la que vende), **% de comisión** (5, 10 o el que se acuerde), activo/inactivo.
- **Portal del comisionista** (solo lo suyo, nada más del sistema):
  - catálogo con **únicamente los precios de su lista** (sin precio normal ni costos); existencias según el ajuste `stockVisibility`: `NONE` (nada), `AVAILABILITY` (disponible / agotado, por defecto) o `QUANTITY` (cantidad), configurable por negocio y, si se quiere, por comisionista;
  - **registrar un pedido**: productos, cantidades, cliente final y **dirección de envío**;
  - ver sus pedidos (estado, envío) y sus comisiones (pendientes, por pagar, pagadas).
- **Pedido del comisionista → venta**: según el ajuste `orderIntake` (configurable, también por comisionista): `REVIEW` (por defecto, decisión del dueño): el pedido llega a una bandeja del equipo, que lo revisa y lo convierte en venta; `AUTO`: se crea la venta directo. El envío se gestiona en el sistema como cualquier pedido con envío y la venta queda ligada al comisionista.
- **Comisión** (decidido por el dueño, 2026-12-13): % sobre el **subtotal de productos después de descuentos, sin envío**; se vuelve **pagable cuando la venta está cobrada completa**; una cancelación la revierte.
- **Liquidación**: «Comisiones por pagar» por comisionista y periodo (semana, mes o rango libre) → registrar el pago (salida de caja o transferencia). Reporte de pagadas y pendientes.
- Las listas «Comisionista» dejan de ser un atajo para PDFs: pasan a ser la lista asignada a cada comisionista en su portal.

## 6. Etiquetas (para después, mismo modelo para varias cosas)
Etiquetas libres con color, asignables a clientes (y más adelante a productos, ventas, comisionistas). Filtro y acciones masivas en las listas. Reemplazan las marcas en el nombre (`//pack`, `hfe`, `nuevo`) al migrar desde Pulpos.

## 7. Decisiones del dueño (2026-12-13)
- Base de la comisión: «Productos sin envío (Recomendado)».
- Comisión pagable: «Cuando la venta está cobrada (Recomendado)».
- Mayoreo por monto: «Con la lista por defecto, por sucursal (Recomendado)».
- Comisionistas: no deben ver precios normales; deben entrar al sistema y registrar su venta (portal), en lugar de PDF + mensajes.
- Pedido del comisionista: «Lo confirma el equipo (Recomendado)» como valor por defecto.
- Existencias en el portal: configurable (respuesta del dueño: no es una cosa u otra).

## 8. Regla de diseño
«Personalización antes que bipolaridad» (dueño, 2026-12-13, sobre el stock en el portal): el negocio está en expansión y tiene muchas excepciones; el sistema se adapta a su realidad con ajustes, no ellos al sistema. Por eso las opciones de este doc son **ajustes con un valor por defecto**, no reglas fijas: `stockVisibility`, `orderIntake`, base y momento de la comisión, regla de mayoreo y redondeo de listas calculadas.

## 9. Fases
1. Lista de venta por defecto por sucursal (§2).
2. Listas calculadas + precio propio + recálculo (§3) — después de las reglas de Cassiel.
3. Mayoreo por monto (§4).
4. Comisionistas: alta, portal (catálogo con su lista, pedidos), bandeja del equipo, comisiones y liquidación (§5).
5. Etiquetas (§6).

Estimado: fases 1-3 ≈ 1 semana; comisionistas con portal ≈ 1.5 semanas (backend; el portal también lleva FE); etiquetas, unos días.

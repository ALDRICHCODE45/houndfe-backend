# 64 · Cobro en parada de ventas sin método de entrega (backend, 2026-12-06)

Branch `feat/audit-decisions-r2` (solo local: sin push, sin deploy). Spec S13 de `odd/tasks/audit-decisions-r2.md` (dueño vía FE f78c0e8d):

> «El repartidor cobra todo lo de su ruta». Si la venta está en una parada de SU ruta asignada, el repartidor la puede cobrar aunque no tenga `deliveryMethod`; la propiedad de la ruta es el control.

## Qué cambia para el FE

**Nada en el request ni en la respuesta.** `POST /delivery-routes/:id/stops/:stopId/payments` sigue igual: mismo body, mismo `Idempotency-Key` y misma respuesta. Tampoco cambia la custodia del efectivo (handoff 63).

Lo único que cambia: las ventas POS a domicilio con `deliveryMethod: null` (ventas «legacy» que las rutas sí aceptan) **ya no responden 404 `SALE_NOT_FOUND`** cuando las cobra el repartidor asignado o un gerente de rutas, aunque otra persona haya hecho la venta. En dev hay 18 de estas ventas pendientes.

## Lo que sigue igual

- Un repartidor que **no** es el asignado de la ruta: **403** `INSUFFICIENT_PERMISSIONS`. Si usa su propia ruta con una parada ajena: **422** `UNKNOWN_STOP_ID`.
- Ruta en `DRAFT` o `CANCELLED`: **422** `PAYMENT_ROUTE_NOT_ACTIVE`. Parada saltada: **422** `STOP_SKIPPED`.
- Las demás reglas del cobro no cambian: venta confirmada, no pagar de más (`PAYMENT_EXCEEDS_DEBT`), formas de pago, idempotencia y caja.
- `POST /sales/:id/payments` (cobro genérico desde la venta) **no cambia**: si quien cobra no es el cajero de la venta y la venta no tiene `deliveryMethod`, sigue respondiendo 404 `SALE_NOT_FOUND`.
- La venta que se cobra siempre es la de la parada; el servidor no lee ningún `saleId` del body.

# 60 · Cotización → venta con promociones vencidas (backend, 2026-12-06)

Branch `feat/audit-decisions-r2` (solo local: sin push, sin deploy). Spec S5 de `odd/tasks/audit-decisions-r2.md` y contrato acordado en el mensaje FE fa8ae611 (c).

**Sin migración.** La ruta y los permisos no cambian: `POST /quotations/:id/convert-to-sale` pide `create:Sale` + `update:Quotation` y el header `Idempotency-Key`.

---

## 1 · Qué cambia

Hasta ahora, si una promoción aplicada en la cotización ya había vencido, la conversión no avisaba:
- un descuento **de línea** vencido pasaba a la venta como descuento manual, con el monto cotizado;
- una promoción **de pedido** (ORDER) vencida se perdía sin aviso, y la venta quedaba más cara que la cotización.

Ahora el usuario elige qué hacer:

1. Si convierte **sin** el flag y alguna promoción aplicada venció, responde **409 `EXPIRED_PROMOTIONS`** con la lista de promociones vencidas. **No se escribe nada**: no se crea la venta, la cotización no cambia y la `Idempotency-Key` queda libre.
2. El FE pregunta al usuario y **reintenta** con `honorExpiredPromotions: true | false`.
3. Si ninguna promoción aplicada venció, el flag se **ignora** y la conversión funciona igual que antes, mande lo que mande.

### Cuándo una promoción está «vencida»

Se usa la misma regla del estado efectivo de las promociones, evaluada en el momento de convertir:
- terminada a mano (`manuallyEnded`), **o**
- `endDate` ya pasó (`endDate < ahora`; en el instante exacto de `endDate` todavía está vigente).

Solo cuentan las promociones que **aplicaron** descuento en la cotización: el descuento de cada línea y la promoción de pedido. Una promoción **borrada** no se reporta y sigue el comportamiento anterior (descuento manual con el monto cotizado).

## 2 · Request

`POST /quotations/:id/convert-to-sale`

Headers: `Idempotency-Key: <string>` (obligatorio, como antes).

Body (todo opcional; un body vacío funciona igual que antes):

```json
{
  "honorExpiredPromotions": true,
  "reason": "Precio pactado con el cliente",
  "approval": { "approverUserId": "…", "pin": "1234" }
}
```

| Campo | Tipo | Significado |
| --- | --- | --- |
| `honorExpiredPromotions` | `boolean` (opcional) | **Nuevo.** `true` = se respetan los descuentos cotizados aunque la promoción haya vencido. `false` = se quitan los descuentos vencidos y la venta se cobra sin ellos. Si no se manda y hay vencidas → 409. Un valor que no sea booleano (`"yes"`, `1`) → **400**. |
| `reason`, `approval` | sin cambios | Aprobación del gerente para precios manuales (handoff L8). |

**Idempotencia:** `honorExpiredPromotions` **sí** forma parte de la huella de la `Idempotency-Key` (`reason` / `approval` siguen sin formar parte):
- después de un 409 se puede reintentar con la **misma** key, porque el 409 no la consume;
- si una conversión ya se completó, repetirla con la misma key y el **mismo** flag devuelve la respuesta guardada;
- repetirla con la misma key y **otro** valor del flag responde `409 IDEMPOTENCY_KEY_CONFLICT`.

## 3 · Response 409 — `EXPIRED_PROMOTIONS`

```json
{
  "statusCode": 409,
  "code": "EXPIRED_PROMOTIONS",
  "error": "EXPIRED_PROMOTIONS",
  "message": "2 quoted promotion(s) expired; choose whether to honor them",
  "timestamp": "2026-12-06T18:20:11.512Z",
  "promotions": [
    {
      "promotionId": "8f0c2a7e-3b7d-4a55-9a3e-0d1f6b2c9e11",
      "title": "10% en croquetas Hill's",
      "expiredAt": "2026-11-30T05:59:59.999Z"
    },
    {
      "promotionId": "c41d7e90-55a2-4f1b-8c0e-7a9b3d2e6f04",
      "title": "Buen Fin 10%",
      "expiredAt": "2026-11-18T05:59:59.999Z"
    }
  ]
}
```

- `code` y `promotions` son el contrato acordado. `statusCode`, `error`, `message` y `timestamp` son el sobre habitual de los errores del backend (`error` repite el código).
- `promotions` va en el orden de la cotización: primero las promociones de línea, después la de pedido. No hay ids repetidos.
- `expiredAt` es un instante ISO (UTC): la `endDate` de la promoción o, si se terminó a mano, el momento en que se terminó. Para mostrarlo, conviértelo a la zona de la sucursal (`America/Mexico_City`): `2026-11-30T05:59:59.999Z` = «29 nov 2026».

Copy sugerido: «Estas promociones vencieron desde que se hizo la cotización: … ¿Respetar el precio cotizado o cobrar sin ellas?» → botones «Respetar» (`true`) / «Cobrar sin promociones vencidas» (`false`).

## 4 · Reintento — qué hace cada valor

La respuesta 201 tiene la misma forma de siempre: `{ quotation, sale, suppressedPromotions }`.

### `honorExpiredPromotions: true` — respetar

- La venta queda con los descuentos cotizados y su total es **exactamente** el de la cotización (misma regla del commit 2f1b8909).
- Descuento de línea vencido: pasa a la venta como **descuento manual** con el monto cotizado y el título de la promoción.
- Promoción de pedido vencida: el motor ya no la aplica, así que su monto se **reparte entre las líneas** como descuento manual (en la misma proporción que usa la cotización para el IVA). Para que el total cuadre al centavo, una línea puede dividirse en dos líneas del mismo producto. La venta queda **sin** `appliedOrderPromotion`.
- Como son descuentos manuales, se aplica la regla de aprobación del gerente (L8): si superan el umbral de la sucursal, la respuesta es `APPROVAL_REQUIRED` y hay que reintentar con `reason` + `approval` (y el mismo flag).
- Si una línea tenía una promoción de línea todavía vigente y además recibió parte de la promoción de pedido, ambos descuentos quedan juntos en un solo descuento manual. La promoción de línea no se aplica otra vez y no aparece en `suppressedPromotions`.

Ejemplo (artículo de $689.00, 10% de línea + 10% de pedido «Buen Fin», cotizado en $558.09, «Buen Fin» vencida): venta en **$558.09**.

### `honorExpiredPromotions: false` — cobrar sin las vencidas

- Descuento de línea vencido: se quita y la línea queda a su precio cotizado sin descuento.
- Promoción de pedido vencida: no pasa a la venta.
- Los descuentos que **siguen vigentes** se mantienen como en la cotización.
- Si sigue vigente una promoción **de pedido** pero se quitó un descuento de línea vencido, cambia la base sobre la que se calcula. En ese caso la promoción de pedido no puede quedar con el monto cotizado: queda vetada y aparece en `suppressedPromotions`. El cajero la puede volver a activar con `POST /sales/drafts/:id/manual-promotions/:promotionId`, y entonces se recalcula sobre la nueva base.

Ejemplos (mismo artículo):
- solo la promoción de línea, vencida: venta en **$689.00**;
- línea vigente + «Buen Fin» vencida: venta en **$620.10**, con la promoción de línea aplicada como promoción.

### Sin promociones vencidas

Igual que antes, con o sin flag: por ejemplo, $558.09 con la promoción de pedido aplicada una sola vez.

## 5 · Errores (resumen)

| Caso | HTTP | Código |
| --- | --- | --- |
| Hay promociones vencidas y no se mandó el flag | 409 | `EXPIRED_PROMOTIONS` (con `promotions`) |
| `honorExpiredPromotions` no es booleano | 400 | validación |
| Misma key con otro valor del flag | 409 | `IDEMPOTENCY_KEY_CONFLICT` |
| Los demás (vencida, cancelada, ya convertida, líneas no disponibles, `APPROVAL_REQUIRED`, …) | sin cambios | sin cambios |

Orden de las validaciones: estado de la cotización → líneas disponibles (`QUOTATION_LINES_UNAVAILABLE`) → promociones vencidas (`EXPIRED_PROMOTIONS`) → aprobación (`APPROVAL_REQUIRED`).

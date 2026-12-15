# 80 — Mover un empleado o un cliente a otra sucursal

Estado: **diseño aprobado por el dueño (2026-12-15); fase 1 implementada (§8.1: claves `move:User` / `move:Customer`, `create-options` y `POST /admin/users` con `memberships`); fase 2 implementada (§3, §7.2; las aclaraciones y desvíos de la implementación van marcados «Fase 2»); fase 3 implementada (§4, marcada «Fase 3»); fase 4 implementada (§3.5, §4.3 y §4.4, marcada «Fase 4»)**; decisiones sobre los puntos abiertos en §7 y cambios pedidos por el FE el mismo día (ruta en curso obligatoria de reasignar, modo `USE_LINKED`, filtro «Movidos a otra sucursal», clientes movidos en la búsqueda del POS). Origen: `frontend-houndfe/odd/tasks/move-user-customer.md` (S1-S9, decisiones del dueño del 2026-12-15) y `odd/tasks/move-user-customer.md` del backend (S5 afinado por el dueño el 2026-12-15).

Sirve para corregir a una persona que quedó registrada en la sucursal equivocada. Reusa el patrón del doc 79 (mover venta): **elegibilidad → vista previa con token → mover** en una sola operación de todo o nada, con `Idempotency-Key`, un motivo obligatorio y un rastro visible en las dos sucursales. Además, «Crear usuario» deja elegir la sucursal (o varias) para que el error no vuelva a ocurrir.

En todo el documento, **origen** es la sucursal actual (la del JWT) y **destino** es `targetTenantId`.

## 1. Conceptos

- **Mover empleado** cambia sus **membresías**, no la cuenta: el usuario es global y lo que pertenece a una sucursal son sus filas `TenantMembership` (una por rol). Al mover:
  - se crean los roles del destino, elegidos a mano (S3);
  - según la opción elegida en el diálogo (S2), se quitan los del origen («Sale de Centro», la opción por omisión) o se conservan («Se queda en las dos»).
- **Trabajo abierto del empleado en el origen** (S4):
  - una **caja abierta bloquea** el movimiento, y también tener efectivo de reparto en mano;
  - los borradores, las cotizaciones, las rutas de reparto y las solicitudes del bot se listan, y cada uno se **reasigna** a otra persona del origen o **se queda como está**.
- **Mover cliente** (S5, afinado por el dueño): «Historial queda en Centro, visible en Norte»:
  - Sin deuda ni saldo a favor:
    - se **crea el cliente en el destino** con sus datos, direcciones y mascotas, **vinculado** al de origen (doc 76);
    - el del origen queda **archivado como «Movido a Norte»** y ya no se le puede vender;
    - sus ventas, cobros y reembolsos **se quedan en el origen** (folios, cajas y stock son de allá) y se ven en solo lectura desde la ficha del destino;
    - las **cotizaciones abiertas** pasan al destino con folio nuevo.
  - Con deuda o saldo a favor: no se mueve. Se ofrece **«Copiar a Norte y vincular»** (doc 76, `POST /customer-links/copies`) y el dinero se queda en el origen.

## 2. Permisos (S6)

- Se agregan dos claves nuevas, **`move:User`** («Mover empleado») y **`move:Customer`** («Mover cliente»). Se requieren **en el origen y en el destino**. Por omisión solo las tiene Manager, en el seed y con un script para las bases existentes, igual que `move:Sale`.
- El origen se valida en el guard de la ruta. El destino se valida con la membresía y la habilidad de allá, y se vuelve a validar dentro de la transacción.
- Advertencia: un rol personalizado con `manage:User` o `manage:Customer` recibe `move` implícitamente, porque en CASL `manage` incluye todas las acciones. Los roles por omisión no usan `manage`.
- Para mover un empleado siguen valiendo las reglas de rango de membresías:
  - `INSUFFICIENT_RANK`: no se puede mover a alguien con más permisos que uno;
  - `assertRolesGrantable`: solo se pueden dar roles que uno puede otorgar.

## 3. Mover empleado

### 3.1 Elegibilidad

`GET /users/:userId/move/eligibility?targetTenantId=` (`read:TenantMembership`, `Cache-Control: no-store`). Sin `targetTenantId` devuelve solo los bloqueos propios de la persona y la lista de destinos.

```json
{
  "canMove": false,
  "user": { "id": "…", "name": "Ana López", "email": "ana@…" },
  "originRoles": [ { "id": "…", "name": "Cajero" } ],
  "otherBranches": [ { "tenantId": "sur", "name": "Sur" } ],
  "blockers": [ { "code": "OPEN_TILL", "message": "Ana tiene la caja «Caja 1» abierta. Ciérrenla antes de moverla.", "ref": { "cashSessionId": "…" } } ],
  "targets": [
    { "tenantId": "norte", "name": "Norte", "canMoveHere": true, "isMemberAlready": false, "blockers": [] }
  ]
}
```

Bloqueos de la persona (no dependen del destino):

| Código | Motivo |
|---|---|
| `NO_PERMISSION` | falta `move:User` en el origen |
| `NOT_IN_BRANCH` | la persona no es miembro del origen |
| `SELF` | no te podés mover a vos (propuesta, §7) |
| `SUPER_ADMIN` | las cuentas globales no se mueven |
| `INSUFFICIENT_RANK` | tiene permisos que vos no tenés |
| `ACCOUNT_MANAGED_ELSEWHERE` | también es miembro de una sucursal donde no tenés `move:User` (`otherBranches` dice cuáles) |
| `OPEN_TILL` | tiene una caja `OPEN`, `COUNTING` o `SUBMITTED` en el origen; `ref.cashSessionId` |
| `CASH_IN_HANDS` | como repartidor tiene efectivo en mano (`IN_HANDS`) o una entrega de efectivo pendiente (`PENDING`) |

Bloqueos del destino: `NOT_A_MEMBER` (vos no sos miembro allá), `NO_PERMISSION` (te falta `move:User` allá), `TARGET_INACTIVE` y `SAME_BRANCH`, e `INSUFFICIENT_RANK` cuando ya es miembro allá con permisos que vos no tenés allá.

`isMemberAlready: true` no es un bloqueo. Significa que la persona ya está en el destino, así que se reemplaza su juego de roles allá por el que elijas (§3.3).

**Fase 2 — aclaraciones de la implementación:**
- `targets`: sin `targetTenantId` trae las sucursales activas donde tenés `move:User`, sin la actual, por nombre (como en el doc 79). Con `targetTenantId` trae una sola entrada con el veredicto de esa sucursal; si no sos miembro allá, `name` es `null` e `isMemberAlready` es `false` (no se revela nada de una sucursal ajena).
- Las dos formas dan el mismo veredicto por sucursal: la lista también trae `INSUFFICIENT_RANK` (y `canMoveHere: false`) cuando ya es miembro allá con permisos que vos no tenés allá.
- `isMemberAlready` viene `false` (y sin `INSUFFICIENT_RANK` del destino) cuando la persona no es miembro del origen (`NOT_IN_BRANCH`) o cuando el destino está bloqueado por `NO_PERMISSION` o `TARGET_INACTIVE`. Así la elegibilidad no sirve para averiguar en qué sucursales está alguien.
- `otherBranches`: todas las demás sucursales de la persona. El bloqueo `ACCOUNT_MANAGED_ELSEWHERE` dice cuáles bloquean en `ref.tenantIds` (las que no te dejan mover, §7.2). Una sucursal desactivada cuenta como «no te deja».
- `NOT_IN_BRANCH`: `user` viene con `name` y `email` en `null` (no se muestran datos de alguien que no es de la sucursal).
- `OPEN_TILL` sale una vez por caja, cada una con su `ref.cashSessionId`. `CASH_IN_HANDS` trae `ref: { inHandsCents, pendingHandovers }`.
- `INSUFFICIENT_RANK` y `ACCOUNT_MANAGED_ELSEWHERE` no salen para `SELF`.

### 3.2 Vista previa

`POST /users/:userId/move/preview` `{ "targetTenantId": "norte", "keepOrigin": false }` no tiene efectos. Si hay bloqueos responde 422 `MOVE_BLOCKED` con `blockers`.

```json
{
  "token": "…",
  "expiresAt": "2026-12-15T20:10:00.000Z",
  "keepOrigin": false,
  "targetRoles": [
    { "id": "…", "name": "Cajero", "grantable": true },
    { "id": "…", "name": "Manager", "grantable": false, "reason": "INSUFFICIENT_RANK" }
  ],
  "currentTargetRoleIds": [],
  "openWork": [
    {
      "kind": "DRAFT_SALE",
      "label": "Borradores",
      "items": [ { "id": "…", "title": "Borrador de Juan Pérez", "subtitle": "3 productos · $1,250.00", "updatedAt": "…" } ],
      "candidates": [ { "userId": "…", "name": "Luis" } ]
    },
    { "kind": "QUOTATION", "label": "Cotizaciones", "items": [ { "id": "…", "title": "C-202612-000013", "subtitle": "Enviada · $3,400.00" } ], "candidates": [] },
    { "kind": "DELIVERY_ROUTE", "label": "Rutas de reparto", "items": [], "candidates": [] },
    { "kind": "CHATBOT_REQUEST", "label": "Solicitudes del bot", "items": [], "candidates": [] }
  ],
  "warnings": [ { "code": "LIVE_CHAT_WILL_END", "message": "Ana atiende 1 chat en vivo; se cerrará al moverla." } ]
}
```

- `targetRoles`: todos los roles del destino. Nada viene preseleccionado (S3). `currentTargetRoleIds` trae los roles que ya tiene allá cuando `isMemberAlready` es verdadero.
- `openWork`: los cuatro grupos siempre vienen, aunque estén vacíos, en este orden. Qué se cuenta como abierto en cada uno:

| `kind` | Qué entra | Se reasigna | Candidatos (miembros activos del origen, sin contar a la persona) |
|---|---|---|---|
| `DRAFT_SALE` | ventas `DRAFT` donde es cajero (`userId`) o vendedor (`sellerUserId`) | el campo que la apunta | con `create:Sale` |
| `QUOTATION` | cotizaciones `DRAFT` o `SENT` donde es vendedor | `sellerUserId` | con `update:Quotation` |
| `DELIVERY_ROUTE` | rutas `DRAFT` o `ACTIVE` donde es repartidor | `driverUserId` | los que pueden ser repartidores (mismo criterio que el selector de repartidor de hoy) |
| `CHATBOT_REQUEST` | solicitudes `NEW` o `IN_PROGRESS` asignadas a ella | asignado; `claimedAt` se reinicia | con permiso para atender solicitudes |

**Fase 2 — criterio exacto de candidatos** (miembros activos del origen, sin la persona, por nombre; los permisos se suman entre sus roles de esa sucursal y `manage` / `all` cuentan, como en CASL):
- `DRAFT_SALE`: `create:Sale`. El selector de vendedor de hoy (`GET /users/assignable`) lista a cualquier miembro activo; aquí se pide `create:Sale` porque el borrador se sigue trabajando en el POS.
- `QUOTATION`: `update:Quotation` (el permiso de las rutas que editan cotizaciones). Ningún rol por omisión lo tiene: sin un rol que lo dé, el grupo viene sin candidatos.
- `DELIVERY_ROUTE`: la regla de `GET /users/assignable-drivers`: algún rol con `read` + `update:DeliveryRoute` y ninguno con `create` / `delete:DeliveryRoute` ni `manage:all`.
- `CHATBOT_REQUEST`: `read` + `update:ChatbotRequest`, la misma regla de `GET /chatbot-requests/assignable-users` y del `reassign` de hoy.
- Una solicitud `NEW` nunca tiene asignado (regla de la base), así que en la práctica el grupo trae solo `IN_PROGRESS`.
- Cada ítem trae `required` (verdadero o falso).

- **Ruta en curso** (cambio del 2026-12-15): con `keepOrigin: false`, cada ítem de `DELIVERY_ROUTE` en estado `ACTIVE` viene con `"required": true` y solo admite `REASSIGN`. Los demás ítems (y las rutas `DRAFT`) traen `required: false`.
- Con `keepOrigin: true` el trabajo abierto se lista igual (puede quedarse como está). Con `false`, lo que quede como está queda a nombre de alguien que ya no es miembro, y la vista previa lo avisa con `warnings: ORPHANED_WORK`.
- El `token` vale 10 minutos y resume el estado. Si al mover algo cambió (otra caja abierta, un borrador nuevo, un rol que ya no se puede otorgar), la respuesta es 409 `CONFLICT` con `changed: ["blockers" | "openWork" | "targetRoles"]`, igual que en el doc 79.
  - **Fase 2:** `openWork` incluye `keepOrigin`, los ítems (con `updatedAt`, título y subtítulo), `required` y los candidatos; cambiar `keepOrigin` entre la vista previa y el mover también da `changed: ["openWork"]`. `blockers` incluye los roles de origen y si ya es miembro del destino.
  - **Fase 2:** el token se revisa antes que los bloqueos. Por eso una caja abierta después de la vista previa da 409 `CONFLICT` con `changed: ["blockers"]`, y la vista previa siguiente da 422 `MOVE_BLOCKED`. Un token vencido da 409 `MOVE_TOKEN_EXPIRED` y uno inválido 400 `MOVE_TOKEN_INVALID` (los códigos del doc 79).
- **Fase 2:** la vista previa pide `read:TenantMembership` en el guard, igual que la elegibilidad. `keepOrigin` es opcional (omitido = `false`).

### 3.3 Mover

`POST /users/:userId/move` (`move:User`, 201). Encabezado: `Idempotency-Key` (obligatorio, hasta 200 caracteres).

```json
{
  "token": "…",
  "targetTenantId": "norte",
  "keepOrigin": false,
  "targetRoleIds": ["…"],
  "reason": "Se dio de alta en Centro por error",
  "resolutions": [
    { "kind": "DRAFT_SALE", "id": "…", "action": "REASSIGN", "toUserId": "…" },
    { "kind": "QUOTATION", "id": "…", "action": "KEEP" }
  ]
}
```

- `reason` es obligatorio: se recorta y debe quedar entre 3 y 500 caracteres; si no, 400 `INVALID_ARGUMENT`.
- `targetRoleIds` necesita al menos un rol; todos deben ser del destino y poder otorgarse.
- Un ítem de `openWork` que no aparece en `resolutions` se toma como `KEEP`. Un `id` que no estaba en la vista previa da `CONFLICT`.
- Un ítem con `required: true` (ruta `ACTIVE` con `keepOrigin: false`) sin `REASSIGN`, o con `KEEP`, da 422 `ACTIVE_ROUTE_REQUIRES_REASSIGN` con `{kind, id}`.

En una transacción:
1. crea los roles del destino (o reemplaza los que ya tenía allá);
2. si `keepOrigin` es falso, borra sus membresías del origen;
3. aplica las reasignaciones;
4. si deja el origen, cierra sus chats en vivo allá;
5. guarda el rastro `StaffMove` (§3.5);
6. avisa a quienes tienen `move:User` en las dos sucursales y a la persona movida.

**Fase 2 — desvíos:**
- **Paso 4 no se hace todavía.** Cerrar un chat en vivo de forma segura necesita el orden de bloqueos y el aviso al bot del módulo de solicitudes del bot (solicitud → conversación → feed → grupo → tiempo real al final), que está fuera de esta fase. La vista previa avisa con `LIVE_CHAT_WILL_END` (chats `STARTING` o `ACTIVE` que atiende en el origen, solo con `keepOrigin: false`). Después de moverla ya no puede responder, y el chat se cierra solo por inactividad. Mejor terminarlo antes.
- **Paso 6 (fase 4, implementado):** el aviso `STAFF_MOVED` se escribe en la misma transacción del mover (§3.5); una repetición con la misma llave no avisa otra vez.
- Reasignar una solicitud del bot escribe lo mismo que el `reassign` de hoy: asignado, `claimedAt` = ahora, `version` + 1 y el evento `REASSIGNED` (con `staffMove: true` en `data`). No se envía el aviso «te reasignaron» ni se pasa la sesión en vivo a la otra persona.
- `targetRoleIds` repetidos se toman una vez. Una entrada de `resolutions` repetida o mal formada da 400 `INVALID_ARGUMENT`.

Orden de bloqueos: clave advisory `staff-move:<userId>`, luego el usuario con `FOR UPDATE` (el mismo bloqueo que usa la edición de membresías, para no cruzarse con un PATCH o DELETE simultáneo), luego sus cajas (se vuelve a revisar `OPEN_TILL`), luego las filas de trabajo ordenadas por id y al final las personas elegidas en `toUserId` (`FOR SHARE`, ordenadas por id).

- **Personas que reciben el trabajo:** después de bloquearlas se revisa otra vez que cada una siga siendo candidata de su grupo (miembro activa del origen con el permiso). Si a alguna la quitaron de la sucursal o le quitaron el permiso mientras tanto, la respuesta es 409 `CONFLICT` con `changed: ["openWork"]`, igual que si hubiera pasado antes de mover. Una vista previa nueva trae los candidatos de ahora. Si dos movimientos se eligen mutuamente como receptor, uno puede dar 409 `CONCURRENT_UPDATE_CONFLICT` (se reintenta con la misma llave).
- **Límite conocido:** abrir una caja no usa el bloqueo del usuario. Una caja que se abre justo mientras se mueve a la persona no lo frena (la ventana es de milisegundos). Esa caja queda a nombre de alguien que ya no es de la sucursal y se cierra a mano.

Respuesta 201:

```json
{ "moveId": "…", "userId": "…", "fromTenantId": "centro", "toTenantId": "norte", "keepOrigin": false,
  "targetRoleIds": ["…"], "reassigned": 3, "kept": 1, "movedAt": "…", "movedBy": { "id": "…", "name": "…" } }
```

Errores:

| Código | HTTP | Motivo |
|---|---|---|
| `MOVE_BLOCKED` | 422 | trae `blockers` |
| `CONFLICT` | 409 | trae `changed` |
| `CONCURRENT_UPDATE_CONFLICT` | 409 | se puede reintentar con la misma llave |
| `IDEMPOTENCY_KEY_REQUIRED` / `IDEMPOTENCY_KEY_TOO_LONG` | 400 | |
| `IDEMPOTENCY_KEY_REUSED` | 409 | la misma llave con otro cuerpo |
| `INVALID_ARGUMENT` | 400 | motivo inválido |
| `TARGET_ROLES_REQUIRED` | 400 | sin roles de destino |
| `ROLE_TENANT_MISMATCH` | 400 | un rol no es del destino |
| `ROLE_NOT_GRANTABLE` | 403 | un rol que no podés otorgar |
| `ACTIVE_ROUTE_REQUIRES_REASSIGN` | 422 | una ruta en curso sin reasignar; trae `{kind, id}` |
| `INVALID_REASSIGNEE` | 400 | `toUserId` no figura en los candidatos de su grupo; trae `{kind, id}` |
| `MOVE_TOKEN_EXPIRED` / `MOVE_TOKEN_INVALID` | 409 / 400 | **Fase 2:** token vencido (más de 10 minutos) o inválido, como en el doc 79 |

Repetir la misma llave con el mismo cuerpo devuelve el mismo 201.

### 3.4 Sesión activa de la persona movida (S7)

Se resuelve con **un código nuevo más un cambio de sucursal hecho por el FE**. El servidor no cambia la sucursal por su cuenta, por dos motivos:
- hay un solo refresh token por usuario, así que reemitirlo desde el servidor cerraría la sesión en sus otros dispositivos;
- las peticiones que ya estaban en curso fallarían a la mitad.

- Si una petición llega con un JWT cuya sucursal ya no tiene membresía, y existe un `StaffMove` que la sacó de ahí, la respuesta es **403 `MEMBERSHIP_MOVED`**:

  ```json
  {
    "statusCode": 403,
    "error": "MEMBERSHIP_MOVED",
    "code": "MEMBERSHIP_MOVED",
    "message": "Te movieron a Norte.",
    "movedTo": { "tenantId": "norte", "name": "Norte", "roleNames": ["Cajero"] },
    "movedAt": "2026-12-15T19:40:00.000Z",
    "movedBy": { "name": "Luis" }
  }
  ```

  - `movedTo` es la sucursal donde la persona **es miembro ahora**. Si después la movieron otra vez (Centro → Norte → Sur, cada vez saliendo), `movedTo` es Sur. Se sigue la cadena de movimientos que la sacaron de cada destino.
  - `movedTo.roleNames`: los nombres de sus roles en esa sucursal, por nombre.
  - `movedTo: null` cuando no hay una sucursal activa donde siga siendo miembro por esa cadena (por ejemplo, la quitaron de Norte con un DELETE normal). El mensaje es entonces «Te movieron de esta sucursal.» y el FE la manda a elegir sucursal o a iniciar sesión.
  - `movedAt` y `movedBy` son del movimiento que la sacó de la sucursal de su sesión.

  Sale en estos lugares:
  - el guard de permisos (todas las rutas con permisos);
  - `POST /auth/refresh`, que hoy firma de nuevo con la sucursal vieja y pasaría a responder este 403;
  - `GET /auth/me`.

  Si se quitó la membresía sin un movimiento (un DELETE normal), todo sigue como hoy (`INSUFFICIENT_PERMISSIONS`).

  **Fase 2 — cómo se decide:** la sucursal del JWT no tiene membresía de la persona y el movimiento más reciente que toca esa sucursal es uno que la sacó de ahí (`fromTenantId` = esa sucursal, `keepOrigin: false`). Si después la movieron de vuelta, ese movimiento es el más reciente y no sale el 403.
  - En el guard solo se consulta cuando la petición ya iba a ser rechazada: una petición permitida no hace ninguna consulta extra.
  - El refresh rechazado no rota el refresh token.
  - Límite conocido: si la volvieron a agregar con `POST /tenants/:id/members` y después la quitaron con un DELETE normal, todavía responde `MEMBERSHIP_MOVED` con el movimiento viejo (no hay historial de membresías para distinguirlo).
- El FE, ante `MEMBERSHIP_MOVED`:
  1. muestra «Te movieron a Norte»;
  2. llama `POST /auth/switch-tenant { "tenantId": "norte" }` (ya es miembro allá) y guarda los tokens nuevos;
  3. recarga la vista.
- **Si el access token ya venció** (no se puede llamar a switch-tenant), el FE se recupera con el refresh:
  1. `POST /auth/refresh { "refreshToken": "…" }` responde 403 `MEMBERSHIP_MOVED` (el cuerpo de arriba);
  2. `POST /auth/refresh { "refreshToken": "…", "targetTenantId": "norte" }` (el `movedTo.tenantId`) responde **200** con el mismo cuerpo que switch-tenant, `{ "accessToken": "…", "refreshToken": "…" }`, para esa sucursal, y rota el refresh token;
  3. si la persona no es miembro de esa sucursal, o la sucursal está desactivada, responde 403 `TENANT_ACCESS_DENIED` y no rota nada.

  `targetTenantId` es opcional y debe ser un uuid (si no, 400). Solo se usa cuando el refresh iba a responder `MEMBERSHIP_MOVED`. En un refresh normal se ignora: se firma de nuevo la sucursal del token como siempre, con la respuesta de siempre (con `user` y `permissions`). Para cambiar de sucursal sin haber sido movida se sigue usando switch-tenant.

  No se pierde trabajo: lo del origen se reasignó o se quedó como estaba, y lo que la persona tenía sin guardar en el navegador se queda en el navegador.
- Con «Se queda en las dos» no pasa nada con su sesión.
- Si se mueve a alguien con otra sesión abierta en el destino, esa sesión ve sus roles nuevos en la petición siguiente, porque los permisos se leen en cada petición.

### 3.5 Rastro y lecturas

- Modelo nuevo `StaffMove`:
  - campos: `id`, `userId`, `fromTenantId`, `toTenantId`, `keepOrigin`, `fromRoleNames[]`, `toRoleNames[]`, `reason`, `resolutionsJson`, `movedById`, `movedAt` e `idempotencyKey`;
  - es único por `(fromTenantId, idempotencyKey)`.
  - **Fase 2:** migración `20270114000000_staff_move` (solo agrega la tabla `staff_moves`). `fromRoleNames` / `toRoleNames` son los nombres al momento de mover. `resolutionsJson` guarda lo reasignado, lo que se quedó, la huella del pedido y la respuesta 201 para repetirla. Las referencias a la persona y a quien movió son `Restrict` (rastro de auditoría); borrar una sucursal borra sus movimientos.
- `GET /users/:userId/moves`: los movimientos de esa persona que tocan la sucursal actual, del más nuevo al más viejo. Sirve para el «Historial» de la ficha. **Fase 4** (forma acordada el 2026-12-15, implementada):

  ```json
  {
    "items": [
      {
        "id": "…",
        "from": { "tenantId": "centro", "name": "Centro" },
        "to": { "tenantId": "norte", "name": "Norte" },
        "keepOrigin": false,
        "fromRoleNames": ["Cajero"],
        "toRoleNames": ["Cajero"],
        "reason": "Se dio de alta en Centro por error",
        "reassigned": 3,
        "kept": 1,
        "movedAt": "…",
        "movedBy": { "id": "…", "name": "Luis" }
      }
    ]
  }
  ```

  No se expone la `idempotencyKey`. Si se perdió la respuesta del mover, se repite `POST /users/:userId/move` con la misma `Idempotency-Key` y el mismo cuerpo, y vuelve el mismo 201 (§3.3).

  **Fase 4 (implementado):**
  - Pide `read:TenantMembership` en la sucursal actual (como la elegibilidad), con `Cache-Control: no-store`.
  - Solo trae movimientos con `from` o `to` igual a la sucursal actual (la del JWT). Un movimiento entre otras dos sucursales nunca aparece, aunque sea de la misma persona: desde Centro, un Norte → Sur no se ve.
  - Orden: `movedAt` y luego `id`, del más nuevo al más viejo. `name` es el nombre actual de cada sucursal.
  - `reassigned` / `kept`: cuántos ítems se reasignaron y cuántos se quedaron como estaban en ese movimiento.
  - Una persona sin movimientos que toquen la sucursal (o que no existe) responde `{ "items": [] }`, no 404.
  - Un `:userId` que no es un UUID responde 400 (antes podía dar 500).
- Aviso `STAFF_MOVED`, enviado a quienes tienen `move:User` en las dos sucursales y a la persona.

  **Fase 4 (implementado):**
  - Es un aviso de la bandeja (`GET /notifications`), sin correo, igual que `SALE_MOVED` del doc 79. El mover escribe un aviso por sucursal en su misma transacción: si el mover falla no hay aviso, y una repetición con la misma llave no avisa otra vez.
  - En cada sucursal lo reciben quienes tienen `move:User` allá al momento de entregarlo. En el destino también lo recibe la persona movida, si sigue siendo miembro allá, con su propio texto. Lo ve al entrar a la sucursal nueva.
  - El texto propio («Te movieron a Norte», `self: true` en el `payload`) sale solo en el destino. Si la persona movida tiene `move:User` en el origen (por ejemplo, con «Se queda en las dos»), allá recibe el aviso de quienes administran, sin `self`.
  - `type: "STAFF_MOVED"`. Textos:
    - quienes administran: título «Empleado movido a otra sucursal» (origen) o «Empleado movido desde otra sucursal» (destino); cuerpo «Ana López: de Centro a Norte, por Luis · Motivo: …», con «· Se queda en las dos sucursales» cuando `keepOrigin` es verdadero;
    - la persona: título «Te movieron a Norte» («Ahora también trabajas en Norte» con `keepOrigin`), cuerpo «Luis te movió de Centro a Norte · Motivo: …».
  - El aviso no trae ids nuevos en la vista (`requestId`, `saleId`, `customerId` y `folio` vienen en `null`). Para abrir la ficha, el FE usa el historial de la persona.
- En el origen, la lista de miembros no muestra a la persona si salió. Su nombre en ventas y cortes viejos sigue igual.
- **Filtro «Movidos a otra sucursal»** (cambio del 2026-12-15): `GET /admin/users?moved=out` lista a quienes salieron de la sucursal actual por un movimiento (`keepOrigin: false`) y no volvieron a ser miembros. Cada fila agrega `movedTo { tenantId, name }`, `movedAt` y `movedBy { id, name }` (el movimiento más reciente). Sin `moved`, la lista sigue como hoy.
  - **Fase 4** (forma acordada el 2026-12-15): cada fila es la de hoy más `moveId`, `movedTo { tenantId, name }`, `movedAt`, `movedBy { id, name }` y `readOnly: true`.
- `GET /admin/users/:id` de una persona de esa lista responde en **solo lectura** (`readOnly: true`, con `movedTo`, `movedAt` y `movedBy`). Editarla desde el origen sigue respondiendo como hoy (no es miembro).

  **Fase 4 (implementado):**
  - Mismo permiso que la lista de hoy: `read:User` en la sucursal actual. `moved` solo acepta `out`; otro valor da 400.
  - Quién entra: la misma regla que el 403 `MEMBERSHIP_MOVED` (§3.4). El movimiento más reciente de la persona que toca la sucursal actual la sacó de ahí (`keepOrigin: false`) y hoy no es miembro. Por eso no entran:
    - quien volvió a ser miembro (por `POST /tenants/:id/members` o porque la movieron de regreso);
    - quien se movió con «Se queda en las dos»;
    - quien solo se movió entre otras sucursales.
  - Los datos del movimiento (`moveId`, `movedTo`, `movedAt`, `movedBy`) son del movimiento que la sacó, el más reciente. `movedTo` es el destino de ese movimiento; no sigue la cadena como `MEMBERSHIP_MOVED`.
  - `roles` viene `[]`, porque ya no tiene roles en la sucursal. Los nombres que tenía al moverla están en `GET /users/:userId/moves` (`fromRoleNames`).
  - `search` busca por nombre y correo, no por rol. `sortBy`, `sortOrder`, `page` y `limit` funcionan como hoy, y `meta` cuenta solo a las personas movidas.
  - Sin sucursal (super admin en la vista global), `moved=out` responde la lista vacía.
  - Detalle: `{ user, roles: [], readOnly: true, moveId, movedTo, movedAt, movedBy }`. Un miembro responde igual que hoy, sin `readOnly`. Alguien que no es miembro y que no salió por un movimiento sigue dando 404.

## 4. Mover cliente

### 4.1 Elegibilidad

`GET /customers/:id/move/eligibility?targetTenantId=` (`read:Customer`, `no-store`).

```json
{
  "mode": "MOVE",
  "canMove": true,
  "money": { "openDebtCents": 0, "storeCreditCents": 0 },
  "blockers": [],
  "targets": [ { "tenantId": "norte", "name": "Norte", "canMoveHere": true, "blockers": [], "linkedCustomerId": null } ]
}
```

- `mode` vale `MOVE`, `USE_LINKED` o `COPY_AND_LINK`:
  - `USE_LINKED` (cambio del 2026-12-15) cuando el cliente ya está vinculado a un cliente del destino (`targets[].linkedCustomerId`) y no tiene deuda ni saldo: no se crea nada; las cotizaciones `DRAFT`/`SENT` pasan a ese cliente con folio nuevo y el de origen se archiva con `movedTo`;
  - `COPY_AND_LINK` cuando `openDebtCents > 0` o `storeCreditCents > 0`, calculados igual que al borrar un cliente;
  - en ese caso `canMove` es falso, `blockers` trae `CUSTOMER_HAS_OPEN_DEBT {cents}` y/o `CUSTOMER_HAS_STORE_CREDIT {cents}`, y el FE ofrece «Copiar a Norte y vincular» con `POST /customer-links/copies` (doc 76 §4.1). No hay un endpoint nuevo para eso.
- Bloqueos del cliente:

| Código | Motivo |
|---|---|
| `NO_PERMISSION` | falta `move:Customer` en el origen |
| `ARCHIVED` | ya está archivado |
| `ALREADY_MOVED` | ya se movió; trae `movedTo` |

- Bloqueos del destino: `NOT_A_MEMBER`, `NO_PERMISSION`, `TARGET_INACTIVE` y `SAME_BRANCH`. Ya estar vinculado en el destino no bloquea: es el modo `USE_LINKED` (por destino: `targets[].mode`).

**Fase 3 — aclaraciones de la implementación:**
- Cada entrada de `targets` trae también `mode` (el modo de ese destino). Sin `targetTenantId`, `targets` trae las sucursales activas donde tienes `move:Customer`, sin la actual, por nombre, y el `mode` de arriba es `MOVE` o `COPY_AND_LINK` (nunca `USE_LINKED`). Con `targetTenantId`, una sola entrada, y el `mode` de arriba es el de ese destino.
- `NOT_A_MEMBER`: `name` es `null`. `linkedCustomerId` (y el modo `USE_LINKED`) solo salen para un destino donde puedes mover (miembro de una sucursal activa con `move:Customer`); en los demás viene `null`.
- Un cliente de otra sucursal (o que no existe) responde 404.
- Un cliente ya movido trae solo `ALREADY_MOVED` (no también `ARCHIVED`), con `ref: { movedTo: { tenantId, name, customerId } }`. `CUSTOMER_HAS_OPEN_DEBT` / `CUSTOMER_HAS_STORE_CREDIT` traen `ref: { cents }`.
- **Desvío:** bloqueo de destino nuevo `LINKED_CUSTOMER_ARCHIVED` (`ref: { customerId }`): el cliente vinculado del destino está archivado. Sin él, las cotizaciones pasarían a un cliente archivado; se restaura allá y se vuelve a intentar.
- Los mensajes de los bloqueos van en español neutro de México, con «tú» (por ejemplo «No tienes permiso para mover clientes en esta sucursal.»).

### 4.2 Vista previa

`POST /customers/:id/move/preview` `{ "targetTenantId": "norte" }`:

```json
{
  "token": "…",
  "expiresAt": "…",
  "copies": { "data": true, "fiscal": true, "commercial": true, "notes": true, "addresses": 2, "pets": 1 },
  "targetMatches": [ { "customerId": "…", "name": "Juan Pérez", "matchedBy": ["phone"] } ],
  "quotations": [
    { "id": "…", "folio": "C-202612-000013", "status": "SENT", "totalCents": 340000, "movable": true },
    { "id": "…", "folio": "C-202612-000020", "status": "DRAFT", "totalCents": 90000, "movable": false,
      "reason": { "code": "PRODUCT_NOT_IN_TARGET", "message": "«Croqueta X 20 kg» no está vinculada en Norte." } }
  ],
  "staysInOrigin": { "sales": 12, "drafts": 1, "openOrders": 0, "backorders": 0, "chatbotRequests": 0 },
  "warnings": [ { "code": "OPEN_DRAFTS_STAY", "message": "1 borrador de Juan Pérez se queda en Centro." } ]
}
```

- `copies`: lo mismo que «Copiar a» del doc 76 con todo incluido. El crédito (límite y días) se copia porque no tiene saldo.
- `targetMatches`: posibles duplicados en el destino por teléfono o correo, con las mismas reglas de visibilidad del doc 76 §5.1. Si hay alguno, la persona elige «Crear nuevo» o «Usar este».
- `quotations`: solo las `DRAFT` y `SENT`:
  - pasan al destino con **folio nuevo de allá**, los mismos precios y las mismas líneas, usando el producto vinculado del destino (doc 75);
  - si alguna línea no tiene producto vinculado allá, esa cotización queda `movable: false` y se queda en el origen;
  - la cotización original se marca `CANCELLED` con el motivo «Movida a Norte — C-…».
- `staysInOrigin` es informativo. Las ventas pendientes de entrega, los backorders y las solicitudes del bot siguen su curso en el origen, a nombre del cliente archivado.

**Fase 3 — aclaraciones de la implementación:**
- La vista previa pide `read:Customer` en el guard (como la elegibilidad) y no tiene efectos. Con bloqueos responde 422 `MOVE_BLOCKED` con `blockers`.
- La respuesta agrega `mode` (`MOVE` o `USE_LINKED`) y `linkedCustomerId` (el cliente del destino en `USE_LINKED`; si no, `null`).
- En `USE_LINKED`, `copies` viene con todo en `false` / `0` y `targetMatches` como `[]`.
- `copies`: los grupos de «Copiar a» con todo incluido (`data`, `fiscal`, `commercial`, `notes` en `true`), más el número de direcciones y de mascotas activas. Con `CREATE_NEW` también se copian los valores propios de crédito del cliente (`creditEnabled`, `creditLimitCents`, `creditDays`, `creditNote`); el saldo a favor y la confianza no.
- `targetMatches`: la regla de duplicados de «Copiar a» (doc 76): clientes no archivados del destino con el mismo teléfono o correo, que no están en su grupo y que no se marcaron «Es otro cliente». `matchedBy` usa los valores del doc 76 (`"PHONE"`, `"EMAIL"`), no `"phone"` como en el ejemplo. `customerId` sale solo si tienes `read:Customer` en el destino; si no, `null` (nombre y `matchedBy` siempre).
- Una cotización es `movable: false` (`PRODUCT_NOT_IN_TARGET`, con el nombre de la primera línea que falla) si alguna línea no tiene producto (o variante) vinculado en el destino, si ese producto está archivado allá, si es una línea de paquete (presentación) o si es una línea a granel y el producto de allá no se vende a granel.
- **Fase 4 — aclaración (2026-12-15):** `DRAFT` y `SENT` siguen la misma regla. No cuentan el estado, la vigencia (una `DRAFT` vencida también pasa), la lista de precios, las promociones ni si no tiene líneas (una cotización sin líneas pasa). `PRODUCT_NOT_IN_TARGET` es el único `reason.code`. El mensaje es «`«<producto de la línea>» no está vinculada en <destino>.`», sea cual sea de las cuatro causas.
- `staysInOrigin`: `sales` = ventas que no son borrador; `drafts` = borradores; `openOrders` = ventas confirmadas con entrega `PENDING` o `SHIPPED`; `backorders` = `WAITING` o `RESERVED`; `chatbotRequests` = `NEW` o `IN_PROGRESS`.
- `warnings`: solo `OPEN_DRAFTS_STAY` (cuando hay borradores). El mensaje usa el nombre completo del cliente, el mismo que los demás mensajes del movimiento: «1 borrador de Juan Pérez se queda en Centro.» (antes decía solo «Juan»).
- El `token` vale 10 minutos. Sus secciones para `changed` son `blockers`, `copies`, `targetMatches` y `quotations`.

### 4.3 Mover

`POST /customers/:id/move` (`move:Customer`, 201). Encabezado: `Idempotency-Key`.

```json
{ "token": "…", "targetTenantId": "norte", "reason": "…", "onDuplicate": { "action": "CREATE_NEW" } }
```

- En modo `USE_LINKED`, `copies` y `targetMatches` vienen vacíos y `onDuplicate` no se manda (si llega, 400).
- `onDuplicate` acepta `{ "action": "CREATE_NEW" }` o `{ "action": "LINK_EXISTING", "customerId": "…" }`. `LINK_EXISTING` no copia datos: vincula, pasa las cotizaciones y archiva en el origen.
- El motivo sigue la misma regla de 3 a 500 caracteres.

En una transacción:
1. crea (o usa) el cliente del destino con el motor de copias del doc 76;
2. crea o une el grupo de vinculados;
3. pasa las cotizaciones movibles;
4. archiva el cliente del origen con `movedTo`;
5. guarda el rastro `CustomerMove`;
6. avisa a quienes tienen `move:Customer` en las dos sucursales.

Bloqueos, en orden: el cliente del origen con `FOR UPDATE` (se vuelven a revisar deuda y saldo; si cambiaron, la respuesta es 422 `MOVE_BLOCKED` con `CUSTOMER_HAS_…`), luego las cotizaciones y luego el contador de folios del destino.

Respuesta 201: `{ "moveId", "fromCustomerId", "toCustomerId", "toTenantId", "quotationsMoved": [{ "fromId", "toId", "toFolio" }], "quotationsKept": n, "movedAt" }`. Los errores son los mismos que en §3.3: `MOVE_BLOCKED`, `CONFLICT`, idempotencia e `INVALID_ARGUMENT`.

**Fase 3 — aclaraciones y desvíos de la implementación:**
- Orden de bloqueos (corregido después de la verificación):
  1. la clave advisory `customer-move:<origen>:<cliente>` (una repetición con la misma llave espera y encuentra el rastro);
  2. las claves advisory de vínculos del doc 76 `customer-link-source:<sucursal>:<cliente>`, ordenadas y en una sola ronda: la del cliente del origen, la del cliente vinculado del destino (`USE_LINKED`) y la del cliente de `LINK_EXISTING`. Es el mismo orden que usan «Copiar a», vincular y desvincular, el crédito compartido y el saldo a favor compartido (primero la clave, después la fila del cliente), así que ya no se cruzan con el movimiento. Con las claves tomadas se vuelve a leer el vínculo: si el cliente vinculado del destino cambió → 409 `CONFLICT` con `changed: ["blockers"]`;
  3. el cliente del origen con `FOR UPDATE`;
  4. sus cotizaciones `DRAFT`/`SENT` con `FOR UPDATE` por id;
  5. las filas de vínculos del motor de copias (vuelve a tomar las mismas claves, sin esperar) y el contador de folios del destino.
- Los productos vinculados y los del destino no se bloquean: antes de escribir cada cotización se vuelven a traducir sus líneas; si alguna perdió su producto allá (se desvinculó o se archivó después de la revisión) → 409 `CONFLICT` con `changed: ["quotations"]` y no se mueve nada.
- Deuda o saldo a favor bajo el bloqueo se revisan **antes** que el token: si aparecieron después de la vista previa → 422 `MOVE_BLOCKED` (no 409). Lo demás que cambió (permiso en el destino, otra cotización, otro duplicado, otro vinculado) → 409 `CONFLICT` con `changed`. Token vencido → 409 `MOVE_TOKEN_EXPIRED`; inválido → 400 `MOVE_TOKEN_INVALID`.
- `onDuplicate` en `MOVE`: obligatorio si la vista previa trajo `targetMatches` (si falta, 400 `INVALID_ARGUMENT`); sin duplicados se puede omitir (= `CREATE_NEW`). `LINK_EXISTING` solo acepta un `customerId` de `targetMatches` (si no, 400). `CREATE_NEW` guarda «Es otro cliente» con cada duplicado mostrado, como «Copiar a» con `CREATE`, para que no se vuelva a preguntar.
- Permisos: alcanza con `move:Customer` en las dos sucursales (§2). `CREATE_NEW` y `LINK_EXISTING` no piden además `create:Customer` / `update:Customer`, a diferencia de «Copiar a».
- La copia lleva direcciones y mascotas activas (las mascotas se crean por el mismo camino que `POST /customers/:id/pets`). Si los datos del cliente no caben en el alta del destino, la respuesta es 422 `CUSTOMER_COPY_INVALID` y no se mueve nada.
- Cotización movida: mismo estado, vigencia, notas, totales y líneas (con el producto y la variante del destino). La lista de precios por producto se traduce a la del producto del destino con la misma lista global; si el destino no la tiene, o si la lista del origen ya no existe, queda `null` (nunca se toma otra lista del producto). Las promociones son de cada sucursal: se quita su id y se conservan los montos de descuento. El vendedor se conserva si es miembro del destino; si no, queda quien movió.
- Cotización original: `CANCELLED` con `cancelReason: "OTHER"`, y el texto «Movida a Norte — C-…» se guarda en la columna nueva `quotations.cancelNote`.
- **`cancelNote` en las lecturas (implementado, 2026-12-15):** `GET /quotations/:id` y cada fila de `GET /quotations` traen `cancelNote` (texto o `null`). La llave va justo después de `canceledAt`; las demás llaves no cambian. Solo el movimiento la llena; una cotización cancelada a mano trae `null`.
- El paso 6 (aviso `CUSTOMER_MOVED`) quedó en la fase 4 y ya está implementado:
  - es un aviso de la bandeja, sin correo; el mover escribe uno por sucursal en su misma transacción (si falla no hay aviso, y una repetición con la misma llave no avisa otra vez);
  - lo reciben quienes tienen `move:Customer` en cada sucursal al momento de entregarlo;
  - `type: "CUSTOMER_MOVED"`, con `customerId` = el cliente de esa sucursal (el archivado en el origen, el de allá en el destino);
  - título «Cliente movido a otra sucursal» (origen) o «Cliente movido desde otra sucursal» (destino); cuerpo «Juan Pérez: de Centro a Norte, por Luis · 2 cotizaciones pasaron con folio nuevo · Motivo: …»;
  - no confundir con el error 409 `CUSTOMER_MOVED` (§4.4), que usa la misma palabra.
- Asignar un cliente (cotización nueva o existente, borrador del POS) y convertir una cotización en venta revisan «no se movió» con la fila del cliente bloqueada (`FOR KEY SHARE`) en la misma transacción que escribe: si un movimiento está en curso, esperan a que termine y responden 409 `CUSTOMER_MOVED`. Crear o asignar una cotización bloquea primero al cliente y luego la cotización (el mismo orden que el movimiento). La conversión bloquea primero la cotización, así que con un movimiento al mismo tiempo puede responder 409 `CONCURRENT_UPDATE_CONFLICT` (se reintenta con la misma llave). **Fase 4:** el bloqueo mutuo (deadlock) de la conversión ya responde ese 409, y antes respondía 500. La conversión no deja nada: ni venta ni llave usada.
- Modelo `CustomerMove` (`fromTenantId`, `fromCustomerId`, `toTenantId`, `toCustomerId`, `mode`, `reason`, `resultJson`, `movedById`, `movedAt`, `idempotencyKey`; único por `(fromTenantId, idempotencyKey)`) y, en `customers`, las columnas `movedToTenantId`, `movedToCustomerId` y `movedAt`. Migración `20270115000000_customer_move` (solo agrega).

### 4.4 Lecturas después de mover

- `GET /customers/:id` del origen (archivado) agrega `movedTo { tenantId, tenantName, customerId, movedAt, reason, movedBy }`. El destino agrega `movedFrom` con la misma forma.
- Desarchivar un cliente movido responde 409 `CUSTOMER_MOVED`, porque se trabaja con el del destino.
- **Búsqueda del POS** (cambio del 2026-12-15): `GET /customers?search=` (el buscador del POS) del origen sí devuelve a los clientes archivados **por un movimiento** cuando hay `search` (los archivados a mano siguen ocultos). Cada fila trae `movedTo { tenantId, name, customerId }` o `null`, para mostrar «Se movió a Norte» y evitar darlo de alta otra vez.
- **No se le puede vender:** asignarlo a una venta, cotización o borrador **y cobrar un borrador que ya lo tenía** antes del movimiento responden 409 `CUSTOMER_MOVED`; el FE ofrece cambiar o quitar el cliente del borrador. Cuerpo (formato de errores de dominio, sin `code`):

  ```json
  { "statusCode": 409, "error": "CUSTOMER_MOVED", "message": "Este cliente se movió a Norte.",
    "movedTo": { "tenantId": "norte", "name": "Norte", "customerId": "…" }, "timestamp": "…" }
  ```
- En la ficha del destino, «Ventas en Centro» se lee con `GET /customers/:id/linked/:tenantId/sales?cursor=`:
  - es solo lectura y sale paginado (`?cursor=&limit=`, 20 por omisión, máximo 100), de la más nueva a la más vieja;
  - devuelve las ventas del cliente vinculado en esa sucursal (sin borradores):

    ```json
    { "items": [ { "id": "…", "folio": "A-202612-000045", "status": "CONFIRMED", "paymentStatus": "PAID",
                   "totalCents": 125000, "confirmedAt": "…", "createdAt": "…" } ],
      "nextCursor": "…", "total": 12 }
    ```
    `nextCursor` es `null` en la última página; `confirmedAt` es `null` si nunca se confirmó (por ejemplo una cancelada antes de confirmar);
  - requiere ser miembro allá con `read:Sale`; si no, 403 `NOT_A_MEMBER` o `NO_PERMISSION`, y el FE muestra qué acceso falta («Necesitas acceso a ventas de Centro»), sin conteo;
  - sirve para cualquier cliente vinculado, no solo los movidos.
- El historial de vínculos (doc 76 §7.1) registra el evento `MOVED`.

**Fase 4 — lista de Clientes y cliente movido de solo lectura (implementado, 2026-12-15):**
- `GET /customers/listing` trae `movedTo` en cada fila, también en la pestaña «Archivados» (`archived=only` o `include`). Tiene la misma forma que `GET /customers?search=`: `{ tenantId, name, customerId }` si un movimiento lo archivó, o `null`. Un cliente archivado a mano trae `null`. `name` es el nombre actual de la sucursal destino. La llave va después de `linkedBranchCount`, y no cambian los filtros, el orden ni `filterSummary`.
- Un cliente movido es de **solo lectura** en el origen. Se trabaja con el cliente del destino. Estas rutas responden 409 `CUSTOMER_MOVED`, con el mismo cuerpo que arriba (`movedTo { tenantId, name, customerId }`):
  - `PATCH /customers/:id` (editar). No escribe nada. Se revisa con la fila del cliente bloqueada, en la misma transacción que guarda: si un movimiento está en curso, la edición espera a que termine y responde 409 (antes podía guardar sobre el cliente recién movido).
  - `DELETE /customers/:id` (eliminar). Se revisa con la fila bloqueada, antes que la deuda, el saldo a favor y los backorders. No borra nada.
  - `POST /customers/:id/restore` (desarchivar), como ya estaba.
  - Saldo a favor: `POST /customers/:id/store-credit/adjustments` (ajuste) y `POST /customers/:id/store-credit/payouts` (devolver por transferencia). Se revisa con la fila del cliente bloqueada, con el mismo bloqueo del saldo: si un movimiento está en curso, espera y responde 409. No se escribe nada: ni movimiento, ni devolución, ni llave de idempotencia usada (se puede reintentar con la misma llave). `GET …/store-credit/movements` sigue respondiendo.
  - «Copiar a» (`POST /customer-links/copies`): si **cualquier** `sourceCustomerId` del pedido es un cliente movido, todo el pedido responde 409 y no copia nada. `movedTo` es el del primero en el orden del pedido.
  - «¿Aplicar también en…?» desde el cliente movido (`POST /customers/:id/linked/preview` y `/linked/apply`): 409.
- «¿Aplicar también en…?» desde otro cliente del grupo, por ejemplo desde el de Norte hacia el archivado de Centro:
  - la vista previa marca esa sucursal con `skipReason: "CUSTOMER_MOVED"` (gana sobre `NO_PERMISSION`);
  - aplicar la salta con `{ "tenantId", "status": "SKIPPED", "reason": "CUSTOMER_MOVED" }` (se revisa con la fila bloqueada y queda en el historial de vínculos). Nunca se escribe sobre el cliente movido.
  - Es un valor nuevo de `skipReason` / `reason` (doc 76 §6).
- Las lecturas siguen igual: el detalle, la lista, el historial de vínculos, las direcciones y las ventas del cliente archivado.
- El FE oculta Editar, Copiar, Restaurar y Eliminar cuando `movedTo` no es `null`. El 409 es la red de seguridad.
- **Pendiente** (fuera de esta fase): agregar, editar o borrar direcciones (`/customers/:id/addresses…`) y mascotas de un cliente movido no responde 409. Tampoco desvincularlo (`DELETE /customers/:id/link`). «Copiar a» revisa antes de copiar, sin bloqueo: un movimiento que termina justo en medio de la copia no se detecta. Vincular un pedido del bot a un cliente (`POST /chatbot-requests/:id/link-customer`) acepta a un cliente movido si el teléfono coincide; queda así por la decisión del dueño sobre el bot (§7.4).

**Fase 4 — `GET /customers/:id/linked/:tenantId/sales` (implementado):**
- `:id` es el cliente de la sucursal actual. Se pide `read:Customer` aquí (en el guard) y además, en `:tenantId`, ser miembro con `read:Sale`. Se revisa la habilidad de **esa** sucursal, nunca la de la sesión: tener `read:Sale` aquí no alcanza.
- Errores, en este orden:
  1. `:id` no es un cliente de la sucursal actual → 404;
  2. no eres miembro de `:tenantId` → 403 `NOT_A_MEMBER` («No eres miembro de esa sucursal.»);
  3. esa sucursal está desactivada → 403 `TENANT_INACTIVE` (desvío: código adicional al contrato);
  4. te falta `read:Sale` allá → 403 `NO_PERMISSION` («Necesitas acceso a ventas de esa sucursal.»);
  5. el cliente de `:tenantId` no está en el mismo grupo de vínculos que `:id` → 404. Lo mismo si `:tenantId` es la sucursal actual o si el grupo no tiene cliente allá.
- Los 403 traen `{ statusCode, error, code, message }`. No traen conteo ni datos de las ventas.
- Entran las ventas de cualquier estado menos `DRAFT` (`CONFIRMED`, `CANCELED`, `MOVED`). El orden es `createdAt` y luego `id`, de la más nueva a la más vieja.
- `total` cuenta todas, no solo la página.
- `nextCursor` es opaco. `limit` fuera de 1-100 o un `cursor` inválido dan 400.
- La respuesta lleva `Cache-Control: no-store`.

**Fase 3 — aclaraciones de la implementación:**
- `GET /customers/:id` siempre trae `movedTo` y `movedFrom` (`null` si no hay). `movedBy` es `{ id, name }`. Si un cliente recibió más de un movimiento, `movedFrom` es el más reciente.
- `GET /customers` (con o sin `search`) trae `movedTo` en cada fila (`null` si no se movió). Sin `search` los movidos siguen ocultos, como todos los archivados.
- `CUSTOMER_MOVED` sale en: `PUT /sales/drafts/:id/customer` (también si ya era el cliente de ese borrador), `POST /sales/drafts/:id/charge`, crear cotización con `customerId`, asignar cliente a una cotización y convertir en venta una cotización de un cliente movido (las que se quedaron en el origen). Las rutas del bot no cambian (§7.4).
- Desarchivar (`POST /customers/:id/restore`) un cliente movido → 409 `CUSTOMER_MOVED` con el mismo cuerpo. Un cliente archivado a mano se restaura como siempre.
- El evento `MOVED` del historial de vínculos ya se registra en la fase 3 (`op: "MOVED"`, `status: "MOVED"`, origen → destino), en la misma transacción. `GET /customers/:id/linked/:tenantId/sales` y el aviso quedaron en la fase 4 (implementados, ver abajo y §4.3).
- **Pendiente** (conocido, fuera de esta fase):
  - las rutas del bot no revisan `CUSTOMER_MOVED` (decisión del dueño, §7.4): un cobro del bot todavía puede dejar deuda en el cliente archivado del origen;
  - mover una venta (doc 79) puede asignarla en el destino a un cliente vinculado que está archivado por un movimiento;
  - devolver saldo a favor al cancelar una venta que lo usó de otra sucursal puede abonarlo a un cliente archivado por un movimiento.

## 5. Crear usuario con sucursal (S8)

### 5.1 Opciones

`GET /admin/users/create-options` devuelve las sucursales donde podés crear miembros, con sus roles:

```json
{ "branches": [ { "tenantId": "centro", "name": "Centro", "isCurrent": true,
                  "roles": [ { "id": "…", "name": "Cajero", "grantable": true } ] } ] }
```

Entran las sucursales activas donde tenés `create:TenantMembership`. La actual va primero con `isCurrent: true`, para que el FE la preseleccione; las demás, por nombre.

- Pide `create:User` en la sucursal actual, el mismo permiso que `POST /admin/users` (implementado en la fase 1).
- Cada sucursal trae **todos** sus roles, ordenados por nombre. `grantable: false` marca los que tienen algún permiso que no tenés allá; mandarlos da `ROLE_NOT_GRANTABLE`.
- Un super admin ve todas las sucursales activas, con todos los roles otorgables.

### 5.2 Crear

`POST /admin/users` acepta una forma nueva y sigue aceptando la de hoy:

```json
{ "email": "ana@…", "name": "Ana López", "password": "…",
  "memberships": [ { "tenantId": "centro", "roleIds": ["…"] }, { "tenantId": "norte", "roleIds": ["…"] } ] }
```

- `memberships` necesita al menos una entrada, sin sucursales repetidas, y cada una con al menos un rol de esa sucursal que puedas otorgar.
- Si llega `roleId`, como hoy, equivale a `memberships: [{ tenantId: <actual>, roleIds: [roleId] }]`. Mandar las dos formas a la vez da 400 `INVALID_TENANT_ROLE_SET`.
  - **Ajuste de la fase 1:** con `roleId` se conservan los errores de hoy, para no romper al FE actual: rol de otra sucursal → 400 `INVALID_TENANT_ROLE_SET`, rol más fuerte → 403 `INSUFFICIENT_RANK`, rol inexistente → 404. Los códigos por sucursal de abajo son solo para `memberships`. Un super admin sin sucursal que manda `roleId` crea solo la cuenta, como hoy.
- `memberships` vacío, una sucursal repetida o una entrada sin roles dan 400 `INVALID_TENANT_ROLE_SET`, sin `tenantId`.
- **Todo en una transacción** (antes eran dos escrituras separadas; ahora también con `roleId`): si falla una sucursal, no se crea nada.
- Errores por sucursal, que traen `tenantId`. El cuerpo es `{ "statusCode": 403, "error": "ROLE_NOT_GRANTABLE", "code": "ROLE_NOT_GRANTABLE", "message": "ROLE_NOT_GRANTABLE", "tenantId": "norte" }`:
  - `TENANT_ACCESS_DENIED` (403): no sos miembro de esa sucursal, o está inactiva;
  - `INSUFFICIENT_PERMISSIONS_IN_TARGET_TENANT` (403): allá no tenés `create:TenantMembership`;
  - `ROLE_TENANT_MISMATCH` (400): un rol no existe o no es de esa sucursal;
  - `ROLE_NOT_GRANTABLE` (403): un rol con permisos que no tenés allá.
- La respuesta 201 es la misma de hoy: el usuario creado.
- Si el correo ya existe, se mantiene el error de hoy. El FE puede sugerir agregarla como miembro desde la sucursal.

## 6. Errores y avisos nuevos

- Códigos de error nuevos:
  - de bloqueo: `SELF`, `SUPER_ADMIN`, `NOT_IN_BRANCH`, `OPEN_TILL`, `CASH_IN_HANDS`, `ALREADY_MOVED`;
  - de respuesta: `ACTIVE_ROUTE_REQUIRES_REASSIGN`, `TARGET_ROLES_REQUIRED`, `ROLE_NOT_GRANTABLE`, `INVALID_REASSIGNEE`, `MEMBERSHIP_MOVED`, `CUSTOMER_MOVED`.
- Avisos que nunca bloquean: `ORPHANED_WORK`, `LIVE_CHAT_WILL_END` y `OPEN_DRAFTS_STAY`.
- Los demás códigos se reusan de los docs 76 y 79.

## 7. Decisiones del dueño (2026-12-15)

1. **Moverse a uno mismo:** se bloquea con `SELF` (aceptado).
2. **`ACCOUNT_MANAGED_ELSEWHERE`:** «Sí: puede quien tenga permiso en todas (Recomendado)». La regla cuenta solo las sucursales donde quien edita **no** tiene `update:TenantMembership`. Se aplica a la edición y al borrado de membresías (`PATCH`/`DELETE /tenants/:tenantId/members/:membershipId`) y al bloqueo de §3.1, donde la condición es no tener `move:User`. Implementado en la fase 2: «tener el permiso» allá es ser miembro de una sucursal **activa** con ese permiso; `INSUFFICIENT_RANK` no cambia. La edición de la cuenta en «Usuarios» (contraseña, desactivar) mantiene la regla estricta de hoy.
3. **Efectivo de reparto en mano:** bloquea con `CASH_IN_HANDS` (aceptado).
4. **El chatbot y el cliente movido:** «Aqui hay algo que aun no se decide, dejemoslo pendiente por favor.» Queda **fuera de alcance**: no se implementa nada para el bot.
5. **Permiso `manage`:** «Sí, y se aclara en la pantalla de roles». `manage:User` y `manage:Customer` incluyen «Mover»; el FE agrega la aclaración.

## 8. Fases

1. Claves `move:User` y `move:Customer` (seed, script para las bases existentes y defaults de Manager), más `create-options` y `POST /admin/users` con `memberships` en una transacción.
2. Mover empleado: elegibilidad, vista previa, mover, `StaffMove`, `MEMBERSHIP_MOVED` en el guard, el refresh y `/auth/me`, y la regla nueva de `ACCOUNT_MANAGED_ELSEWHERE` (§7.2).
3. Mover cliente: elegibilidad, vista previa, mover (modos `MOVE` y `USE_LINKED`), cotizaciones con folio nuevo, archivado con `movedTo`, `CustomerMove` y clientes movidos en la búsqueda del POS con `CUSTOMER_MOVED` al venderles.
4. Lecturas: `GET /customers/:id/linked/:tenantId/sales`, `GET /users/:userId/moves`, `GET /admin/users?moved=out` con detalle en solo lectura, avisos `STAFF_MOVED` y `CUSTOMER_MOVED`, y el evento `MOVED` en el historial de vínculos (este último ya salió en la fase 3). **Implementada.** También responde 409 `CONCURRENT_UPDATE_CONFLICT`, en lugar de 500, cuando la conversión de una cotización choca con un movimiento de cliente (§4.3).

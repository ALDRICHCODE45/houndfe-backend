# 76 — Clientes vinculados entre sucursales

Estado: **fases 1-5 implementadas** en la rama `feat/linked-customers` (en dev :3003). Origen: `frontend-houndfe-linked-customers/odd/tasks/linked-customers.md` (S1-S8) y `odd/backlog/multi-branch-experience.md` (citas del dueño, 2026-12-11).

Mismas reglas que el doc 75: cada sucursal opera aislada y esto agrega acciones entre sucursales encima; «personalización antes que bipolaridad»; permisos por sucursal, nunca roles. Este doc reusa los patrones del doc 75 (grupo con un miembro por sucursal, resultados por sucursal, preview/apply, descartes, historial) y solo explica lo que cambia para clientes.

## 1. Conceptos

- **Cliente** = un `Customer` de una sucursal. Sigue siendo por sucursal: sus ventas, deuda, crédito, saldo a favor, direcciones y mascotas son de esa sucursal (S3).
- **Grupo de clientes vinculados** (`CustomerLinkGroup`): «es el mismo cliente» en varias sucursales. Máximo **un cliente por sucursal** en un grupo; un cliente está en cero o un grupo. Un grupo con un solo miembro cuenta como «sin vincular» (si se borra un cliente, su grupo puede quedar con uno; la API lo muestra sin vincular). La UI lo muestra como «Mismo cliente que en Centro».
- **Decisión de par** (`CustomerPairDecision`): para dos clientes de sucursales distintas que coinciden por teléfono o correo, la persona decide:
  - `SAME` («Es el mismo») → se vinculan (y la decisión no se guarda como pendiente);
  - `DISTINCT` («Es otro cliente») → queda guardado, visible en los dos clientes, y ese par **nunca se vuelve a preguntar**;
  - `LATER` («Decidir después») → queda en la bandeja de posibles duplicados.
- **Privacidad (S5):** sin acceso de lectura a la otra sucursal se ve **solo el nombre del cliente y la sucursal**, nada más. Aun así se puede vincular.
- **Dinero (S6):** por defecto el crédito y el saldo a favor son **por sucursal**, igual que hoy. Compartirlos entre clientes vinculados es un ajuste del negocio y es la **última fase** (§9), porque toca dinero.
- Nunca se copia ni se propaga: ventas, deuda, crédito (límite, días, nota), saldo a favor, historial, cobros.

## 2. Modelo de datos (backend)

```
CustomerLinkGroup     id, createdAt, createdById
CustomerLinkMember    groupId, tenantId, customerId, origin (COPY | LINK | DUPLICATE_CHECK), linkedAt, linkedById
                      unique (tenantId, customerId); unique (groupId, tenantId)
CustomerPairDecision  id, tenantAId, customerAId, tenantBId, customerBId (par en orden canónico),
                      status (PENDING | DISTINCT), matchedBy[] (PHONE | EMAIL), createdById, createdAt,
                      resolvedById?, resolvedAt?
                      unique par; FK compuestas a customers con borrado en cascada
CustomerLinkEvent     como ProductLinkEvent (doc 75 §8): op, status, reason, code, source/target sucursal y cliente,
                      claves aplicadas/excluidas, avisos
UserPreference        clave nueva `linked-customers` (mismos modos que doc 75 §7)
```

Las tablas son entre sucursales (no van en el filtro automático por sucursal): cada consulta nombra las sucursales explícitamente, igual que en productos.

## 3. Lecturas

### 3.1 `GET /customer-links/branches`
Igual que `GET /product-links/branches` (doc 75 §3.1) con permisos de cliente: `canRead` = `read:Customer`, `canCreate` = `create:Customer`, `canEdit` = `update:Customer`, en cada sucursal.

### 3.2 Filas de la lista de clientes
`GET /customers/listing` y `GET /customers` suman `linkedBranchCount` (otras sucursales del grupo; `0` sin grupo real). Para el badge «En 3 sucursales».

### 3.3 `GET /customers/:id/linked`

```json
{
  "groupId": "…",
  "branches": [
    { "tenantId": "norte", "name": "Norte", "access": "EDIT", "customerId": "…", "customerName": "Roberto Pérez",
      "archived": false, "differingFields": ["email"], "differingValues": { "email": "roberto@otro.mx" } },
    { "tenantId": "sur", "name": "Sur", "access": "NONE", "customerId": null, "customerName": "Roberto Pérez",
      "archived": null }
  ],
  "decisions": [
    { "id": "…", "status": "DISTINCT", "other": { "tenantId": "sur", "name": "Sur", "customerId": null, "customerName": "Roberto P." },
      "matchedBy": ["PHONE"], "by": { "userId": "…", "name": "Ana" }, "at": "…" }
  ]
}
```

- `access`: `EDIT` (miembro + `update:Customer`), `READ` (miembro + `read:Customer`), `NONE` (no miembro o sin lectura).
- **Con `NONE` se muestra el nombre del cliente** (a diferencia de productos), porque el dueño eligió «Nombre y sucursal, nada más» para clientes. Ningún otro dato.
- `differingFields` / `differingValues`: claves de §6.1 que difieren de este cliente, solo con `READ`/`EDIT`. El teléfono solo se compara y muestra si tenés `read:CustomerPhone` en las dos sucursales; si no, se omite.
- `decisions`: los pares `DISTINCT` y `PENDING` de este cliente, para que «es otro cliente» quede visible en los dos clientes (S3). Del otro lado, `customerId` solo con `read:Customer` allí.

## 4. Copiar a otras sucursales

### 4.1 `POST /customer-links/copies` («Copiar a», también masivo)

```json
{
  "items": [
    { "sourceCustomerId": "…",
      "targets": [
        { "tenantId": "norte", "include": { "data": true, "fiscal": true, "commercial": false, "notes": true, "addresses": true, "pets": true },
          "onDuplicate": "ASK" }
      ] }
  ]
}
```

- Qué copia cada grupo de `include` (todo opcional; por defecto todo `true` salvo `commercial`):
  - `data`: nombre, apellido, teléfono, correo (el nombre se copia siempre, aun con `data: false`, porque es obligatorio);
  - `fiscal`: razón social, RFC, régimen, CP fiscal, domicilio fiscal;
  - `commercial`: lista de precios asignada (`globalPriceListId`) y forma de pago preferida;
  - `notes`: comentarios del cliente;
  - `addresses`: direcciones de envío (copias nuevas);
  - `pets`: mascotas activas (copias nuevas).
- **Nunca** se copia: crédito, saldo a favor, ventas, cobros, «cliente de confianza» (`isTrusted`), archivado.
- `onDuplicate` (si en la sucursal destino ya hay un cliente con el mismo teléfono o correo que no está vinculado):
  - `ASK` (por defecto): no crea; devuelve `SKIPPED` / `POSSIBLE_DUPLICATE` con el candidato (para preguntar «¿es el mismo?»);
  - `LINK`: vincula con ese cliente en vez de crear (si hay uno solo); con varios, `SKIPPED` / `AMBIGUOUS_DUPLICATE`;
  - `CREATE`: crea igual (y guarda el par como `DISTINCT`, porque la persona ya decidió que es otro).
- Resultado por sucursal como doc 75 §4: `CREATED` (con `customerId`), `LINKED` (con `onDuplicate: LINK`), `SKIPPED` (`NOT_A_MEMBER`, `TENANT_INACTIVE`, `NO_PERMISSION`, `ALREADY_LINKED`, `POSSIBLE_DUPLICATE`, `AMBIGUOUS_DUPLICATE`, `VALIDATION`) o `FAILED`. Idempotente: reintentar devuelve `ALREADY_LINKED`.
- `POSSIBLE_DUPLICATE` y `AMBIGUOUS_DUPLICATE` traen `candidates: [{ customerId|null, customerName, matchedBy[] }]` (`customerId` solo con `read:Customer` allí). Un candidato ya marcado `DISTINCT` con el origen no cuenta como duplicado (nunca se vuelve a preguntar).
- `onDuplicate: LINK` con un candidato que ya está en otro grupo: se une o fusiona; si eso dejaría dos clientes de una sucursal, `SKIPPED` `VALIDATION` con `code: "GROUP_CONFLICT"`.
- Un teléfono sin código de país no se compara (misma regla que el bot); el correo sí.
- `onDuplicate: LINK` además exige `update:Customer` en la sucursal actual (vincular, §5.2); sin él, esa sucursal sale `SKIPPED` `NO_PERMISSION`.
- Respuesta: `{ "items": [ { "sourceCustomerId", "groupId", "results": [...] } ] }`; si el cliente de origen no existe en la sucursal actual, ese item trae `error: "NOT_FOUND"`.
- Permisos en el destino: `create:Customer`, más `update:Customer` (lo que pide crear mascotas allí) solo si se copian mascotas y el origen tiene mascotas activas. Respuesta `200`; `groupId` solo con un grupo real (2+ miembros).

## 5. Duplicados por teléfono o correo

### 5.1 `POST /customers/duplicate-check`

Se llama al crear o editar un cliente, antes de guardar.

```json
{ "phoneCountryCode": "52", "phone": "5512345678", "email": "roberto@mail.mx", "customerId": null }
```

```json
{
  "matches": [
    { "tenantId": "norte", "branchName": "Norte", "customerId": "…", "customerName": "Roberto Pérez",
      "matchedBy": ["PHONE"], "access": "EDIT", "linked": false, "linkable": true, "decision": null },
    { "tenantId": "sur", "branchName": "Sur", "customerId": null, "customerName": "Roberto Pérez",
      "matchedBy": ["EMAIL"], "access": "NONE", "linked": false,
      "linkable": false, "linkReason": "GROUP_CONFLICT", "decision": null }
  ]
}
```

- Teléfono normalizado como el bot (E.164: `52`/`521` México, NANP); correo en minúsculas y sin espacios.
- Busca solo en **otras** sucursales activas donde sos miembro. `customerId` y el nombre completo: con `read:Customer` allí; con `NONE`, solo `customerName` y la sucursal (S5).
- `customerId` (opcional): el cliente que estás editando; excluye a sus vinculados.
- Pensado para llamarse mientras se escribe (con espera de ~400 ms): una sola consulta indexada por sucursal legible, sin efectos. Cada coincidencia trae `matchToken`, estable para la misma entrada (mismo cliente, mismo par) dentro de la misma hora; al cambiar la hora cambia el token, y el anterior sigue valiendo una hora más. Si falla, el FE no debe bloquear el alta.
- No aparecen: clientes archivados, clientes ya vinculados con este, pares con decisión `DISTINCT`. Un par `PENDING` aparece con `decision: "PENDING"`.
- Permiso: `create:Customer` o `update:Customer` en la sucursal actual. Máximo 20 coincidencias (ordenadas por sucursal y antigüedad del cliente).
- `decision` (`PENDING`) y la exclusión de pares `DISTINCT` solo aplican cuando mandás `customerId` (un cliente nuevo todavía no tiene pares).
- `linkable` (siempre presente): si «Es el mismo» (`SAME`, §5.2) se puede responder. `false` viene con `linkReason: "GROUP_CONFLICT"`: vincular dejaría dos clientes de una misma sucursal en el grupo, y `SAME` respondería 409 `GROUP_CONFLICT`. Pasa cuando el grupo del otro cliente ya tiene un cliente de la sucursal actual (distinto del `customerId` enviado; en un alta, cualquiera), o cuando el `customerId` ya está vinculado y unir los dos grupos repetiría una sucursal. Es la misma regla que aplica `SAME` (mismo planificador), leída en el momento de la consulta: si los grupos cambian antes de responder, manda la respuesta de `SAME`. La coincidencia se sigue mostrando: «Es otro cliente» (`DISTINCT`) y «Decidir después» (`LATER`) siguen valiendo; el FE puede deshabilitar o explicar «Es el mismo» antes de que la persona conteste. No se revela quién ni qué grupo genera el conflicto. Con `linkable: true` no viene `linkReason`.

### 5.2 Responder: `POST /customer-links/decisions`

```json
{ "customerId": "…", "other": { "tenantId": "norte", "customerId": "…" }, "answer": "SAME" }
```

- El cliente de la sucursal actual tiene que existir (guardalo primero si es un alta).
- `SAME`: vincula los dos (se suma al grupo del otro si ya tiene; `GROUP_CONFLICT` si eso dejaría dos clientes de una sucursal). Borra la decisión del par, sea `PENDING` o `DISTINCT` (la decisión explícita de vincular gana, como en productos).
- `DISTINCT`: guarda la decisión (o convierte la `PENDING`). Visible en los dos clientes; el par no se vuelve a preguntar.
- `LATER`: guarda el par como `PENDING` en la bandeja.
- Para vincular alcanza `update:Customer` en la sucursal actual y **ser miembro** de la otra (sin permisos allí): vincular no escribe datos del otro cliente (S5: «puede vincular»). Para `DISTINCT` y `LATER`, igual.
- Si el `other.customerId` no lo podés leer (porque vino como `null`), mandá en cambio `other.matchToken` que devuelve §5.1 para esa coincidencia (opaco, cifrado, válido al menos 1 hora y como máximo 2).
- `DISTINCT` / `LATER` sobre un par nuevo exigen que los dos clientes todavía compartan teléfono o correo (si no, 400 `CUSTOMERS_DO_NOT_MATCH`); convertir un `PENDING` existente en `DISTINCT` no lo exige, y que no estén ya vinculados (409 `ALREADY_LINKED`). `LATER` nunca baja un `DISTINCT` a `PENDING`.
- Otros errores: 404 `CUSTOMER_NOT_FOUND`, 403 `NOT_A_MEMBER` / `TENANT_INACTIVE` / `NO_PERMISSION`, 409 `LINKED_CONCURRENT_UPDATE` (reintentá), 400 `INVALID_ARGUMENT`.
- Respuesta `200`: `{ "status": "LINKED" | "DISTINCT" | "PENDING", "groupId"?, "decisionId"? }`.

### 5.3 «Traer sus datos»: `GET /customers/:id/linked/:tenantId/prefill`

Con `SAME`, el FE puede ofrecer completar este cliente con los datos del otro. Para `:tenantId` igual a la sucursal actual o sin cliente vinculado allí: 404 `CUSTOMER_NOT_LINKED`. Devuelve exactamente `{ fields, addresses, pets }`: los valores de §6.1 del cliente vinculado en esa sucursal **campo por campo** (`fields: { firstName: {value}, phone: {value} | {redacted:true}, … }`), más sus direcciones (`addresses: [{ id, …campos }]`) y mascotas activas (`pets: [{ id, name, … }]`) para que la persona elija qué traer, **solo con `read:Customer` allí** (si no, 403). Teléfono solo con `read:CustomerPhone` allí. No escribe nada: el FE los pone en el formulario y la persona guarda.

### 5.4 Bandeja de posibles duplicados

- `GET /customer-links/decisions?status=PENDING|DISTINCT&cursor=&limit=50` (`status` por defecto `PENDING`; `limit` 1–50) → pares de la sucursal actual, ordenados por fecha de creación (más nuevos primero); `at` es la fecha de resolución si existe, si no la de creación (en `DISTINCT` puede no coincidir con el orden): `{ items: [{ id, status, matchedBy, customer: {customerId, customerName}, other: {tenantId, name, customerId|null, customerName}, by, at }], nextCursor }`. Más nuevos primero.
- `POST /customer-links/decisions/:id/resolve` `{ "answer": "SAME" | "DISTINCT" }`.
- `DELETE /customer-links/decisions/:id` → deshace un `DISTINCT` o descarta un `PENDING` (el par puede volver a preguntarse). `204`; 404 `DECISION_NOT_FOUND` si no existe o no involucra a la sucursal actual.
- `GET /customer-links/decisions/:id/compare` → comparar los dos clientes de un par `PENDING` o `DISTINCT` antes de decidir (solo lectura, no escribe nada). Permiso: `read:Customer` en la sucursal actual; 404 `DECISION_NOT_FOUND` con la misma regla que `DELETE`. `Cache-Control: no-store`.

```json
{
  "decisionId": "…", "status": "PENDING", "matchedBy": ["PHONE"],
  "sides": [
    { "tenantId": "centro", "branchName": "Centro", "access": "READ", "customerId": "…", "customerName": "Roberto Pérez",
      "fields": { "phone": { "phoneCountryCode": "52", "phone": "5512345678" }, "email": "roberto@mail.mx", "rfc": "PERR800101AB1",
        "firstAddress": { "street": "Juárez", "exteriorNumber": "10", "neighborhood": "Centro", "city": "Puebla", "state": "Puebla", "zipCode": "72000" },
        "petsCount": 2, "createdAt": "2026-03-04T05:06:07.000Z", "lastPurchaseAt": "2026-11-20T12:00:00.000Z" } },
    { "tenantId": "norte", "branchName": "Norte", "access": "NONE", "customerId": null, "customerName": "Beto Pérez" }
  ]
}
```

  - `sides`: siempre dos, primero el cliente de la sucursal actual y después el de la otra.
  - `access`: `READ` = sos miembro de esa sucursal (activa) con `read:Customer` allí (la actual, siempre); `NONE` = no miembro, sucursal inactiva o sin lectura: solo `customerName` y la sucursal, `customerId: null` y **sin** `fields` (S5).
  - `fields` (solo con `READ`): `phone` solo con `read:CustomerPhone` en **esa** sucursal (si no, `{ "redacted": true }`; sin teléfono guardado, `null`); `email`, `rfc`; `firstAddress` = la dirección de envío más vieja (calle, número exterior, colonia, ciudad, estado, CP) o `null`; `petsCount` = mascotas activas; `createdAt` = alta del cliente; `lastPurchaseAt` = la venta confirmada más reciente **en esa sucursal** (fecha de confirmación) o `null`.
  - Los clientes archivados también se comparan. Nunca trae crédito, saldo a favor, `isTrusted` ni montos de ventas.
- Permisos: leer con `read:Customer`, resolver o deshacer con `update:Customer` en la sucursal actual (y ser miembro de la otra).
- La bandeja solo se llena con `LATER` (y con `POSSIBLE_DUPLICATE` no respondidos si el FE elige `LATER`). Un barrido automático de duplicados existentes queda para después.

### 5.5 Vincular y desvincular sin coincidencia
- `POST /customer-links`: igual que doc 75 §6.2 (`dryRun`, fusión, `GROUP_CONFLICT`, `ALREADY_LINKED` con `groupId`, resultados por grupo `{ status, groupId, merged }`), con la regla de permisos de §5.2 (actual: `update:Customer`; otras: ser miembro). Cada grupo tiene que incluir un cliente de la sucursal actual; si no, `SKIPPED` `SESSION_BRANCH_REQUIRED`. No hay emparejamiento de variantes. Las decisiones `PENDING` entre cualquier par de clientes que quedan en el mismo grupo (también por unión o fusión) se borran; los `DISTINCT` se conservan como registro.
- `DELETE /customers/:id/link`: igual que doc 75 §6.4 (`update:Customer` en la sucursal actual, `204`, el grupo se disuelve si queda uno; 404 `CUSTOMER_NOT_LINKED`).

## 6. Ediciones vinculadas

Igual que doc 75 §5: `POST /customers/:id/linked/preview` y `POST /customers/:id/linked/apply`, con `sameAsSource`, `token`, `CONFLICT`, `excludeChanges` por sucursal, todo o nada por sucursal, resultados `APPLIED` / `UNCHANGED` / `SKIPPED` / `FAILED`, y la preferencia `GET/PUT /me/preferences/linked-customers` (`ASK` / `ALL_EXCEPT_OWN` / `ALL` / `NEVER`).

### 6.1 Claves

| Clave | Qué es |
|---|---|
| `firstName`, `lastName` | nombre |
| `phone` | código de país + teléfono, juntos |
| `email` | correo |
| `businessName`, `rfc`, `fiscalRegime`, `fiscalZipCode` | datos fiscales |
| `billingAddress` | domicilio fiscal completo (calle, números, CP, colonia, municipio, ciudad, estado) |
| `comments` | notas |
| `globalPriceListId`, `preferredPaymentMethod` | comerciales |
| `addAddress:<id de la dirección origen>` | agrega una copia de esa dirección (no borra ni edita las de allá) |
| `addPet:<id de la mascota origen>` | agrega esa mascota; si allá ya hay una activa con el mismo nombre, `UNCHANGED` |
| `archiveCustomer`, `restoreCustomer` | archivar / restaurar |

- **Nunca:** crédito (`creditEnabled`, límite, días, nota), saldo a favor, `isTrusted`, ventas → 400 `LINKED_MONEY_NOT_PROPAGATED`. Clave desconocida → 400 `LINKED_CHANGE_KEY_INVALID`.
- Editar o borrar direcciones y mascotas ya existentes en la otra sucursal no se propaga en esta versión (las ventas apuntan a direcciones; borrarlas tiene reglas propias).
- Permisos: `read:Customer` en la sucursal actual para preview y apply; en el destino, `update:Customer` para todas las claves (es lo que piden PATCH, archivar/restaurar, direcciones y mascotas). `phone` necesita además `read:CustomerPhone` en la sucursal actual (para no copiar un teléfono que no podés ver); su valor en preview solo con `read:CustomerPhone` allí, si no `{ "redacted": true }`.
- Si el teléfono o correo nuevo coincide con otro cliente no archivado de esa sucursal (mismas reglas que §5.1), el apply igual escribe (los duplicados dentro de una sucursal ya se permiten hoy) y avisa `warnings: ["POSSIBLE_DUPLICATE_THERE"]`. Solo se revisa cuando se escribió teléfono o correo.
- `phone` sin `read:CustomerPhone` en la sucursal actual → 403 `LINKED_PHONE_NOT_READABLE`. Si el teléfono no se puede leer en una sucursal destino, allí no se compara: se escribe siempre (`APPLIED`) y un cambio de ese teléfono no se detecta como `CONFLICT`.
- `addAddress`: «ya existe» = misma dirección con todos los textos iguales sin distinguir mayúsculas ni espacios extra, y mismas coordenadas → `UNCHANGED`. `addPet` tiene que nombrar una mascota **activa** del cliente de origen (si no, 400 `LINKED_CHANGE_KEY_INVALID`); si allá hay una activa con el mismo nombre → `UNCHANGED`.
- Preview: una sucursal `NONE` trae `{ tenantId, name, access, customerId: null, customerName, skipReason? }` (`skipReason` falta si apply igual escribiría allí). Sin grupo real, preview devuelve `groupId: null, branches: []`; apply, 404 `CUSTOMER_NOT_LINKED`.
- Errores de validación del cuerpo de la ruta equivalente: `SKIPPED` `VALIDATION` con `code: "VALIDATION_ERROR"`; los errores de negocio (cliente, mascotas) conservan su propio `code`.
- Si la sucursal destino está ocupada por otra operación de vínculo más de unos segundos, el resultado puede ser `FAILED` (no se escribe nada; reintentá).
- Todo lo de una sucursal se escribe en una sola transacción (si falla una clave, no queda nada escrito allí).

## 7. Historial

Cada copia, aplicación, vínculo, desvínculo y decisión escribe un evento (`CustomerLinkEvent`) con quién, cuándo, sucursal y cliente de origen y destino, claves, resultado y motivo. Nunca guarda valores: solo nombres de claves (ni datos del cliente, ni crédito, ni saldo).

### 7.1 `GET /customers/:id/link-history`

Fase 4. El historial de vínculos de un cliente de la sucursal actual, del más nuevo al más viejo (mismo contrato que doc 75 §8.1).

Parámetros: `?cursor=&limit=50` (`limit` 1–50; fuera de rango o cursor inválido → 400 `INVALID_ARGUMENT`). El cliente tiene que existir en la sucursal actual (mismo 404 que `GET /customers/:id`; un cliente archivado sí tiene historial). Permiso: `read:Customer` en la sucursal actual.

```json
{
  "items": [
    {
      "id": "…",
      "at": "2026-12-12T14:20:22.000Z",
      "op": "APPLY",
      "status": "APPLIED",
      "reason": null,
      "code": null,
      "by": { "userId": "…", "name": "Ana" },
      "source": { "tenantId": "centro", "name": "Centro", "customerId": "…", "customerName": "Roberto Pérez" },
      "target": { "tenantId": "sur", "name": "Sur", "customerId": null, "customerName": "Roberto P." },
      "keys": { "applied": ["businessName", "addAddress:…"], "excluded": ["comments"] },
      "warnings": []
    }
  ],
  "nextCursor": "…"
}
```

- Qué entra: todo evento cuyo cliente de origen o de destino es este cliente. Los eventos de otros clientes del grupo (por ejemplo, Norte aplicando a Sur) no aparecen aquí; se ven en el historial de esos clientes.
- `op` y sus `status`:

| `op` | Cuándo | `status` |
|---|---|---|
| `COPY` | «Copiar a» (§4.1) | `CREATED`, `LINKED` (con `onDuplicate: LINK`), `SKIPPED`, `FAILED` |
| `APPLY` | «Aplicar también en…» (§6) | `APPLIED`, `UNCHANGED`, `SKIPPED`, `FAILED` |
| `LINK` | vincular existentes (§5.5) y `SAME` (§5.2) | `LINKED`, `SKIPPED`, `FAILED` |
| `UNLINK` | desvincular (§5.5) | `UNLINKED` |
| `DECISION` | respuestas «¿es el mismo?» (§5.2, §5.4) | `DISTINCT`, `PENDING`, `RESOLVED_SAME`, `UNDONE` |

- `DECISION`:
  - `DISTINCT`: «Es otro cliente» (también al resolverlo desde la bandeja, y cada candidato de una copia con `onDuplicate: CREATE`);
  - `PENDING`: «Decidir después» (`LATER`);
  - `RESOLVED_SAME`: el par quedó vinculado. Lo escribe `SAME` (sobre un `PENDING` o un `DISTINCT`) y también cualquier vínculo que borra un `PENDING` entre clientes del grupo resultante (`POST /customer-links`, una unión o fusión, o una copia con `onDuplicate: LINK`). Un evento por par;
  - `UNDONE`: se deshizo un `DISTINCT` o se descartó un `PENDING` (`DELETE /customer-links/decisions/:id`).
  - Origen = el cliente de la sucursal desde la que se decidió; destino = el otro cliente del par. Si el par no incluye a la sucursal actual (pares que quedan resueltos por una fusión), origen = cualquiera de los dos.
- `reason` y `code`: los mismos motivos y códigos que devolvió la operación (p. ej. `SKIPPED` + `NO_PERMISSION`, `SKIPPED` + `POSSIBLE_DUPLICATE`, o `VALIDATION` + `code: "GROUP_CONFLICT"`).
- `keys`:
  - `APPLY`: claves de §6.1 pedidas para esa sucursal y excluidas (`excludeChanges`); si el `status` es `APPLIED`, `applied` son las aplicadas; si es `SKIPPED`, `UNCHANGED` o `FAILED`, son las que se intentaron.
  - `COPY`: `applied` = las claves que se copiaron en `CREATED`, o las que se intentaron copiar en `SKIPPED` `VALIDATION` / `FAILED` (puede venir vacío si falló antes de armar la copia o al vincular), con los nombres de §6.1 (`firstName`, `email`, `addAddress:<id origen>`, `addPet:<id origen>`, …); vacío en `LINKED` y en los demás `SKIPPED`. `excluded` siempre vacío.
  - En las demás operaciones, `{ "applied": [], "excluded": [] }`.
- `warnings`: los avisos de la operación (`POSSIBLE_DUPLICATE_THERE` en `APPLY`).
- `by`: quién lo hizo. En la práctica siempre viene (una persona con eventos no se puede borrar); el FE igual debe tolerar `null`.
- `source` / `target` (regla del dueño para clientes, S5: «Nombre y sucursal, nada más»):
  - `name` (la sucursal) siempre;
  - `customerName` (nombre actual del cliente) siempre, igual que `GET /customers/:id/linked` con `NONE` y la bandeja, aunque no seas miembro de esa sucursal; `null` si ese lado no tiene cliente (una copia no creada) o el cliente se borró;
  - `customerId` solo si sos miembro de esa sucursal (activa) con `read:Customer` allí (en la actual, siempre); si no, `null`. Nunca otro dato del cliente.
- `target` es `null` en eventos sin sucursal destino. En `UNLINK`, origen y destino son el mismo cliente (el que sale del grupo). En `LINK` hay un evento por sucursal involucrada: las del pedido (incluida la actual, con origen y destino = este cliente) y las de los grupos que se fusionaron en otro. Los demás miembros de un grupo al que alguien se suma no reciben evento: su historial no cambia.
- El historial sobrevive al borrado del otro cliente (su `customerId` queda; `customerName` viene `null`).

## 8. Permisos

No hacen falta claves nuevas para las fases 1-4:

| Acción | Permiso |
|---|---|
| Ver vinculados, bandeja, historial | `read:Customer` (actual) |
| Copiar a | `create:Customer` en cada destino |
| Duplicate check | `create:Customer` o `update:Customer` (actual) |
| Decidir SAME / DISTINCT / LATER, vincular, desvincular | `update:Customer` (actual) + ser miembro de la otra sucursal |
| Traer sus datos | `read:Customer` en la otra (teléfono: `read:CustomerPhone` allí) |
| Preview / aplicar edición | `read:Customer` (actual) + `update:Customer` en cada destino (`phone`: `read:CustomerPhone` en la actual) |

Fase 5 (dinero) agrega claves: `update:LinkedCustomerMoneySettings` (§9.4), `read:InterBranchBalance` y `create:InterBranchSettlement` (§9.8).

## 9. Crédito y saldo a favor compartidos (fase 5, la última)

**Decidido por el dueño (2026-12-12), las tres opciones recomendadas:** saldo a favor compartido = usar el saldo de otra sucursal con cuenta entre sucursales; crédito compartido = deuda total contra el límite de cada sucursal; reporte de la cuenta entre sucursales desde el inicio de la fase 5. Por defecto todo sigue por sucursal.

> **Corrección de dirección (2026-12-12, T14).** Los ejemplos anteriores decían «Norte le debe a Centro» cuando Norte usa el saldo de Centro: estaba al revés. El saldo a favor de Centro es una deuda de **Centro** con el cliente; si Norte lo usa, la deuda de Centro baja y Norte entregó mercancía sin cobrarla, así que **Centro le debe a Norte**. El concepto elegido por el dueño no cambia; solo la dirección (corrección contable). Todos los ejemplos de abajo ya usan la dirección correcta.

### 9.1 Cómo funciona hoy (por sucursal)
- **Crédito:** no hay saldo guardado; la deuda es la suma de lo pendiente de las ventas confirmadas del cliente en esa sucursal. Disponible = límite (del cliente o de la sucursal) − deuda. El POS bloquea o pide PIN según la política de la sucursal.
- **Saldo a favor:** un saldo en el cliente de esa sucursal con su libro de movimientos; se bloquea la fila del cliente al usarlo.

### 9.2 Propuesta: dos interruptores independientes del negocio

Personalización antes que bipolaridad: crédito y saldo a favor se comparten por separado, en un ajuste del negocio (todas las sucursales):

- `sharedStoreCredit`: `false` (por defecto) | `true`
- `sharedCredit`: `false` (por defecto) | `true`

**Saldo a favor compartido (recomendado):** cada sucursal **conserva su propio saldo** (es plata que esa sucursal le debe al cliente); compartir significa que en el cobro de Norte se puede **usar** el saldo que el cliente tiene en Centro.
- El POS muestra «Saldo a favor: $300 (Norte $100 · Centro $200)» y la persona elige de cuál usar (o «usar todo»).
- Usar saldo de Centro desde Norte descuenta el saldo del cliente de Centro (con su movimiento en el libro de Centro) y registra una **cuenta entre sucursales**: «Centro le debe a Norte $200» (la deuda de Centro con el cliente bajó $200 y Norte entregó la mercancía sin cobrarla). Un reporte muestra esos saldos para conciliarlos.
- Prender o apagar el interruptor no mueve dinero: solo habilita o no el uso cruzado.

**Crédito compartido (recomendado):** cada sucursal **conserva su límite y su política**, pero la deuda que cuenta es la **total del cliente en todas sus sucursales vinculadas**.
- Disponible en Norte = límite de Norte − (deuda en Norte + deuda en las otras sucursales vinculadas).
- Una venta vencida en cualquier sucursal vinculada cuenta como vencida para la política de Norte.
- Los cobros siguen siendo por sucursal: un abono en Norte paga ventas de Norte.
- El POS muestra «Deuda total del cliente: $1,500 (Norte $500 · Centro $1,000)» y el disponible con esa deuda.

### 9.3 Lo que no se haría
- Un saldo único del grupo: obligaría a mover plata entre sucursales al prender o apagar y a decidir de quién es cada peso.
- Cobrar en una sucursal ventas de otra: rompe el corte de caja por sucursal. Si se pide, es otra feature.

### 9.4 Ajuste del negocio

No existe hoy un ajuste «de todo el negocio» (todos los ajustes son por sucursal). Se agrega uno, con una sola fila:

- `GET /business-settings/linked-customers` → `{ "sharedStoreCredit": false, "sharedCredit": false, "updatedAt", "updatedBy": { "userId", "name" } | null }`. Lo puede leer cualquier persona con `read:Customer` en su sucursal.
- `PUT /business-settings/linked-customers` `{ "sharedStoreCredit"?: boolean, "sharedCredit"?: boolean }` (al menos uno; si no, 400). Un PUT que no cambia nada no escribe auditoría. Se aplica a las operaciones que empiezan después de guardarlo. Exige la clave nueva `update:LinkedCustomerMoneySettings` **en todas las sucursales activas** (si falta en alguna: 403 `NO_PERMISSION_IN_ALL_BRANCHES` con la lista de sucursales). Queda auditado (quién, cuándo, antes y después).
- Prender o apagar no mueve dinero ni reescribe nada: solo cambia cómo se leen y usan los saldos desde ese momento.

### 9.5 Decisiones del dueño (2026-12-12)
1. Saldo a favor compartido: «Usar el saldo de otra sucursal (Recomendado)».
2. Crédito compartido: «Deuda total vs límite de cada sucursal (Recomendado)».
3. Reporte de la cuenta entre sucursales (la opción se llamó «Norte le debe a Centro», con la dirección al revés; ver la corrección al inicio de §9): «Desde el inicio (Recomendado)».

### 9.6 Crédito compartido (`sharedCredit: true`), fase 5a

Cuando está prendido y el cliente está en un grupo real:
- **Deuda que cuenta** = deuda pendiente del cliente en esta sucursal + la de sus clientes vinculados en las demás sucursales del grupo. **Vencido** = hay deuda vencida en cualquiera de ellas.
- **Límite, días y política** (bloquear / PIN / avisar) siguen siendo los de **esta** sucursal. `availableCents = límite de esta sucursal − deuda total`.
- El cobro bloquea a todos los clientes del grupo en orden fijo antes de decidir, así dos cajas de sucursales distintas no pueden pasarse del límite a la vez.
- El bloque `credit` del cliente (doc 72 §4) suma `shared`:

```json
"credit": { "...": "lo de siempre (openDebtCents = solo esta sucursal)",
  "shared": { "openDebtCents": 150000, "overdueDebtCents": 20000, "availableCents": 50000,
    "branches": [ { "tenantId": "centro", "name": "Centro", "openDebtCents": 100000, "overdueDebtCents": 20000 } ] } }
```
  - `shared` solo existe con el ajuste prendido y un grupo real, y solo en el detalle del cliente (`GET /customers/:id` y las respuestas de alta/edición); la lista de clientes no cambia. `branches` lista solo las **otras** sucursales (esta sucursal es el bloque mismo). Los totales se muestran siempre (deciden si se vende); el desglose por sucursal solo de sucursales donde tenés `read:CustomerCredit` (o `read:Sale`); las demás se suman en una fila `{ "tenantId": null, "name": "Otras sucursales", … }`.
- Con el ajuste prendido, los rechazos y avisos de crédito (`CREDIT_LIMIT_EXCEEDED`, vencido, PIN) traen en `openDebtCents` / `overdueDebtCents` / `availableCents` los **totales del grupo**.
- Los cobros de clientes vinculados se hacen uno a la vez entre sucursales mientras el ajuste está prendido (también los de contado); es imperceptible salvo cobros simultáneos del mismo cliente.
- Los cobros (abonos) siguen siendo por sucursal: un abono en Norte paga ventas de Norte.
- El bot sigue sin rechazar ventas a crédito; su aviso al personal usa la deuda total.
- Los avisos y recordatorios de vencidos siguen siendo por sucursal (cada sucursal recuerda sus ventas).

### 9.7 Saldo a favor compartido (`sharedStoreCredit: true`), fase 5b

**Lectura.** En el cliente se suma:

```json
"linkedStoreCredit": { "totalAvailableCents": 30000,
  "branches": [ { "tenantId": "norte", "name": "Norte", "balanceCents": 10000, "current": true },
                { "tenantId": "centro", "name": "Centro", "balanceCents": 20000, "current": false } ] }
```
- Dónde: `GET /customers/:id` y las respuestas de detalle de alta, edición, archivar y restaurar (al lado de `storeCreditBalanceCents`); el bloque `customer` de los borradores (`GET /sales/drafts/:id`, `GET /sales/drafts` y toda respuesta de borrador) y del detalle de venta (`GET /sales/:id`); y `customer` de la vista previa de «Cobrar todo» (`POST /customers/:id/collections/preview`; el 409 del cobro no lo trae).
- No cambian: las filas de `GET /customers`, `GET /customers/listing` y `GET /sales` (no traen la clave).
- Solo existe con el ajuste prendido y un grupo real (al menos dos clientes vinculados que existan, este incluido); si no, la clave no viene (no es `null`).
- `branches` trae **todas** las sucursales del grupo con su saldo (también la actual, `current: true`, primera; las demás por nombre). `totalAvailableCents` = suma de todas. El saldo de la actual es el mismo que `storeCreditBalanceCents`.
- Con el ajuste prendido, el negocio decidió que el saldo es usable en cualquier sucursal vinculada: los saldos por sucursal se muestran a quien puede leer el cliente o la venta en la sesión, aunque no tenga acceso a la otra sucursal (solo nombre de sucursal y monto; ningún otro dato del cliente de allá, ni su id).

**Libro del saldo a favor de la otra sucursal.** En `GET /customers/:id/store-credit/movements` (doc 74 §8.1) de Centro, el `SALE_PAYMENT` de un uso desde Norte y el `SALE_PAYMENT_RETURN` de su cancelación traen la venta de Norte con su folio y la sucursal: `"sale": { "id", "folio": "N-…", "branch": { "tenantId": "norte", "name": "Norte" } }`. Los movimientos de ventas propias siguen como siempre (`{ id, folio }`, sin `branch`).

**Uso.** El pago `{ "method": "store_credit", "amountCents", "sourceTenantId"? }` en el cobro del POS y en abonos (`POST /sales/:id/payments`, `POST /customers/:id/collections`):
- sin `sourceTenantId` (o igual a la sucursal actual): como hoy;
- con otra sucursal del grupo: descuenta el saldo del cliente vinculado **en esa sucursal** (su movimiento `SALE_DEBIT` queda en el libro de esa sucursal, con la venta y la sucursal que lo usaron) y registra la cuenta entre sucursales. Se pueden mandar varias partes de distintas sucursales.
- Errores: 422 `STORE_CREDIT_INSUFFICIENT` (`{ tenantId, availableCents }`), 422 `STORE_CREDIT_SOURCE_NOT_LINKED` (esa sucursal no tiene cliente vinculado), 422 `SHARED_STORE_CREDIT_DISABLED` (ajuste apagado).
- El bot usa solo el saldo de su sucursal en esta versión.
- En el cobro del POS, `sourceTenantId` va dentro de `payments[]` (la forma corta de un solo pago no lo acepta).
- `sourceTenantId: null`, vacío o en un pago que no es `store_credit` → 400 `STORE_CREDIT_SOURCE_INVALID`. La misma sucursal de origen dos veces en un pedido → 400 `STORE_CREDIT_SOURCE_DUPLICATE` (repetir la sucursal actual sigue permitido, como hoy).
- Respuesta del abono: `storeCreditAppliedCents` incluye las partes de otras sucursales; `storeCreditBalanceCents` sigue siendo el saldo de esta sucursal; aparece `storeCreditSources: [{ tenantId, appliedCents, balanceAfterCents }]` solo si se usó saldo de otra sucursal. En «Cobrar todo», cada pago devuelve su `sourceTenantId`.
- En rutas de reparto, `store_credit` sigue sin aceptarse (422 `PAYMENT_METHOD_NOT_SUPPORTED`).
- **Detalle de venta.** En `GET /sales/:id`, cada fila de `payments[]` trae `storeCreditSource`: `{ "tenantId": "centro", "branchName": "Sucursal Centro" }` en una parte de saldo a favor de otra sucursal (para mostrar «Saldo a favor · Sucursal Centro $130.00» por parte); `null` en el saldo a favor de esta sucursal y en cualquier otro método. La clave siempre viene (no se omite) y las demás claves de la fila no cambian. Solo nombre de sucursal (el nombre actual de la sucursal; `""` si la sucursal ya no existe), ningún dato del cliente de allá. Las ventas con partes de otras sucursales cobradas antes de este cambio también lo traen (sale de la marca guardada en el pago).
- **Lista de ventas.** `GET /sales` no trae filas por pago: solo `paymentMethods`, el conjunto sin repetir de métodos usados (`["STORE_CREDIT", "CASH"]`), así que no indica la sucursal de origen; para el desglose por parte, usar el detalle.
- Todo en una transacción: el saldo de la otra sucursal, la venta y la cuenta entre sucursales se escriben juntos o nada.

**Cancelar / devolver.** Cada parte de saldo a favor vuelve **a la sucursal y al cliente de donde salió** (`SALE_CANCEL_RESTORE` en su libro) y la cuenta entre sucursales se revierte. Devolver a saldo a favor por un reembolso sigue acreditando al cliente de la sucursal de la venta.
- Si hay deducciones al cancelar (doc 74), salen primero de la parte en dinero, después del saldo a favor de esta sucursal y al final de las partes de otras sucursales (ordenadas por sucursal). Lo que se deduce de una parte de otra sucursal queda en la cuenta entre sucursales (Norte se queda ese dinero, así que Centro le sigue debiendo esa parte a Norte); la reversión es solo por lo que se devolvió.
- **Si el cliente de la sucursal de origen ya no existe** (se borró después del uso): esa parte se acredita como saldo a favor al **cliente de la venta** (`SALE_CANCEL_RESTORE` en el libro de esta sucursal) y **no** se escribe `REVERSAL`: la deuda de Centro con ese cliente ya no existe, así que Centro le sigue debiendo a Norte esa parte (y Norte ahora le debe al cliente en su saldo). Si la venta tampoco tiene cliente, esa parte queda pendiente en el reembolso como dinero (igual que las partes de esta sucursal en una venta sin cliente).
- La vista previa del bot (`refundPreview.expectedStoreCreditedCents` / `expectedRefundPendingCents` y el 422 `REFUND_DESTINATION_REQUIRED`) usa el mismo cálculo que la cancelación: las partes de otras sucursales cuentan como saldo a favor devuelto (a su origen, o al cliente de la venta si el origen se borró); sin cliente en la venta, solo las de origen que todavía existe.
- La cancelación devuelve el saldo aunque el ajuste esté apagado o el cliente ya no esté vinculado: devolver dinero nunca depende del ajuste.
- En el historial de reembolsos, la fila `STORE_CREDITED` trae `after.sourceTenantId` para las partes de otra sucursal (no en la parte acreditada al cliente de la venta porque el origen se borró).
- **Concurrencia.** Los usos cruzados (cobro del POS, «Registrar pago», «Cobrar todo») y las cancelaciones de ventas con partes de otras sucursales bloquean los clientes de las sucursales involucradas; si dos operaciones simultáneas chocan, una responde **409 `CONCURRENT_UPDATE_CONFLICT`**: no se escribió nada y se puede reintentar tal cual. Lo mismo puede responder la cancelación del bot aprobada desde la bandeja con mucha concurrencia sobre el mismo cliente (409 reintentable; aprobar de nuevo).

### 9.8 Cuenta entre sucursales («Centro le debe a Norte»), fase 5b

El saldo a favor de una sucursal es lo que **esa sucursal** le debe al cliente: si una venta de Norte usa el saldo de Centro, la deuda de Centro con el cliente baja y Norte entregó la mercancía sin cobrarla, así que **Centro le debe a Norte** (los ejemplos anteriores a 2026-12-12 decían lo contrario; era un error).

Cada uso cruzado escribe un movimiento: `USE` (Norte usó $X del saldo de Centro → **Centro** debe $X a **Norte**: deudora = la sucursal del saldo, acreedora = la de la venta), `REVERSAL` (cancelación; misma dirección que su `USE`) y `SETTLEMENT` (se saldó entre sucursales: la deudora le paga a la acreedora).

Saldo de un par: lo que Centro debe a Norte = Σ `USE` − Σ `REVERSAL` − Σ `SETTLEMENT` de Centro→Norte, menos lo mismo de Norte→Centro (si Centro también vendió usando saldo de Norte, se compensa). El que queda positivo es el deudor; puede invertirse (una cancelación después de saldar devuelve el saldo al cliente en Centro, y entonces Norte le debe a Centro).

Datos de desarrollo: los `USE` / `REVERSAL` escritos antes de la corrección (solo en dev) conservan la dirección vieja; no se migran.

Visibilidad: «sucursales que puedo ver» = sucursales activas donde sos miembro con `read:InterBranchBalance` (la de la sesión no hace falta ni alcanza sola). Sin ninguna → 403 `INSUFFICIENT_PERMISSIONS`. Todas las rutas responden `Cache-Control: no-store`.

- `GET /inter-branch/store-credit/access` → **200** `{ "canRead": true, "readableTenantIds": ["norte"], "canSettleIn": ["centro"] }`. Señal para mostrar u ocultar el menú / la ruta del reporte, porque los permisos de la sesión (`/auth/me`) son solo los de la sucursal de la sesión y no sirven acá. No exige ninguna clave: alcanza con una sesión válida de cualquier sucursal; **nunca responde 403**. Se calcula con las mismas reglas que las rutas de abajo, en el momento:
  - `readableTenantIds`: exactamente las «sucursales que puedo ver» de arriba; `canRead` = hay al menos una (⇔ `balances` / `movements` no responden 403). Sirven también como opciones del filtro `tenantId` de `movements`.
  - `canSettleIn`: sucursales activas donde sos miembro con `create:InterBranchSettlement`. Un registro de saldo pasa el permiso si la deudora **o** la acreedora está en esta lista (mostrar «Registrar que se saldó» solo en esos pares). Tener la clave de saldar no da lectura: puede venir `canRead: false` con `canSettleIn` no vacío.
  - Las sucursales inactivas no aparecen en ninguna lista. Solo ids (los nombres vienen en `balances` / `movements`). Es una foto: si cambian permisos o membresías, volver a pedirla (p. ej. al cambiar de sucursal o al entrar al reporte); las rutas siguen siendo la autoridad (un 403 posterior manda).

- `GET /inter-branch/store-credit/balances` → `{ items: [ { "debtor": { tenantId, name }, "creditor": { tenantId, name }, "netCents": 20000 } ] }`: un renglón por par que debe algo (`netCents > 0`), solo pares que tocan alguna sucursal que podés ver; los pares en 0 no vienen. Orden: mayor deuda primero.
- `GET /inter-branch/store-credit/movements?tenantId=&cursor=&limit=` → `{ items, nextCursor }`, del más nuevo al más viejo (`createdAt`, `id`), cursor opaco como doc 75 §8.1; `limit` 1–50 (50); cursor o `limit` inválido → 400 `INVALID_ARGUMENT`. Sin `tenantId`: movimientos de pares que tocan sucursales que podés ver; con `tenantId`: solo los de esa sucursal (como deudora o acreedora), que tenés que poder ver (si no, 403). Cada fila:

```json
{ "id": "…", "kind": "USE", "amountCents": 2000,
  "debtor": { "tenantId": "centro", "name": "Centro" }, "creditor": { "tenantId": "norte", "name": "Norte" },
  "sale": { "id": "…", "folio": "N-…" }, "customer": { "name": "Ana López" },
  "note": null, "by": { "id": "…", "name": "Cajera Norte" }, "at": "2026-12-12T16:00:00.000Z" }
```
  `kind`: `USE` | `REVERSAL` | `SETTLEMENT`. `sale` es la venta de la sucursal **acreedora** (la que vendió; solo id y folio); `customer` solo el nombre (el de la venta; si ya no existe, el del cliente de la sucursal deudora cuyo saldo se usó). En `SETTLEMENT`, `sale` y `customer` son `null` y `note` trae la nota. `by` es `null` si el usuario se borró.
- `POST /inter-branch/store-credit/settlements` `{ "debtorTenantId", "creditorTenantId", "amountCents", "note"? }` → **201** `{ "movement": { …fila SETTLEMENT como arriba… }, "netCents": 1500 }` (`netCents` = lo que sigue debiendo el deudor después). Registra que se saldó: **no mueve caja ni saldo a favor**, es el registro de la conciliación.
  - Exige `create:InterBranchSettlement` en la sucursal deudora **o** en la acreedora (ser miembro, sucursal activa); si no, 403. La sucursal de la sesión no importa.
  - `amountCents` entero 1–2147483647; `note` opcional hasta 500 (vacía → `null`); ids 1–100 caracteres; otro campo → 400. Deudora = acreedora → 400 `INVALID_ARGUMENT`.
  - `amountCents` mayor a lo que el deudor debe hoy (o el par no debe nada en esa dirección) → 422 `SETTLEMENT_EXCEEDS_BALANCE` con `netCents` (lo que debe hoy, 0 si nada; también en `details`). No se escribe nada.
  - Dos registros del mismo par a la vez se hacen uno después del otro (bloqueo por par), así nunca se salda más de lo que se debe.
- Claves nuevas: `read:InterBranchBalance` y `create:InterBranchSettlement` (por sucursal; las tiene el rol Gerente de fábrica, script `grant-linked-customer-money-permissions.cjs` para bases existentes).

### 9.9 Lo que no cambia
- Pagos de saldo a favor a transferencia (`payouts`), ajustes manuales y el bloqueo de borrar un cliente con saldo: siguen siendo por sucursal.
- El saldo a favor nunca entra al efectivo del corte de caja (igual que hoy).
- Reportes de ventas: una venta de Norte pagada con saldo de Centro es venta de Norte.

## 10. Errores nuevos

| HTTP | Código | Cuándo |
|---|---|---|
| 400 | `LINKED_MONEY_NOT_PROPAGATED` | clave de crédito, saldo a favor, `isTrusted` o ventas en preview/apply |
| 400 | `LINKED_CHANGE_KEY_INVALID` | clave desconocida, `addAddress` de una dirección que no es del cliente de origen, `addPet` de una mascota no activa, `archiveCustomer` + `restoreCustomer` juntos, `excludeChanges` con claves que no están en `changes` |
| 403 | `LINKED_PHONE_NOT_READABLE` | `phone` en apply sin `read:CustomerPhone` en la sucursal actual |
| 400 | `LINKED_TARGET_IS_SOURCE` / `LINKED_TARGET_DUPLICATE` | como doc 75 |
| 404 | `CUSTOMER_NOT_LINKED` | apply, prefill o desvincular sin grupo real |
| 409 | `GROUP_CONFLICT` | `SAME` dejaría dos clientes de una sucursal en el grupo |
| 410 | `MATCH_TOKEN_EXPIRED` | `matchToken` vencido o inválido |
| 403 | `NO_PERMISSION_IN_ALL_BRANCHES` | cambiar el ajuste del negocio sin la clave en todas las sucursales activas |
| 422 | `STORE_CREDIT_SOURCE_NOT_LINKED` | `sourceTenantId` sin cliente vinculado allí |
| 422 | `SHARED_STORE_CREDIT_DISABLED` | `sourceTenantId` de otra sucursal con el ajuste apagado |
| 400 | `STORE_CREDIT_SOURCE_INVALID` / `STORE_CREDIT_SOURCE_DUPLICATE` | origen inválido o repetido (§9.7) |
| 422 | `SETTLEMENT_EXCEEDS_BALANCE` | registro de saldo entre sucursales mayor a lo que se debe hoy (`netCents`) (§9.8) |
| 409 | `CONCURRENT_UPDATE_CONFLICT` | uso cruzado de saldo a favor, cancelación con partes de otras sucursales o cancelación del bot aprobada desde la bandeja chocó con otra operación simultánea del mismo cliente; nada se escribió, reintentar (§9.7) |

## 11. Fases

1. Modelo, `GET /customer-links/branches`, `linkedBranchCount`, `GET /customers/:id/linked`, `POST /customer-links/copies` (con `onDuplicate`), preferencia.
2. Duplicate check, decisiones `SAME` / `DISTINCT` / `LATER`, bandeja, «traer sus datos», vincular y desvincular sin coincidencia.
3. Preview y apply (§6).
4. Historial (§7).
5. Crédito y saldo a favor compartidos (§9): 5a ajuste del negocio + crédito compartido (§9.4, §9.6); 5b saldo a favor compartido + cuenta entre sucursales (§9.7, §9.8).

## 12. Decisiones y puntos abiertos

Decidido por el backend (cambiable si el FE o el dueño prefiere otra cosa):
- Con `NONE` se ve el nombre del cliente (regla del dueño para clientes), a diferencia de productos.
- El historial (§7.1) sigue la misma regla: nombre de la sucursal y del cliente siempre, `customerId` solo con `read:Customer` allí. `COPY` muestra las claves copiadas (en productos no).
- Vincular solo pide `update:Customer` en la sucursal actual y membresía en la otra, porque no escribe datos allá (S5).
- `onDuplicate: ASK` por defecto en copias, para no crear duplicados sin preguntar.
- Direcciones y mascotas se agregan, no se editan ni se borran a través del vínculo (v1).
- `isTrusted` no se copia ni se propaga (es una decisión de confianza de cada sucursal).

Abiertos:
- Barrido automático de duplicados existentes para llenar la bandeja (después; útil tras la importación de Pulpos).
- Reportes que cuentan a los vinculados como una persona: fuera de este alcance.

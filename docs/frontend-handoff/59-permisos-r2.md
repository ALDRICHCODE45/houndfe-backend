# 59 — Permisos, ronda 2 (S1–S4 y L12)

Fuente: `odd/tasks/audit-decisions-r2.md` T1 (S1, S2, S3, S4) y Log L12. Mensajes FE `fa8ae611` (S1, S2), `56c19755` (S3, S4) y `ca5ccaf2` (L12: «El Gerente de fábrica trae read/update:TenantCatalogSettings y se puede quitar»).

**Estado:** hecho en la rama `feat/audit-decisions-r2`, commit `18c6c6ba` más las correcciones de la verificación de seguridad y L12 (commit siguiente en la misma rama). **Sin push, sin deploy.**
No hay migración. La fila nueva `start:DeliveryRoute` la crea el `PermissionSeeder` cuando arranca la API. Para dar los permisos a los roles de sucursales que ya existen está `scripts/ops/grant-audit-r2-permissions.cjs`: hace un dry-run por defecto y solo escribe con `--apply`. Todavía no se corrió contra ninguna base.

---

## 1. Cambios de comportamiento (resumen)

| # | Qué cambia | Antes | Ahora | Impacto FE |
|---|---|---|---|---|
| 1 | `GET /admin/permissions` ya no devuelve el grupo `Order` | aparecía `Order` con 5 acciones | no aparece | Pueden quitar el filtro local de `Order` (dejarlo no rompe nada). |
| 2 | `POST /admin/employees/:employeeId/time-off/:timeOffId/cancel` pide **`delete:EmployeeTimeOff`** | pedía `update:EmployeeTimeOff` | `delete:EmployeeTimeOff` | **403 nuevo** para quien tiene `update` sin `delete`. El botón «Cancelar solicitud» tiene que revisar `delete:EmployeeTimeOff`. `update` sigue siendo aprobar o rechazar (`/review`). El Gerente de fábrica tiene los dos, así que para él no cambia nada. |
| 3 | Código nuevo **`start:DeliveryRoute`**, «Iniciar mis rutas asignadas» | no existía. Iniciar una ruta pedía `create` + `update:DeliveryRoute` | quien lo tiene puede iniciar **solo** las rutas donde `driverUserId` es su propio usuario | **Ahora se permite** que un repartidor inicie su propia ruta en BORRADOR. Mostrar «Iniciar ruta» si `create` + `update:DeliveryRoute` (cualquier ruta) **o** si `start:DeliveryRoute` y la ruta es suya. |
| 4 | `POST /delivery-routes/:id/start`: en el guard solo se exige `read:DeliveryRoute`. La decisión la toma el servicio | el guard pedía `update:DeliveryRoute` | el guard pide `read`. El servicio pide (a) `create:DeliveryRoute` + `update:DeliveryRoute` para cualquier ruta (gerente, sin cambios) o (b) `start:DeliveryRoute` en una ruta propia | Repartidor con `start` en ruta ajena: **403**. Sin `start` y sin `create`: **403** (igual que antes). Con `create` pero sin `update`: no cuenta como gerente; sin `start` es **403** y con `start` solo inicia su ruta propia. |
| 5 | Rol de fábrica **Repartidor** | `read`, `update:DeliveryRoute` | + `start:DeliveryRoute`, + `read:CustomerPhone` | El repartidor ve el teléfono completo del cliente en sus paradas (`+52…`, antes salía enmascarado `55 **** 5678`). Se le puede quitar desde Roles. |
| 6 | Rol de fábrica **Gerente** | — | + `start:DeliveryRoute` | Lo necesita por la regla de rango: el Gerente tiene que tener todos los permisos de los roles que administra para poder gestionar a los repartidores en «Usuarios». Para él no cambia nada en la práctica, porque ya inicia cualquier ruta con `create`. |
| 7 | **`read:SaleComment` ahora controla los comentarios** de `GET /sales/:id` (y de toda respuesta que devuelva el detalle de la venta: `PATCH /sales/:id/due-date`, `PUT`/`DELETE /sales/:id/seller`, `PATCH /sales/:id/hold` y `POST /sales/:id/hold/expire`) | cualquiera con `read:Sale` veía los eventos `COMMENT` del `timeline` | sin `read:SaleComment` el `timeline` llega **sin eventos `COMMENT`**. La forma de la respuesta no cambia: `timeline` sigue siendo un arreglo con los demás eventos y no se agrega ningún campo | Mostrar los comentarios y su sección solo con `read:SaleComment`. No es un 403: la venta se sigue viendo, solo sin comentarios. |
| 8 | Rol de fábrica **Vendedor** | sin `SaleComment` | + `read:SaleComment` | Sigue viendo los comentarios como antes. Gerente y Cajero ya lo tenían. Para que nadie pierda rango, el script de ops también se lo da a los roles que ya tenían todos los permisos del Vendedor (ver «Rango» abajo). |
| 10 | Rol de fábrica **Gerente** (L12) | sin `TenantCatalogSettings` | + `read:TenantCatalogSettings`, + `update:TenantCatalogSettings` | El Gerente de fábrica ya puede ver y publicar el catálogo en línea de su sucursal (`/tenants/:tenantId/catalog-settings`). Se le puede quitar desde Roles. Ningún otro rol de fábrica lo trae. |
| 9 | Ajustes de puesta en marcha (S2) | ya funcionaban con su permiso en la sucursal propia (ver §3) | sin cambios de código. Ahora hay pruebas que lo fijan | Nada. Si un gerente ve 403 o 404 en producción, la causa es su rol en los datos o un `tenantId` de otra sucursal en la URL (ver §3). |

### Sucursales que ya existen

Las sucursales nuevas reciben los roles de fábrica actualizados desde `TenantsService.create`. Para las que ya existen, el dueño u ops tienen que correr:

```
node scripts/ops/grant-audit-wave1-permissions.cjs            # si todavía no se corrió (crea los roles de una sucursal sin roles)
node scripts/ops/grant-audit-r2-permissions.cjs [--tenant <slug>]          # dry-run
node scripts/ops/grant-audit-r2-permissions.cjs [--tenant <slug>] --apply  # escribe
```

Solo agrega permisos. Nunca quita nada y nunca crea roles. `Repartidor` recibe `start:DeliveryRoute` y `read:CustomerPhone`, `Manager` recibe `start:DeliveryRoute`, `read:TenantCatalogSettings` y `update:TenantCatalogSettings`, y `Vendedor` recibe `read:SaleComment`. Para encontrar cada rol usa el rol de sistema (`isSystem`) con el nombre exacto. Si no existe, acepta una coincidencia por nombre sin distinguir mayúsculas solo si es única. Si hay varias, lo informa como ambiguo y no toca ninguna.

**Rango.** La regla de rango es estricta: para editar a un usuario o un rol hay que tener todos sus permisos. Al sumar permisos a Repartidor y Vendedor, un rol personalizado que antes los superaba (por ejemplo un «Gerente» copiado del Manager, o un Manager renombrado) quedaría por debajo y recibiría 403 `INSUFFICIENT_RANK`. Para evitarlo, el script le da los permisos nuevos de Repartidor o Vendedor a **todo rol de la sucursal que ya tenía todos los permisos previos de ese rol** (`manage:X` y `manage:all` cuentan). «Permisos previos» son los del rol **de fábrica** antes de esta ronda (Repartidor: `read` + `update:DeliveryRoute`; Vendedor: su lista de fábrica) **más** lo que el rol de la sucursal tenga además. Así, si una sucursal recortó su Repartidor (por ejemplo a solo `read:DeliveryRoute`), un rol ayudante con solo `read:DeliveryRoute` no recibe `read:CustomerPhone` ni `start`. Un rol al que le falta aunque sea uno no recibe nada. El dry-run muestra cada uno de estos permisos extra con una línea `WARNING rank preservation`. Los permisos nuevos del Manager no se propagan, porque es el rol de fábrica más alto: el script solo avisa qué roles personalizados tenían todos los permisos previos del Manager, para revisarlos en Roles.

**Hasta que se corra el script en una sucursal que ya existe, su Vendedor deja de ver los comentarios de las ventas y su Gerente sigue sin el catálogo en línea.** Lo mismo pasa con cualquier rol personalizado que tenga `read:Sale` sin `read:SaleComment`: hay que darle el permiso desde Roles si debe verlos.

---

## 2. S1: permisos que eran de adorno

- **`Order:*`**: se oculta en `GET /admin/permissions`. Las filas `Permission` siguen en la base y en el registro, así que los vínculos `RolePermission` viejos no se rompen. Ninguna ruta revisa `Order`. Elegí ocultarlo porque es lo más seguro: borrar las filas habría pedido una migración y habría roto los pins del registro.
- **`delete:EmployeeTimeOff`**: ahora controla la cancelación de la solicitud de ausencia (fila 2 de la tabla).
- **`read:SaleComment`**: ahora sí controla algo. Los comentarios no tienen un endpoint propio de lectura: llegan como eventos `COMMENT` del `timeline` en el detalle de la venta, que arma `SalesService.getSaleDetail`. Ahí se revisa el permiso. Si viene el `caller` explícito (`GET /sales/:id`), se usa ese. Si no, se usa la ability que el `PermissionsGuard` dejó en la petición actual (respuestas de mutaciones que devuelven el detalle). Si no hay ninguna, no se devuelven comentarios. Sin el permiso, el `timeline` llega sin eventos `COMMENT` y los comentarios ni se consultan. El Vendedor de fábrica recibe `read:SaleComment` para no perder lo que veía. Ningún otro endpoint devuelve comentarios: el repositorio de comentarios solo se lee en `getSaleDetail`.
---

## 3. S2: ajustes de puesta en marcha. Qué pasaba antes del cambio

Lo reproduje con el `PermissionsGuard` y la `CaslAbilityFactory` **reales** delante de los cuatro controladores (`src/auth/authorization/go-live-settings.permissions.spec.ts`, 66 casos):

| Pantalla | Rutas | Permiso real | Sucursal propia | Otra sucursal (`tenantId` ajeno en la URL) |
|---|---|---|---|---|
| Catálogo en línea | `GET`/`PATCH /tenants/:tenantId/catalog-settings` | `read`/`update:TenantCatalogSettings` | funciona con el permiso | 404 salvo `manage:all` |
| Envíos: cajas | `GET`/`POST /tenants/:tenantId/shipping-boxes`, `PATCH`/`DELETE …/:boxId` | `read`/`update:ShippingSettings` | funciona con el permiso | 404 salvo `manage:all` |
| Envíos: origen | `GET`/`PUT /tenants/:tenantId/shipping-origin` | `read`/`update:ShippingSettings` | funciona con el permiso | 404 salvo `manage:all` |
| Envíos: horario | `GET`/`PUT /tenants/:tenantId/opening-hours` | `read`/`update:ShippingSettings` | funciona con el permiso | 404 salvo `manage:all` |
| Punto de venta | `GET`/`PUT /tenants/:tenantId/pos-settings` | `read`/`update:PosSettings` | funciona con el permiso | 404 salvo `manage:all` |

Resultado: **el único camino que pedía `manage:all` era usar el `tenantId` de otra sucursal.** Un gerente de fábrica con `update:ShippingSettings` ya puede editar cajas, origen y horario de su propia sucursal, y con `update:PosSettings` el punto de venta. Antes de L12 lo único que el Gerente de fábrica no tenía era `TenantCatalogSettings` (go-live: «ningún rol lo recibe automáticamente»). Con L12 el Gerente de fábrica lo trae (fila 10 de la tabla); en sucursales que ya existen llega con el script de ops.

Si en producción «un gerente tiene `update:ShippingSettings` y no le sirve», revisar:

1. que el `tenantId` de la URL sea el del JWT activo (si no, responde 404 a propósito);
2. que el rol del usuario en **esa** sucursal tenga de verdad la fila (`GET /auth/me/permissions`);
3. la pestaña «Apoyo de envío», que pide `read`/`manage:ShippingSupport`. Ese permiso no es `ShippingSettings` y el Gerente de fábrica no lo tiene (decisión D4 del dueño).

ChatbotSettings no tiene revisión de otra sucursal en estos controladores: `GET`/`PUT /chatbot-settings` trabaja siempre sobre la sucursal del JWT.

Los permisos de las rutas no cambian. Ahora hay pruebas que cubren que quien tiene el permiso puede usarlo en su sucursal, que sin el permiso recibe 403, que con solo `read` no puede escribir (403), que otra sucursal sin `manage:all` da 404 y que `manage:all` sí puede.

---

## 4. Lista final de códigos visibles y qué controla cada uno

`GET /admin/permissions` devuelve todo el registro **menos `Order`**. Formato `acción:Sujeto`. `manage:X` es comodín de CASL: tener `manage:X` equivale a tener todas las acciones de X, aunque ninguna ruta pida `manage:X` explícitamente.

**Global**
- `manage:all`: acceso total. Además es lo único que permite usar el `tenantId` de otra sucursal en catálogo, envíos, horario y punto de venta.

**Productos y catálogo**
- `create`/`read`/`update`/`delete:Product`: alta, consulta (lista, detalle, imágenes, lotes, variantes, precios, empaque), edición (incluye archivar, restaurar, imágenes, lotes, precios por variante y empaque) y borrado de productos. `manage:Product` = todas.
- `read:ProductCost`: ver el costo de compra y los márgenes en las respuestas de producto (sin el permiso, esos campos no vienen).
- `read`/`update`/`publish:ProductEditorialDraft`: ver, guardar y publicar la ficha editorial.
- `create`/`read`/`update`/`delete:Brand` y `manage:Brand`: marcas (`/brands`).
- `create`/`read`/`update`/`delete:Category` y `manage:Category`: categorías (`/categories`).
- `create`/`read`/`update`/`delete:GlobalPriceList` y `manage:GlobalPriceList`: listas de precios (`/price-lists`).
- `read:SatKey`: catálogo SAT.
- `read`/`update:TenantCatalogSettings`: catálogo en línea (`/tenants/:tenantId/catalog-settings`). **Desde esta ronda (L12) el Gerente de fábrica los trae; se pueden quitar desde Roles.**

**Inventario y compras**
- `read:InventoryJournal`: existencias por producto y movimientos (`/inventory/*`).
- `create:InventoryAdjustment`: ajustes de existencias (también pide `read:InventoryJournal`).
- `create`/`read`/`update`/`delete:ProcurementSupplier`: proveedores.
- `create`/`read`/`update`/`delete:ProcurementPurchaseOrder`: borradores de orden de compra, su PDF y el costo vigente.
- `create:ProcurementOrderConfirmation`: confirmar o enviar por correo una orden de compra.
- `create:ProcurementOrderCancellation`: cancelar una orden de compra.

**Ventas, POS y cotizaciones**
- `create:Sale`: abrir un borrador de venta y convertir una cotización en venta (junto con `update:Quotation`).
- `read:Sale`: lista, detalle (los comentarios piden además `read:SaleComment`), PDF, borradores, catálogo POS, cobros y estado de cuenta del cliente, reportes por vendedor (junto con `read:Analytics`).
- `update:Sale`: todo lo que modifica un borrador o una venta: líneas, precios, descuentos, cliente, envío, cobrar, abonos, apartado, entrega, vendedor y la lista de aprobadores POS.
- `delete:Sale`: cancelar una venta confirmada; volver a cotizar desde una venta (junto con `create:Quotation`). `manage:Sale` = todas.
- `read`/`update:ReceiptEvidence` y `manage:ReceiptEvidence`: ver comprobantes de transferencia y confirmarlos o rechazarlos.
- `create:SaleComment`: comentar una venta. `update`/`delete:SaleComment`: editar o borrar **el comentario propio**. **`read:SaleComment`: ver los comentarios (eventos `COMMENT` del `timeline` del detalle de la venta). Cambio de esta ronda.** `manage:SaleComment` = todas.
- `read:SaleRefund`: reembolsos pendientes. `update:SaleRefund`: registrar la liquidación de un reembolso.
- `delete:SalePromotion`: quitar o volver a aplicar una promoción automática en un borrador, con motivo.
- `read`/`update:PosSettings`: ajustes del punto de venta (umbral de aprobación).
- `validate:PriceOverride`: aprobar con PIN un precio manual o un descuento por encima del umbral, y configurar el PIN propio.
- `create`/`read`/`update`/`delete:Quotation`: cotizaciones (borrador, edición, enviar, PDF, cancelar o borrar).
- `create`/`read`/`update`/`delete:Promotion`, `manage:Promotion`, `batch_delete:Promotion`: promociones (incluye activar y terminar en lote).
- `read`/`update:PaymentMethod`, `create`/`delete:PaymentMethod`: métodos de cobro (`/admin/payment-methods`).
- `read`/`create`/`update`/`delete:PaymentDetail`: datos bancarios (`/admin/payment-details`).

**Clientes**
- `create`/`read`/`update`/`delete:Customer` y `manage:Customer`: clientes, direcciones y mascotas (`update` incluye archivar y restaurar).
- `export:Customer`: exportar clientes a CSV (fila explícita: `manage:Customer` no lo incluye).
- `read:CustomerPhone`: ver el teléfono completo del cliente (bandeja del chatbot, búsqueda, paradas de rutas). Sin él, el teléfono sale enmascarado.

**Caja**
- `create`/`read`/`update:CashRegister`: crear, ver y renombrar o desactivar cajas.
- `create`/`read:CashSession`: abrir turno y ver turnos.
- `create:CashCount`: arqueo ciego (empezar conteo, declarar, notas).
- `create:CashIn` / `create:CashOut`: entradas y salidas manuales de efectivo.
- `create:CashVerification`: verificación independiente.
- `create`/`read`/`update:CashHandover`: entregar efectivo (y liberar el cajón), ver custodia y entregas recibidas, y confirmar que se recibió.
- `create`/`read:CashClosing`: cerrar turno y ver cortes (incluye el PDF).
- `read:CashSessionAudit`: ver turnos de otras personas (visibilidad de auditoría).

**Envíos y entregas**
- `read`/`create`/`update`/`delete:DeliveryRoute`: ver rutas (un repartidor solo ve las suyas); crear rutas (y además: gestionar cualquier ruta, iniciarla, cancelarla, reordenar, transferir paradas, ver ventas elegibles y repartidores asignables); `update` = registrar llegada, saltar parada y cobrar en parada (en rutas propias, o en cualquiera si también tiene `create`); `delete` = borrar una ruta en BORRADOR.
- **`start:DeliveryRoute` (nuevo)**: iniciar **mis** rutas asignadas (solo cuando `driverUserId` = yo). Hace falta además `read:DeliveryRoute`.
- `read`/`manage`/`validate:DeliveryZone`: zonas de entrega; `manage` = crear, editar y desactivar; `validate` = validaciones pendientes de zona y decisiones de cobro de envío.
- `read`/`update:ShippingSettings`: cajas estándar, origen del envío y horario de atención de la sucursal.
- `read`/`create`/`delete`/`manage:Shipment`: ver guías, proveedores, ubicaciones y seguro; comprar guía y pedir recolección; cancelar guía; conciliar una compra con resultado desconocido (`manage` = todas).
- `update:ShippingCharge`: ajustar el cobro de envío de un pedido y cambiar el paquete.
- `read`/`manage:ShippingSupport`: política de apoyo de envío (ver, historial, vista previa, reporte; publicar versión).

**Chatbot**
- `read`/`update:ChatbotRequest`: bandeja de solicitudes y atenderlas (tomar, responder, resolver, cancelar, reprogramar, vincular cliente, fusionar, plantillas).
- `update:ChatbotRequestAssignment`: reasignar o liberar solicitudes de otra persona.
- `read:ChatbotConversation`: historial de la conversación con el bot, medios y audio.
- `read:ChatbotEscalation`: recibir los avisos de escalamiento.
- `read`/`update:ChatbotSettings`: horario y ajustes del chatbot de la sucursal.
- `update:ChatbotSettingsAllBranches`: copiar los ajustes del chatbot a todas las sucursales donde se tiene este permiso.
- `read`/`update:HumanDecision`: decisiones de reposición o caducidad (ver y resolver).
- `read`/`update:Backorder`: pedidos por reposición (ver y recibir avisos; cancelar).

**Administración y RR. HH.**
- `create`/`read`/`update`/`delete:User` y `manage:User`: usuarios (dentro de la sucursal y con la regla de rango).
- `create`/`read`/`update`/`delete:Role` y `manage:Role`: roles y la lista de permisos (`GET /admin/permissions` pide `read:Role`).
- `create`/`read`/`update`/`delete:Tenant`: sucursales.
- `create`/`read`/`update`/`delete:TenantMembership` y `manage:TenantMembership`: miembros de la sucursal.
- `create`/`read`/`delete:File` y `manage:File`: archivos.
- `create`/`read`/`update`/`delete:Employee`, `manage:Employee`, `batch_delete:Employee`: empleados (puesto, baja y reactivación, en lote).
- `create`/`read:EmployeeSalary` y `manage:EmployeeSalary`: historial de sueldo.
- `create`/`read`/`delete:EmployeeDocument` y `manage:EmployeeDocument`: documentos del empleado (y los que están por vencer).
- `create:EmployeeTimeOff`: pedir una ausencia. `read`: ver solicitudes, saldo de vacaciones y pendientes de aprobar. `update`: aprobar o rechazar. **`delete`: cancelar una solicitud (cambio de esta ronda).** `manage:EmployeeTimeOff` = todas.
- `read:EmployeeTimeOffMedical`: ver el motivo de una incapacidad.
- `create`/`read`/`update`/`delete:EmployeeEmergencyContact` y `manage:EmployeeEmergencyContact`: contactos de emergencia.
- `read`/`update:NotificationConfig`: configuración de notificaciones.
- `read:Analytics`: resumen de ventas y serie temporal; reporte por vendedor (junto con `read:Sale`).

---

## 5. Permisos que pueden sobrar (aviso, no se quitó nada)

- Ya no queda ningún permiso visible sin efecto: `read:SaleComment` controla los comentarios desde esta ronda.
- **Las filas `manage:X` por sujeto** (`manage:Product`, `manage:Sale`, `manage:Customer`, `manage:Employee`, etc.): ninguna ruta las pide explícitamente; solo sirven como comodín de CASL («todas las acciones de X»). Ningún rol de fábrica las tiene. Se pueden dejar como atajo o etiquetarlas en el FE como «Todo sobre X».

---

## 6. Problema conocido, previo y sin cambios en esta ronda

- **`delete:DeliveryRoute` solo ya convierte a quien lo tiene en gestor de rutas.** La `CaslAbilityFactory` decide «gestor de rutas» si el rol tiene `create` **o** `delete:DeliveryRoute`. Un rol personalizado con `delete:DeliveryRoute` y sin `create` recibe las reglas sin condición de dueño (ve y actualiza cualquier ruta, no solo las suyas). Ningún rol de fábrica está en ese caso (Gerente tiene los dos; Repartidor ninguno). Es anterior a esta ronda y no se tocó. Mientras tanto, no armar roles con `delete:DeliveryRoute` sin `create:DeliveryRoute`.

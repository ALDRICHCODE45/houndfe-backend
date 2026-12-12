# 75 — Productos vinculados entre sucursales

Estado: **fase 1 implementada** en la rama `feat/linked-products` (§11, punto 1). Fase 2: preview y apply implementados para campos del producto, `priceList:*`, `variant:*`, `images` y las operaciones `addVariant`, `removeVariant`, `archiveProduct` y `restoreProduct` (§5). Fases 3-4 pendientes. Origen: `frontend-houndfe/odd/backlog/multi-branch-experience.md` (citas del dueño 2026-12-07 y 2026-12-11).

Regla del dueño: cada sucursal opera aislada (como hoy). Esto agrega acciones entre sucursales de baja fricción **encima** de ese aislamiento. La sucursal no es un campo ni un filtro. Y «personalización antes que bipolaridad»: cuando el cliente puede elegir libremente, esa es la opción.

## 1. Conceptos

- **Sucursal** = `Tenant`. No existe un modelo de «empresa»: todas las sucursales activas de una instalación son del mismo cliente.
- **Grupo de vínculo** (`ProductLinkGroup`): une productos de distintas sucursales que son «el mismo producto». Cada producto sigue siendo un registro propio de su sucursal: precio, costo, stock, SKU, imágenes y **cualquier campo** pueden diferir.
  - Máximo **un producto por sucursal** en un grupo.
  - Un producto pertenece a **cero o un** grupo.
  - Si un grupo queda con un solo miembro, se disuelve.
- **Vínculo de variante** (`ProductVariantLink`): dentro de un grupo, une las variantes equivalentes por una `variantLinkKey` (uuid). Se crea solo al copiar; al vincular existentes se empareja por código de barras → SKU → combinación de opciones (`combinationKey`, que ya ignora mayúsculas y acentos).
- **El stock nunca se propaga.** Se mueve solo por ajustes, traspasos (doc 71) y recepciones (doc 69). El stock inicial de una copia es por sucursal (vacío = 0).
- **No es atómico entre sucursales.** La sucursal origen se guarda primero, en su transacción. Cada sucursal destino es una transacción aparte y su resultado se reporta por separado (`APPLIED` / `SKIPPED` / `FAILED`), igual que «aplicar a todas» de los ajustes del chatbot.
- **Permisos por sucursal.** Cada acción en una sucursal destino exige los mismos permisos que exigiría hacerla estando en esa sucursal. El usuario tiene que ser miembro de ella. No hay roles nuevos ni permisos «globales».

## 2. Modelo de datos (backend)

```
ProductLinkGroup     id, createdAt, createdById
ProductLinkMember    groupId, tenantId, productId, origin (COPY | LINK_EXISTING | IMPORT), linkedAt, linkedById
                     unique (tenantId, productId); unique (groupId, tenantId)
ProductVariantLink   groupId, variantLinkKey, tenantId, variantId
                     unique (tenantId, variantId); unique (groupId, variantLinkKey, tenantId)
ProductLinkEvent     auditoría: groupId, actorId, sourceTenantId, targetTenantId, op, fields[], status, reason, createdAt
UserPreference       userId, key, value (no depende de la sucursal)
```

Al borrar un producto, su fila de miembro se borra en cascada. Al borrar una variante, su fila de vínculo de variante también.

Reutilización futura (clientes vinculados, «mover venta»): se reusa el **módulo**, no una tabla polimórfica. Eso incluye:
- la autorización en otra sucursal;
- el ejecutor por sucursal destino;
- el formato de resultado por sucursal;
- la preferencia de usuario;
- la auditoría.

Clientes tendrá sus propias tablas `CustomerLinkGroup` / `CustomerLinkMember`, con llave foránea real, más su marca «es otro cliente».

## 3. Lecturas

### 3.1 `GET /product-links/branches`

Son las sucursales que se pueden ofrecer en los chips «También crear en» y «Aplicar también en». Solo lista sucursales activas donde el usuario es miembro, excepto la actual.

```json
{ "items": [ { "tenantId": "…", "name": "Norte", "canRead": true, "canCreate": true, "canEdit": false } ] }
```

`canCreate` = `create:Product` en esa sucursal. `canEdit` = `update:Product`.

### 3.2 Filas de `GET /products` (lista)

Cada fila suma `linkedBranchCount` (número de **otras** sucursales del grupo; `0` si no está vinculado). Sirve para el badge «En 3 sucursales» (el FE suma 1 por la actual).

### 3.3 `GET /products/:id/linked`

```json
{
  "groupId": "…" ,
  "branches": [
    { "tenantId": "…", "name": "Norte", "access": "EDIT", "productId": "…", "productName": "Croquetas 2kg", "archived": false },
    { "tenantId": "…", "name": "Sur",   "access": "NONE", "productId": null, "productName": null, "archived": null }
  ]
}
```

Con `access` `READ` o `EDIT`, cada sucursal trae además:

```json
"stock": {
  "stockOnHand": 12, "availableToSell": 10,
  "stockOnHandDisplay": "12", "availableToSellDisplay": "10", "displayUnit": null,
  "variants": [ { "variantLinkKey": "…", "variantId": "…", "name": "Rojo / M", "sku": "CR-2-R", "barcode": null, "stockOnHand": 4, "availableToSell": 4, "stockOnHandDisplay": "4", "availableToSellDisplay": "4" } ]
},
"differingFields": ["priceCents", "priceList:…", "variant:k1:priceCents"],
"differingValues": {
  "priceCents": 72000,
  "priceList:…": { "priceCents": 70000, "tiers": [] },
  "variant:k1:priceCents": 1200
}
```

- `access`: `EDIT` (miembro + `update:Product`), `READ` (miembro + `read:Product`), `NONE` (no es miembro o no puede leer). Con `NONE` solo se ve el nombre de la sucursal (sin `stock` ni `differingFields`), el mismo criterio que el dueño eligió para clientes.
- `stock`: mismos significados que el doc 70 (`stockOnHand` = físico, `availableToSell` = disponible) y textos `*Display` / `displayUnit` del doc 73. En productos con variantes los totales suman las variantes y `variants[]` las detalla (solo las vinculadas traen `variantLinkKey`; las demás, `null`). Cada variante trae también `name`, `sku` y `barcode` de esa sucursal (`null` si no tiene), para «Emparejar variantes». Sirve para el popover «Norte · 12 en stock · Abrir en Norte».
- `differingFields`: claves de §5.1 cuyo valor en esa sucursal difiere del de la sucursal actual (marca «Varía por sucursal»). Cubre campos del producto, `priceList:*` y `variant:*` de variantes vinculadas. No incluye `images` (su comparación está en preview, §5.2) ni stock. Las claves de costo solo se comparan si el usuario tiene `read:ProductCost` en las dos sucursales; si no, se omiten.
- `differingValues`: el valor **actual en esa sucursal** de exactamente cada clave de `differingFields` (ni más ni menos), con la misma forma que `fields[clave].value` del preview (§5.2): escalares tal cual (`"location": "Pasillo 3"`), `purchaseCost` como `{ mode, netCents, grossCents }` y `variant:<k>:purchaseCost` en centavos, `priceList:*` y `variant:<k>:price:*` como `{ priceCents, tiers: [{ minQuantity, priceCents }] }` (o `null` si esa sucursal no tiene precio en esa lista). Sirve para «Norte tiene precio propio ($720)» sin llamar al preview. Las claves de costo solo aparecen cuando aparecen en `differingFields` (`read:ProductCost` en las dos sucursales). Con `access: NONE` no viene.
- Para ubicar `variant:<variantLinkKey>:<campo>` en una fila: cada variante de `GET /products/:id` trae `variantLinkKey` (su clave en la sucursal actual; `null` si no está vinculada o si su grupo quedó con una sola sucursal).
- Sin grupo devuelve `groupId: null, branches: []`.
- El salto «abrir en Norte» es `POST /auth/switch-tenant` + `GET /products/:productId`, como hoy.

## 4. Crear en varias sucursales

### 4.1 `POST /products` con `alsoCreateIn` (opcional)

El cuerpo es el de siempre, más:

```json
"alsoCreateIn": [
  { "tenantId": "norte", "mode": "SAME", "initialStock": 5 },
  { "tenantId": "sur", "mode": "CUSTOM",
    "overrides": { "priceCents": 12000, "location": "Pasillo 3" },
    "initialStock": null,
    "variants": [ { "ref": { "index": 0 }, "initialStock": 2, "overrides": { "priceCents": 9900 } } ],
    "lots": [] }
]
```

- `mode: SAME` copia todo lo del origen salvo el stock: «crear exactamente el mismo producto en la otra sucursal» (S2). `CUSTOM` aplica `overrides` encima de la copia.
- Qué se copia con `SAME`:
  - todos los campos del producto (nombre, ubicación, descripción, tipo, SKU, código de barras, unidad, clave SAT, categoría, marca, banderas de POS y catálogo en línea, impuestos, costo, `useStock`, lotes sí / no, mínimo, `onlineStockPresentation*`);
  - las listas de precios con sus escalonados y las listas del catálogo (`supportedCatalogPriceListIds`);
  - ejes, variantes con sus opciones, SKU, código de barras, mínimo, costo, precios por lista con escalonados, y sus campos de catálogo (`catalogPublishMode`, `onlineStockPresentation*`);
  - el detalle de servicio;
  - el empaque del producto y el de cada variante (doc de envíos);
  - la venta a granel (§4.1.1);
  - las imágenes del producto y de cada variante (§4.1.2).
- El costo (del producto y de cada variante) se copia solo si el usuario tiene `read:ProductCost` en la sucursal **actual**. Si no, la copia se crea sin costo (como un alta sin costo) y esa sucursal trae `warnings: ["COST_NOT_COPIED"]`, solo si el origen tenía un costo distinto de 0. Copiar un costo que el usuario no ve a una sucursal donde sí lo ve lo revelaría. Con `CUSTOM`, un costo enviado en `overrides` (`purchaseCost`, o `purchaseNetCostCents` de una variante) se respeta siempre: lo escribió el usuario.
- Qué **no** se copia: el stock (§1); el estado editorial de publicación del catálogo, que arranca como en un alta normal de esa sucursal (§12, punto 1); el archivado (la copia nace activa); el historial (ventas, cotizaciones, apartados, kardex), y las presentaciones archivadas.
- `overrides` acepta cualquier campo de `CreateProductDto` excepto `quantity`, `lots`, `axes`, `variants` y `hasVariants`, porque la estructura de variantes es la del origen. Si trae `images`, esa sucursal usa esas imágenes en lugar de copiar las del origen.
- Un `overrides` mal formado (campo desconocido, tipo inválido) responde `400 INVALID_ARGUMENT` para toda la petición, antes de crear nada (también el origen en `POST /products`). `quantity` o `lots` dentro de `overrides` responden `400 LINKED_STOCK_NOT_PROPAGATED` (§10).
- Stock:
  - `initialStock` vacío o `null` = 0.
  - Productos con variantes: stock y `overrides` por variante en `variants[]`. `ref.index` es la posición en `variants` del cuerpo; al copiar un producto existente se usa `ref.sourceVariantId`.
  - Productos con lotes: el stock inicial va en `lots` de esa sucursal (misma forma que en el alta).
  - Si no corresponde al producto, esa sucursal sale `SKIPPED` / `VALIDATION` (§4.3): `initialStock` en un producto con variantes o con lotes, `variants[]` en un producto sin variantes, un `ref` que no es variante del origen o se repite.
- Las marcas, categorías y listas de precios globales son compartidas, así que se copian los mismos ids.
- Listas del catálogo: si alguna de `supportedCatalogPriceListIds` no está habilitada en el catálogo de esa sucursal, la copia sale `SKIPPED` / `VALIDATION` (`INVALID_ARGUMENT`, «Catalog price list selection is invalid»), igual que el alta allí. No se quitan solas: habilitarlas es un ajuste de esa sucursal (`update:TenantCatalogSettings`), y quitarlas cambiaría el significado (una lista vacía = todas las listas públicas). La UI puede ofrecer `CUSTOM` con otro `supportedCatalogPriceListIds`.
- La respuesta `201` es el producto origen de siempre, más:

```json
"linkedCopies": {
  "groupId": "…",
  "results": [
    { "tenantId": "norte", "status": "CREATED", "productId": "…" },
    { "tenantId": "sur", "status": "SKIPPED", "reason": "SKU_TAKEN", "conflictProductId": "…" }
  ]
}
```

- `CREATED` puede traer `warnings` (no bloquean; la copia se creó):
  - `IMAGES_NOT_COPIED`: falló la copia de las imágenes (§4.1.2);
  - `COST_NOT_COPIED`: el origen tiene costo y el usuario no tiene `read:ProductCost` en la sucursal actual, así que la copia se creó sin él (§4.1). La UI puede avisar «Se creó en Norte sin costo» para que alguien con ese permiso lo capture allí.
- El origen se crea aunque falle alguna sucursal destino. Para reintentar las fallidas se usa 4.2.
- Si no hay `alsoCreateIn` o ninguna copia se crea, no se forma grupo (`groupId: null`).
- `alsoCreateIn: null` responde `400` (validación del cuerpo, como cualquier campo inválido) y no crea nada; para no copiar, se omite el campo.

#### 4.1.1 Productos a granel

Un producto a granel (doc 73) se copia **a granel**: la copia se crea, se convierte con la misma operación que `POST /products/:id/bulk` y recibe las mismas presentaciones **activas** que `POST /products/:id/presentations` (nombre, cantidad base, precio fijo, SKU, código de barras, orden, variante).

- Las cantidades de la copia (mínimos, escalonados, cantidad personalizada del catálogo) quedan **iguales** a las del origen, en unidad base. Nada se multiplica dos veces.
- El stock inicial va **en unidad base**, como todo entero de un producto a granel (doc 73 §1): `initialStock`, `variants[].initialStock` y `lots[].quantity` en gramos / mililitros (12.4 kg = `12400`). Un decimal sale `SKIPPED` / `VALIDATION`. En el kardex de la copia queda un `INITIAL` en gramos.
- Si la presentación choca en esa sucursal (SKU o código de barras), la sucursal sale `SKIPPED` / `SKU_TAKEN` o `BARCODE_TAKEN` con el producto que lo tiene, y no se crea nada allí.
- Con `CUSTOM`, una `unit` que no puede ser granel (p. ej. `PIEZA`) sale `SKIPPED` / `VALIDATION` (`BULK_UNIT_NOT_ALLOWED`).
- En el alta (`POST /products` con `alsoCreateIn`) el origen todavía no es granel, así que esto aplica a «Copiar a» (§4.2).

#### 4.1.2 Imágenes

Cada imagen se copia en el almacenamiento como un **archivo nuevo** de la sucursal destino, con el mismo orden y la misma principal, también las de cada variante. La copia nunca apunta al archivo del origen: borrar una imagen en una sucursal no afecta a la otra. Una imagen que solo es una URL externa (sin archivo) se copia con la misma URL.

Si falla la copia de las imágenes, el producto se crea igual **sin imágenes**, con `warnings: ["IMAGES_NOT_COPIED"]`. La UI puede avisar «Se creó en Norte sin imágenes» y subirlas allí.

### 4.2 `POST /product-links/copies` («Copiar a», también masivo)

```json
{ "items": [ { "sourceProductId": "…", "targets": [ /* misma forma que alsoCreateIn */ ] } ] }
```

- El origen es un producto de la sucursal actual. Pide `read:Product` en la sucursal actual; cada destino se autoriza aparte (§9).
- La respuesta es `200` con `{ "items": [ { "sourceProductId", "groupId", "results": [...] } ] }`, aunque ninguna sucursal se cree. `groupId` es el grupo del origen después de las copias: el que ya tenía aunque todas salgan `SKIPPED`, o `null` si no tiene o si en el grupo solo queda el origen (un grupo de un solo producto no es un vínculo, igual que en §3.2 y §3.3).
- Un `sourceProductId` que no es de la sucursal actual sale en su item con `"error": "NOT_FOUND"`, `groupId: null` y `results: []`; los demás items se copian igual.
- Las variantes se indican con `ref.sourceVariantId`. `ref.index` solo vale en `alsoCreateIn`; aquí esa sucursal sale `SKIPPED` / `VALIDATION`.
- Antes de copiar nada se validan todos los destinos de todos los items: un error de §10 o un `overrides` mal formado responde `400` y no crea nada.
- Es idempotente por sucursal: si el grupo ya tiene un producto en esa sucursal, la respuesta es `SKIPPED` / `ALREADY_LINKED` con ese `productId` (o `null` sin `read:Product` allí, §4.3). Reintentar nunca duplica.

### 4.3 Razones de `SKIPPED` en una copia

| Razón | Cuándo |
|---|---|
| `NOT_A_MEMBER` | el usuario no pertenece a esa sucursal |
| `NO_PERMISSION` | le falta `create:Product` en esa sucursal (§9) |
| `TENANT_INACTIVE` | sucursal inactiva |
| `ALREADY_LINKED` | el grupo ya tiene producto en esa sucursal (`productId`) |
| `SKU_TAKEN` / `BARCODE_TAKEN` | ya existe allí (en un producto, variante o presentación); trae `conflictProductId`, y la UI puede ofrecer «vincular con ese» (sección 6) o personalizar el SKU |

`productId` (`ALREADY_LINKED`) y `conflictProductId` (`SKU_TAKEN` / `BARCODE_TAKEN`) son ids de la sucursal destino: llegan solo si el usuario tiene `read:Product` en **esa** sucursal; si no, vienen en `null` (crear allí no da permiso de ver sus productos, §9). Sin el id, la UI no ofrece «abrir» ni «vincular con ese»; puede mostrar «Ya existe en Norte» y ofrecer personalizar el SKU.
| `VALIDATION` | `code` y `message` del error que daría `POST /products` (o la conversión / presentación a granel) en esa sucursal; también los de §4.1 y §4.1.1 que no corresponden al producto |

Códigos de `VALIDATION` propios de la copia (todos con `code: "INVALID_ARGUMENT"` salvo el indicado):

| `message` empieza con | Cuándo |
|---|---|
| `initialStock: a product with variants…` | `initialStock` en un producto con variantes (va en `variants[].initialStock`) |
| `initialStock: a product with lots…` | `initialStock` en un producto con lotes (va en `lots`) |
| `variants: the product has no variants` | `variants[]` en un producto sin variantes |
| `variants[i].ref.sourceVariantId: … is not a variant of the product` | variante que no es del origen |
| `variants[i].ref.index: …` | posición fuera de rango, o `ref.index` en `POST /product-links/copies` |
| `variants[i].ref: the variant is listed twice` | la misma variante dos veces |
| `…: a product sold in bulk takes its quantities in base units…` | stock decimal en un producto a granel (§4.1.1) |
| `Catalog price list selection is invalid` | lista del catálogo no habilitada en esa sucursal (§4.1) |
| — (`code: "BULK_UNIT_NOT_ALLOWED"`) | `CUSTOM` con una unidad que no puede ser granel |

`FAILED` (`reason: "UNEXPECTED"`) indica un error no previsto. Se puede reintentar.

No es una razón de `SKIPPED`: sin `read:ProductCost` en la sucursal actual la copia **sí** se crea, sin costo, con `warnings: ["COST_NOT_COPIED"]` (§4.1).

Si algo falla después de crear la copia (vínculo, conversión a granel o presentaciones), la copia se borra en esa sucursal, así que reintentar empieza limpio.

## 5. Aplicar una edición a los vinculados

Flujo recomendado:
1. El usuario edita.
2. Al guardar, si `linkedBranchCount > 0` y la preferencia es `ASK`, se llama a **preview antes de guardar**.
3. Se muestra «¿Aplicar también en…?».
4. Se guarda el origen con los endpoints de siempre.
5. Se llama a **apply**.

Con la preferencia `ALL` se saltan los pasos 2 y 3. Con `NEVER` no se llama a nada.

### 5.1 Claves de cambio (`changes`)

Una lista de claves. Las claves son:

- **Campo del producto:** los campos comparables de `UpdateProductDto` (los mismos de `differingFields`, §3.3): `name`, `description`, `location`, `type`, `sku`, `barcode`, `unit`, `satKey`, `categoryId`, `brandId`, `sellInPos`, `includeInOnlineCatalog`, `hidePriceInOnlineCatalog`, `supportedCatalogPriceListIds`, `onlineStockPresentation`, `onlineStockPresentationCustomQty`, `requiresPrescription`, `chargeProductTaxes`, `ivaRate`, `iepsRate`, `purchaseCost`, `useStock`, `useLotsAndExpirations`, `minQuantity`, `priceCents`, `serviceDetail`.
- **Stock, nunca:** `quantity`, `lots`, `initialStock`, `stockOnHand`, `availableToSell` (también como `variant:<k>:…`) y `hasVariants` (activar variantes deja en 0 el stock propio del producto en esa sucursal) responden `400 LINKED_STOCK_NOT_PROPAGATED`.
- **Lista de precios:** `priceList:<globalPriceListId>` (precio y escalonados de esa lista).
- **Variante:** `variant:<variantLinkKey>:<campo>` (`name`, `sku`, `barcode`, `priceCents`, `purchaseCost`, `minQuantity`, `price:<globalPriceListId>`).
- **Imágenes:** `images` reemplaza **todo** el conjunto de imágenes de destino (las del producto y las de cada variante) por copias de las del origen, con el mismo orden y la misma principal (§5.3.1).
- **Operaciones:**
  - `addVariant:<variantId origen>`: crea esa variante en destino con **stock 0** y la vincula (§5.3.2).
  - `removeVariant:<variantLinkKey>`: borra en destino la variante vinculada con esa clave (§5.3.3).
  - `archiveProduct`: archiva el producto en destino.
  - `restoreProduct`: lo reactiva en destino.

Reglas de las claves:
- Una clave desconocida, o una que el origen no puede aportar (`priceList:<id>` que el producto origen no tiene, `variant:<k>:…` sin variante vinculada con esa clave en el origen), responde `400 LINKED_CHANGE_KEY_INVALID`.
- Las claves repetidas cuentan una vez.
- `variant:<k>:priceCents` es el precio de la variante en la lista predeterminada; `variant:<k>:price:<id>` es precio + escalonados en esa lista. Si en el origen la variante no tiene precio en esa lista, en destino se quita el suyo.
- `variant:<k>:name` en un producto con ejes no cambia nada: allí el nombre se compone de las opciones, igual que al editarla en esa sucursal.
- `addVariant:<id>` con un id que no es variante del producto origen responde `400 LINKED_CHANGE_KEY_INVALID`.
- `removeVariant:<k>` acepta cualquier clave: normalmente el origen ya borró su variante, así que no se valida contra el origen.
- `archiveProduct` y `restoreProduct` juntas responden `400 LINKED_CHANGE_KEY_INVALID`.
- `addVariant` ya copia todo lo de la variante. No conviene mandar en el mismo apply claves `variant:<k>:…` de esa variante: en destino todavía no está vinculada y la sucursal sale `VARIANT_NOT_LINKED`.

### 5.2 `POST /products/:id/linked/preview`

Cuerpo: `{ "changes": ["priceCents", "name", "variant:k1:priceCents"] }`.

```json
{
  "source": { "values": { "priceCents": 10000, "name": "Croquetas 2kg" } },
  "branches": [
    {
      "tenantId": "norte", "name": "Norte", "productId": "…", "access": "EDIT",
      "token": "…",
      "fields": {
        "priceCents": { "value": 12000, "sameAsSource": false },
        "name": { "value": "Croquetas 2kg", "sameAsSource": true },
        "variant:k1:priceCents": { "missing": true }
      }
    },
    { "tenantId": "sur", "name": "Sur", "productId": "…", "access": "READ", "skipReason": "NO_PERMISSION", "token": "…", "fields": { "…": "…" } },
    { "tenantId": "oeste", "name": "Oeste", "access": "NONE", "skipReason": "NOT_A_MEMBER" }
  ]
}
```

- Pide `read:Product` en la sucursal actual. Responde `200` con `groupId` (el grupo real) y `source.redacted` (claves de costo ocultas, ver abajo).
- Producto sin grupo real (sin vincular, o solo en su grupo): `200` con `groupId: null` y `branches: []` (no 404, igual que `/linked`), para poder llamarlo en cada guardado. Las claves se validan igual (400).
- Producto de otra sucursal: el mismo 404 que `GET /products/:id`.
- `access` como en §3.3: dice qué se puede **ver**. `EDIT` y `READ`: valores y `token`. `NONE`: solo nombre; no se lee nada de esa sucursal.
- `skipReason` dice si apply **saltaría** esa sucursal y sale de la **misma** revisión de permisos por clave que usa apply (tabla de §9): `NO_PERMISSION` cuando falta algún permiso de alguna de las claves pedidas. Por eso `access` y `skipReason` son independientes:
  - `READ` sin `skipReason`: p. ej. solo `removeVariant:<k>` con `delete:Product` y sin `update:Product` (apply la aplica);
  - `READ` con `skipReason: "NO_PERMISSION"`: p. ej. un campo sin `update:Product`;
  - `EDIT` con `skipReason: "NO_PERMISSION"`: p. ej. `removeVariant` sin `delete:Product`;
  - `NONE` con `skipReason`: `NOT_A_MEMBER`, `TENANT_INACTIVE` o `NO_PERMISSION` (sin `read:Product` y además le falta un permiso de las claves);
  - `NONE` sin `skipReason`: no puede ver productos allí (`read:Product`), pero sí tiene los permisos de las claves, así que apply escribiría. No trae valores ni `token`.

- `sameAsSource` compara con el valor **actual guardado** del origen, es decir, el de antes de la edición si se llama antes de guardar. Con `false` el FE avisa «Norte tiene precio propio ($120)».
- `missing: true` significa que la variante no está vinculada en esa sucursal; apply la reporta como `VARIANT_NOT_LINKED`.
- Valores de las claves de §5.1 que no son campos:
  - `images`: lista ordenada de huellas, una por imagen: `{ "variant": false, "variantLinkKey": null, "isMain": true, "file": { "mimeType": "image/jpeg", "sizeBytes": 48211 }, "url": null }`. Una copia es un archivo **nuevo** (otra ruta y otra URL), así que se compara el alcance (producto o variante por `variantLinkKey`), la principal, y el tipo y tamaño del archivo; no se guarda ni nombre original ni checksum. Una imagen sin archivo (solo URL externa) trae `file: null` y su `url`. Mismo orden y mismas huellas = `sameAsSource: true`.
  - `addVariant:<id>`: en `source.values`, la variante del origen `{ variantId, name, sku, barcode }`; en cada sucursal, su variante vinculada a esa (`{ variantId, name, sku, barcode }`, con el id de esa sucursal) o `null`. `sameAsSource: true` = ya está vinculada allí (apply responde `UNCHANGED`).
  - `removeVariant:<k>`: en `source.values` siempre `null` (lo que se copia es «ya no está»). En cada sucursal, su variante vinculada con esa clave (`{ variantId, name, sku, barcode }`); `{ "missing": true }` si allí no hay variante con esa clave pero sigue viva en otra sucursal del grupo (apply: `VARIANT_NOT_LINKED`), o `null` si ya no existe en ninguna (apply: `UNCHANGED`). Ver §5.3.3 sobre lo que esto revela.
  - `archiveProduct` / `restoreProduct`: en `source.values`, el estado que se pide (`true` / `false`); en cada sucursal, si su producto está archivado.
- Los campos de costo solo traen valor si el usuario tiene `read:ProductCost` en esa sucursal. Si no, traen `{ "redacted": true }`.
- En `source`, sin `read:ProductCost` en la sucursal actual las claves de costo no van en `values` sino en `source.redacted`, y en las sucursales su `sameAsSource` es `null` (no se compara con un costo que el usuario no ve).
- Las sucursales con `access: NONE` aparecen solo con nombre y `skipReason`.
- Es solo lectura y sin efectos: se puede llamar en cada guardado de un producto vinculado (también con la preferencia `ALL`, p. ej. para excluir las claves con `sameAsSource: false`). El `token` se puede ignorar.
- `token` es **opaco** (hoy `v1.` + un hash). Resume los valores actuales de esa sucursal de **exactamente** las claves pedidas (sin importar el orden), tal como el usuario los ve: un costo oculto no entra en el token. Para que apply lo acepte, `changes` de apply debe ser el mismo conjunto de claves del preview.

### 5.3 `POST /products/:id/linked/apply`

```json
{
  "changes": ["priceCents", "name"],
  "targets": [
    { "tenantId": "norte", "token": "…", "excludeChanges": ["priceCents"] },
    { "tenantId": "centro2" }
  ]
}
```

- Pide `read:Product` en la sucursal actual; cada destino se autoriza aparte (§9). Responde `200` aunque ninguna sucursal se aplique.
- Antes de tocar ningún destino: errores de §10 (`400`), el 404 de `GET /products/:id` si el producto no es de la sucursal actual, `404 PRODUCT_NOT_LINKED` si no tiene grupo real, `400 LINKED_CHANGE_KEY_INVALID` si una clave de `excludeChanges` no está en `changes`, y `403 LINKED_COST_NOT_READABLE` si `changes` trae una clave de costo y el usuario no tiene `read:ProductCost` en la sucursal actual (copiar un costo que no ve a una sucursal donde sí lo ve lo revelaría).
- Copia a cada destino el valor **actual** del origen (ya guardado) de cada clave, salvo las de `excludeChanges` de esa sucursal. Solo se reescriben las claves que difieren; `applied` lista todas las no excluidas (las iguales ya tenían el valor del origen).
- Se escribe con las mismas operaciones que la edición en esa sucursal (`PATCH /products/:id`, `PATCH …/price-lists/:id`, `PATCH …/variants/:id`, `PUT` / `DELETE …/variants/:id/prices/:id`), como el usuario y dentro de la sucursal destino, así que aplican todas sus validaciones.
- Orden por destino: miembro / sucursal activa → la sucursal tiene producto en el grupo (si no, `NOT_LINKED`) → permisos → copia de los archivos (solo con `images`, §5.3.1) → `CONFLICT` → `VARIANT_NOT_LINKED` (una clave de variante no excluida cuya variante no está vinculada allí salta toda la sucursal) → `UNCHANGED` → escritura.
- `token` es opcional y sale del preview. Si viene y alguna de las claves cambió en destino después del preview, esa sucursal se reporta como `CONFLICT` y no se escribe nada en ella. Un costo que el usuario no ve allí nunca produce `CONFLICT` ni `UNCHANGED`: se escribe siempre.
- `fields` de un `CONFLICT` (los valores actuales: `{ value }`, `{ missing: true }` o `{ redacted: true }`) viene **solo** si el usuario tiene `read:Product` en esa sucursal. Sin ese permiso, la sucursal sale `SKIPPED` / `CONFLICT` sin `fields` (aplicar allí no da permiso de ver sus productos, igual que §4.3). Los costos siguen ocultos (`{ redacted: true }`) sin `read:ProductCost` allí.
- Respuesta:

```json
{
  "results": [
    { "tenantId": "norte", "status": "APPLIED", "applied": ["name"], "excluded": ["priceCents"] },
    { "tenantId": "centro2", "status": "SKIPPED", "reason": "CONFLICT", "fields": { "name": { "value": "Croqueta 2 kg" } } }
  ]
}
```

- `status` puede ser:
  - `APPLIED`, que puede traer `warnings: ["COST_NOT_COPIED"]` (§5.3.2);
  - `UNCHANGED`: ya tenía los mismos valores;
  - `SKIPPED`, con `reason`: `NOT_A_MEMBER`, `NO_PERMISSION`, `TENANT_INACTIVE`, `NOT_LINKED`, `CONFLICT`, `VARIANT_NOT_LINKED`, `SKU_TAKEN`, `BARCODE_TAKEN` o `VALIDATION` (+ `code`);
  - `FAILED`.
- Reintento de un `FAILED`: volver a llamar a apply solo con esa sucursal en `targets`; el `token` no hace falta.
- Cada sucursal es **todo o nada** para sus claves: si una clave falla validación, no se escribe ninguna en esa sucursal. Se garantiza con **una sola transacción por sucursal**: se toman los mismos bloqueos que `PATCH /products/:id` (producto `FOR UPDATE`), se relee el destino, se revisa el `token` y todas las escrituras más la fila de auditoría `APPLIED` se confirman o se deshacen juntas.
- Antes de esos bloqueos, en la misma transacción, se toman los del vínculo (los mismos que vincular y desvincular, ese orden: el del producto y luego el del grupo) y se vuelve a comprobar que ese producto **sigue siendo** el de esa sucursal en el grupo. Si mientras tanto se desvinculó (y quizá se vinculó otro producto de esa sucursal), la sucursal sale `SKIPPED` / `NOT_LINKED` y no se escribe nada: ni campos, ni variantes, ni vínculos de variantes. Mientras dura el apply de esa sucursal, desvincular o vincular ese producto espera.
- Los permisos son los de la ruta equivalente en esa sucursal (tabla por clave en §9): `update:Product` para todas las claves salvo `removeVariant`, que pide `delete:Product` como `DELETE /products/:id/variants/:variantId`. `PATCH /products/:id` escribe el código de barras y el costo con `update:Product`; el costo solo se **oculta** en respuestas sin `read:ProductCost`. Si falta un permiso para alguna de las claves pedidas, la sucursal entera sale `NO_PERMISSION`.
- `VALIDATION` trae `code` y `message` del error que daría esa edición allí. `FAILED` (`reason: "UNEXPECTED"`) es un error no previsto (queda en el log).
- Cada sucursal destino deja un `ProductLinkEvent` (`op: "APPLY"`, claves no excluidas, `status`, `reason`).
- El stock nunca se escribe: ninguna clave es de stock, `addVariant` crea la variante con stock 0, y `removeVariant` no borra una variante que tiene stock allí (§5.3.3).

#### 5.3.1 `images`

El almacenamiento de archivos no puede entrar en la transacción de la base de datos, así que se hace en tres pasos:

1. **Antes** de la transacción de esa sucursal, como el usuario y en esa sucursal, cada imagen del origen con archivo se copia en el almacenamiento como un **archivo nuevo** de destino, con su propia fila de archivo (la misma copia de la fase 1, §4.1.2). Una imagen que solo es una URL externa conserva la URL. Todavía no se toca nada de las imágenes de destino.
2. **Dentro** de la transacción, las filas de imagen de destino se reemplazan por las copias: mismo orden y misma principal. La imagen de una variante va a la variante de destino vinculada con la misma `variantLinkKey` (también una creada por `addVariant` en el mismo apply).
3. **Después**: si la transacción se confirmó, se borran los archivos de las imágenes reemplazadas (igual que `DELETE /products/:id/images/:imageId`). Si no se confirmó (error, `CONFLICT`, `UNCHANGED`…), se borran las copias del paso 1. Ese borrado es «mejor esfuerzo»: si falla, queda en el log y no cambia el resultado.

Si falla la copia en el almacenamiento, esa sucursal sale `SKIPPED` / `VALIDATION` con `code: "IMAGES_NOT_COPIED"` y **nada** cambia allí (ni imágenes ni las demás claves del apply: todo o nada por sucursal). No se usa un aviso como en la copia de la fase 1, porque aquí las imágenes son justo lo que se pidió. Se puede reintentar.

Una imagen de una variante del origen que no está vinculada, o cuya variante no está vinculada en destino, deja esa sucursal en `SKIPPED` / `VALIDATION` (`INVALID_ARGUMENT`).

#### 5.3.2 `addVariant:<variantId origen>`

- Crea la variante con la misma operación que `POST /products/:id/variants` en esa sucursal: mismos valores de los ejes (por nombre de eje) o el mismo nombre si no hay ejes, SKU, código de barras, mínimo y costo. Nunca `quantity`: **stock 0**.
- El costo se copia solo si el usuario tiene `read:ProductCost` en la sucursal **actual** (como §4.1). Si no, la variante se crea sin costo y la sucursal sale `APPLIED` con `warnings: ["COST_NOT_COPIED"]`, solo si la variante del origen tenía un costo distinto de 0.
- Luego, con las rutas de edición de allí: sus precios y escalonados por lista (`PUT …/prices/:id`; las listas que el producto no tiene allí se saltan); sus campos de catálogo (`PATCH …/variants/:id`), y su empaque (como `PUT …/variants/:id/packaging`, que también pide `update:Product`). Las imágenes de la variante no: van con `images`.
- Por último crea el par de vínculo de variante con la `variantLinkKey` que la variante ya tiene en el grupo, o con una nueva (y entonces también la fila del origen). El `tenantId` de cada fila sale de la fila de su variante. Solo se crea si el producto de destino sigue en el grupo (§5.3: si no, `NOT_LINKED` y nada escrito).
- Si ya está vinculada allí: `UNCHANGED`.
- Valen las mismas validaciones del alta allí: ejes incompatibles, combinación repetida, etc. salen `SKIPPED` / `VALIDATION` con el `code` de esa ruta. Un SKU o código de barras tomado sale `SKU_TAKEN` / `BARCODE_TAKEN`.
- Si el producto de destino **no tiene variantes**, sale `SKIPPED` / `VALIDATION` con `code: "LINKED_STOCK_NOT_PROPAGATED"`: agregar la primera variante pondría en 0 el stock propio del producto allí, igual que `hasVariants` (§5.1).

#### 5.3.3 `removeVariant:<variantLinkKey>`

- Borra la variante vinculada con esa clave usando `DELETE /products/:id/variants/:variantId` en esa sucursal, con todos sus bloqueos (p. ej. apartados de esa variante). Un bloqueo sale `SKIPPED` / `VALIDATION` con el `code` de esa ruta (§12, punto 3). Su fila de vínculo se borra con ella.
- Si la variante tiene stock allí (`quantity` distinto de 0, también negativo), la sucursal sale `SKIPPED` / `VALIDATION` con `code: "LINKED_VARIANT_HAS_STOCK"` y no se escribe nada: borrarla dejaría una salida de stock allí, y el stock nunca se mueve por un vínculo. Primero hay que dejarla en 0 allí (ajuste o traspaso, doc 71) y luego reintentar. Las variantes no tienen lotes (los lotes son de productos sin variantes).
- Sin variante con esa clave allí pero viva en otra sucursal del grupo: `VARIANT_NOT_LINKED`. Si ya no existe en ninguna (p. ej. al reintentar): `UNCHANGED`.
- Esa diferencia (`VARIANT_NOT_LINKED` / `missing: true` contra `UNCHANGED` / `null`) depende de si la clave existe en **cualquier** sucursal del grupo, también en las que el usuario no puede ver. Revela solo que esa variante vinculada sigue existiendo en alguna sucursal (no cuál, ni ningún dato suyo). Es aceptado.

#### 5.3.4 `archiveProduct` / `restoreProduct`

Usan `POST /products/:id/archive` y `POST /products/:id/restore` en esa sucursal. Si ya está en ese estado: `UNCHANGED`.

## 6. Vincular existentes y desvincular

Fase 3. Principios del diseño (FE, artboard 06): explicar por qué coincide, nunca vincular solo, mostrar el resultado antes de confirmar. Ninguna sugerencia se aplica sola: siempre la confirma una persona con `POST /product-links`.

### 6.1 `GET /product-links/suggestions`

Parámetros: `?tenantIds=norte,sur&includePossible=false&includeDismissed=false&onlyUnlinked=true&q=&cursor=&limit=50` (`limit` máximo 50; `tenantIds` opcional = todas las sucursales donde podés leer productos).

Una fila por **grupo propuesto**: un producto de la sucursal actual y sus candidatos en las otras sucursales.

```json
{
  "items": [
    {
      "product": { "productId": "…", "productName": "Croquetas 2kg", "sku": "CR-2", "barcode": "7501234567890", "groupId": null, "linkedBranchCount": 0 },
      "candidates": [
        { "tenantId": "norte", "name": "Norte", "productId": "…", "productName": "Croquetas 2 kg", "sku": "cr-2", "barcode": "7501234567890",
          "groupId": null, "reasons": ["BARCODE", "SKU"], "confidence": "EXACT", "dismissed": null }
      ],
      "ambiguousBranches": []
    }
  ],
  "nextCursor": "…"
}
```

- `reasons`: por qué coincide. `SKU` (sin distinguir mayúsculas ni espacios), `BARCODE` (igual), `BARCODE_TWIN` (UPC-A ↔ EAN-13 con cero inicial, como en traspasos), `NAME` (nombre parecido).
- `confidence`: `EXACT` si hay al menos una coincidencia de código (`SKU`, `BARCODE`, `BARCODE_TWIN`); `POSSIBLE` si solo coincide el nombre.
- `NAME` solo aparece con `includePossible=true`, nunca cuenta como `EXACT` y nunca debe entrar en un «vincular todos los exactos».
- `ambiguousBranches`: ids de las sucursales (`tenantId`) con más de un candidato para el mismo producto. La persona elige uno; el FE no debe elegir solo.
- Como máximo 10 candidatos por producto y sucursal, primero los de código.
- Filtros:
  - `onlyUnlinked=true` (por defecto): el producto y los candidatos sin grupo real. Con `false` también aparecen productos vinculados (`groupId`), excepto los candidatos que ya están en el mismo grupo que el producto.
  - Un par descartado (§6.5) no aparece. Con `includeDismissed=true` aparece con `dismissed: { "id", "by", "at" }`.
  - `q`: filtra por nombre, SKU o código del producto de la sucursal actual.
  - Productos archivados no se sugieren.
- Permisos: `read:Product` en la sucursal actual. Solo se busca en sucursales donde sos miembro con `read:Product`; las demás no aparecen.
- Orden: nombre del producto y luego id. `nextCursor` es opaco; `null` al final. `limit` fuera de 1–50 o un cursor inválido → 400 `INVALID_ARGUMENT`. Las sucursales de `tenantIds` que no podés leer se ignoran.
- `NAME` compara el nombre normalizado (minúsculas, sin acentos, espacios simples): nombres iguales tras normalizar. No hay similitud aproximada por ahora.

### 6.2 `POST /product-links`

```json
{
  "dryRun": false,
  "groups": [
    { "members": [ { "tenantId": "centro", "productId": "…" }, { "tenantId": "norte", "productId": "…" } ] }
  ]
}
```

- Hasta 200 grupos por llamada (400 `INVALID_ARGUMENT` si hay más). Cada grupo se procesa en su propia transacción; entre grupos no hay atomicidad.
- `dryRun: true` no escribe nada y devuelve exactamente lo que pasaría (para la pantalla de confirmación «Vincular N»).
- Resultado por grupo, en el mismo orden:

```json
{
  "results": [
    {
      "status": "LINKED",
      "groupId": "…",
      "merged": false,
      "variantMatches": {
        "matched": [
          { "variantLinkKey": "…", "matchedBy": "BARCODE",
            "variants": [ { "tenantId": "centro", "variantId": "…", "name": "Rojo / M" }, { "tenantId": "norte", "variantId": "…", "name": "Rojo / M" } ] }
        ],
        "unmatched": [ { "tenantId": "norte", "variantId": "…", "name": "Azul / L" } ]
      }
    },
    { "status": "SKIPPED", "reason": "GROUP_CONFLICT" }
  ]
}
```

- Respuesta `200`. `status`: `LINKED`, `WOULD_LINK` (con `dryRun`), `FAILED` (`reason: "UNEXPECTED"`, solo ese grupo; se puede reintentar) o `SKIPPED` con `reason`:
  - `NOT_A_MEMBER` / `TENANT_INACTIVE` / `NO_PERMISSION`: en alguna sucursal involucrada no sos miembro, está inactiva o te falta `update:Product`. Sucursales involucradas = las del pedido más las de los grupos que se fusionan en otro (sus filas se mueven). Las demás sucursales del grupo que sobrevive no se escriben y no exigen permiso;
  - `NOT_FOUND`: algún producto no existe en su sucursal o está archivado;
  - `BRANCH_TWICE`: dos productos de la misma sucursal;
  - `TOO_FEW_MEMBERS`: menos de dos sucursales distintas;
  - `GROUP_CONFLICT`: los productos están en grupos distintos que comparten una sucursal (fusionarlos dejaría dos productos de la misma sucursal);
  - `ALREADY_LINKED`: todos ya están en el mismo grupo (no es error; `groupId` viene informado).
- Fusión: si un miembro ya está en un grupo, los demás se suman a ese grupo. Si hay dos o más grupos sin sucursales en común, se fusionan en uno (`merged: true`); los vínculos de variantes existentes se conservan.
- Con `dryRun`, `groupId` es `null` si se crearía un grupo nuevo; en una unión o fusión es el id del grupo que sobrevive. El resto del resultado es idéntico al de la ejecución real sobre los mismos datos.
- `variantMatches`: emparejamiento automático de variantes por código de barras (incluido el gemelo), luego SKU, luego combinación de opciones (`combinationKey`). `matchedBy`: `BARCODE` (también para el gemelo), `SKU` o `COMBINATION`. Solo se empareja cuando la coincidencia es única en cada sucursal; lo demás queda en `unmatched` para emparejar a mano (§6.3). Una variante ya vinculada conserva su vínculo.
- Vincular un par descartado (§6.5) está permitido: la decisión explícita de vincular gana. El descarte queda registrado.
- No se modifica ningún campo de los productos ni su stock. Cada grupo escribe un evento de auditoría por sucursal (`op: LINK`).

### 6.3 `PUT /products/:id/linked/variants`

Emparejar o desemparejar variantes a mano, dentro del grupo del producto.

```json
{ "links": [ { "variantId": "…", "tenantId": "norte", "targetVariantId": "…" } ] }
```

- `variantId`: variante de este producto (sucursal actual). `targetVariantId`: variante del producto vinculado en `tenantId`, o `null` para desvincular esa pareja.
- Emparejar a una variante que ya tiene pareja la mueve (la pareja anterior queda sin vincular). Una variante queda vinculada como máximo a una por sucursal.
- Exige `update:Product` en la sucursal actual y en `tenantId`. Todo el cuerpo se aplica en una transacción (todo o nada); errores: 400 `INVALID_ARGUMENT` (variante que no es de esos productos), 403 sin permiso, 404 `PRODUCT_NOT_LINKED`, 409 `LINKED_CONCURRENT_UPDATE`.
- Si otra escritura de los mismos vínculos choca a la vez (otro emparejamiento, un `addVariant`, una copia), el backend reintenta la transacción entera hasta 3 veces releyendo el estado, igual que `POST /product-links`. Si sigue chocando responde 409 `LINKED_CONCURRENT_UPDATE` sin escribir nada; se puede volver a enviar el mismo cuerpo.
- Respuesta: el mapa actualizado `{ "variants": [ { "variantId", "name", "variantLinkKey", "linkedIn": [ { "tenantId", "variantId" } ] } ] }` (solo sucursales con `read:Product`).

### 6.4 `DELETE /products/:id/link`

Saca este producto de su grupo (y sus vínculos de variantes). Exige `update:Product` solo en esta sucursal. Los demás miembros siguen vinculados entre sí; si queda uno solo, el grupo se disuelve. Nada se borra ni se modifica en los productos. Respuesta `204`; sin grupo, 404 `PRODUCT_NOT_LINKED`. Evento de auditoría `op: UNLINK`.

### 6.5 «No son el mismo»: descartes

Un descarte es la decisión, visible y permanente, de que dos productos de distintas sucursales **no** son el mismo. Mismo criterio que el dueño eligió para clientes: queda visible y no se vuelve a preguntar.

- `POST /product-links/dismissals` `{ "pairs": [ { "a": { "tenantId", "productId" }, "b": { "tenantId", "productId" } } ] }` (hasta 200). Respuesta `200` `{ "results": [...] }` en el orden pedido, por par: `DISMISSED` (con `id`), `ALREADY_DISMISSED` (con `id`) o `SKIPPED` con `NOT_A_MEMBER` (también si la sucursal está inactiva) / `NO_PERMISSION` / `NOT_FOUND` / `SAME_BRANCH` / `NOT_SESSION_BRANCH`.
- Cada par debe incluir la sucursal actual (en `a` o en `b`): se descarta desde la sucursal de uno de los dos productos, como en las sugerencias. Un par entre otras dos sucursales sale `SKIPPED` / `NOT_SESSION_BRANCH` y no se guarda nada. Orden de las comprobaciones por par: `SAME_BRANCH`, `NOT_SESSION_BRANCH`, `NOT_A_MEMBER` / `NO_PERMISSION` (lado `a` y luego `b`), `NOT_FOUND`.
- `GET /product-links/dismissals?productId=` → descartes de ese producto de la sucursal actual: `{ "items": [ { "id", "other": { "tenantId", "name", "productId", "productName" }, "by": { "userId", "name" }, "at" } ] }`. Si no podés leer productos en la otra sucursal, `other` trae solo `tenantId` y `name`.
- `DELETE /product-links/dismissals/:id` deshace el descarte (`204`). 404 si no existe o no involucra a la sucursal actual; 403 `NO_PERMISSION` si no podés leer productos en la otra sucursal.
- Un producto archivado se puede descartar y aparece en `GET`; solo queda fuera de las sugerencias.
- Permisos: `read:Product` en las dos sucursales del par (descartar solo afecta sugerencias).
- El par se guarda sin orden (A–B = B–A). Si uno de los productos se borra, el descarte se borra con él.

## 7. Preferencia «¿Aplicar también en…?»

Se guarda **en el servidor**, por usuario y para todas las sucursales, para que siga al usuario entre dispositivos. El FE puede cachearla.

- `GET /me/preferences/linked-products` → `{ "applyMode": "ASK" }`
- `PUT /me/preferences/linked-products` `{ "applyMode": "ASK" | "ALL_EXCEPT_OWN" | "ALL" | "NEVER" }`

Por defecto es `ASK`. Modos (decisión del dueño, 2026-12-11):
- `ASK`: muestra «¿Aplicar también en…?».
- `ALL_EXCEPT_OWN`: «todas, salvo valores propios». El FE llama a preview y excluye en cada sucursal las claves con `sameAsSource: false`.
- `ALL`: todas, incluso valores propios.
- `NEVER`: no aplica.

Con `ALL` y `ALL_EXCEPT_OWN` igual se reportan las sucursales saltadas (sin permiso, conflicto…). Un valor guardado desconocido se lee como `ASK`.

## 8. Auditoría e historial

Cada copia, aplicación, vínculo, desvínculo, emparejamiento de variantes y descarte escribe un evento por sucursal destino (`ProductLinkEvent`), con quién, cuándo, sucursal y producto de origen y destino, claves, resultado y motivo. Nunca guarda valores: solo nombres de claves, así que no hay costos en el historial.

### 8.1 `GET /products/:id/link-history`

Fase 4. El historial de vínculos de un producto de la sucursal actual, del más nuevo al más viejo.

Parámetros: `?cursor=&limit=50` (`limit` 1–50; fuera de rango o cursor inválido → 400 `INVALID_ARGUMENT`). El producto tiene que existir en la sucursal actual (mismo 404 que `GET /products/:id`). Permiso: `read:Product` en la sucursal actual.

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
      "source": { "tenantId": "centro", "name": "Centro", "productId": "…", "productName": "Croquetas 2kg" },
      "target": { "tenantId": "norte", "name": "Norte", "productId": "…", "productName": "Croquetas 2 kg" },
      "keys": { "applied": ["name", "priceList:…"], "excluded": ["location"] },
      "warnings": []
    }
  ],
  "nextCursor": "…"
}
```

- Qué entra: todo evento cuyo producto de origen o de destino es este producto. Los eventos de otros productos del grupo (por ejemplo, Norte aplicando a Sur) no aparecen aquí; se ven en el historial de esos productos.
- `op` y sus `status`:

| `op` | Cuándo | `status` |
|---|---|---|
| `COPY` | crear en varias sucursales / «Copiar a» (§4) | `CREATED`, `SKIPPED`, `FAILED` |
| `APPLY` | «Aplicar también en…» (§5.3) | `APPLIED`, `UNCHANGED`, `SKIPPED`, `FAILED` |
| `LINK` | vincular existentes (§6.2) | `LINKED`, `SKIPPED`, `FAILED` |
| `UNLINK` | desvincular (§6.4) | `UNLINKED` |
| `PAIR_VARIANTS` | emparejar variantes a mano (§6.3) | `PAIRED` |
| `DISMISS` / `UNDISMISS` | «No son el mismo» y deshacer (§6.5) | `DISMISSED` / `UNDISMISSED` |

- `reason` y `code`: los mismos motivos y códigos que devolvió la operación (p. ej. `SKIPPED` + `CONFLICT`, o `VALIDATION` + `code: "LINKED_VARIANT_HAS_STOCK"`; `SKU_TAKEN` es un `reason` y viene con `code: null`).
- `keys`: solo en `APPLY` (claves de §5.1 pedidas para esa sucursal y excluidas; si el `status` es `APPLIED`, `applied` son las aplicadas; si es `SKIPPED`, `UNCHANGED` o `FAILED`, son las que se intentaron) y en `PAIR_VARIANTS` (`applied` = `variantLinkKey` afectadas). En las demás operaciones, `{ "applied": [], "excluded": [] }`.
- `warnings`: los avisos de la operación (`COST_NOT_COPIED`, `IMAGES_NOT_COPIED`).
- `by`: quién lo hizo. En la práctica siempre viene (una persona con eventos no se puede borrar); el FE igual debe tolerar `null`.
- `source` / `target`: el nombre de la sucursal siempre se muestra. `productId` y `productName` solo si tenés `read:Product` en esa sucursal (en la actual, siempre); si no, `null`. `target` es `null` en eventos sin sucursal destino. En `LINK`, `source.productId` es `null` cuando la sucursal actual no forma parte de ese vínculo. En `UNLINK`, origen y destino son el mismo producto.
- `PAIR_VARIANTS` escribe un evento por cada sucursal nombrada en el pedido, aunque allí no haya cambiado nada (`keys.applied` vacío).
- Eventos anteriores a la fase 4 (solo en dev) no guardaban el producto: aparecen si son del grupo actual del producto y tocan a la sucursal actual, con `productId: null` en el otro lado. Los descartes anteriores a la fase 4 no aparecen (no tenían grupo).
- El historial sobrevive al borrado del otro producto (su `productId` queda; `productName` viene `null`).

## 9. Permisos

**No hacen falta claves nuevas.** Se reusan por sucursal:

| Acción | Permiso en cada sucursal involucrada |
|---|---|
| Ver chips, badge y vinculados | `read:Product` |
| Crear o copiar en otra sucursal | `create:Product`, lo mismo que el alta allí. El alta no pide `update:ProductBarcode` aunque lleve código de barras, así que la copia tampoco. Granel, presentaciones, empaque e imágenes de la copia van incluidos en el alta: no piden `update:Product` |
| Aplicar edición (campos, `priceList:*`, `variant:*`) | `update:Product` en cada destino (también para código de barras y costo, como `PATCH /products/:id`); `read:Product` en la actual, y `read:ProductCost` en la actual si se aplica un costo |
| Aplicar `images` | `update:Product` en cada destino (las rutas de imágenes) |
| Aplicar `addVariant` | `update:Product` en cada destino (`POST /products/:id/variants`, sus precios y su empaque) |
| Aplicar `removeVariant` | `delete:Product` en cada destino (`DELETE /products/:id/variants/:variantId`) |
| Aplicar `archiveProduct` / `restoreProduct` | `update:Product` en cada destino (`POST /products/:id/archive` / `restore`) |
| Ver costo en preview | `read:ProductCost` (en la actual para `source`, en cada sucursal para la suya) |
| Copiar el costo del origen (copia `SAME` / `CUSTOM`, `addVariant`) | `read:ProductCost` en la actual; sin él se crea sin costo, con `warnings: ["COST_NOT_COPIED"]` (§4.1, §5.3.2) |
| Ver los valores de un `CONFLICT` | `read:Product` en esa sucursal (§5.3) |
| Vincular, emparejar variantes, desvincular | `update:Product` |

Además, siempre se exige ser miembro de la sucursal. Si el dueño quiere poder quitar «actuar en otras sucursales» sin quitar `update:Product`, se puede agregar `manage:ProductLink` (punto abierto 4).

## 10. Errores nuevos

| HTTP | Código | Cuándo |
|---|---|---|
| 400 | `LINKED_STOCK_NOT_PROPAGATED` | `changes` o `overrides` con `quantity` o `lots` como edición; en `changes` también `initialStock`, `stockOnHand`, `availableToSell`, sus `variant:<k>:…` y `hasVariants` |
| 400 | `LINKED_CHANGE_KEY_INVALID` | clave de cambio desconocida o que el origen no puede aportar (también `addVariant:<id>` que no es variante del origen); `archiveProduct` junto con `restoreProduct`; clave de `excludeChanges` que no está en `changes` |
| 403 | `LINKED_COST_NOT_READABLE` | `apply` con una clave de costo sin `read:ProductCost` en la sucursal actual |
| 400 | `LINKED_TARGET_IS_SOURCE` | la sucursal actual aparece como destino |
| 400 | `LINKED_TARGET_DUPLICATE` | la misma sucursal dos veces |
| 404 | `PRODUCT_NOT_LINKED` | `DELETE /link` o `apply` sobre un producto sin grupo (preview responde `branches: []`) |
| 409 | `LINKED_CONCURRENT_UPDATE` | `PUT /products/:id/linked/variants` siguió chocando con otra escritura de los mismos vínculos tras 3 intentos; nada escrito, se puede reintentar (§6.3) |

Los motivos por sucursal (sección 4.3 y 5.3) van dentro de `results`, nunca como error HTTP. Entre ellos, `VALIDATION` con:
- `code: "IMAGES_NOT_COPIED"` (§5.3.1);
- `code: "LINKED_STOCK_NOT_PROPAGATED"` (`addVariant` en un producto sin variantes, §5.3.2);
- `code: "LINKED_VARIANT_HAS_STOCK"` (`removeVariant` de una variante con stock allí, §5.3.3).

`COST_NOT_COPIED` no es un error: es un aviso en `warnings` de una copia `CREATED` (§4.1) o de un apply `APPLIED` (§5.3.2).

## 11. Fases

1. Modelo, `GET /product-links/branches`, `linkedBranchCount`, `GET /products/:id/linked` (con `stock` y `differingFields`), `alsoCreateIn` + `POST /product-links/copies`, preferencia.
2. Preview y apply: campos, listas de precios, variantes, imágenes, `addVariant` / `removeVariant` / `archiveProduct` / `restoreProduct`.
3. Sugerencias agrupadas con motivos y confianza (`includePossible` por nombre), vincular existentes (masivo, con `dryRun`), emparejar variantes, desvincular, descartes «No son el mismo» (§6). Cambios pedidos por el FE el 2026-12-12.
4. Historial: `GET /products/:id/link-history` (§8.1), eventos con producto de origen y destino, claves excluidas, avisos y emparejamiento de variantes.

## 12. Decisiones y puntos abiertos

Decidido por el backend:
- Un grupo admite como máximo un producto por sucursal. Eso hace las copias idempotentes y evita la pregunta «¿a cuál de los dos aplico?».
- El destino es todo o nada por sucursal. Entre sucursales no hay atomicidad: el origen se guarda primero.
- La preferencia se guarda en el servidor.
- Un usuario sin acceso a la otra sucursal solo ve su nombre, el mismo criterio que el dueño eligió para clientes.

Confirmados por el FE (2026-12-11), con la recomendación indicada:
1. **Catálogo en línea / editorial de la copia:** los campos (`includeInOnlineCatalog`, etc.) se copian, pero el estado editorial de publicación arranca como en un alta normal de esa sucursal. Recomendado.
2. **`sku` / `barcode` en apply:** se pueden propagar; si chocan en destino, `SKIPPED SKU_TAKEN`. Sugerencia para el FE: dejarlas marcadas como cualquier otro campo.
3. **Quitar variante** es un borrado (hoy las variantes no se archivan): en destino aplican los mismos bloqueos que tendría hacerlo allí, reportados como `VALIDATION`.
4. **Permiso propio `manage:ProductLink`:** no hace falta para empezar. Se agrega si el dueño lo pide.

Resuelto por el dueño (2026-12-11): la preferencia tiene cuatro modos, `ALL_EXCEPT_OWN` incluido (§7).

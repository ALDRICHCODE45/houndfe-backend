# 62 · Calendario laboral de la sucursal para vacaciones (backend, 2026-12-06)

Branch `feat/audit-decisions-r2` (solo local: sin push, sin deploy). Spec S8 de `odd/tasks/audit-decisions-r2.md`:

> «Vacaciones (D21): días laborales configurables por sucursal (ej. lunes a sábado) + días de descanso propios de la empresa sumados a los feriados de la LFT art. 74. Hace falta un endpoint de lectura/escritura para que el frontend lo configure.»

Alcance: **por sucursal** (tenant), como se acordó en el mensaje FE fa8ae611 (d).

**Migración nueva:** `prisma/migrations/20261217000000_tenant_work_calendar` (tabla `tenant_work_calendars`). Todavía no está aplicada en dev. Mientras no se aplique, el endpoint responde 500.

---

## 1 · Qué cambia

Hasta ahora (D21) las vacaciones se contaban en días hábiles fijos: **lunes a viernes**, sin los feriados de la LFT art. 74. Ahora cada sucursal define:

- **Días laborales** (`workingDays`): qué días de la semana trabaja la sucursal (ej. lunes a sábado).
- **Días de descanso de la empresa** (`companyRestDays`): fechas propias que no se trabajan (ej. 12 de diciembre, inventario). Pueden ser de una sola vez o repetirse cada año.

Los **feriados de la LFT art. 74** se aplican siempre, además de los anteriores. No se pueden configurar ni quitar.

Un día cuenta como día de vacaciones solo si es día laboral de la sucursal, **no** es feriado de ley y **no** es día de descanso de la empresa.

**Si la sucursal nunca guardó su calendario, todo sigue igual que antes**: lunes a viernes, sin días propios (`isDefault: true`).

### Dónde se usa el calendario

Todos los conteos de días de solicitudes de ausencia usan el calendario de la sucursal:

| Lugar | Campo |
| --- | --- |
| `POST /admin/employees/:employeeId/time-off` (vacaciones) | cuántos días pide la solicitud y la validación de saldo (`VACATION_NO_BUSINESS_DAYS`, `VACATION_BALANCE_EXCEEDED`) |
| `POST /admin/employees/:employeeId/time-off/:timeOffId/review` (aprobar vacaciones) | validación de saldo restante |
| `GET /admin/employees/:employeeId/time-off/vacation-balance` | `used`, `pending`, `remaining`, `available` |
| `GET /admin/employees/:employeeId/time-off` | `businessDays` de cada fila |
| `GET /admin/employees-time-off/pending-approvals` | `businessDays` de cada fila |

El conteo **no se guarda**: se calcula cada vez. Si la sucursal cambia su calendario, cambian también los días y el saldo de las solicitudes ya creadas, incluidas las aprobadas. Conviene avisarlo en la pantalla de configuración.

## 2 · Feriados de ley (LFT art. 74)

Calculados por año, en orden de fecha:

| Fecha | `name` |
| --- | --- |
| 1 de enero | Año Nuevo |
| primer lunes de febrero | Día de la Constitución |
| tercer lunes de marzo | Natalicio de Benito Juárez |
| 1 de mayo | Día del Trabajo |
| 16 de septiembre | Día de la Independencia |
| 1 de octubre, **solo cada 6 años** (2024, 2030, 2036…) | Transmisión del Poder Ejecutivo Federal |
| tercer lunes de noviembre | Día de la Revolución |
| 25 de diciembre | Navidad |

La jornada electoral (art. 74 fr. IX) **no** está incluida porque no tiene fecha fija. Si hay elecciones, la sucursal la agrega como día de descanso de la empresa.

## 3 · `GET /admin/employees-work-calendar?year=2027`

Permiso: **`read:EmployeeTimeOff`**, el mismo que ver solicitudes de ausencia. La sucursal es la del usuario (JWT); no va en la URL.

`year` es opcional, de 2000 a 2100. Por defecto es el año actual en hora de Ciudad de México. Solo afecta a `statutoryHolidays` y `companyRestDaysInYear`. Si `year` no es un número, responde 400. Si está fuera de rango, responde 400 con `error: "WORK_CALENDAR_INVALID_YEAR"`.

Respuesta 200 (sucursal sin configurar):

```json
{
  "isDefault": true,
  "workingDays": [1, 2, 3, 4, 5],
  "companyRestDays": [],
  "year": 2027,
  "statutoryHolidays": [
    { "date": "2027-01-01", "name": "Año Nuevo" },
    { "date": "2027-02-01", "name": "Día de la Constitución" },
    { "date": "2027-03-15", "name": "Natalicio de Benito Juárez" },
    { "date": "2027-05-01", "name": "Día del Trabajo" },
    { "date": "2027-09-16", "name": "Día de la Independencia" },
    { "date": "2027-11-15", "name": "Día de la Revolución" },
    { "date": "2027-12-25", "name": "Navidad" }
  ],
  "companyRestDaysInYear": [],
  "updatedAt": null
}
```

| Campo | Significado |
| --- | --- |
| `isDefault` | `true` si la sucursal nunca guardó su calendario y se usan los valores por defecto. |
| `workingDays` | Días laborales en formato **ISO**, en orden: `1` = lunes … `6` = sábado, `7` = domingo. **Ojo:** no es el `getDay()` de JS, donde domingo = 0. |
| `companyRestDays` | Lo que guardó la sucursal, ordenado por fecha: `{ date: "AAAA-MM-DD", name, recurring }`. |
| `year` | Año al que corresponden las dos listas siguientes. |
| `statutoryHolidays` | Feriados LFT art. 74 de `year`. Solo lectura. |
| `companyRestDaysInYear` | Días de descanso de la empresa que caen en `year`, con los recurrentes ya pasados a ese año. Sirve para pintar el calendario. |
| `updatedAt` | ISO del último guardado, o `null`. |

## 4 · `PUT /admin/employees-work-calendar?year=2027`

Permiso: **`update:EmployeeTimeOff`**, el mismo que aprobar o rechazar ausencias. No se creó un permiso nuevo. `year` es opcional y cumple el mismo papel que en el GET.

El PUT **reemplaza todo**: el FE manda siempre las dos listas completas.

```json
{
  "workingDays": [1, 2, 3, 4, 5, 6],
  "companyRestDays": [
    { "date": "2026-12-12", "name": "Día de la Virgen de Guadalupe", "recurring": true },
    { "date": "2027-04-02", "name": "Viernes Santo", "recurring": false }
  ]
}
```

| Campo | Regla |
| --- | --- |
| `workingDays` | Arreglo de enteros del 1 al 7, sin repetir, con **al menos uno**. Máximo 7. El orden no importa: el servidor lo ordena. |
| `companyRestDays` | Arreglo, puede estar vacío. Máximo 200. |
| `companyRestDays[].date` | `AAAA-MM-DD` y una fecha real (no se acepta `2027-02-30`). |
| `companyRestDays[].name` | Texto de 1 a 80 caracteres. El servidor quita los espacios al inicio y al final. |
| `companyRestDays[].recurring` | Booleano opcional; por defecto `false`. Si es `true`, el día se repite **cada año desde el año de `date`** (no hacia atrás). Un 29 de febrero recurrente solo cae en años bisiestos. |

Respuesta 200: la misma forma que el GET, con `isDefault: false`.

### Errores 400

Los errores de forma (falta un campo, tipo incorrecto, campo desconocido) vienen del `ValidationPipe` global, con el mismo formato que el resto de la API (400 con `message` como arreglo de errores de validación).

Las reglas del calendario responden con este formato:

```json
{ "statusCode": 400, "error": "WORK_CALENDAR_DUPLICATE_REST_DAY", "message": "Días de descanso repetidos: «A» (2027-01-02) y «B» (2027-01-02).", "timestamp": "…" }
```

| `error` | Cuándo |
| --- | --- |
| `WORK_CALENDAR_NO_WORKING_DAYS` | `workingDays` vacío. |
| `WORK_CALENDAR_INVALID_WEEKDAY` | Un día fuera de 1–7 (por ejemplo `0`). |
| `WORK_CALENDAR_DUPLICATE_WEEKDAY` | Días laborales repetidos. |
| `WORK_CALENDAR_INVALID_DATE` | Fecha mal escrita o que no existe. |
| `WORK_CALENDAR_INVALID_NAME` | Nombre vacío o de solo espacios. |
| `WORK_CALENDAR_DUPLICATE_REST_DAY` | Dos días de descanso que pueden caer en la misma fecha: la misma fecha dos veces, dos recurrentes con el mismo día y mes, o uno de una sola vez que coincide con un recurrente de ese año o de un año anterior. |
| `WORK_CALENDAR_TOO_MANY_REST_DAYS` | Más de 200 días de descanso. |
| `WORK_CALENDAR_INVALID_YEAR` | `year` fuera de 2000–2100. |

El `message` viene en español y se puede mostrar tal cual.

Un día de descanso de la empresa que coincide con un feriado de ley **sí se acepta**: no cambia el conteo.

## 5 · Ejemplo de conteo

Sucursal de lunes a sábado con «Nochebuena» (`2026-12-24`, de una sola vez). Vacaciones del 21 al 27 de diciembre de 2026:

| Día | ¿Cuenta? |
| --- | --- |
| lun 21, mar 22, mié 23 | sí |
| jue 24 | no (descanso de la empresa) |
| vie 25 | no (feriado LFT) |
| sáb 26 | sí (la sucursal trabaja sábados) |
| dom 27 | no (no es día laboral) |

Total: **4 días**. Con el calendario por defecto (lunes a viernes) serían 4 también: 21, 22, 23 y 24.

## 6 · Pendientes del backend

- Aplicar la migración `20261217000000_tenant_work_calendar` en dev y regenerar el cliente Prisma.

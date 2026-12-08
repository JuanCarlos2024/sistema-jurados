# Propuesta: índices, funciones SQL (RPC) y arquitectura de lectura

Fecha: 2026-12-07 · Actualizada: 2026-12-08 · Estado: **propuesta, no implementada.** No se crearon índices, no se aplicaron migraciones y no hay funciones SQL nuevas.

## Diagnóstico (producción, solo lectura)

- **Volumen actual:**
  - auditoria: 16.859 filas (tabla de 5,6 MB e índices de 1,9 MB);
  - disponibilidad: 3.993;
  - casos: 1.594;
  - asignaciones: 831;
  - rodeos: 501.
- **Tiempo en la base:** milisegundos o decenas de milisegundos por consulta.
- **Latencia de red medida localmente:** ~156 ms por consulta. El tiempo de las pantallas lentas venía de viajes en secuencia y del volumen transferido. El Release 5 lo resolvió **sin índices**.
- **Claves foráneas consultadas:** todas tienen índice salvo `auditoria.registro_id`.

## Índice propuesto: `auditoria (tabla, registro_id)`

### Situación actual

- **Índices existentes** (tamaño y lecturas desde el último reinicio de estadísticas):

  | Índice | Tamaño | Lecturas |
  |---|---|---|
  | `auditoria_pkey (id)` | 608 kB | 32 |
  | `idx_auditoria_tabla (tabla)` | 200 kB | 2.110 |
  | `idx_auditoria_accion (accion)` | 208 kB | 352 |
  | `idx_auditoria_created (created_at desc)` | 664 kB | 29 |
  | `idx_auditoria_actor (actor_id)` | 216 kB | 0 |

- **Crecimiento:** 16.859 filas desde el 2026-04-02 (8 meses) y 4.879 en los últimos 30 días. Al ritmo actual son ~60.000 filas al año; con varias temporadas, cientos de miles.

### Consultas que se beneficiarían

| Consulta | Archivo |
|---|---|
| Historial de Designaciones: `tabla = 'propuestas_designacion_detalle'` / `'asignaciones'` con `registro_id IN (lote)` | `services/historialDesignaciones.js` |
| Evidencia de decisiones de Propuestas | `routes/admin/propuesta-designacion.js` |
| Historial institucional: `tabla = 'rodeos_delegado_institucional'` / `'cartillas_delegado'` con `registro_id = x` | `services/historialResponsableInstitucional.js` |

### Planes de ejecución actuales (EXPLAIN ANALYZE, producción)

| Consulta | Plan | Filas leídas | Filas devueltas | Tiempo |
|---|---|---|---|---|
| `tabla = 'asignaciones'` y 150 `registro_id` | Bitmap Index Scan sobre `idx_auditoria_tabla` y filtro en memoria | 2.184 | 284 | 2,2 ms |
| `tabla = 'propuestas_designacion_detalle'` y 75 `registro_id` | Bitmap Index Scan sobre `idx_auditoria_tabla` | 121 | 43 | 24 ms (con caché fría) |
| `tabla = 'cartillas_delegado'` y un `registro_id` | Bitmap Index Scan sobre `idx_auditoria_tabla`; descarta 496 filas | 497 | 1 | 44 ms (con caché fría) |

En cada caso, PostgreSQL lee **todas** las filas de esa `tabla` y descarta en memoria las que no corresponden. El costo crece linealmente con el historial.

### Beneficio

- **Hoy (medido):** bajo, de milisegundos a decenas de milisegundos frente a una latencia de red de ~156 ms.
- **Con crecimiento (estimado):** con 10 veces el volumen, cada consulta leería ~22.000 filas para devolver cientos; con el índice leería solo las filas pedidas. Es una estimación por recuento de filas, no una medición.

### Impacto sobre las escrituras

- Cada auditoría registrada (~160 inserciones diarias hoy) mantiene un índice más. Para un índice B-tree de dos columnas de texto el costo es marginal.
- Tamaño estimado: 1–2 MB hoy, del orden de los demás índices de la tabla.
- `idx_auditoria_actor` no se ha usado nunca (0 lecturas). Podría evaluarse eliminarlo, pero **no forma parte de esta propuesta**.

### Migración propuesta (no aplicada)

```sql
-- database/migrations/1xx_indice_auditoria_tabla_registro.sql
-- CONCURRENTLY: no bloquea escrituras. No puede ejecutarse dentro de una transacción.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_auditoria_tabla_registro
    ON public.auditoria (tabla, registro_id);
```

### Verificación posterior

- Repetir los 3 EXPLAIN y comprobar que usan `idx_auditoria_tabla_registro` (Index Scan o Bitmap Index Scan) y leen solo las filas pedidas.
- Repetir la medición del Historial (no debe empeorar).
- Si la creación concurrente falla, deja un índice `INVALID`: verificarlo con `pg_index.indisvalid`.

### Reversión

```sql
DROP INDEX CONCURRENTLY IF EXISTS public.idx_auditoria_tabla_registro;
```

- No modifica datos ni código: la aplicación funciona igual con o sin el índice.
- Si una creación concurrente queda `INVALID`, se elimina con el mismo comando y se reintenta.

## Restricción propuesta: un solo bono activo por designación (requiere autorización)

### Riesgo
- Los hotfix `7132de5` y `0f5539f` impiden el bono duplicado cuando **falla una lectura**.
- No lo impiden con **dos solicitudes simultáneas**: ambas leen "sin bono" y ambas insertan.
- `bonos_solicitados` no tiene ninguna restricción única, solo la clave primaria `id`.
- Afecta al Portal del Jurado (solicitud de bono y cambio de km) y al km desde administración.

### Estado actual (revisado el 2026-12-08, solo lectura)
- Hay 4 designaciones con 2 bonos.
- En todas, uno está `desvinculado_por_cambio_designacion` (el titular anterior de un reemplazo) y solo uno sigue activo, lo que es legítimo.
- No hay designaciones con más de un bono **activo**, así que el índice puede crearse sin conflictos.

### Migración propuesta (no aplicada)

```sql
-- database/migrations/1xx_bono_activo_unico_por_asignacion.sql
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_bonos_activo_por_asignacion
    ON public.bonos_solicitados (asignacion_id)
    WHERE estado NOT IN ('rechazado', 'desvinculado_por_cambio_designacion');
```

Antes de aplicarla, verificar que esa lista de estados "no activos" sea la regla de negocio vigente.

### Efecto
- La segunda inserción simultánea falla con el código 23505.
- Las rutas ya tratan el error de inserción respondiendo error, sin crear el bono. Convendría traducir el 23505 a un mensaje "ya existe una solicitud de bono", como cambio de código aparte.

### Reversión

```sql
DROP INDEX CONCURRENTLY IF EXISTS public.uq_bonos_activo_por_asignacion;
```

## Funciones SQL de solo lectura (RPC): no autorizadas

Ofrecerían una fotografía transaccional (un solo `SELECT` en una transacción) y un único viaje de red.

1. **`historial_designaciones_fuentes(rodeo_ids uuid[])`:** devolvería en un JSON detalles, asignaciones, bitácora, auditoría y propuestas. Reemplazaría 3 etapas por 1 viaje y daría consistencia entre tablas.
2. **Planilla:** **no se recomienda.** El cálculo oficial de pagos vive en Node (`calculo.js`) y debe seguir siendo la **única fuente de verdad**. No se duplica la lógica financiera en PostgreSQL.
3. **Reportes financieros por agrupación:** solo sumas sobre filas ya calculadas (`pago_base_calculado`, bonos), sin reimplementar tarifas ni retenciones. Requiere pruebas de equivalencia y autorización.

Todas requieren migración, revisión de permisos (`SECURITY INVOKER`, sin acceso `anon`) y autorización.

## Arquitectura

- La paginación por cursor (`seleccionarPorCursor`) **no** garantiza por sí sola una fotografía transaccional: detecta los cambios y los informa como error. La consistencia total requiere una RPC.
- **Concurrencia (Release 5):**
  - Las lecturas en paralelo tienen un límite **por petición**: 4 lotes, 12 personas en la planilla, 8 lotes en la auditoría del historial.
  - Además tienen un **tope global por proceso**: `LIMITE_GLOBAL_CONSULTAS_PARALELAS`, 24 por defecto, con cola FIFO.
  - Algunas rutas ya tenían paralelismo propio, anterior al Release 5 (`Promise.all` de lecturas secuenciales), que no pasa por ese tope. Ver la sección del Release 5 en el documento de incidente.
- **Pendiente:** medir directamente en Render. La latencia Render → Supabase determina el tiempo real que percibe el usuario.

# Incidente 2026-12-02 — HTTP 500 en reportes con períodos amplios

## Síntomas
- **Evaluación de Desempeño Jurados** (01/01/2026–01/12/2026): "evaluaciones (error interno del servidor, HTTP 500)". Con 07–08/11/2026 funcionaba.
- **Matriz de Participación** (año 2026): "notas_rodeo (error interno del servidor, HTTP 500)".

## Causa raíz (común a ambos)
Ambos servicios filtraban con **un único `.in()`** con todos los IDs del período (`rodeo_id` o `asignacion_id`). PostgREST devuelve la consulta completa en la cabecera `Content-Location` de la respuesta. Con unos 400 UUIDs, las cabeceras superan los **16 KB que acepta Node**, y Node aborta con `UND_ERR_HEADERS_OVERFLOW`, que el código muestra como `TypeError: fetch failed`. Es el mismo mecanismo del incidente del 25/11 (`INCIDENTE-2026-11-25-DRYRUN-CABECERAS.md`).

Evidencia:
- **Reproducción en producción, solo lectura, con el código `82f2ae3`:**
  - Desempeño falla en `evaluaciones` (URL de 16.972 caracteres).
  - Matriz falla en `notas_rodeo` (URL de 20.428 caracteres).
  - Ambos con `UND_ERR_HEADERS_OVERFLOW`.
  - La temporada 2026–2027 también falla (15.802 caracteres).
  - Los períodos de hasta dos meses funcionan (URL ≤ 10,6 KB).
- **Logs de la API de Supabase:** esas mismas consultas (16.911 y 20.368 caracteres de query) respondieron **200**. El fallo ocurre en Node al recibir la respuesta, no en la base de datos.
- **Origen:**
  - El patrón existe desde la creación de cada módulo (Matriz `f27a1df` 17/09/2026; Desempeño `560f4bf` 22/10/2026).
  - Se volvió visible cuando el volumen del período cruzó el umbral: Matriz entre el 07/10 y el 04/11/2026, y Desempeño entre el 20/10 y el 18/11/2026.
  - No está relacionado con las migraciones 107 ni 108.

### Riesgo adicional en el mismo código: truncamiento silencioso
Las consultas del período (`asignaciones`, `usuarios_pagados`) no estaban paginadas. La API corta en `max_rows = 1000` **sin error**. Hoy no ocurre, porque hay 790 asignaciones en total, pero a unas 138 asignaciones por mes ocurriría en unos 2 meses y los reportes mostrarían totales menores **sin avisar**.

### Defecto preexistente: redondeo dependiente del orden
Los promedios se redondeaban sobre sumas de punto flotante: `Math.round(x*10)/10` en Desempeño y `Math.round(x*100)/100` en Matriz. Cuando el valor exacto cae justo en un límite (,x5 o ,xx5), el resultado dependía del orden en que la base devolvía las filas, que no está garantizado.
- **Ejemplo real:** notas 4 / 4,8 / 4,8 / 5,1 / 5,9 / 6,3 → el promedio exacto es 5,15 y debe mostrarse 5,2. Según el orden, se mostraba 5,1 o 5,2.
- **Promedio D+Com:** (6,1 + 5,8) / 2 = 5,95 → debe mostrarse 6,0; se mostraba 5,9.
- **Medido en producción con el código anterior:**
  - Desempeño: 68 valores incorrectos de 4.788.
  - Matriz: 67 de 24.888, en las 90 combinaciones de período, filtro y orden.

## Corrección
- `services/consultaPorLotes.js` (utilidad común del 25/11): nueva función `seleccionarPaginado` para las consultas sin `.in()`. Garantías:
  - paginación completa por una columna única (`id`);
  - `count=exact` con verificación final de total (recuperadas = total);
  - error si una página repite una fila, lo que indicaría datos modificados durante la lectura;
  - todo o nada.
  - `seleccionarPorLotes` no cambia.
- `services/evaluacionDesempenoJurados.js` y `services/matrizParticipacion.js`:
  - mismas consultas, filtros y columnas;
  - los `.in()` pasan a lotes de 150 IDs y las consultas del período quedan paginadas;
  - los mensajes de error conservan su prefijo (`evaluaciones: …`).
- `round1` y `round2`: se normaliza el ruido de punto flotante con `toPrecision(12)` antes de redondear. La regla de redondeo es la misma; el resultado ahora es el redondeo exacto del valor matemático e independiente del orden de lectura.
- **Sin migración SQL.** No se modifica la configuración de Supabase, los timeouts ni el límite de cabeceras de Node.
- **Efecto visible:**
  - Entre filas **empatadas** según el criterio de orden, la posición ahora es estable (por id). Antes dependía del orden físico de la tabla.
  - Los valores que antes se redondeaban mal ahora muestran el valor correcto (± una unidad del último decimal).

## Garantías y limitaciones de la paginación ante modificaciones concurrentes
Cada página y cada lote es una petición HTTP distinta y, por lo tanto, una **transacción distinta** en Postgres: no existe una "foto" común de toda la lectura. La paginación es por desplazamiento (`range`) con orden por una clave única (`id`).

**Lo que se detecta y se informa como error (nunca como resultado parcial):**
- Una consulta, página o lote falla: se lanza un error y el reporte no se genera.
- Hay **solo inserciones o solo eliminaciones** durante la lectura: el total recuperado no coincide con `count=exact` de la primera página, y se lanza el error "Resultado incompleto…".
- En `seleccionarPaginado`, una fila aparece dos veces porque las páginas se desplazaron: se lanza el error "Los datos cambiaron durante la lectura paginada".

**Lo que NO se puede detectar con este diseño:**
- Si entre dos páginas de la **misma** consulta se elimina una fila y se inserta otra (o un `UPDATE` saca una fila del filtro y otra entra), **el total no cambia**. Las páginas siguientes quedan desplazadas, y una fila preexistente puede quedar sin leer mientras se lee la nueva.
- En `seleccionarPorLotes` (sin control de repetidos), el desplazamiento inverso podría repetir una fila sin que cambie el total.
- Las distintas consultas de un reporte (asignaciones, notas, evaluaciones) se leen en momentos distintos. Una nota guardada justo entre ellas puede quedar incluida o no. Esto ya ocurría antes de esta corrección.

**Magnitud del riesgo:**
- Exige escrituras concurrentes sobre las mismas tablas en la ventana de unos 200 ms entre dos páginas de la misma consulta.
- Hoy solo hay paginación real en `asignaciones` cuando el período supera las 900 filas.
- Los reportes son de solo lectura y volver a generarlos da un resultado consistente.

**Mejora propuesta (Release 4):**
- Paginación por cursor (`id > último id leído`): cada fila que exista durante toda la lectura se lee exactamente una vez, aunque haya inserciones o eliminaciones.
- Para cálculos críticos, una función SQL que lea todo en una sola transacción.

## Redondeo: misma regla de negocio
- **Se conserva la regla:** `Math.round` (half hacia +∞) con los mismos decimales: 1 en Desempeño y 2 en Matriz. También se conservan los valores intermedios usados para cada cálculo; por ejemplo, Promedio D+Com sigue promediando los valores ya redondeados de Delegado y Comisión, igual que antes.
- **Lo único que cambia:** antes de redondear se elimina el ruido de representación binaria (`toPrecision(12)`). Así, un valor que es matemáticamente 5,15 ya no se trata como 5,1499999… El resultado es el redondeo exacto del valor real, sin importar el orden de lectura.

## Validación de exactitud (producción, solo lectura)
- **Año 2026, cálculo independiente en Postgres** (JOIN + `numeric` exacto):
  - Desempeño: **660/660** celdas iguales (código anterior 655/660).
  - Matriz: **380/380** celdas iguales (código anterior 379/380), 507 salidas, 2 personas sin salidas y 0 duplicados.
- **90 combinaciones**, con aritmética racional exacta (BigInt) desde las notas crudas, incluidos benchmarks y diferencias:
  - Desempeño: 4.788/4.788.
  - Matriz: 24.888/24.888.
- **Determinismo:** dos ejecuciones dan 90/90 resultados idénticos byte a byte.
- **Diferencias con el código anterior:** solo cambios de posición entre filas empatadas y celdas que antes estaban mal redondeadas. Ninguna otra diferencia en filas, conteos, categorías ni campos no numéricos.

## Auditoría preventiva (año 2026 / temporada; ejecución real de endpoints GET, solo lectura)

| Clasificación | Módulo / endpoint | Hallazgo |
|---|---|---|
| **Corregido** | Evaluación de Desempeño (pantalla y `/excel`) | 500 por desbordamiento de cabeceras |
| **Corregido** | Matriz de Participación (pantalla y Excel) | 500 por desbordamiento de cabeceras |
| Error confirmado (500) | `reportes/bonos-por-persona` | `bonos_solicitados` `.in()` de 20,8 KB |
| Error confirmado (500) | `reportes/evaluaciones` | `evaluaciones` `.in()` de 18,6 KB |
| Error confirmado (500) | `reportes/jurados` | `asignaciones` `.in()` de 18,8 KB |
| Error confirmado (500) | `evaluaciones/` y `/exportar` (búsqueda e historial de evaluaciones) | `evaluaciones` `.in()` de 18,8 KB (pendiente CRÍTICO del 25/11) |
| **Error confirmado SILENCIOSO** (200 con datos faltantes) | Reporte Deportivo: `/export`, `/export-detalle`, `/export-directorio` (Reporte Directorio), `/export-fin-semana` (Reporte Fin de Semana) | 5 consultas fallidas ignoradas (`evaluaciones`, `datos_monitor_rodeo`, `rodeo_notas_secundarias`, `asignaciones`, `cartillas_jurado`): el Excel se genera sin esos datos |
| **Error confirmado SILENCIOSO** | `exportacion/rodeos` (Excel de rodeos) | 14 consultas fallidas ignoradas |
| **Error confirmado SILENCIOSO** | `reportes/evaluaciones/exportar`, `reportes/jurados/exportar` | Excel 200 pese a la consulta fallida |
| **Error confirmado SILENCIOSO** | `dashboard/desempeno` | `notas_rodeo` fallida ignorada: notas como "sin registrar" |
| **Error confirmado SILENCIOSO** | Hoja de Vida (`hojavida/:id`, pantalla) | `notas_rodeo` de 16,6 KB ignorada, incluso para un solo jurado (ráfaga en los logs del 01/12 a las 19:59) |
| **Error confirmado SILENCIOSO** | `rodeos/contadores-pendientes` | `rodeos` `.in()` de 16,8 KB ignorado (pendiente CRÍTICO del 25/11) |
| Riesgo potencial | Consultas del período sin paginar en otros módulos | Truncamiento silencioso en 1000 filas cuando `asignaciones` supere 1000 (~2 meses) |
| Riesgo potencial | `exportacion/resumen-mensual` (planilla de pagos) | **192 consultas (N+1), 31,7 s**; no falla hoy |
| Riesgo potencial | `historial-designaciones` (pantalla y exportar) | 27 consultas, 6–7 s |
| Riesgo potencial | Reporte Deportivo, listado de rodeos sin paginar (`.limit(5000)`) | La API corta en 1000 |
| Sin problema detectado | `reportes/resumen-mensual`, `detalle-jurado`, `por-asociacion`, `por-club`, `por-tipo-rodeo`, `por-jurado`, `por-categoria-rodeo`; `exportacion/bonos`, `pendientes`, `resumen-jurados`, `detalle-jurado`; `bonos/`; `rodeos/` (listado); `asignaciones/pendientes/lista`; `reporte-cartillas`; `reporte-movimiento-rienda`; `informe-gestion/datos` (ya usa lotes y paginación); Hoja de Vida `/exportar`; Reporte Deportivo (pantalla paginada) | — |
| No evaluado | `reportes/detalle-asociacion`, `casos/`, `exportacion/agregado` | Requieren parámetros específicos |

Los errores silenciosos son los más graves: el usuario recibe información **incompleta como si fuera completa**. Cada uno requiere un cambio independiente con la misma utilidad (`seleccionarPorLotes` / `seleccionarPaginado`) y, además, dejar de ignorar el `error` de Supabase. Quedan pendientes de autorización.

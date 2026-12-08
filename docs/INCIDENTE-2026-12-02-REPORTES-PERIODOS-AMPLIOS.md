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

## Inventario de endpoints afectados (estado al 2026-12-07, tras el Release 3 publicado y el Release 4 local)

Causas raíz (códigos usados en la tabla):
- **C1:** `.in()` con cientos de IDs. Las cabeceras de la respuesta superan los 16 KB de Node (`UND_ERR_HEADERS_OVERFLOW`, desde unos 390 UUIDs).
- **C2:** URL de más de unos 28 KB. La propia API responde **HTTP 400** (afecta a `evaluacion_casos` y `evaluacion_comentarios_jurado_ciclo` en temporadas completas). Por eso ampliar el límite de cabeceras de Node nunca habría sido una solución.
- **C3:** consulta sin paginar. La API corta en `max_rows = 1000` **sin error**.
- **C4:** el `error` de Supabase se ignora y el dato se muestra como si no existiera (vacío, 0, "No", "—", "SIN INFORMACIÓN").
- **C5:** redondeo de punto flotante dependiente del orden de suma.
- **C6:** consultas N+1 (rendimiento).

| Módulo / endpoint | Causa | Efecto antes de corregir | Prioridad | Estado | Pruebas | Release |
|---|---|---|---|---|---|---|
| Evaluación de Desempeño (pantalla y `/excel`) | C1, C3, C5 | HTTP 500 en temporada o año; 68 promedios mal redondeados | Crítica | **Publicado** `958b2b7` | `reportesPeriodosAmplios.test.js` | R1 |
| Matriz de Participación (pantalla y Excel) | C1, C3, C5 | HTTP 500; 67 promedios mal redondeados | Crítica | **Publicado** `958b2b7` | ídem | R1 |
| Reporte Deportivo `/export` (general) | C1, C3, C4 | Excel 200 con jurados, notas, monitoreo y cartillas vacíos en períodos amplios | Crítica | **Publicado** `4427e89` | `reporte-deportivo.integridad.test.js` | R2 |
| Reporte Deportivo `/export-detalle` | C1, C2, C3, C4 | Ídem, más **unas 1.150 filas de casos omitidas** (459 de 1.608 filas en la temporada) | Crítica | **Publicado** `4427e89` | ídem, más `reporte-deportivo.cartillas-multiples.test.js` | R2 |
| Reporte Directorio `/export-directorio` | C1, C3, C4 | 9 de 14 columnas incorrectas en la temporada (Jurado(s) vacío en 429 rodeos, "Resultado Alterado = No" en 156 alterados, Total Situaciones = 0, cartilla "—" en 372) | Crítica | **Publicado** `4427e89` | ídem, más `reporte-deportivo.cartillas-multiples.test.js` | R2 |
| Reporte Fin de Semana `/export-fin-semana` (3 hojas) | C1, C2, C3, C4 | Hojas 1 y 2 incompletas; en la hoja 3, un error histórico se mostraba como "Sin dato histórico comparable" | Crítica | **Publicado** `4427e89` | ídem, más `collerasComparativa.test.js` y `reporte-deportivo.colleras-comparativa.test.js` | R2 |
| Reporte Deportivo, pantalla (`GET /`) | C4 y desempate inestable | Paginación por fecha sin desempate: podía repetir u omitir rodeos de la misma fecha entre páginas | Media | **Publicado** `4427e89` | `reporte-deportivo.integridad.test.js` | R2 |
| Hoja de Vida, pantalla (`hojavida/:id`) | C1, C3, C4, C5 | "Comparación vs pares" vacía para **los 57 jurados**; demás secciones vacías ante cualquier error | Crítica | **Publicado** `4427e89` | `hojavida.integridad.test.js` | R2 |
| `services/situacionesEvaluacion` (compartido) | C1, C4 | Conteo **parcial** de situaciones si fallaba una página | Alta | **Publicado** `4427e89` (lanza siempre el error en todos sus consumidores) | `hojavida.integridad.test.js`, `evaluaciones.integridad.test.js` | R2 |
| `rodeos/contadores-pendientes` y listado `rodeos/?priorizar_pendientes` | C1, C4 | **Panel de pendientes en 0**: hoy oculta 5 designaciones, 9 cartillas de jurado, 231 de delegado, 1 corrección y 292 rodeos con notas pendientes; la priorización del listado no marca ninguno | Crítica | **Publicado** `66a4ffc` (hotfix) | `rodeos.pendientes.integridad.test.js` | Hotfix |
| `exportacion/rodeos` (Excel de rodeos) y filtros compartidos de Rodeos | C1, C3, C4 | Con filtros de estado del jurado/designaciones/cartillas: Excel **vacío** (0 de 452/417/41 filas); pre-consultas de filtros sin paginar y con errores ignorados | Alta | **Publicado** `6744f39` | `release3.integridadAdministrativa.test.js` | R3 |
| `reportes/evaluaciones/exportar`, `reportes/jurados/exportar` (CSV) | C1, C3, C4 | CSV 200 con **solo el encabezado** en 2026 (0 de 387 evaluaciones y 0 de 467 filas de jurados) | Alta | **Publicado** `6744f39` | `release3.integridadAdministrativa.test.js` | R3 |
| `dashboard/desempeno` | C1, C3, C4, C5 | Temporada/año: **0 notas** y promedios vacíos para las 76 personas; corte en 1000 asignaciones sin paginar; un promedio mal redondeado (6,075 → 6,07) | Alta | **Publicado** `6744f39` | `release3.integridadAdministrativa.test.js` | R3 |
| `reportes/bonos-por-persona` | C1, C3, C4 | HTTP 500 con el año 2026 (`.in()` de todas las asignaciones); bonos sin paginar | Media | Corregido **local** (R4, sin commit; pendiente de autorización) | `release4.crecimiento.test.js` | R4 |
| `reportes/evaluaciones`, `reportes/jurados` (pantallas) | C1, C4 | HTTP 500 con el año 2026 | Media | Corregido **local** (R4, sin commit; pendiente de autorización) | `release4.crecimiento.test.js` | R4 |
| `evaluaciones/` y `/exportar` (Análisis de Casos: listado, búsqueda, filtros) | C1, C3, C4 | Filtro de fechas y búsqueda: HTTP 500; exportación: HTTP 500; filtro "estado de respuesta": **0 / 300 en vez de 7 / 380** (error ignorado y corte en las 300 más recientes) | Alta | Corregido **local** (R4, sin commit; pendiente de autorización) | `release4.crecimiento.test.js` | R4 |
| Hoja de Vida `/exportar` y Portal del Jurado (`usuario/evaluaciones`) | C4 | Un fallo se mostraba como 0 situaciones, sin nota, "pendiente", 404 o 403 | Alta | **Publicado** `4427e89` | `hojavida.integridad.test.js`, `evaluaciones.integridad.test.js` | R2 |
| Propuestas de Designación (`cargarHistorialRecienteBatch`, listado, detalle, aplicar) | C1, C4 | "Modificar jurado" fallaba (URL de 16.684 caracteres en `notas_rodeo`); contadores `undefined` | Crítica | **Publicado** `1be903c` (hotfix) | `motorPropuestaDesignacion.historialReciente.test.js`, `propuesta-designacion.integridad.test.js` | Hotfix |
| `resolverTemporada` (Informe de Gestión, compartido) | C4 | La segunda consulta (temporada activa) ignora su error | Baja | Pendiente | — | R4 |
| Consultas del período sin paginar (otros módulos) | C3 | Truncamiento silencioso cuando `asignaciones` supere 1000 filas (unos 2 meses al ritmo actual) | Alta | Pendiente | — | R4 |
| Planilla de pagos `exportacion/resumen-mensual` — inclusión histórica | Regla de negocio, C4 | Excluía a las personas hoy inactivas: 14 designaciones pagables de 7 personas ($5.425.000 base, $4.868.883 líquido) | Alta | **Publicado** `c5d928d` | `exportacion.resumenMensual.historico.test.js` | Planilla |
| Planilla de pagos `exportacion/resumen-mensual` — rendimiento | C6 | 200 a 222 consultas y 33 a 37 s por mes | Media | Pendiente | — | R5 |
| `dashboard/desempeno` (personas) | Regla de negocio (aprobada) | Excluía a las personas hoy inactivas: 7 personas con salidas y notas en 2026 | Media | **Publicado** `6744f39` | `release3.integridadAdministrativa.test.js` | R3 |
| `rodeos/contadores-pendientes` y "Priorizar pendientes" **con filtros** | C1 | Con filtros de estado del jurado o cartillas respondían 500 | Media | **Publicado** `6744f39` | `release3.integridadAdministrativa.test.js` | R3 |
| Listado `rodeos/` (sin "Priorizar") **con filtros** de cientos de rodeos y búsqueda libre por jurado | C1 | HTTP 500 (preexistente) | Alta | Corregido **local** (R4, sin commit; pendiente de autorización) | `release4.crecimiento.test.js` | R4 |
| `historial-designaciones` (pantalla y exportar) | C6 | 27 consultas, 6 a 7 s | Baja | Pendiente | — | R5 |
| **Reportes financieros por agrupación**: `reportes/por-asociacion`, `por-club`, `por-tipo-rodeo`, `por-jurado`, `por-categoria-rodeo` y `exportacion/agregado` (Excel) | C1, C3, C4 | **Bonos en $0 en silencio** con el año completo (2026: $7.850.000 omitidos; en "por jurado" el líquido total quedaba $6.652.876 bajo). En el inventario del 02/12 figuraban como "sin problema" por un punto ciego del auditor (probaba con un solo jurado) | **Crítica** | Corregido **local** (R4, sin commit; pendiente de autorización) | `release4.crecimiento.test.js` | R4 |
| Sin problema detectado (auditoría dinámica del 2026-12-07, año 2026 completo, sin filtro por persona) | — | `reportes/resumen-mensual`, `detalle-jurado`, `detalle-asociacion`; `exportacion/bonos`, `pendientes`, `resumen-jurados`, `detalle-jurado`, `resumen-mensual`, `rodeos`; `bonos/`; `rodeos/` y contadores; `asignaciones/pendientes/lista`; `casos/`; `reporte-cartillas`; `reporte-movimiento-rienda`; `dashboard/`, `/desempeno`, `/salidas-matriz` (+Excel); `evaluacion-desempeno/` (+`/excel`); `evaluaciones/rodeos-disponibles`; `historial-designaciones` (+exportar); `hojavida/:id` (+exportar); `informe-gestion/datos`; todo el Reporte Deportivo | — | — | — | — |
| Portal del Jurado `usuario/resumen/desempeno` ("Mi desempeño") | C1, C3, C4, C5 | Promedio de categoría: asignaciones de los pares sin paginar y `.in()` creciente (categoría C: 257 de ~390); errores ignorados → "sin promedio" | Media | Corregido **local** (R4, sin commit; pendiente de autorización) | `release4.crecimiento.test.js` | R4 |
| Informe de Gestión `leerPaginado` (compartido) | C3 | Al superar 50.000 filas devolvía lo leído como completo | Baja | Corregido **local** (R4, sin commit; pendiente de autorización) | `release4.crecimiento.test.js` | R4 |
| `services/revisionesComision.cargarRevisiones` (compartido) | C1, C3 | `.in()` con todas las evaluaciones del listado/exportación; sin paginar | Media | Corregido **local** (R4, sin commit; pendiente de autorización) | `release4.crecimiento.test.js` | R4 |

### Verificación de la planilla de pagos (2026-12-02, solo lectura)
- **Montos exactos:** el Excel real de abril, mayo, septiembre, octubre y noviembre de 2026 coincide **al peso** con un cálculo SQL independiente, en filas, pago base, bonos, bruto, retención (15,25 %) y líquido.
- **Diferencia monetaria por regla de inclusión:** la planilla solo incluía a usuarios **activos hoy**. Al regenerar abril, mayo, septiembre u octubre faltaban **14 designaciones publicadas** de 7 personas que luego fueron desactivadas: **$5.425.000** de pago base y **$4.868.883** de líquido. Regla **aprobada el 2026-12-07** (ver "Planilla histórica" más abajo).
- **Riesgos latentes sin impacto hoy:**
  - `bono_aprobado` usa `monto_aprobado || monto_solicitado`, así que un bono `aprobado_auto` con monto solicitado distinto de 0 sumaría (hoy los 330 tienen monto 0);
  - las filas de designaciones rechazadas se exportarían con su pago base (hoy hay 0).

## Hotfix — Propuestas de Designación (`1be903c`, publicado 2026-12-07)
- **Síntoma:** "Modificar jurado" dejó de cargar candidatos; los contadores de la barra de revisión mostraban `undefined`.
- **Causa:** `cargarHistorialRecienteBatch` (motor de propuestas) consultaba `notas_rodeo` con un solo `.in()` (URL de 16.684 caracteres, C1). No estaba cubierto por `d91d53b`.
- **Corrección:** asignaciones y notas por lotes; orden en memoria por `created_at` (el id solo desempata); errores con prefijo funcional. Listado, detalle, eliminación y aplicación verifican sus errores. Los contadores de la barra se calculan con la misma función que los filtros (`prvConteoPorFiltro`). **Sin cambios en las reglas del motor.**
- **Validación (solo lectura):** 18/18 rodeos responden "Modificar"; candidatos idénticos a la referencia (el único cambio es el orden de descartados empatados, preexistente porque el motor carga `usuarios_pagados` sin orden). 13 de 31 pruebas nuevas fallan con el código anterior.

## Hotfix — Panel de pendientes (`66a4ffc`, publicado 2026-12-07)
- **Síntoma:** contadores del Panel de pendientes en 0 y priorización del listado de Rodeos sin marcas.
- **Causa:** C1 y C4 en `services/rodeosListado.js` (estadísticas, indicadores de adjuntos, notas, delegado rentado vigente, cartillas unificadas, nota del área deportiva).
- **Corrección:** lectura por lotes o paginada (`leerFilas`), orden por `created_at`, errores explícitos: los contadores muestran un error con "Reintentar" (código `PENDIENTES_NO_DISPONIBLES`) en vez de 0.
- **Validación:** contadores 7 / 11 / 251 / 1 / 307 idénticos a SQL independiente; priorización correcta en 50/50 filas. 4 de 15 pruebas nuevas fallan con el código anterior.

## Release 2 — Reporte Deportivo, Hoja de Vida y Portal del Jurado (`4427e89`, publicado 2026-12-07)
- **Alcance:** las 4 exportaciones y la pantalla del Reporte Deportivo, la Hoja de Vida (pantalla y exportación), el Portal del Jurado ("Mi historial de evaluaciones") y la comparativa de colleras del Informe de Gestión.
- **`situacionesEvaluacion.js` (servicio compartido):** se revisaron sus 4 consumidores. Ahora lanza el error siempre. "0 situaciones" queda reservado para la ausencia real de casos. El Portal del Jurado responde 500 con el motivo en `/historial` y `/:id/detalle-historial`. En el detalle, un fallo ya no se presenta como "no encontrada" (404) ni como "sin permiso" (403).
- **Integración:** se preparó en un worktree desde `origin/main` (`66a4ffc`) aplicando el parche, sin merge ni rebase. Se conservan ambos hotfixes. Publicado por fast-forward `66a4ffc..4427e89`.

### Cartillas de varios jurados (regla aprobada el 2026-12-07)
- **Hallazgo:** un rodeo de abril de 2026 tiene dos cartillas oficiales de dos jurados con designación vigente que discrepan en "Faltas" (No / Sí). El reporte mostraba solo la "primera" cartilla leída: primero según el orden físico y después según el UUID menor. La otra respuesta quedaba oculta.
- **Regla:**
  - Son cartillas oficiales las vigentes (`es_actual`), enviadas y de un jurado con designación vigente en el rodeo, con el mismo criterio que la columna "Jurado(s)". Quedan fuera los borradores, las reabiertas, las versiones anteriores y los jurados reemplazados o que rechazaron.
  - Si las cartillas coinciden, se muestra el valor una vez. Si difieren: `No (Jurado 1) / Sí (Jurado 2)`, en orden estable por nombre del jurado.
  - Una respuesta ausente se rotula "Sin respuesta"; nunca se interpreta como "No".
  - Nunca se elige una cartilla por UUID, fecha de envío ni orden de lectura.
- **Campos:** Hora de inicio, Serie de Campeones, Caseta, Faltas, Ganado fuera de peso y Movimiento a la rienda. Las descripciones, los detalles de ganado y rienda y las observaciones de todas las cartillas oficiales se conservan, rotulados con el jurado cuando hay más de una. La pantalla muestra un botón "Ver cartilla" por jurado.
- **Cálculos dependientes:** no hay fórmulas Excel, contadores ni filtros del backend sobre estas columnas. Los resaltados en rojo y los detalles usan "algún jurado informó…", así que un caso con faltas nunca queda excluido. El Informe de Gestión (`informeGestion/agregados.js`) ya agregaba con "algún Sí → Sí" y no cambia. **Limitación conocida:** en el filtro automático de Excel, un valor compuesto aparece como una opción propia; para encontrar todos los rodeos con faltas se debe filtrar por "contiene Sí".
- **Impacto en producción al publicar:** solo ese rodeo. No había cartillas enviadas de jurados sin designación vigente ni versiones vigentes duplicadas.

### Validación del Release 2 (producción, solo lectura, código exacto publicado)
- Suite completa: 225/225 suites, 5.069 pruebas.
- 20 exportaciones (5 períodos, desde un fin de semana hasta varias temporadas) y 57 Hojas de Vida: HTTP 200, sin errores de red.
- Temporada 2026–2027 (458 rodeos, 1.681 filas de Detalle): **26/26** huellas MD5 iguales a un cálculo SQL independiente, que también modela la regla de cartillas.
  - **Normalización de "Monitoreo" (Fin de Semana):** el reporte muestra el comentario del monitor "puro". Si el texto contiene el marcador heredado `Comentario del monitor:`, se toma lo que sigue a su **última** aparición; luego se quitan los espacios de los extremos, y un texto vacío queda como celda vacía. El SQL aplica la misma normalización.
- Hoja de Vida: **57/57** jurados iguales al SQL en total de rodeos, rodeos con nota, promedio, total de pagos y total de situaciones.
- Comparación celda a celda antes y después de la regla de cartillas: las únicas diferencias atribuibles a la regla son las del rodeo con cartillas discrepantes. El resto corresponde a 3 rodeos del 5 y 6 de diciembre editados en vivo durante la validación.
- Render sirve exactamente los archivos del commit. Los endpoints responden 401 sin sesión, lo que confirma que el backend está activo.

## Planilla histórica de pagos (`c5d928d`, publicado 2026-12-07)
- **Regla aprobada (2026-12-07):** las personas actualmente inactivas aparecen en las planillas de los meses en que tuvieron designaciones efectivamente pagables. Aplica a jurados y a delegados rentados.
- **Corrección propuesta:** `exportarResumenMensual` toma a las personas de las designaciones del mes (estado `activo`, fecha del rodeo dentro del mes), sin considerar su estado actual. Los montos siguen saliendo de `calcularResumenMensual`, sin cambios. Además:
  - la columna "Tipo" usa la función ejercida en la designación;
  - no se listan las filas que el cálculo oficial ya excluye de los totales (rechazadas);
  - los errores son explícitos;
  - las personas aparecen en orden estable por nombre.
- **Validación (producción, solo lectura):**
  - Abril, mayo, septiembre y octubre suman exactamente las **14 designaciones de 7 personas**: +$5.425.000 de base, +$320.000 de bonos, +$5.745.000 de bruto, +$876.117 de retención y **+$4.868.883 de líquido**.
  - Noviembre no cambia.
  - Ninguna fila anterior se pierde ni se altera, y no hay duplicados.
  - En las 14 designaciones, la tarifa histórica (valor diario × días) coincide con el pago base congelado.
  - La categoría y la función aplicadas coinciden con las actuales, y todas están publicadas.
  - Suite completa: 226/226 suites, 5.079 pruebas. 7 de 10 pruebas nuevas fallan con el código anterior.
- **Verificación previa a la publicación (datos actuales, solo lectura):** la versión publicada es la misma que se probó (base `4427e89`). Se repitió la comparación: 14 designaciones de 7 personas recuperadas, con +$5.425.000 de base, +$320.000 de bonos, +$5.745.000 de bruto, +$876.117 de retención y +$4.868.883 de líquido. Ninguna fila anterior se alteró y no hay duplicados. No hay designaciones rechazadas ni cambios de función en ningún mes. Las 2 personas que cambiaron de categoría dentro de noviembre muestran la categoría y la tarifa históricas de cada designación. `calculo.js` no se modificó y no hubo migraciones. Render redesplegó a las 16:37:47 GMT.
- **Decisiones del 2026-12-07:**
  - Se mantiene la regla vigente para las designaciones con aceptación "pendiente": son pagables, porque la persona pudo ejercer sin registrar la aceptación. Mejora futura, no implementada: advertir al generar una planilla que contenga designaciones pendientes de aceptación.
  - Esta corrección no cambia el porcentaje ni la metodología de retención, los redondeos, las tarifas, los bonos ni el cálculo del líquido. Esos temas quedan en el diagnóstico financiero complementario.
- **Estas diferencias no son deudas:** el sistema no registra pagos efectuados, porque no existe una tabla de pagos ni de liquidaciones. Determinar si esos montos se pagaron requiere información externa.
- **Hallazgos para decisión de negocio (sin cambios):**
  - Una de las 14 designaciones (mayo) tiene la aceptación en "pendiente". La regla vigente la considera pagable, porque solo excluye las rechazadas.
  - La retención es un único porcentaje actual (15,25 %, vigente desde el 02/04/2026), sin historial. Si cambia, las planillas de meses anteriores se recalcularán con el nuevo valor.
  - La planilla redondea la retención por fila, mientras que el cálculo oficial por persona redondea sobre el bruto agregado. Puede haber diferencias de pesos entre ambos.
  - Siguen vigentes los riesgos ya descritos: el monto de `aprobado_auto` y la recuperación `monto_aprobado || monto_solicitado`.

## Release 3 — Integridad administrativa (`6744f39`, publicado 2026-12-07)
- **Causa común:** C1 (`.in()` de cientos de IDs), C3 (lecturas sin paginar) y C4 (errores ignorados) en exportaciones y en el dashboard.
- **Cambios:**
  - `services/reportesEvaluacionTecnicaExport.js` (nuevo): carga completa de los CSV de Evaluaciones y Jurados.
  - `routes/admin/reportes.js`: las dos exportaciones usan esa carga y responden 500 sin archivo ante un error.
  - `routes/admin/dashboard.js`: `/desempeno` con paginación, lotes, personas inactivas en los indicadores históricos (la dotación activa `sin_salidas` sigue siendo solo de activos), campo informativo `activo` y redondeo exacto.
  - `services/rodeosListado.js`: pre-consultas de filtros completas y con errores explícitos; `construirConsultaRodeosFiltrada` y `leerRodeosFiltrados` (lectura por lotes o paginada, exclusión en memoria, orden fecha desc / id asc); `obtenerTodosLosIdsFiltrados` usa esa lectura.
  - `services/exportacion.js`: el Excel de Rodeos usa `leerRodeosFiltrados`.
  - `routes/admin/rodeos.js`: "Priorizar pendientes" lee la página por id.
  - Fixture `postgrestLimitado`: soporte de `is`, `ilike`, `not in` y `or`.
- **Validación en producción (solo lectura):**
  - CSV de Evaluaciones 2026: 387/387 líneas iguales al SQL independiente (MD5).
  - CSV de Jurados: 467/467 líneas iguales al SQL.
  - Dashboard año 2026: 83/83 personas iguales al SQL (salidas, evaluaciones, promedio), con 392 notas y promedio general 5,48.
  - Excel de Rodeos: conteos iguales al SQL con todos los filtros; los casos que ya funcionaban mantienen el mismo contenido y la misma secuencia de fechas (solo cambia el desempate entre rodeos de la misma fecha).
  - Contadores sin filtro: idénticos (458 / 7 / 10 / 249 / 1 / 307).
- **Pruebas:** 33 nuevas (27 fallan con el código anterior). Suite completa: 227/227 suites, 5.113 pruebas.
- **Decisiones aplicadas (2026-12-07):**
  - **CSV de Jurados, columna "Categoría":** ahora es la categoría **aplicada en cada designación** (`asignaciones.categoria_aplicada`): la categoría histórica congelada al designar, la misma usada para el pago. Antes era la categoría actual de la persona.
    - Confiabilidad en producción: 467/467 designaciones de jurado con valor (A, B o C) y 464/467 con un valor diario igual a la tarifa de esa categoría (las 3 restantes son valores medios o dobles de la misma categoría).
    - De las 63 designaciones (12 personas) en que difiere de la categoría actual, 53 se explican por un cambio de categoría registrado después del rodeo; 5 son de 2 personas sin historial de cambios registrado; y 5 son rodeos posteriores a un cambio que conservaron la categoría con la que fueron designados y pagados.
    - Sin dato, la celda queda vacía; nunca se usa la categoría actual como reemplazo. Único consumidor: el botón "Exportar CSV" de Reportes de Evaluación. Pendiente para el Release 4: la pantalla `reportes/jurados` sigue mostrando la categoría actual.
  - **Dashboard, categorías:** se mantiene la agrupación por categoría **actual** (mismo criterio que la Matriz de Participación), declarada en una nota metodológica en la pantalla y en el campo `metodologia` de la respuesta. Mejora futura: consultar por categoría actual o histórica.
  - **Alertas de sobre o subutilización (operativas):** excluyen a las personas hoy inactivas, y su umbral se calcula con el promedio de salidas de las personas **activas** de cada categoría. Es el mismo grupo de referencia que tenían antes del Release 3, cuando las inactivas no se cargaban, así que la metodología y los umbrales no cambian. Los indicadores históricos del período sí las incluyen. Las alertas "sin evaluar" y "nota baja" no cambian.
  - **Listado normal de Rodeos con filtros de cientos de rodeos:** el HTTP 500 **ya existía** en `origin/main` (los archivos de Rodeos no cambiaron entre `4427e89` y `fa00d9e`) y el Release 3 no lo empeora. El listado sin filtros y con filtros acotados queda idéntico byte a byte (5 casos). Es la prioridad 1 del Release 4.

## Diagnóstico financiero complementario
Propuesta en `docs/PROPUESTA-DIAGNOSTICO-FINANCIERO-2026-12-07.md` (no implementada): historial de porcentajes de retención con vigencia, registro de liquidaciones congeladas, unificación del redondeo y advertencias al generar planillas.

## Release 4 — Corrección preventiva y paginación (`85391e4`, publicado 2026-12-07)
Desde `6744f39`. Deploy en Render 2026-12-07 22:56 UTC. Validación final: 170/170 comprobaciones financieras contra SQL en 10 combinaciones de filtros; 8 combinaciones × 45 endpoints sin fallas reales. Suite: 229/229 suites, 5.147 pruebas.

### Cambios
- **Listado de Rodeos** (`routes/admin/rodeos.js`, `services/rodeosListado.js`):
  - Con listas de inclusión o exclusión, o con una búsqueda libre que coincide con más de 150 rodeos por jurado, el listado normal usa la misma lectura robusta que la exportación y los contadores (`leerRodeosDeConsulta`), cuenta el total exacto y lee solo la página por id.
  - Sin listas, pagina en la base con orden único (fecha desc, id asc). El id evita repetir u omitir rodeos de la misma fecha entre páginas.
  - La búsqueda en memoria usa la misma regla (ILIKE sobre club o asociación, o el jurado o delegado buscado).
- **Análisis de Casos** (`routes/admin/evaluaciones.js`): pre-consultas completas, candidatas paginadas, filtros de listas en memoria, orden único (`created_at` desc, id asc) y enriquecimiento por lotes. El filtro "estado de respuesta" considera **todas** las evaluaciones (antes las 300 más recientes) y la exportación incluye todas. Rodeo y analista se leen de sus tablas.
- **Comisión** (`services/revisionesComision.js`): `cargarRevisiones` lee por lotes y paginado.
- **Reportes** (`routes/admin/reportes.js`):
  - Las pantallas `/evaluaciones` y `/jurados` usan el mismo cargador que sus CSV (Release 3).
  - `/bonos-por-persona` lee las asignaciones paginadas y los bonos por lotes; asignación y rodeo se leen aparte.
  - `queryAsignaciones` y `agregarBonos` leen paginado y por lotes, con errores explícitos.
- **Excel agregado** (`routes/admin/exportacion.js`): mismos cambios en `_buildReportHelpers`.
- **Portal del Jurado, "Mi desempeño"** (`routes/usuario/resumen.js`): lecturas por lotes o paginadas, errores explícitos y redondeo exacto; misma regla de pares (activos de la misma categoría).
- **Informe de Gestión** (`informeGestion/cargaDatos.js`): `leerPaginado` lanza un error al alcanzar el máximo de páginas.
- **`consultaPorLotes.js`:**
  - `seleccionarPorLotes` detecta filas repetidas entre páginas cuando hay columna de orden.
  - Nueva `seleccionarPorCursor` (paginación por clave), disponible para adopción gradual.
- **Fixture `postgrestLimitado`:** `gt`.
- **Reglas de negocio:** ningún cambio. Tampoco hay migraciones.

### Validación (producción, solo lectura)
- **Auditoría dinámica** de 46 endpoints con el año 2026 completo y sin filtro por persona: la versión publicada (`6744f39`) tiene 11 con fallas (5 con HTTP 500 y 5 con HTTP 200 incorrecto en silencio). El Release 4 no tiene ninguna; los restantes requieren parámetros y se probaron con ellos.
- **Contra SQL independiente:**
  - Bonos por persona: total 592 y 524, montos de 2026 $7.850.000 aprobados y $1.025.000 pendientes, 146 aprobados de jurados.
  - Análisis de Casos: 387 en total y en 2026; 7 con respuestas y 380 sin ellas; búsqueda: 387; exportación: 387 filas.
  - Reportes de evaluaciones (387) y de jurados (467).
  - Reportes por agrupación: pago base $252.266.000 y bonos $7.850.000.
  - Listado de Rodeos: páginas 1, 3 y 5 iguales al SQL (fecha desc, id asc); búsqueda "a": 457.
- **Sin regresiones:** los casos que ya funcionaban dan los mismos totales y contenidos. En el listado de Rodeos cambia solo el desempate entre rodeos de la misma fecha; en bonos, solo el orden de las claves JSON.
- **Pruebas:** `release4.crecimiento.test.js` (27 pruebas; 22 fallan con el código anterior). Cubren 5.000 rodeos, más de 10.000 asignaciones, más de 3.000 evaluaciones y casos, 10.000 filas por cursor, concurrencia entre páginas y fallos intermedios. Suite completa: 228/228 suites, 5.141 pruebas.

### Consistencia de la paginación (evaluación)
- Cada página es una transacción distinta: ninguna utilidad entrega una "fotografía" única.
- `seleccionarPaginado` (offset) y `seleccionarPorLotes` detectan repetidos y verifican `count=exact`. Si los datos cambian durante la lectura, informan el error en vez de entregar un parcial.
- `seleccionarPorCursor` evita además que un borrado desplace las páginas: cada fila existente durante toda la lectura se lee una vez. Sigue informando como error si el total cambió.
- Para reportes que exijan consistencia total, la propuesta es una función SQL (RPC) de solo lectura en una transacción, por reporte. Requiere migración y autorización. **No se aplicó.**
- `seleccionarPaginado` no se reemplazó globalmente: tiene decenas de consumidores y simulaciones de prueba basadas en `range`. La adopción del cursor se propone gradual.

### Auditoría preventiva — clasificación
1. **Corregido** (Releases 1 a 4): todos los endpoints con HTTP 500 o con resultado silencioso detectados (ver tabla).
2. **Error confirmado pendiente:** ninguno en las rutas de lectura auditadas.
3. **Riesgo potencial (sin falla hoy; volumen acotado por entidad):**
   - Portal institucional y de Comisión: rodeos de una asociación (con errores verificados).
   - "Mi historial" del jurado: rodeos de una persona.
   - `admin/disponibilidad`: todas las personas (115 hoy; falla sobre ~390).
   - Acciones masivas de Rodeos con selección del usuario (`rodeo_ids`).
   - `bonos/regularizar`: asignaciones con km, en ruta de escritura; se propone pasarla a lotes.
   - Lecturas de `revisionesComision` acotadas a evaluaciones con revisiones.
   - Hay 348 desestructuraciones sin verificación de `error`, en su mayoría búsquedas por un id o resultados de escrituras. Se proponen como limpieza gradual, módulo por módulo.
4. **Sin problema detectado:** ver la tabla (auditoría dinámica sin filtro por persona).
5. **Decisiones de negocio aplicadas en el Release 4 (2026-12-07):**
   - **Designaciones rechazadas fuera de los cálculos financieros.** Mismo criterio que el cálculo oficial de pagos.
     - Aplica a: por asociación, por club, por tipo de rodeo, por categoría de rodeo (incluido el conteo de rodeos), detalle por asociación (la fila se conserva con montos en $0 y marcada `excluido`), Excel agregado, Excel de detalle por jurado (fila conservada con montos en $0) y bonos por persona.
     - "Por jurado" ya las excluía.
     - Las anuladas ya se excluían; los reemplazados no figuran porque el reemplazo reescribe la designación; las pendientes de aceptación siguen sumando.
     - Hoy hay 0 designaciones activas rechazadas en 2026 y **1 bono** de una designación rechazada, que deja de listarse: 592 → 591.
     - Pruebas sintéticas incluidas.
   - **Categoría actual o histórica.**
     - Administración, dotación, elegibilidad y propuestas usan la categoría actual.
     - Los registros por designación y los reportes financieros usan la histórica (`categoria_aplicada`).
     - La pantalla `reportes/jurados` lista registros por designación (igual que su CSV): ahora muestra la categoría **histórica**.
     - Los reportes financieros que filtran por categoría (`reportes/*`, Resumen por jurado) ya filtran por `categoria_aplicada`. Ningún reporte reasigna montos por la categoría actual: "por jurado" consolida por persona y muestra su categoría actual solo como rótulo.
   - **Comparaciones con pares (metodología documentada, sin cambios):**
     - Hoja de Vida, comparación de notas y percentil: todas las personas del mismo tipo, incluidas las inactivas (histórica).
     - Hoja de Vida, frecuencia comparada: activas, por categoría actual (operativa).
     - "Mi desempeño": activas de la misma categoría actual (operativa).
     - Evaluación de Desempeño y Matriz: universo de jurados activos (operativa). Pasar a "quienes participaron en el período" alteraría su metodología de evaluación: **queda como propuesta pendiente de autorización**.
     - Dashboard: indicadores del período con inactivas y alertas solo con activas (decisión del Release 3).
   - **Defectos de frontend preexistentes corregidos** (`evaluacion-reportes.html` y `evaluacion-dashboard.html`, desde abril de 2026):
     - Las páginas leían `{ data }` de una API que responde un arreglo, por lo que **siempre** mostraban "Sin resultados".
     - Leían campos inexistentes, así que nombre, casos, faltas, derivados, jurados y respuestas aparecían en "—" o 0.
     - Prueba: `frontend/js/evaluacionReportes.test.js` (falla con las páginas anteriores).
   - **Mejora menor registrada:** en Rodeos, un `temporada` que no es UUID responde 500 explícito; debería responder 400. La interfaz siempre envía el UUID.
- **Diagnóstico financiero:** se mantiene como propuesta independiente (`docs/PROPUESTA-DIAGNOSTICO-FINANCIERO-2026-12-07.md`). Se registraron $25 adicionales en el cálculo por designación y $40 menos en el cálculo por persona y período, entre abril y noviembre de 2026; son diferencias de cálculo, no diferencias de pagos realizados. Metodología de referencia aprobada: retención por persona y mes. **Sin cambios autorizados.**

## Lecturas críticas P0 (`7132de5`, publicado 2026-12-08)

### Qué cambia
Había **14 lecturas en 8 flujos** cuyo error se ignoraba antes de una escritura. Un fallo de consulta se interpretaba como "no existe" o "sin conflicto", y la operación seguía. Ahora la operación se detiene **sin escribir** y el usuario recibe un mensaje comprensible; el detalle técnico queda solo en el log del servidor.

Flujos corregidos:
- creación manual de designaciones (disponibilidad y cruce de fechas);
- resolución de pendientes de importación (rodeo duplicado y designación sin marcar);
- finalizar evaluación (casos, respuestas y descuentos; antes podía resolver todo como "sin descuento");
- bono duplicado y cambio de kilómetros en el Portal del Jurado;
- búsqueda de rodeo existente en la importación;
- Delegado Rentado vigente en el portal institucional.

### Pruebas
- 19 pruebas con fallos inyectados (incluidas 2 en las pruebas de rodeos institucionales) y controles de "lectura exitosa sin filas" frente a "lectura fallida".
- La importación tiene una prueba estructural: probarla en ejecución requiere un archivo Excel completo.
- Suite: 231/231 suites.

### Escritura parcial documentada
En "finalizar", si falla la actualización de un caso a mitad del proceso:
- los casos ya actualizados quedan resueltos con su resolución correcta;
- la evaluación no se cierra;
- el reintento completa el resto.

### Verificación del deploy
- Render desplegó los archivos el 2026-12-08 a las 04:03:00 UTC (encabezado `Last-Modified`).
- `/api/health` responde ok y `api.js` coincide con el commit.
- Las rutas responden 401 sin sesión, lo que **no** demuestra que el cambio funcione. Falta una prueba con sesión real.

## Release 5 — Rendimiento (`6ec7d3e`, publicado 2026-12-08)
Integrado sobre `7132de5` en un worktree nuevo, aplicando el parche **sin conflictos**. Los archivos P0 quedaron idénticos, y en `evaluaciones.js` solo cambia la lectura por lotes. Render desplegó a las 04:38:53 UTC.

### Diagnóstico
- El tiempo en la base es de milisegundos (EXPLAIN: auditoría de 150 designaciones en 2 ms; resumen mensual de una persona en 0,8 ms).
- El costo estaba en los **viajes de red en secuencia** (~156 ms cada uno, medido localmente) y en el **volumen transferido**, no en la falta de índices.

### Cambios
Sin cambios de reglas ni de consultas de datos.

- **`consultaPorLotes.js`:**
  - `mapConcurrente(items, limite, fn)` conserva el orden de entrada y es todo o nada: ante un error no inicia trabajo nuevo, las tareas en curso terminan y sus resultados se descartan.
  - `seleccionarPorLotes` acepta `concurrencia` (por defecto 1, el comportamiento anterior).
- **Tope global por proceso:** `LIMITE_GLOBAL_CONSULTAS_PARALELAS`, 24 por defecto.
  - Acota la concurrencia **acumulada** de varias peticiones, con cola FIFO.
  - Solo aplica a lecturas en paralelo; las secuenciales no esperan cupo.
  - El paralelismo anidado no vuelve a pedir cupo (`AsyncLocalStorage`), así que no puede bloquearse.
  - El cupo se libera siempre.
- **Planilla:** hasta 12 personas en paralelo con la **misma** función oficial `calcularResumenMensual` (`calculo.js` sin cambios). Las filas salen en el mismo orden.
- **Historial de Designaciones:**
  - 3 etapas de red en vez de 5;
  - de `explicacion_json` y `metricas_json` se leen solo los subcampos usados, reconstruyendo la misma forma de objeto (1,3 MB → ~90 KB por temporada);
  - la auditoría se lee en lotes de 75 IDs, con 8 en paralelo.
- **4 lotes en paralelo:** Reporte Deportivo, Análisis de Casos, Evaluación de Desempeño, Matriz, Rodeos, Reportes y exportaciones de Evaluación Técnica.

### Exactitud y rendimiento
Ejecución local contra producción, solo lectura. Para cada caso se ejecutó la versión publicada `85391e4` e inmediatamente la integrada, con las mismas entradas. Una medición en frío y dos en caliente; tiempos en ms.

| Caso | Antes (frío / caliente, ms) | Release 5 (frío / caliente, ms) | Mejora | Consultas antes → R5 | Resultado |
|---|---|---|---|---|---|
| planilla · 2026-04 | 29519 / 26666 | 4332 / 3315 | 88 % | 162 → 162 | idéntico (MD5) |
| planilla · 2026-05 | 21914 / 22076 | 3650 / 2757 | 88 % | 138 → 138 | idéntico (MD5) |
| planilla · 2026-09 | 27361 / 27186 | 3982 / 3220 | 88 % | 174 → 174 | idéntico (MD5) |
| planilla · 2026-10 | 32017 / 31417 | 4207 / 3496 | 89 % | 195 → 195 | idéntico (MD5) |
| planilla · 2026-11 | 36064 / 35498 | 4040 / 3703 | 90 % | 195 → 195 | idéntico (MD5) |
| planilla · 2026-12 | 24327 / 23973 | 3218 / 2935 | 88 % | 150 → 150 | idéntico (MD5) |
| historial · exportar | 6264 / 5781 | 2991 / 2467 | 57 % | 27 → 36 | idéntico salvo hora de generación (fila a fila) |
| historial · temporada | 6938 / 5222 | 2558 / 1654 | 68 % | 27 → 36 | idéntico (MD5) |
| casos · buscar | 1913 / 1236 | 2453 / 1258 | sin cambio (-2 %) | 14 → 14 | idéntico (MD5) |
| casos · exportar | 7400 / 5904 | 3386 / 2556 | 57 % | 40 → 40 | idéntico (MD5) |
| casos · fechas | 2022 / 1293 | 2240 / 1326 | sin cambio (-3 %) | 12 → 12 | idéntico (MD5) |
| casos · resp_con | 8649 / 7028 | 3240 / 2473 | 65 % | 40 → 40 | idéntico (MD5) |
| casos · resp_sin | 8020 / 8240 | 3560 / 2472 | 70 % | 40 → 40 | idéntico (MD5) |
| deportivo · detalle | 10664 / 10414 | 5910 / 5555 | 47 % | 49 → 49 | idéntico (MD5) |
| deportivo · directorio | 7818 / 6142 | 3666 / 3366 | 45 % | 37 → 37 | idéntico (MD5) |
| deportivo · export | 8293 / 7843 | 4005 / 3620 | 54 % | 37 → 37 | idéntico (MD5) |
| deportivo · finde | 13448 / 13088 | 6050 / 5343 | 59 % | 52 → 52 | idéntico (MD5) |
| desempeno · anio | 5828 / 5129 | 2127 / 1803 | 65 % | 20 → 20 | idéntico (MD5) |
| matriz · anio | 4873 / 2842 | 1722 / 1067 | 62 % | 10 → 10 | idéntico (MD5) |
| dashboard · desempeno | 2242 / 1976 | 3343 / 1720 | 13 % | 7 → 7 | idéntico (MD5) |
| rodeos · contadores | 4130 / 3111 | 1691 / 1298 | 58 % | 53 → 53 | idéntico (MD5) |
| rodeos · export | 3772 / 2481 | 1798 / 1368 | 45 % | 61 → 61 | idéntico (MD5) |
| reportes · por-jurado | 2352 / 2461 | 1433 / 1448 | 41 % | 6 → 6 | idéntico (MD5) |
| reportes · resumen | 2382 / 2038 | 2310 / 2006 | sin cambio (2 %) | 6 → 6 | idéntico (MD5) |
| informe · datos | 6630 / 5559 | 7005 / 6655 | ruido (ver nota) | 51 → 51 | código idéntico; cambia por la marca de tiempo |

- **Planilla:** abril, mayo, septiembre, octubre, noviembre y diciembre son **idénticos** (MD5 del contenido de cada celda). Eso incluye filas, montos, pagos base, bonos, retenciones, líquidos, categorías históricas, reglas de inclusión y las 14 designaciones de las 7 personas recuperadas.
- **Exportación del Historial:** 3.813 filas idénticas, salvo la línea "Generado: <hora>" de cada hoja.
- **Informe de Gestión:** no usa ningún archivo modificado. Su huella cambia entre ejecuciones de una misma versión por la marca de tiempo. El −20 % de esa corrida es ruido de red: al repetirlo alternando versiones, ambas dieron ~5,4 s.
- **Reportes "resumen":** el −11 % informado antes no se reproduce con mediciones alternadas (2,0 s en ambas). Era ruido y el módulo se mantiene.
- **Objetivos:**

  | Pantalla | Objetivo | Resultado (caliente) |
  |---|---|---|
  | Planilla | < 5 s | 2,9–3,7 s, **cumplido** |
  | Historial en pantalla | < 2 s | 1,65 s, **cumplido** |
  | Exportación del Historial | — | 2,5 s |
  | Análisis de Casos | < 4 s | 2,5–2,6 s, **cumplido** |

- **Medición:** los tiempos son locales contra producción. En Render los determina la latencia Render → Supabase, que no se midió con una sesión real.

### Concurrencia
Pruebas locales con datos sintéticos de 5.000 rodeos y latencia simulada de 15 ms. Sin pruebas de estrés sobre Supabase ni Render.

| Escenario | 1 | 5 | 10 | 20 peticiones simultáneas |
|---|---|---|---|---|
| Reporte por asociación: tiempo total | 0,7 s | 1,1 s | 2,2 s | 4,1 s |
| Consultas en curso (máximo) | 4 | 20 | 28 | 38 |
| Uso del tope global (máximo) | 4 | 20 | 24 | 24 |
| Heap adicional (pico) | 53 MB | 61 MB | 85 MB | 102 MB |

- **Sin el tope global:** 20 peticiones habrían tenido hasta 80 lecturas por lotes en curso en el reporte por asociación, y hasta unas 500 en el Historial.
- **Resultados:** idénticos a los de una petición aislada en los 4 escenarios (reporte por asociación, bonos por persona, Rodeos y Análisis de Casos) y en todos los niveles.
- **Fallo intermedio:** con un fallo en una de 20 peticiones simultáneas, solo esa responde 500; las otras 19 son exactas y el cupo queda libre.
- **Paralelismo previo al Release 5:** Rodeos y Análisis de Casos ya tenían paralelismo propio (`Promise.all` de lecturas secuenciales, por ejemplo 7 consultas por petición en Análisis de Casos) que **no pasa por el tope**. Con 20 peticiones llega a 140 consultas en curso. No es un cambio del Release 5; queda registrado como riesgo de mantenimiento.
- **Capacidad de Render:** el plan y la memoria disponibles no se midieron, así que esto es una estimación. El pico de heap observado (~100 MB con 20 reportes simultáneos sobre un volumen 10 veces mayor al actual) está dentro de lo que suele ofrecer una instancia de 512 MB. El riesgo de memoria mayor está en exportaciones grandes simultáneas (Historial, Reporte Deportivo de detalle), que ya existía antes del Release 5.

### Pruebas y auditoría
- **Suite de la versión integrada:** 234/234 suites, 5.202 pruebas. Incluye P0, Release 5, concurrencia, crecimiento con 1.000, 5.000 y 10.000 rodeos, fallos intermedios y exactitud de reportes.
- **Auditoría de endpoints:** 47 endpoints con 200 en la versión publicada y en la integrada, sin errores ni URL de más de 15 KB. Incluye los que antes no se evaluaban:
  - `evaluacion-desempeno/excel` (la ruta `/exportar` no existe);
  - `reportes/detalle-asociacion` con asociación;
  - `exportacion/agregado` con los 3 tipos.

## Hotfix P0 adicional (`0f5539f`, publicado 2026-12-08)
La revisión manual de las 68 lecturas P1 y de 16 lecturas `{ count }` que el inventario no detectaba encontró **4 defectos P0 nuevos**. Ahora, en cada caso, la operación se detiene **antes de escribir**:

- **Cerrar ciclo en modo apelación:** sin jurados o respuestas leídos, los casos se resolvían como "aceptados" ignorando rechazos reales.
- **Aprobar evaluación:** sin respuestas leídas, la sincronización resolvía casos como "confirmados" ignorando las decisiones del analista.
- **Km desde administración:** se creaba un segundo bono.
- **Quitar asignación de capacitación:** se borraban **en cascada** los intentos de prueba.

**Escrituras intermedias:** si falla una en el cierre de ciclo o en la sincronización previa a aprobar, no se cierra el ciclo ni se publica.
- **No hay atomicidad:** cada escritura es una transacción independiente.
- **Si falla a mitad:** las escrituras ya hechas quedan correctas y el proceso se puede reintentar.

**Pruebas y deploy**
- 15 pruebas (10 fallan con el código anterior). Suite: 235/235.
- Render desplegó el 2026-12-08 a las 12:49:41 UTC.

**Bonos con solicitudes simultáneas:** el riesgo **no está cubierto**. Dos solicitudes al mismo tiempo pueden crear dos bonos porque la base no tiene restricción única. La migración propuesta (índice único parcial) está en `docs/PROPUESTA-INDICES-RPC-2026-12-07.md` y **requiere autorización**.

## Correcciones P1 (`6bc4cc8`, publicado 2026-12-08)
Integradas sobre `0f5539f` sin conflictos; todas las verificaciones P0 se conservan.

- **Ciclos:**
  - no se cierran sin haber leído derivados, casos visibles, totales y pendientes del analista;
  - no se abren sin la configuración de plazos ("sin configuración activa" se comporta igual que antes).
- **Cerrar el ciclo cuando no quedan casos (5 lugares):** solo si la lectura fue exitosa.
- **Autopublicación:** un conteo fallido nunca se toma como 0.
- **Decisión del comité:** no devuelve la evaluación a "en proceso" sin contar los derivados.
- **Eliminación definitiva (reclasificada a P0):**
  - un paso fallido borraba la auditoría y los comentarios de una evaluación que seguía existiendo;
  - ahora se verifica cada borrado, se detiene en el paso fallido y **nunca informa éxito**;
  - es repetible.
- **Propuestas:** no se sobrescribe `metricas_json` de una fila sin haberla leído.
- **Excel de bonos y de pendientes:** completos (paginados, sin corte en 1.000) o error.

Sin cambios en reglas de negocio, plazos, fórmulas ni permisos.

**Pruebas y deploy**
- 25 pruebas (19 fallan con el código anterior). Suite: 236/236 suites, 5.242 pruebas.
- Render desplegó el 2026-12-08 a las 12:57:12 UTC.

## Revisión del impacto histórico (2026-12-08, solo lectura en producción)

### Evaluaciones
- **Las 24 abiertas en modo apelación** son **borradores** del 24 y 25 de abril de 2026, sin casos y sin ciclos cerrados. Nunca pasaron por los flujos defectuosos.
- **Cierre de ciclo en modo apelación.**
  - **Huella buscada:** casos resueltos con rechazos que el analista nunca revisó, o casos "aceptados" sin ningún registro de respuesta.
  - **Resultado:** ninguno. Los 36 casos resueltos en modo apelación tienen registros de respuesta. Los 22 casos "aceptado" o "incompleto" no tienen rechazos, y los 10 casos resueltos "sin descuento" son informativos.
- **Sincronización antes de aprobar y "finalizar".**
  - **Huella buscada:** resoluciones contradictorias con las decisiones registradas sobre los rechazos.
  - **Resultado:** los 14 casos resueltos con rechazos son **coherentes**. En todos, el analista rechazó la apelación con descuento final 1 y la resolución es "interpretativa_confirmada", en 7 evaluaciones publicadas.
- **Modo descuento automático:** no tiene respuestas de jurados, así que los defectos de lectura de respuestas no le aplican.

### Bonos
- Hay 4 designaciones con 2 bonos. En todas, uno es `desvinculado_por_cambio_designacion` (el titular anterior de un reemplazo) y el otro es el vigente: es legítimo.
- **No hay designaciones con más de un bono activo.**

### Capacitación
- Las eliminaciones de asignaciones de capacitación **no se auditan**: no hay registros en `auditoria`.
- Según las estadísticas de la base (~252 días) se borraron 370 asignaciones, 347 intentos y 20.059 respuestas.
- En el mismo período se borraron 5 pruebas, 334 personas y 139 preguntas. Todas arrastran asignaciones, intentos o respuestas **en cascada** de forma legítima.
- **Limitación:** el defecto solo actuaba si fallaba la consulta de conteo y no deja huella consultable. No hay evidencia suficiente para atribuir ni para descartar que se perdiera algún intento por esta causa.

### Conclusión
- No se detectaron registros afectados en evaluaciones ni en bonos.
- En capacitación, la ausencia de auditoría impide concluir.
- No se modificó ningún dato.

## Validación final (2026-12-08, `origin/main` = `6bc4cc8`)
- **Commits incluidos:** los 13 del plan (`958b2b7` … `6bc4cc8`).
- **Sin cambios desde `85391e4`:** `calculo.js`, el motor de propuestas y `database/`. No se aplicaron migraciones.
- **Pruebas automatizadas:** 236/236 suites, 5.242 pruebas.
- **Auditoría** (ejecución local contra producción, solo lectura): 47 endpoints con 200, sin errores ni URL de más de 15 KB.
- **Exactitud financiera** (local contra producción, versión base e inmediatamente la definitiva): las planillas de abril, mayo, septiembre, octubre, noviembre y diciembre de 2026 dan huellas MD5 **idénticas**, las mismas de toda la etapa. Tiempos de 2,8 a 4,0 s, frente a 26–38 s antes.
- **Release 5:** las optimizaciones se mantienen (Historial 1,6 s; Análisis de Casos 1,3–3,4 s).
  - Los módulos cuya huella cambió durante el día (Reporte Deportivo export, Desempeño, Matriz, Rodeos) se repitieron alternando versiones y dieron huellas **idénticas**. Los cambios se deben a datos nuevos de producción.
- **Render** (verificación directa): cada deploy se confirmó con el encabezado `Last-Modified`, `/api/health` y el `api.js` servido.
- **Sin sesión real:** las respuestas 401 no son prueba funcional. La validación funcional queda en `docs/CHECKLIST-VALIDACION-FUNCIONAL-2026-12-08.md`.

## Riesgos residuales y mantenimiento progresivo
- **Lecturas sin verificación de error:** 259 P2 y 38 P3 de tipo `{ data }`, y 10 P2 de tipo `{ count }`. Inventariadas, sin refactorización masiva.
- **Concurrencia:** el tope global de 24 se aplica a las lecturas en paralelo del Release 5. **No todas las consultas del servidor están limitadas a 24.**
  - Rodeos y Análisis de Casos conservan paralelismo propio, anterior al Release 5 (`Promise.all`), que no pasa por el tope (hasta 140 consultas en curso con 20 peticiones simultáneas en pruebas locales).
  - No hay evidencia de saturación real. Se incorporará gradualmente al tope.
- **Bonos simultáneos:** posibles hasta aplicar el índice único parcial, que requiere autorización.
- **Filtro de temporada inválido:** responde 500 en lugar de 400.
- **Índice `auditoria (tabla, registro_id)`:** evaluación futura.
- **RPC de solo lectura** para reportes que requieran consistencia transaccional: propuesta, no autorizada.
- **Capacitación:** las eliminaciones no se auditan; se recomienda registrarlas.
- **Pendientes, sin implementar:** diagnóstico financiero (retención única sin historial y redondeo por fila frente a por persona) y módulo de liquidaciones mensuales.

## Estado del plan
- La **implementación técnica** del plan de estabilización está **finalizada**: todos los P0 y P1 confirmados están corregidos y publicados, y no quedan defectos críticos confirmados sin corregir.
- El **cierre funcional** queda pendiente de las pruebas desde los portales reales (checklist).

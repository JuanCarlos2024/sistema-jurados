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

## Inventario de endpoints afectados (estado al 2026-12-07)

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
| `exportacion/rodeos` (Excel de rodeos) | C1, C4 | 14 consultas fallidas ignoradas | Alta | Pendiente | — | R3 |
| `reportes/evaluaciones/exportar`, `reportes/jurados/exportar` | C1, C4 | Excel 200 pese a consultas fallidas | Alta | Pendiente | — | R3 |
| `dashboard/desempeno` | C1, C4 | Notas como "sin registrar" | Alta | Pendiente | — | R3 |
| `reportes/bonos-por-persona` | C1 | HTTP 500 | Media | Pendiente | — | R4 |
| `reportes/evaluaciones`, `reportes/jurados` | C1 | HTTP 500 | Media | Pendiente | — | R4 |
| `evaluaciones/` y `/exportar` (búsqueda e historial) | C1 | HTTP 500 | Alta | Pendiente | — | R4 |
| Hoja de Vida `/exportar` y Portal del Jurado (`usuario/evaluaciones`) | C4 | Un fallo se mostraba como 0 situaciones, sin nota, "pendiente", 404 o 403 | Alta | **Publicado** `4427e89` | `hojavida.integridad.test.js`, `evaluaciones.integridad.test.js` | R2 |
| Propuestas de Designación (`cargarHistorialRecienteBatch`, listado, detalle, aplicar) | C1, C4 | "Modificar jurado" fallaba (URL de 16.684 caracteres en `notas_rodeo`); contadores `undefined` | Crítica | **Publicado** `1be903c` (hotfix) | `motorPropuestaDesignacion.historialReciente.test.js`, `propuesta-designacion.integridad.test.js` | Hotfix |
| `resolverTemporada` (Informe de Gestión, compartido) | C4 | La segunda consulta (temporada activa) ignora su error | Baja | Pendiente | — | R4 |
| Consultas del período sin paginar (otros módulos) | C3 | Truncamiento silencioso cuando `asignaciones` supere 1000 filas (unos 2 meses al ritmo actual) | Alta | Pendiente | — | R4 |
| Planilla de pagos `exportacion/resumen-mensual` — inclusión histórica | Regla de negocio, C4 | Excluía a las personas hoy inactivas: 14 designaciones pagables de 7 personas ($5.425.000 base, $4.868.883 líquido) | Alta | **Publicado** `c5d928d` | `exportacion.resumenMensual.historico.test.js` | Planilla |
| Planilla de pagos `exportacion/resumen-mensual` — rendimiento | C6 | 200 a 222 consultas y 33 a 37 s por mes | Media | Pendiente | — | R5 |
| `dashboard` (carga de usuarios) | Regla de negocio | Carga solo usuarios activos: una persona hoy inactiva puede faltar en estadísticas de períodos pasados | Media | Pendiente (hallazgo 2026-12-07) | — | R3 |
| `historial-designaciones` (pantalla y exportar) | C6 | 27 consultas, 6 a 7 s | Baja | Pendiente | — | R5 |
| Sin problema detectado | — | `reportes/resumen-mensual`, `detalle-jurado`, `por-*`; `exportacion/bonos`, `pendientes`, `resumen-jurados`, `detalle-jurado`; `bonos/`; `rodeos/` (página); `asignaciones/pendientes/lista`; `reporte-cartillas`; `reporte-movimiento-rienda`; `informe-gestion/datos` | — | — | — | — |
| No evaluado | — | `reportes/detalle-asociacion`, `casos/`, `exportacion/agregado` (requieren parámetros específicos) | — | — | — | R4 |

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

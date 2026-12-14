# Reporte Fin de Semana: hoja «Colleras completas» renovada y nueva hoja «Gráficos de temporada»

Fecha: 14/12/2026 · Endpoint: `GET /admin/reporte-deportivo/export-fin-semana` (botón «Reporte Fin de Semana», `exportarFinSemana()`).

## Qué cambia

El Excel pasa de 3 a 4 hojas. Las dos primeras («Reporte Fin de Semana» y «Detalle») no cambian.

| Hoja | Contenido |
|---|---|
| 3. Colleras completas | Título con el **total oficial** publicado por la fuente y la fecha real de consulta (Chile). Resumen con Total, Norte, Centro y Sur. Ya no muestra Centro Norte ni Centro Sur. Si la suma de las zonas difiere del total oficial, se informa la diferencia. Incluye la nota de información provisional, la comparativa entre temporadas con la fecha efectiva de cada medición, las **fechas pendientes de la temporada** y los **Clasificatorios y el Campeonato Nacional**. |
| 4. Gráficos de temporada | Resumen ejecutivo (rodeos y colleras acumulados, actual frente a la temporada anterior a fecha equivalente) y rodeos del fin de semana seleccionado. Contiene **3 gráficos nativos de Excel** (columnas, curva de rodeos y curvas de colleras) vinculados a tablas de datos ubicadas debajo de ellos. |

Los demás reportes no se modifican: el Reporte Deportivo, el Detalle, el Reporte Directorio y el Informe de Gestión.

## Reglas implementadas

- **Corte de rodeos** (`services/reporteFinSemana/periodoDeportivo.js`): el corte es el último día de rodeo (sábado, domingo o feriado) dentro del rango seleccionado, sin pasar de hoy.
  - Si no hay filtro de fechas, se usa el último fin de semana finalizado.
  - Un feriado anterior al fin de semana (por ejemplo, el 08/12) no reemplaza el cierre del fin de semana seleccionado.
  - El corte histórico se calcula con `desplazarFechaEquivalente()`: 13/12/2026 → 14/12/2025.
- **Rodeos acumulados**: se usan los mismos criterios del Informe de Gestión, con `serieRodeosAcumulados()`. Se cuentan los rodeos `activos` desde `temporadas.fecha_inicio` hasta el corte. Se excluyen los rodeos anulados, los marcados con `es_prueba` y los programados después del corte. La temporada anterior se mide con `historico_rodeos_temporada`.
- **Colleras**: se hace una sola consulta a la fuente externa por descarga y ese mismo total oficial alimenta el título, el resumen, la comparativa y los gráficos 1 y 3. Para las mediciones históricas se usan `construirComparativaColleras()` y `serieCollerasAcumuladas()`, que solo consideran mediciones confirmadas, aplican la tolerancia de ±7 días de `config.js` y no interpolan.
- **Fechas pendientes** (`fechasPendientes.js`): cada sábado y domingo consecutivos cuentan como una fecha. Cada feriado de lunes a viernes cuenta como una fecha adicional.
  - Se usa `calcularFeriadosChile()` y se aplican los traslados legales que esa función no contempla (leyes 19.668, 20.299 y 20.215). La función compartida no se modificó porque la usan las designaciones.
  - No se usa `calcularBloqueRodeo()`.
- **Calendario por temporada** (`calendarioTemporadas.js`): contiene el último fin de semana de la temporada regular, separado de `temporadas.fecha_fin`, y los Clasificatorios y el Nacional. Si una temporada no tiene entrada, la hoja muestra «Calendario pendiente de confirmación» o informa que el fin de la temporada regular no está configurado.
- **Gráficos** (`graficosOoxml.js`): ExcelJS 4.4 no genera gráficos. Se agregan las partes DrawingML al paquete que produce ExcelJS (`xl/charts`, `xl/drawings`, relaciones y `[Content_Types]`).
  - El gráfico 1 muestra etiquetas en las cuatro barras, en negrita y rojo oscuro (`8B0000`).
  - Los gráficos 2 y 3 muestran solo la etiqueta del último punto de cada serie. Las etiquetas cercanas se separan con un desplazamiento manual para que no se superpongan.
- **Integridad**: la descarga es solo de lectura. Todas las lecturas se paginan por `id` con `count=exact`.
  - Si falla cualquier consulta, se responde 500 y no se genera ningún archivo.
  - La ausencia real de históricos se muestra como «Sin dato histórico comparable» y nunca como 0.
  - Una fecha de filtro inválida responde 400.
  - Se corrigió en `resolverTemporada()` una lectura que no verificaba `error`.

## Verificación

### Pruebas automatizadas

| Suite | Resultado |
|---|---|
| `services/reporteFinSemana/*.test.js` (fechas pendientes, período deportivo, datos de temporada con `postgrestLimitado`, más de 1000 filas y fallos en páginas intermedias) | 36/36 |
| `routes/admin/reporte-deportivo.export-fin-semana.graficos.test.js`: flujo real de la ruta con la fecha fijada al 14/12/2026, libro releído con ExcelJS y JSZip | 26/26 |
| Pruebas existentes del Reporte Deportivo, actualizadas de 3 a 4 hojas y a la nueva hoja de colleras | aprobadas |
| Backend completo (`npx jest`) | 240 suites, 5.304 pruebas aprobadas, 0 fallas |

### Ejecución local contra producción (solo lectura)

Se ejecutó el handler real del endpoint con el fin de semana 12–13/12/2026. Se contrastó con conteos independientes (`count=exact`):

| Valor | Reporte | Consulta independiente |
|---|---|---|
| Rodeos realizados 2026-2027 (01/04–13/12/2026) | 451 | 451 (se excluyen 3 de prueba, 43 no activos y 31 programados) |
| Rodeos 2025-2026 a fecha equivalente (02/04–14/12/2025) | 458 | 458 |
| Rodeos del fin de semana 12–13/12/2026 | 25 | 25 |
| Colleras: total oficial / Norte / Centro / Sur | 176 / 63 / 61 / 49 | fuente oficial (la suma de las zonas es 173; la diferencia se informa) |
| Colleras 2025-2026 a fecha equivalente | 178 (medición del 08/12/2025; equivalente al 15/12/2025) | `historico_colleras_medicion` |
| Fechas pendientes al 14/12/2026 | 12 (3 + 6 + 3) | ejemplo de validación |

### Apertura en Microsoft Excel 16

El archivo se abrió en Excel 16 mediante COM con estos resultados:

- 4 hojas y 3 gráficos.
- Las fórmulas `=SERIES(...)` apuntan a las tablas de la hoja 4.
- Etiquetas visibles: 451, 458, 176 y 178 en las barras; solo el último punto en cada curva.
- Excel no generó ningún registro de reparación (`%TEMP%\error*.xml`).
- Hipervínculos del Detalle conservados: 76 con filtro y 1.702 sin filtro.

## Limitaciones conocidas

- Los feriados extraordinarios o legales que no son de fecha fija y no están contemplados (por ejemplo, elecciones o leyes especiales de un año) no aparecen en el conteo de fechas pendientes. El Día de los Pueblos Indígenas se toma como el 21/06, igual que en `calcularFeriadosChile()`.
- La curva actual de colleras solo tiene los puntos reales disponibles (snapshots registrados y el dato en vivo). La descarga no registra snapshots nuevos porque es una operación de solo lectura.
- Para una temporada nueva hay que agregar su entrada en `calendarioTemporadas.js`.

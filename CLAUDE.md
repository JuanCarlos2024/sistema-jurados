# Sistema de Jurados — Reglas permanentes

Reglas aprobadas tras los incidentes del 25/11/2026 y del 02/12/2026 (ver `docs/INCIDENTE-2026-11-25-DRYRUN-CABECERAS.md` y `docs/INCIDENTE-2026-12-02-REPORTES-PERIODOS-AMPLIOS.md`). Se aplican a todo cambio en backend, reportes y exportaciones.

## Integridad de datos en consultas y reportes

Supabase/PostgREST tiene tres límites que fallan **sin aviso** si no se respetan:
- **`.in()` con más de unos 390 UUIDs:** las cabeceras de la respuesta superan los 16 KB de Node (`UND_ERR_HEADERS_OVERFLOW`, que aparece como "TypeError: fetch failed").
- **URL de más de unos 28 KB:** la API responde HTTP 400.
- **Más de 1000 filas (`max_rows`):** la respuesta se corta **sin error**.

El volumen crece cada temporada. Una consulta que hoy funciona con un mes de datos fallará con un año o con varias temporadas.

### 1. Consultas masivas por lotes seguros
- Toda lista de IDs que pueda crecer con el período o la temporada se consulta con `seleccionarPorLotes` (`backend/src/services/consultaPorLotes.js`), en lotes de 150.
- Nunca usar `.in(col, ids)` directo con listas no acotadas.
- No ampliar el límite de cabeceras de Node ni los timeouts como solución.

### 2. Paginación completa y determinista
- Toda consulta cuyo resultado pueda superar las 1000 filas se recorre con `seleccionarPaginado` o con la paginación interna de `seleccionarPorLotes`. La función `construirConsulta(opc)` debe pasar `opc` a `.select(cols, opc)`.
- Ordenar siempre por una **columna única** (`id`) y verificar `count=exact`.
- El orden visible se aplica después, en memoria, con un desempate estable (por ejemplo, fecha descendente y luego id).
- `.limit(N)` no es paginación: la API igual corta en 1000.

### 3. Manejo explícito de errores
- Verificar cada `{ data, error }`. Patrones prohibidos:
  - `const { data } = await supabase…` sin revisar `error`;
  - `(data || [])` como única defensa;
  - `try/catch` que registra el error y continúa.
- Distinguir siempre la **ausencia real** de datos (sin fila → `null`, `.maybeSingle()`) del **error técnico** (se propaga). Un error nunca se presenta como "no encontrado" (404) ni como "sin permiso" (403).
- En Express 4, las rutas `async` deben capturar sus excepciones (`try/catch`) y responder. Si no, la petición queda colgada.

### 4. Prohibido entregar información parcial en silencio
- Si cualquier consulta necesaria para un reporte o un Excel falla, **no se genera el archivo**: se responde 500 con un mensaje funcional ("No se pudo generar …: <tabla>: <motivo>. No se generó ningún archivo").
- Ningún resultado parcial se presenta como completo.

### 5. Prohibido mostrar cero ante errores técnicos
- Una pantalla nunca muestra una sección vacía, "0", "No", "—", "pendiente" o "SIN INFORMACIÓN" por un error técnico.
- "0" y "sin datos" quedan reservados para la ausencia real de datos. Un servicio compartido no ofrece un modo que transforme un error en "cero".

### 6. Precisión numérica
- Los promedios y porcentajes se redondean sin depender del orden de suma: normalizar con `Number((x * 10^d).toPrecision(12))` antes de `Math.round` (ver `round1`/`round2` y `redondear`).
- Las sumas monetarias se hacen en pesos enteros.
- Todo cambio en un cálculo se valida contra el valor exacto (SQL `numeric` o aritmética racional).

### 7. Pruebas con varias temporadas
- Todo módulo de reportes se prueba con el fixture `postgrestLimitado` (`backend/src/services/__fixtures__/postgrestLimitado.js`), que reproduce los límites reales. Volúmenes de varias temporadas: más de 1000 filas y más de 400 IDs.
- Se inyectan fallos en lotes y páginas intermedios.
- Las pruebas nuevas deben **fallar con el código anterior**.
- Las pruebas de un Excel leen el archivo generado (ExcelJS) y verifican hojas, columnas, cantidad de filas y valores clave contra una referencia independiente. Ante un error, verifican que **no** se genera el archivo.
- Antes de publicar cambios en reportes, notas, promedios o montos, los resultados se comparan con consultas SQL independientes de **solo lectura** sobre producción (huellas MD5 por columna, totales, conteos), y se documenta en `docs/`.

### 8. Prohibido usar UUIDs como criterio cronológico ni de selección
- Los UUID no tienen orden temporal. Para "el más reciente" o "el primero" se usa una columna de fecha (`created_at`, `enviada_en`, `fecha`), con el id **solo** como desempate de estabilidad.
- Nunca se elige un registro oficial por tener el UUID menor o mayor, ni por el orden de lectura de la base.

### 9. Servicios compartidos: revisar todos sus consumidores
- Antes de cambiar la firma, el contrato de errores o el resultado de un servicio compartido (por ejemplo, `situacionesEvaluacion.js`, `consultaPorLotes.js`, `calculo.js`, `rodeosListado.js`), buscar **todos** sus consumidores (`grep` en backend y frontend), evaluar el efecto en cada uno y cubrirlos con pruebas.

## Protección de información histórica

### 10. Historia inmutable
- No eliminar ni sobrescribir información histórica (notas, evaluaciones, cartillas, asignaciones, pagos). Las correcciones se hacen con versionado, reapertura o auditoría.
- Los montos históricos se toman de los valores congelados en la designación (`pago_base_calculado`, `valor_diario_aplicado`, `categoria_aplicada`, `tipo_persona` de la asignación). Nunca se recalculan con tarifas, categorías o funciones actuales cuando existe el registro histórico.

### 11. Historial financiero de personas inactivas
- El estado **actual** de una persona (`activo`, receso, retiro, cambio de función o de categoría) no la excluye de planillas, resúmenes ni reportes de períodos en que tuvo designaciones pagables.
- Las listas de personas de un período se obtienen de sus designaciones, no del padrón de personas hoy activas.
- Una diferencia detectada en una planilla histórica no se trata como deuda ni como pago pendiente sin evidencia, ni genera instrucciones de pago.

### 12. Respuestas discrepantes de registros oficiales
- Cuando varios registros oficiales (por ejemplo, cartillas de varios jurados vigentes de un mismo rodeo) informan valores distintos para un campo de un solo valor:
  - si coinciden, se muestra el valor una vez;
  - si difieren, se muestran todos, identificados por su autor y en orden estable: `No (Jurado 1) / Sí (Jurado 2)`;
  - una respuesta ausente se rotula "Sin respuesta" y nunca se interpreta como "No" ni como cero.
- No se descarta información ni se decide automáticamente cuál registro tiene razón. Los resaltados y agregados usan "algún registro informó…", de modo que ningún caso queda excluido en silencio.
- Una regla de agregación nueva sobre datos discrepantes requiere decisión de negocio explícita.

## Operación
- Las migraciones SQL no se aplican sin autorización explícita.
- No se modifican datos reales de producción como parte de pruebas o validaciones.
- Publicación: commits separados por tema, solo por fast-forward. Sin `--force`, merge ni rebase automáticos.
- El repositorio es **público**: no incluir datos personales (nombres, RUT, correos) ni credenciales en código, pruebas ni documentación.

# Inventario de lecturas sin verificación de error (P0–P3)

Fecha: 2026-12-07 · Actualizado: 2026-12-08 · Base: `85391e4`. Análisis estático y revisión manual de los flujos P0 y de **todas** las lecturas P1.

## Criterios

- **P0**: un error de lectura se interpreta como "no existe / sin conflicto" y se ESCRIBE (falla abierta) en designaciones, finanzas o notas. Corregidos todos los confirmados.
- **P1**: lectura con escritura posterior en dominio crítico aún no revisada manualmente, o lectura de reporte financiero/oficial que muestra "sin datos" ante un error.
- **P2**: falla cerrada (404/403 con mensaje engañoso) o pantalla que muestra vacío ante un error.
- **P3**: datos complementarios.

La clasificación automática inicial marcaba 255 como P0 (cualquier lectura sin `error` seguida de una escritura). La revisión manual confirmó como **fallas abiertas reales** solo los 8 flujos corregidos; el resto falla cerrado (no escribe) o escribe datos protegidos por restricciones únicas.

## Resumen

Clasificación definitiva tras la revisión manual del 2026-12-08. Las cantidades se concilian por separado: el inventario automático tiene 330 lecturas `{ data }` y la revisión manual agregó 16 lecturas `{ count }` que el análisis estático no detectaba.

| Prioridad | Lecturas `{ data }` | Lecturas `{ count }` | Estado |
|---|---|---|---|
| P0 | 20 | 1 | **Todas corregidas y publicadas.** 14 en `7132de5`. 4 nuevas y el `count` de capacitaciones en `0f5539f`. 2 de eliminación definitiva, reclasificadas desde P1, en `6bc4cc8` |
| P1 | 13 | 5 | **Todas corregidas y publicadas** en `6bc4cc8` |
| P2 | 259 | 10 | Mantenimiento progresivo |
| P3 | 38 | 0 | Mantenimiento progresivo (incluye 4 falsos positivos) |
| **Total** | **330** | **16** | |

Clasificación automática original: P0 14 (corregidas), P1 68, P2 215, P3 33.

Consumidores: cada fila indica la ruta (`contexto`) que la usa; el consumidor es la pantalla que llama esa ruta.

## Revisión manual de las lecturas P1 (2026-12-08)

La revisión cubrió las 68 lecturas P1 del inventario automático y las **16 lecturas `{ count }`** que ese inventario no detectaba: el análisis estático solo buscaba `{ data }`.

Criterio de gravedad:

- La RPC `publicar_evaluacion` bloquea en su propia transacción la publicación si queda **cualquier** caso no anulado sin resolver.
- Por eso, un ciclo cerrado por error no puede publicar una nota con casos pendientes, pero sí deja un estado inconsistente. Eso es P1.
- En cambio, resolver casos ignorando rechazos sí altera la nota publicada. Eso es P0.

### Reclasificadas como P0: publicadas en `0f5539f` (2026-12-08)

| Archivo:línea | Operación | Antes, si la lectura fallaba | Corrección |
|---|---|---|---|
| `routes/admin/ciclos.js` (jurados, línea 657) | Cerrar ciclo, modo apelación | Sin jurados, cada caso se resolvía como "aceptado" (descuento confirmado) ignorando los rechazos reales | 500 antes de escribir |
| `routes/admin/ciclos.js` (respuestas, línea 670) | Cerrar ciclo, modo apelación | Casos tratados "sin respuestas" y resueltos ignorando los rechazos | 500 antes de escribir |
| `routes/admin/evaluaciones.js:550 y 563` | Aprobar: sincronización previa a publicar | Casos resueltos "confirmados" ignorando las decisiones sobre los rechazos y luego publicados | 500; no publica |
| `routes/admin/asignaciones.js:49` | Km desde administración (3 rutas) | Segundo bono para la misma designación | No escribe e informa para reintentar |
| `routes/admin/capacitaciones.js:877` (`count`, fuera del inventario) | Quitar asignación de capacitación | Borrado de la asignación y, **en cascada**, de los intentos de prueba del jurado | 500; no borra |

Pruebas: `lecturasCriticas.p0b.test.js`, 11 pruebas. Las 6 de fallo inyectado fallan con el código anterior y los 5 controles pasan en ambos.

### P1 confirmadas: publicadas en `6bc4cc8` (2026-12-08)

La eliminación definitiva (`evaluaciones.js:1001 y 1009`) se **reclasificó a P0** al publicarla. Un paso fallido borraba la auditoría y los comentarios de una evaluación que seguía existiendo, con pérdida irreversible de trazabilidad. Ahora se verifica cada borrado y el proceso se detiene en el paso fallido, sin informar nunca éxito.

| Archivo:línea | Operación | Riesgo |
|---|---|---|
| `ciclos.js:541` (`count`) y `ciclos.js:552` | Cerrar ciclo, descuento automático | Cierra el ciclo pese a situaciones derivadas a Comisión, o sin resolver sus casos |
| `ciclos.js:643` (`count`) y `ciclos.js:649` | Cerrar ciclo, apelación | Ciclo "en revisión" con casos aún visibles |
| `ciclos.js:69` y `ciclos.js:323` | Abrir ciclo (normal y sin casos) | Abre sin plazo ni aceptación por silencio configurados |
| `casos.js:263`, `casos.js:457`, `respuestas-jurado.js:86`, `publicacion.js:162`, `evaluaciones.js:614` | Cerrar el ciclo si no quedan casos | Cierra el ciclo con casos sin resolver; los jurados ya no pueden responder |
| `publicacion.js:83` (`count`) | Autopublicación | Transición a "pendiente de aprobación" con casos pendientes; la RPC la bloquea después |
| `respuestas-jurado.js:240` (`count`) | Decisión de Comisión | Evaluación vuelve a "en proceso" con derivados pendientes |
| `evaluaciones.js:1001 y 1009` | Eliminación definitiva | Borrado parcial (auditoría y comentarios borrados; casos no) |
| `propuesta-designacion.js:2712` | Liberar fila de propuesta | Sobrescribe `metricas_json` de la fila con `{}` (pérdida de evidencia) |
| `services/exportacion.js:240 y 293` | Excel de bonos y de pendientes | Excel vacío ante un error y truncado sobre 1.000 filas (sin paginar) |

### Reclasificadas como P2: fallan cerradas, mensaje engañoso o datos protegidos

- **Respuesta 404/403/400 ante un error de lectura:**
  - `asignaciones.js:181, 238, 385, 707, 714, 1349, 1355`;
  - `propuesta-designacion.js:245, 601, 681`;
  - `evaluaciones.js:665, 1166`;
  - `usuario/bonos.js:38`;
  - `usuario/evaluaciones.js:464, 475, 488, 501`;
  - `evaluacionCreacion.js:64`;
  - `respuestas-jurado.js:18` (`count`).
- **Protegidas por restricción única:**
  - `usuario/evaluaciones.js:542` (respuesta del jurado);
  - `casos.js:317` (banco de situaciones);
  - `ciclos.js:585` (comentarios de cierre);
  - `ciclos.js:857, 970, 976` (numeración de casos).
- **Protegidas por clave foránea (NO ACTION):**
  - `usuarios.js:615` (usuario con designaciones);
  - `rodeos.js:1206` (tipo con rodeos);
  - `configuracion.js:207` (tramo con bonos);
  - `casos.js:176` (solo se permite en estado "cargado").
- **Estado transitorio o informativo:**
  - `ciclos.js:163, 312, 452, 575`;
  - `evaluaciones.js:763, 822, 1076-1103, 1344`;
  - `asignaciones.js:972`;
  - `respuestas-jurado.js:156, 163, 233`;
  - `casos.js:311, 440`;
  - `publicacion.js:54, 74, 179`;
  - `exportacion.js (rutas):124`;
  - `reportes.js:247`;
  - `dashboard.js:59`.

### P3 o sin defecto

- `exportacion.js (rutas):29`: solo el texto del filtro.
- `reporte-deportivo.js:713, 861, 1079, 1291`: **falsos positivos**. `obtenerDatos` lanza error ante cualquier fallo desde el Release 2.

## Detalle

La columna "Prio" refleja la clasificación **después** de la revisión manual del 2026-12-08. Las lecturas `{ count }` no figuran en la tabla porque el análisis estático no las detectaba; se listan en la revisión manual.

| Prio | Estado | Archivo:línea | Ruta/función | Tabla | Comportamiento ante error | Impacto (dominio) | Escritura posterior | Propuesta |
|---|---|---|---|---|---|---|---|---|
| P0 | CORREGIDO, publicado en `7132de5` | routes/admin/asignaciones.js:261 | POST / | disponibilidad_usuarios | null→lista vacía | designaciones | sí | Ya verifica el error y responde 500 sin escribir. |
| P0 | CORREGIDO, publicado en `7132de5` | routes/admin/asignaciones.js:278 | POST / | asignaciones | null→lista vacía | designaciones | sí | Ya verifica el error y responde 500 sin escribir. |
| P0 | CORREGIDO, publicado en `7132de5` | routes/admin/asignaciones.js:1324 | POST /pendientes/:id/resolver | importaciones_pendientes | null→404 | designaciones | sí | Ya verifica el error y responde 500 sin escribir. |
| P0 | CORREGIDO, publicado en `7132de5` | routes/admin/asignaciones.js:1373 | POST /pendientes/:id/resolver | rodeos | otro | designaciones | sí | Ya verifica el error y responde 500 sin escribir. |
| P0 | CORREGIDO, publicado en `7132de5` | routes/admin/asignaciones.js:1384 | POST /pendientes/:id/resolver | rodeos | otro | designaciones | sí | Ya verifica el error y responde 500 sin escribir. |
| P0 | CORREGIDO, publicado en `7132de5` | routes/admin/asignaciones.js:1402 | POST /pendientes/:id/resolver | asignaciones | otro | designaciones | sí | Ya verifica el error y responde 500 sin escribir. |
| P0 | CORREGIDO, publicado en `7132de5` | routes/admin/evaluaciones.js:1253 | POST /:id/finalizar | evaluacion_casos | null→lista vacía | evaluaciones/notas | sí | Ya verifica el error y responde 500 sin escribir. |
| P0 | CORREGIDO, publicado en `7132de5` | routes/admin/evaluaciones.js:1273 | POST /:id/finalizar | evaluacion_respuestas_jurado | null→lista vacía | evaluaciones/notas | sí | Ya verifica el error y responde 500 sin escribir. |
| P0 | CORREGIDO, publicado en `7132de5` | routes/admin/evaluaciones.js:1291 | POST /:id/finalizar | evaluacion_respuestas_jurado | null→lista vacía | evaluaciones/notas | sí | Ya verifica el error y responde 500 sin escribir. |
| P0 | CORREGIDO, publicado en `7132de5` | routes/admin/evaluaciones.js:1325 | POST /:id/finalizar | evaluacion_casos | otro | evaluaciones/notas | sí | Ya verifica el error y responde 500 sin escribir. |
| P0 | CORREGIDO, publicado en `7132de5` | routes/usuario/asignaciones.js:199 | PATCH /:id/km | bonos_solicitados | null→campos vacíos | designaciones | sí | Ya verifica el error y responde 500 sin escribir. |
| P0 | CORREGIDO, publicado en `7132de5` | routes/usuario/bonos.js:54 | POST / | bonos_solicitados | otro | financiero | sí | Ya verifica el error y responde 500 sin escribir. |
| P0 | CORREGIDO, publicado en `7132de5` | services/importacion.js:467 | función procesarImportacion | rodeos | otro | otros | sí | Ya verifica el error y responde 500 sin escribir. |
| P0 | CORREGIDO, publicado en `7132de5` | services/importacion.js:533 | función procesarImportacion | rodeos | otro | otros | sí | Ya verifica el error y responde 500 sin escribir. |
| P0 | P0 nuevo; CORREGIDO, publicado en `0f5539f` | routes/admin/asignaciones.js:49 | función upsertBonoDistanciaAdmin | bonos_solicitados | null→campos vacíos | designaciones | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/asignaciones.js:181 | POST / | rodeos | otro | designaciones | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/asignaciones.js:238 | POST / | usuarios_pagados | otro | designaciones | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/asignaciones.js:385 | POST / | catalogo_motivos_designacion | otro | designaciones | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/asignaciones.js:707 | POST /:id/reemplazar | catalogo_motivos_designacion | otro | designaciones | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/asignaciones.js:714 | POST /:id/reemplazar | usuarios_pagados | otro | designaciones | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/asignaciones.js:972 | POST /:id/estado | bonos_solicitados | null→campos vacíos | designaciones | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/asignaciones.js:1349 | POST /pendientes/:id/resolver | usuarios_pagados | otro | designaciones | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/asignaciones.js:1355 | POST /pendientes/:id/resolver | tipos_rodeo | otro | designaciones | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P1 | P1 confirmado; CORREGIDO, publicado en `6bc4cc8` | routes/admin/casos.js:263 | PATCH /:id/anular | evaluacion_casos | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/casos.js:311 | POST /:id/guardar-en-banco | evaluacion_ciclos | null→campos vacíos | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/casos.js:317 | POST /:id/guardar-en-banco | evaluacion_banco_situaciones | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/casos.js:440 | POST /:id/decision-analista | evaluaciones | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/casos.js:447 | POST /:id/decision-analista | evaluaciones | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P1 | P1 confirmado; CORREGIDO, publicado en `6bc4cc8` | routes/admin/casos.js:457 | POST /:id/decision-analista | evaluacion_casos | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P1 | P1 confirmado; CORREGIDO, publicado en `6bc4cc8` | routes/admin/ciclos.js:69 | POST /:id/abrir | evaluacion_configuracion | null→campos vacíos | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/ciclos.js:163 | POST /:id/reenviar-notificacion | evaluacion_configuracion | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P1 | P1 confirmado; CORREGIDO, publicado en `6bc4cc8` | routes/admin/ciclos.js:323 | POST /:id/abrir-sin-casos | evaluacion_configuracion | null→campos vacíos | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P1 | P1 confirmado; CORREGIDO, publicado en `6bc4cc8` | routes/admin/ciclos.js:552 | función cerrarCicloNormal | evaluacion_casos | null→lista vacía | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P1 | P1 confirmado; CORREGIDO, publicado en `6bc4cc8` | routes/admin/ciclos.js:575 | función cerrarCicloNormal | asignaciones | null→lista vacía | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/ciclos.js:585 | función cerrarCicloNormal | evaluacion_comentarios_jurado_ciclo | null→lista vacía | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P1 | P1 confirmado; CORREGIDO, publicado en `6bc4cc8` | routes/admin/ciclos.js:649 | función cerrarCicloNormal | evaluacion_casos | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P0 | P0 nuevo; CORREGIDO, publicado en `0f5539f` | routes/admin/ciclos.js:657 | función cerrarCicloNormal | asignaciones | null→lista vacía | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/ciclos.js:970 | POST /:id/importar | evaluacion_casos | null→lista vacía | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P0 | P0 nuevo; CORREGIDO, publicado en `0f5539f` | routes/admin/evaluaciones.js:550 | función _sincronizarCasosAntesDePublicar | evaluacion_casos | null→lista vacía | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P0 | P0 nuevo; CORREGIDO, publicado en `0f5539f` | routes/admin/evaluaciones.js:563 | función _sincronizarCasosAntesDePublicar | evaluacion_respuestas_jurado | null→lista vacía | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P1 | P1 confirmado; CORREGIDO, publicado en `6bc4cc8` | routes/admin/evaluaciones.js:614 | función _sincronizarCasosAntesDePublicar | evaluacion_casos | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/evaluaciones.js:665 | POST /:id/devolver | evaluaciones | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/evaluaciones.js:763 | PATCH /:id/datos-deportivos | evaluaciones | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/evaluaciones.js:822 | PATCH /:id/datos-deportivos | evaluaciones | null→campos vacíos | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P0 | Reclasificado a P0 (pérdida de trazabilidad); CORREGIDO, publicado en `6bc4cc8` | routes/admin/evaluaciones.js:1001 | DELETE /:id/definitivo | evaluacion_ciclos | null→lista vacía | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P0 | Reclasificado a P0 (pérdida de trazabilidad); CORREGIDO, publicado en `6bc4cc8` | routes/admin/evaluaciones.js:1009 | DELETE /:id/definitivo | evaluacion_casos | null→lista vacía | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/evaluaciones.js:1076 | función completarPasosCierreExcepcional | evaluacion_ciclos | null→lista vacía | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/evaluaciones.js:1093 | función completarPasosCierreExcepcional | evaluaciones | null→campos vacíos | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/evaluaciones.js:1097 | función completarPasosCierreExcepcional | evaluacion_auditoria | null→campos vacíos | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/evaluaciones.js:1101 | función completarPasosCierreExcepcional | evaluacion_ciclos | null→lista vacía | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/evaluaciones.js:1103 | función completarPasosCierreExcepcional | evaluacion_cierres_excepcionales | null→campos vacíos | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/evaluaciones.js:1166 | POST /:id/cierre-excepcional | evaluacion_ciclos | null→lista vacía | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/evaluaciones.js:1344 | POST /:id/finalizar | evaluacion_ciclos | null→lista vacía | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P3 | Revisado: solo texto del filtro | routes/admin/exportacion.js:29 | función describirFiltrosResumen | categorias_rodeo | otro | financiero | no | Lectura de pantalla/reporte oficial: un error se muestra como "sin datos". Responder 500 explícito. |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/exportacion.js:124 | GET /detalle-jurado | usuarios_pagados | otro | financiero | no | Lectura de pantalla/reporte oficial: un error se muestra como "sin datos". Responder 500 explícito. |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/propuesta-designacion.js:245 | PATCH /tipos-rodeo/:id/clasificacion | clasificaciones_designacion | otro | designaciones | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/propuesta-designacion.js:601 | POST /club-ubicacion | comunas_chile | otro | designaciones | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/propuesta-designacion.js:681 | POST /aplicar-comuna-lote | comunas_chile | otro | designaciones | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P1 | P1 confirmado; CORREGIDO, publicado en `6bc4cc8` | routes/admin/propuesta-designacion.js:2712 | función procesarSeleccion | propuestas_designacion_detalle | null→campos vacíos | designaciones | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P3 | Sin defecto (falso positivo: `obtenerDatos` lanza error) | routes/admin/reporte-deportivo.js:713 | GET /export | obtenerDatos | otro | reportes oficiales | no | Lectura de pantalla/reporte oficial: un error se muestra como "sin datos". Responder 500 explícito. |
| P3 | Sin defecto (falso positivo: `obtenerDatos` lanza error) | routes/admin/reporte-deportivo.js:861 | GET /export-detalle | obtenerDatos | otro | reportes oficiales | no | Lectura de pantalla/reporte oficial: un error se muestra como "sin datos". Responder 500 explícito. |
| P3 | Sin defecto (falso positivo: `obtenerDatos` lanza error) | routes/admin/reporte-deportivo.js:1079 | GET /export-directorio | obtenerDatos | otro | reportes oficiales | no | Lectura de pantalla/reporte oficial: un error se muestra como "sin datos". Responder 500 explícito. |
| P3 | Sin defecto (falso positivo: `obtenerDatos` lanza error) | routes/admin/reporte-deportivo.js:1291 | GET /export-fin-semana | obtenerDatos | otro | reportes oficiales | no | Lectura de pantalla/reporte oficial: un error se muestra como "sin datos". Responder 500 explícito. |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/reportes.js:247 | GET /detalle-jurado | usuarios_pagados | otro | financiero | no | Lectura de pantalla/reporte oficial: un error se muestra como "sin datos". Responder 500 explícito. |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/respuestas-jurado.js:71 | función _marcarCasoResuelto | evaluacion_casos | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P1 | P1 confirmado; CORREGIDO, publicado en `6bc4cc8` | routes/admin/respuestas-jurado.js:86 | función _marcarCasoResuelto | evaluacion_casos | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/respuestas-jurado.js:156 | POST /:id/decision-analista | evaluacion_casos | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/respuestas-jurado.js:163 | POST /:id/decision-analista | evaluaciones | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/admin/respuestas-jurado.js:233 | POST /:id/decision-comite | evaluaciones | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/usuario/bonos.js:38 | POST / | asignaciones | otro | financiero | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/usuario/evaluaciones.js:464 | POST /:id/casos/:casoId/responder | evaluaciones | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/usuario/evaluaciones.js:475 | POST /:id/casos/:casoId/responder | asignaciones | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/usuario/evaluaciones.js:488 | POST /:id/casos/:casoId/responder | evaluacion_casos | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/usuario/evaluaciones.js:501 | POST /:id/casos/:casoId/responder | evaluacion_ciclos | null→campos vacíos | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | routes/usuario/evaluaciones.js:542 | POST /:id/casos/:casoId/responder | evaluacion_respuestas_jurado | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | services/evaluacionCreacion.js:64 | función crearEvaluacion | evaluaciones | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P1 | P1 confirmado; CORREGIDO, publicado en `6bc4cc8` | services/exportacion.js:235 | función exportarBonos | ? | null→lista vacía | financiero | no | Lectura de pantalla/reporte oficial: un error se muestra como "sin datos". Responder 500 explícito. |
| P1 | P1 confirmado; CORREGIDO, publicado en `6bc4cc8` | services/exportacion.js:287 | función exportarPendientes | importaciones_pendientes | null→lista vacía | financiero | no | Lectura de pantalla/reporte oficial: un error se muestra como "sin datos". Responder 500 explícito. |
| P2 | Revisado: falla cerrada / protegido / informativo | services/publicacion.js:54 | función intentarAutoPublicar | evaluaciones | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | services/publicacion.js:74 | función intentarAutoPublicar | evaluacion_ciclos | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P1 | P1 confirmado; CORREGIDO, publicado en `6bc4cc8` | services/publicacion.js:162 | función continuarTrasDecisionComision | evaluacion_casos | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Revisado: falla cerrada / protegido / informativo | services/publicacion.js:179 | función continuarTrasDecisionComision | evaluaciones | otro | evaluaciones/notas | sí | Verificar el error antes de la escritura; si falla, abortar sin escribir (patrón del fix P0). |
| P2 | Falla cerrada | routes/admin/adjuntos.js:110 | GET /:id/url | rodeo_adjuntos | null→404 | complementario | no | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/adjuntos.js:337 | DELETE /:id | rodeo_adjuntos | null→404 | complementario | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/adjuntos.js:359 | DELETE /link/:id | rodeo_links | null→404 | complementario | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/admin/asignaciones.js:135 | función validarDisponibilidadYCruceFechas | disponibilidad_usuarios | null→lista vacía | designaciones | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/asignaciones.js:145 | función validarDisponibilidadYCruceFechas | asignaciones | null→lista vacía | designaciones | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Falla cerrada | routes/admin/asignaciones.js:587 | PATCH /:id | asignaciones | null→404 | designaciones | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/asignaciones.js:697 | POST /:id/reemplazar | asignaciones | null→404 | designaciones | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/asignaciones.js:884 | PATCH /:id/comentario-admin | asignaciones | null→404 | designaciones | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/asignaciones.js:936 | POST /:id/estado | asignaciones | null→404 | designaciones | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/asignaciones.js:1039 | PATCH /:id/km | asignaciones | null→404 | designaciones | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/asignaciones.js:1082 | POST /:id/recalcular | asignaciones | null→404 | designaciones | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/asignaciones.js:1134 | DELETE /:id | asignaciones | null→404 | designaciones | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/asignaciones.js:1196 | POST /validar-historial | rodeos | null→404 | designaciones | no | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/bonos.js:42 | PATCH /:id/aprobar | bonos_solicitados | null→404 | financiero | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/bonos.js:91 | PATCH /:id/rechazar | bonos_solicitados | null→404 | financiero | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/bonos.js:141 | PATCH /:id/modificar | bonos_solicitados | null→404 | financiero | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/bonos.js:191 | POST /manual | asignaciones | null→404 | financiero | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/admin/capacitaciones.js:350 | POST /pruebas/:id/replicar | capacitacion_preguntas | null→lista vacía | complementario | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/admin/capacitaciones.js:375 | POST /pruebas/:id/replicar | capacitacion_alternativas | otro | complementario | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/admin/capacitaciones.js:397 | POST /pruebas/:id/replicar | capacitacion_materiales | otro | complementario | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/admin/capacitaciones.js:417 | POST /pruebas/:id/replicar | capacitacion_asignaciones | otro | complementario | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/admin/capacitaciones.js:429 | POST /pruebas/:id/replicar | capacitacion_intentos | null→lista vacía | complementario | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/admin/capacitaciones.js:503 | POST /pruebas/:id/preguntas | capacitacion_preguntas | otro | complementario | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/admin/capacitaciones.js:594 | POST /preguntas/:id/alternativas | capacitacion_alternativas | otro | complementario | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Falla cerrada | routes/admin/capacitaciones.js:667 | GET /preguntas/:id/impacto | capacitacion_preguntas | null→404 | complementario | no | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/capacitaciones.js:714 | POST /preguntas/:id/anular | capacitacion_preguntas | null→404 | complementario | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/capacitaciones.js:746 | POST /preguntas/:id/reactivar | capacitacion_preguntas | null→404 | complementario | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/capacitaciones.js:778 | POST /preguntas/:pregunta_id/alternativas/:alt_id/marcar-correcta | capacitacion_alternativas | null→404 | complementario | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/capacitaciones.js:787 | POST /preguntas/:pregunta_id/alternativas/:alt_id/marcar-correcta | capacitacion_preguntas | null→404 | complementario | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/capacitaciones.js:1090 | POST /intentos/:id/nota-manual | capacitacion_intentos | null→404 | complementario | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/capacitaciones.js:1167 | POST /intentos/:id/nota-manual/quitar | capacitacion_intentos | null→404 | complementario | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/capacitaciones.js:1218 | POST /intentos/:id/reset | capacitacion_intentos | null→404 | complementario | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/capacitaciones.js:1254 | GET /intentos/:id/detalle | capacitacion_asignaciones | null→404 | complementario | no | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/admin/capacitaciones.js:1774 | POST /preguntas/:id/guardar-en-banco | capacitacion_alternativas | otro | complementario | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/admin/capacitaciones.js:1823 | POST /pruebas/:id/agregar-desde-banco | capacitacion_preguntas | otro | complementario | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/admin/capacitaciones.js:1843 | POST /pruebas/:id/agregar-desde-banco | capacitacion_banco_alternativas | null→lista vacía | complementario | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Falla cerrada | routes/admin/capacitaciones.js:1918 | POST /pruebas/:id/materiales | material_complementario | null→404 | complementario | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/admin/cartillas-delegado.js:44 | GET /by-rodeo/:rodeo_id | asignaciones | otro | cartillas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/cartillas-delegado.js:94 | GET /:id | rodeos_delegado_institucional | null→campos vacíos | cartillas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Falla cerrada | routes/admin/cartillas-delegado.js:246 | GET /version/:version_id/pdf | cartillas_delegado_versiones | null→404 | cartillas | no | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/admin/cartillas-delegado.js:324 | POST /version/:version_id/regenerar-pdf | rodeos | otro | cartillas | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/admin/cartillas-delegado.js:391 | POST /version/:version_id/actualizar-diseno-pdf | rodeos | otro | cartillas | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/admin/cartillas-delegado.js:515 | GET /:id/pdf | rodeos_delegado_institucional | null→campos vacíos | cartillas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/cartillas-delegado.js:560 | POST /:id/enviar-correo | cartillas_delegado | otro | cartillas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Falla cerrada | routes/admin/cartillas-jurado.js:34 | GET /pdf/:id | cartillas_jurado | null→404 | cartillas | no | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/admin/casos.js:25 | GET / | evaluacion_respuestas_jurado | null→lista vacía | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/casos.js:60 | GET / | evaluacion_banco_situaciones | null→lista vacía | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/casos.js:88 | función getDescuentos | evaluacion_configuracion | null→campos vacíos | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Falla cerrada | routes/admin/casos.js:161 | DELETE /:id | evaluacion_casos | null→404 | evaluaciones/notas | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/admin/casos.js:281 | PATCH /:id/anular | evaluaciones | otro | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/casos.js:476 | POST /:id/decision-analista | evaluaciones | otro | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/ciclos.js:31 | función getJuradosConEmail | asignaciones | null→lista vacía | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/ciclos.js:828 | función getDescuentos | evaluacion_configuracion | null→campos vacíos | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/configuracion.js:29 | PATCH /tarifas/:categoria | configuracion_tarifas | otro | complementario | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/admin/configuracion.js:84 | PATCH /retencion | configuracion_retencion | otro | complementario | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/admin/configuracion.js:273 | PATCH /evaluacion | evaluacion_configuracion | otro | complementario | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/admin/dashboard.js:69 | GET / | asignaciones | null→lista vacía | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/dashboard.js:106 | GET / | bonos_solicitados | null→lista vacía | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/dashboard.js:122 | GET / | configuracion_retencion | otro | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/dashboard.js:142 | GET / | importaciones | null→lista vacía | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/dashboard.js:154 | GET / | importaciones_pendientes | null→lista vacía | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/dashboard.js:172 | GET / | rodeos | null→lista vacía | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/dashboard.js:205 | GET / | bonos_solicitados | otro | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/evaluaciones.js:418 | POST /crear-masivo | evaluaciones | null→lista vacía | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/evaluaciones.js:875 | GET /:id/revision | evaluacion_ciclos | null→lista vacía | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/evaluaciones.js:882 | GET /:id/revision | evaluacion_casos | null→lista vacía | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/evaluaciones.js:914 | GET /:id/comision | evaluacion_ciclos | null→lista vacía | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/evaluaciones.js:921 | GET /:id/comision | evaluacion_casos | null→lista vacía | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Falla cerrada | routes/admin/evaluaciones.js:948 | PATCH /:id/anular | evaluaciones | null→404 | evaluaciones/notas | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/evaluaciones.js:992 | DELETE /:id/definitivo | evaluaciones | null→404 | evaluaciones/notas | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/evaluaciones.js:1210 | POST /:id/cierre-excepcional/completar | evaluaciones | null→404 | evaluaciones/notas | no | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/admin/evaluaciones.js:1215 | POST /:id/cierre-excepcional/completar | evaluacion_cierres_excepcionales | null→campos vacíos | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/evaluaciones.js:1225 | POST /:id/cierre-excepcional/completar | evaluacion_ciclos | null→lista vacía | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Falla cerrada | routes/admin/evaluaciones.js:1241 | POST /:id/finalizar | evaluaciones | null→404 | evaluaciones/notas | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/admin/evaluaciones.js:1367 | POST /:id/finalizar | evaluaciones | null→campos vacíos | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/historial-designaciones.js:42 | función describirFiltros | temporadas | null→campos vacíos | designaciones | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/historial-designaciones.js:52 | función describirFiltros | usuarios_pagados | null→campos vacíos | designaciones | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Falla cerrada | routes/admin/hojavida.js:441 | POST /:id/observacion | usuarios_pagados | null→404 | reportes oficiales | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/admin/hojavida.js:497 | PATCH /:id/ficha | fichas_internas | otro | reportes oficiales | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Falla cerrada | routes/admin/hojavida.js:546 | POST /nota/:asignacion_id | asignaciones | null→404 | reportes oficiales | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/admin/hojavida.js:554 | POST /nota/:asignacion_id | notas_rodeo | otro | reportes oficiales | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Falla cerrada | routes/admin/material-complementario.js:139 | GET /:id/descargar | material_complementario | null→404 | complementario | no | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/material-complementario.js:159 | GET /:id/estadisticas | material_complementario | null→404 | complementario | no | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/material-complementario.js:278 | PUT /:id | material_complementario | null→404 | complementario | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/material-complementario.js:379 | DELETE /:id | material_complementario | null→404 | complementario | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/propuesta-designacion.js:234 | PATCH /tipos-rodeo/:id/clasificacion | tipos_rodeo | null→404 | designaciones | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/admin/propuesta-designacion.js:784 | POST /dry-run | rodeos | null→lista vacía | designaciones | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/propuesta-designacion.js:797 | POST /dry-run | temporadas | null→campos vacíos | designaciones | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Falla cerrada | routes/admin/propuesta-designacion.js:1636 | POST /propuestas/:id/aplicar | propuestas_designacion | null→404 | designaciones | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/propuesta-designacion.js:2629 | función procesarSeleccion | propuestas_designacion | null→404 | designaciones | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/propuesta-designacion.js:2647 | función procesarSeleccion | propuestas_designacion_detalle | null→404 | designaciones | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/propuesta-designacion.js:2916 | POST /propuestas/:propuestaId/detalle/:detalleId/aceptar | propuestas_designacion_detalle | null→404 | designaciones | no | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/propuesta-designacion.js:2951 | POST /propuestas/:propuestaId/detalle/:detalleId/revertir | propuestas_designacion | null→404 | designaciones | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/propuesta-designacion.js:2955 | POST /propuestas/:propuestaId/detalle/:detalleId/revertir | propuestas_designacion_detalle | null→404 | designaciones | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/admin/respuestas-jurado.js:10 | función _intentarResolverCaso | evaluacion_respuestas_jurado | otro | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/respuestas-jurado.js:25 | función _intentarResolverCaso | evaluacion_casos | otro | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/respuestas-jurado.js:49 | función _intentarResolverCaso | evaluacion_casos | otro | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/rodeos.js:522 | POST / | temporadas | otro | indicadores/historiales | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/admin/rodeos.js:529 | POST / | tipos_rodeo | otro | indicadores/historiales | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/admin/rodeos.js:541 | POST / | categorias_rodeo | otro | indicadores/historiales | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Falla cerrada | routes/admin/rodeos.js:589 | PATCH /:id | rodeos | null→404 | indicadores/historiales | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/admin/rodeos.js:601 | PATCH /:id | temporadas | otro | indicadores/historiales | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/admin/rodeos.js:631 | PATCH /:id | tipos_rodeo | otro | indicadores/historiales | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/admin/rodeos.js:643 | PATCH /:id | categorias_rodeo | null→campos vacíos | indicadores/historiales | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Falla cerrada | routes/admin/rodeos.js:813 | DELETE /:id | rodeos | null→404 | indicadores/historiales | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/admin/rodeos.js:824 | DELETE /:id | asignaciones | null→campos vacíos | indicadores/historiales | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Falla cerrada | routes/admin/rodeos.js:871 | POST /:id/publicar-designaciones | rodeos | null→404 | indicadores/historiales | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/admin/rodeos.js:933 | función cargarContextoCambioDelegado | rodeos | otro | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/rodeos.js:952 | función cargarContextoCambioDelegado | rodeos_delegado_institucional | otro | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/rodeos.js:961 | función cargarContextoCambioDelegado | cartillas_delegado | otro | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/rodeos.js:1291 | función _historialYDesignaciones | notas_rodeo | null→lista vacía | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/rodeos.js:1325 | función _repiteAsociacionSet | asignaciones | null→lista vacía | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Falla cerrada | routes/admin/rodeos.js:1339 | GET /:id/jurados-disponibles | rodeos | null→404 | indicadores/historiales | no | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/admin/rodeos.js:1370 | GET /:id/jurados-disponibles | disponibilidad_usuarios | null→lista vacía | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/rodeos.js:1387 | GET /:id/jurados-disponibles | asignaciones | null→lista vacía | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/rodeos.js:1418 | GET /:id/jurados-disponibles | asignaciones | null→lista vacía | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Falla cerrada | routes/admin/rodeos.js:1527 | GET /:id/jurados-candidatos-reemplazo | asignaciones | null→404 | indicadores/historiales | no | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/rodeos.js:1540 | GET /:id/jurados-candidatos-reemplazo | rodeos | null→404 | indicadores/historiales | no | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/admin/rodeos.js:1570 | GET /:id/jurados-candidatos-reemplazo | disponibilidad_usuarios | null→lista vacía | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/rodeos.js:1584 | GET /:id/jurados-candidatos-reemplazo | asignaciones | null→lista vacía | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/rodeos.js:1602 | GET /:id/jurados-candidatos-reemplazo | asignaciones | null→lista vacía | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/admin/usuarios.js:27 | función generarCodigo | usuarios_pagados | otro | permisos/usuarios | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Falla cerrada | routes/admin/usuarios.js:195 | PATCH /:id | usuarios_pagados | null→404 | permisos/usuarios | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/usuarios.js:326 | PATCH /:id/categoria | usuarios_pagados | null→404 | permisos/usuarios | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/usuarios.js:372 | PATCH /:id/activar | usuarios_pagados | null→404 | permisos/usuarios | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/usuarios.js:426 | PATCH /:id/estado | usuarios_pagados | null→404 | permisos/usuarios | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/usuarios.js:476 | PATCH /:id/suspender | usuarios_pagados | null→404 | permisos/usuarios | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/usuarios.js:519 | PATCH /:id/no-certificado | usuarios_pagados | null→404 | permisos/usuarios | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/usuarios.js:546 | PATCH /:id/en-retiro | usuarios_pagados | null→404 | permisos/usuarios | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/usuarios.js:569 | POST /:id/resetear-password | usuarios_pagados | null→404 | permisos/usuarios | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/admin/usuarios.js:607 | DELETE /:id | usuarios_pagados | null→404 | permisos/usuarios | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/admin/usuarios.js:688 | GET /:id/historial | notas_rodeo | null→lista vacía | permisos/usuarios | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Falla cerrada | routes/auth.js:174 | POST /cambiar-password | ? | null→404 | permisos/usuarios | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/institucional/auth.js:109 | POST /cambiar-password | cuentas_institucionales | null→404 | permisos/usuarios | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/institucional/cartilla.js:123 | función rodeoDeMiAsociacion | rodeos | otro | cartillas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/institucional/cartilla.js:148 | función tieneDelegadoRentadoDesignado | asignaciones | otro | cartillas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/institucional/cartilla.js:163 | función delegadoValido | delegados_asociacion | otro | cartillas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/institucional/cartilla.js:210 | GET /rodeo/:rodeo_id | delegados_asociacion | otro | cartillas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/institucional/cartilla.js:297 | POST /rodeo/:rodeo_id | rodeos_delegado_institucional | otro | cartillas | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Falla cerrada | routes/institucional/cartilla.js:369 | PATCH /:id | cartillas_delegado | null→404 | cartillas | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/institucional/cartilla.js:496 | POST /:id/enviar | cartillas_delegado | null→404 | cartillas | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/institucional/cartilla.js:710 | GET /:id/pdf | rodeos_delegado_institucional | null→campos vacíos | cartillas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/institucional/rodeos.js:283 | POST /:rodeo_id/seleccionar-delegado | asignaciones | otro | indicadores/historiales | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/usuario/adjuntos.js:79 | POST / | asignaciones | otro | complementario | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Falla cerrada | routes/usuario/adjuntos.js:126 | GET /:id/url | rodeo_adjuntos | null→404 | complementario | no | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/usuario/adjuntos.js:162 | DELETE /:id | rodeo_adjuntos | null→404 | complementario | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/usuario/asignaciones.js:17 | POST /:id/responder | asignaciones | null→404 | designaciones | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/usuario/asignaciones.js:165 | PATCH /:id/km | asignaciones | null→404 | designaciones | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/usuario/capacitaciones.js:176 | GET /:asignacion_id/materiales | capacitacion_asignaciones | null→404 | complementario | no | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/usuario/capacitaciones.js:220 | GET /:asignacion_id/iniciar | capacitacion_asignaciones | null→404 | complementario | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/usuario/capacitaciones.js:285 | GET /:asignacion_id/iniciar | capacitacion_intentos | otro | complementario | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/usuario/capacitaciones.js:308 | GET /:asignacion_id/iniciar | capacitacion_preguntas | null→lista vacía | complementario | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/usuario/capacitaciones.js:320 | GET /:asignacion_id/iniciar | capacitacion_alternativas | null→lista vacía | complementario | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/usuario/capacitaciones.js:334 | GET /:asignacion_id/iniciar | capacitacion_respuestas | null→lista vacía | complementario | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/usuario/capacitaciones.js:463 | POST /intentos/:id/responder | capacitacion_intentos | otro | complementario | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/usuario/cartilla-delegado.js:93 | función cargarJuradosRodeo | asignaciones | null→lista vacía | cartillas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/usuario/cartilla-delegado.js:111 | GET /rodeo/:rodeo_id | asignaciones | otro | cartillas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/usuario/cartilla-delegado.js:150 | POST /rodeo/:rodeo_id | asignaciones | otro | cartillas | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/usuario/cartilla-delegado.js:165 | POST /rodeo/:rodeo_id | cartillas_delegado | otro | cartillas | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Falla cerrada | routes/usuario/cartilla-delegado.js:226 | PATCH /:id | cartillas_delegado | null→404 | cartillas | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/usuario/cartilla-delegado.js:283 | POST /:id/enviar | cartillas_delegado | null→404 | cartillas | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/usuario/cartilla-delegado.js:392 | POST /:id/enviar | rodeos | otro | cartillas | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/usuario/cartillas.js:36 | GET /:asignacion_id | rodeos | otro | cartillas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/usuario/cartillas.js:43 | GET /:asignacion_id | usuarios_pagados | otro | cartillas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/usuario/cartillas.js:51 | GET /:asignacion_id | asignaciones | otro | cartillas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/usuario/cartillas.js:60 | GET /:asignacion_id | usuarios_pagados | otro | cartillas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/usuario/cartillas.js:71 | GET /:asignacion_id | cartillas_jurado | otro | cartillas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Falla cerrada | routes/usuario/cartillas.js:95 | PATCH /:asignacion_id | asignaciones | null→404 | cartillas | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/usuario/cartillas.js:110 | PATCH /:asignacion_id | cartillas_jurado | null→campos vacíos | cartillas | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Falla cerrada | routes/usuario/cartillas.js:161 | POST /:asignacion_id/enviar | asignaciones | null→404 | cartillas | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/usuario/cartillas.js:176 | POST /:asignacion_id/enviar | cartillas_jurado | null→campos vacíos | cartillas | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/usuario/cartillas.js:289 | POST /:asignacion_id/enviar | cartillas_jurado | otro | cartillas | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/usuario/cartillas.js:296 | POST /:asignacion_id/enviar | cartillas_jurado | otro | cartillas | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/usuario/cartillas.js:304 | POST /:asignacion_id/enviar | cartillas_jurado | otro | cartillas | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Falla cerrada | routes/usuario/cartillas.js:324 | GET /:asignacion_id/pdf | cartillas_jurado | null→404 | cartillas | no | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/usuario/evaluaciones.js:25 | GET / | usuarios_pagados | otro | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/usuario/evaluaciones.js:35 | GET / | asignaciones | null→campos vacíos | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/usuario/evaluaciones.js:50 | GET / | evaluaciones | null→lista vacía | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/usuario/evaluaciones.js:92 | GET / | evaluacion_respuestas_jurado | null→lista vacía | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Falla cerrada | routes/usuario/evaluaciones.js:175 | GET /:id/casos | evaluaciones | null→404 | evaluaciones/notas | no | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/usuario/evaluaciones.js:187 | GET /:id/casos | asignaciones | null→403 | evaluaciones/notas | no | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/usuario/evaluaciones.js:200 | GET /:id/casos | evaluacion_ciclos | null→lista vacía | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/usuario/evaluaciones.js:217 | GET /:id/casos | evaluacion_casos | null→lista vacía | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/usuario/evaluaciones.js:234 | GET /:id/casos | evaluacion_respuestas_jurado | null→lista vacía | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/usuario/evaluaciones.js:250 | GET /:id/casos | evaluacion_comentarios_jurado_ciclo | null→lista vacía | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Falla cerrada | routes/usuario/evaluaciones.js:288 | GET /:id/resultado | evaluaciones | null→404 | evaluaciones/notas | no | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/usuario/evaluaciones.js:303 | GET /:id/resultado | asignaciones | null→403 | evaluaciones/notas | no | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/usuario/evaluaciones.js:319 | GET /:id/resultado | evaluacion_ciclos | null→lista vacía | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | routes/usuario/evaluaciones.js:355 | GET /:id/resultado | evaluacion_respuestas_jurado | null→lista vacía | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Falla cerrada | routes/usuario/evaluaciones.js:411 | POST /:id/comentario-final | evaluaciones | null→404 | evaluaciones/notas | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/usuario/evaluaciones.js:423 | POST /:id/comentario-final | asignaciones | null→403 | evaluaciones/notas | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/usuario/evaluaciones.js:564 | POST /:id/casos/:casoId/responder | evaluacion_respuestas_jurado | null→campos vacíos | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Falla cerrada | routes/usuario/evaluaciones.js:607 | POST /:id/ciclos/:cicloId/comentario | evaluaciones | null→404 | evaluaciones/notas | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/usuario/evaluaciones.js:617 | POST /:id/ciclos/:cicloId/comentario | asignaciones | null→403 | evaluaciones/notas | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/usuario/evaluaciones.js:629 | POST /:id/ciclos/:cicloId/comentario | evaluacion_ciclos | null→404 | evaluaciones/notas | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/usuario/links.js:46 | DELETE /:id | rodeo_links | null→404 | complementario | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/usuario/material-complementario.js:91 | POST /:id/interaccion | material_complementario | null→404 | complementario | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Falla cerrada | routes/usuario/perfil.js:23 | PATCH / | usuarios_pagados | null→404 | permisos/usuarios | sí | Distinguir error de "no existe": responder 500 con el mensaje real en vez de 404/403. |
| P2 | Pendiente | routes/usuario/perfil.js:43 | PATCH / | usuarios_pagados | otro | permisos/usuarios | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | routes/usuario/perfil.js:64 | PATCH / | usuarios_pagados | otro | permisos/usuarios | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | services/evaluacionCreacion.js:15 | función cargarConfiguracion | evaluacion_configuracion | otro | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | services/historialResponsableInstitucional.js:61 | función obtenerHistorialResponsables | administradores | null→lista vacía | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | services/historialResponsableInstitucional.js:84 | función obtenerHistorialResponsables | delegados_asociacion | null→lista vacía | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | services/importacion.js:197 | función procesarImportacion | tipos_rodeo | null→lista vacía | otros | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | services/importacion.js:202 | función procesarImportacion | usuarios_pagados | null→lista vacía | otros | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | services/importacion.js:340 | función procesarImportacion | asignaciones | otro | otros | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | services/importacion.js:389 | función procesarImportacion | rodeos | otro | otros | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | services/importacion.js:399 | función procesarImportacion | asignaciones | otro | otros | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | services/informeGestion/cargaDatos.js:61 | función resolverTemporada | temporadas | otro | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | services/informeGestion/collerasSnapshot.js:96 | función temporadaDelDia | temporadas | otro | indicadores/historiales | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | services/informeGestion/importAsociaciones.js:183 | función confirmarAsociaciones | asociaciones | otro | indicadores/historiales | sí | Verificar el error; la escritura posterior es de datos complementarios. |
| P2 | Pendiente | services/publicacion.js:192 | función continuarTrasDecisionComision | evaluaciones | otro | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | services/revisionesComision.js:258 | función detalleRevision | evaluacion_revisiones_comision | otro | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | services/revisionesComision.js:262 | función detalleRevision | evaluacion_casos | otro | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P2 | Pendiente | services/revisionesComision.js:349 | función detalleRevision | administradores | null→campos vacíos | evaluaciones/notas | no | Responder 500 explícito en vez de mostrar vacío. |
| P3 | Pendiente | routes/admin/adjuntos.js:97 | GET / | administradores | null→lista vacía | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/admin/capacitaciones.js:141 | GET /pruebas | capacitacion_preguntas | null→lista vacía | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/admin/capacitaciones.js:205 | GET /pruebas/:id | capacitacion_preguntas | null→lista vacía | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/admin/capacitaciones.js:215 | GET /pruebas/:id | capacitacion_alternativas | null→lista vacía | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/admin/capacitaciones.js:674 | GET /preguntas/:id/impacto | capacitacion_asignaciones | null→lista vacía | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/admin/capacitaciones.js:684 | GET /preguntas/:id/impacto | capacitacion_intentos | null→lista vacía | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/admin/capacitaciones.js:827 | GET /pruebas/:id/asignaciones | capacitacion_intentos | null→lista vacía | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/admin/capacitaciones.js:934 | GET /pruebas/:id/resultados | capacitacion_intentos | null→lista vacía | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/admin/capacitaciones.js:1021 | GET /pruebas/:id/estadisticas | capacitacion_preguntas | otro | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/admin/capacitaciones.js:1265 | GET /intentos/:id/detalle | capacitacion_pruebas | otro | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/admin/capacitaciones.js:1271 | GET /intentos/:id/detalle | capacitacion_preguntas | null→lista vacía | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/admin/capacitaciones.js:1283 | GET /intentos/:id/detalle | capacitacion_alternativas | null→lista vacía | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/admin/capacitaciones.js:1295 | GET /intentos/:id/detalle | capacitacion_respuestas | null→lista vacía | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/admin/capacitaciones.js:1399 | GET /pruebas/:id/exportar | capacitacion_asignaciones | otro | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/admin/capacitaciones.js:1412 | GET /pruebas/:id/exportar | capacitacion_intentos | null→lista vacía | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/admin/capacitaciones.js:1516 | GET /banco-preguntas | capacitacion_banco_alternativas | null→lista vacía | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/admin/capacitaciones.js:1603 | GET /banco-preguntas/exportar | capacitacion_banco_alternativas | null→lista vacía | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/admin/capacitaciones.js:1682 | GET /banco-preguntas/:id | capacitacion_banco_alternativas | null→lista vacía | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/admin/capacitaciones.js:1729 | PUT /banco-preguntas/:id | capacitacion_banco_alternativas | null→lista vacía | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/usuario/adjuntos.js:27 | GET / | asignaciones | otro | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/usuario/capacitaciones.js:94 | GET / | capacitacion_intentos | null→lista vacía | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/usuario/capacitaciones.js:541 | GET /intentos/:id/respuestas/:preguntaId | capacitacion_intentos | otro | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/usuario/capacitaciones.js:556 | GET /intentos/:id/respuestas/:preguntaId | capacitacion_respuestas | otro | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/usuario/capacitaciones.js:577 | GET /intentos/:id/estado | capacitacion_intentos | otro | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/usuario/capacitaciones.js:621 | POST /intentos/:id/finalizar | capacitacion_intentos | otro | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/usuario/capacitaciones.js:660 | POST /intentos/:id/finalizar | capacitacion_intentos | null→campos vacíos | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/usuario/capacitaciones.js:708 | POST /intentos/:id/abandonar | capacitacion_intentos | otro | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/usuario/capacitaciones.js:761 | GET /intentos/:id/resultado | capacitacion_intentos | otro | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/usuario/capacitaciones.js:783 | GET /intentos/:id/resultado | capacitacion_preguntas | null→lista vacía | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/usuario/capacitaciones.js:793 | GET /intentos/:id/resultado | capacitacion_alternativas | null→lista vacía | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/usuario/capacitaciones.js:804 | GET /intentos/:id/resultado | capacitacion_respuestas | null→lista vacía | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | routes/usuario/links.js:14 | GET / | asignaciones | otro | complementario | no | Mejora: registrar y mostrar el error. |
| P3 | Pendiente | services/controlGestion.js:691 | función obtenerComentarioActual | datos_monitor_rodeo | null→campos vacíos | otros | no | Mejora: registrar y mostrar el error. |

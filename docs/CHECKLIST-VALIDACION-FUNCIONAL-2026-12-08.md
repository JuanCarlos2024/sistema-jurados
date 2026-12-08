# Checklist de validación funcional — cierre del plan de estabilización

Fecha: 2026-12-08 · Versión publicada: `6bc4cc8` y documentación posterior.

Este checklist es para la validación final, desde los portales reales, de quien administra el sistema.

**Cómo leer las columnas**
- **Modifica:** **No** es solo lectura y puede hacerse en producción. **Sí** escribe datos: hágalo con datos sintéticos en un ambiente local o de pruebas, salvo que autorice expresamente un caso real.
- **Prioridad:** **A** es crítica (dinero, notas o integridad); **B**, importante; **C**, complementaria.
- **Tiempo esperado:** viene de mediciones locales contra producción. En Render puede variar según la latencia hacia Supabase. Un tiempo mucho mayor, o un error, debe informarse.

## Portal de Administración

| # | Funcionalidad | Prueba | Resultado esperado | Modifica | Prioridad | Tiempo esperado |
|---|---|---|---|---|---|---|
| 1 | Planilla mensual de pagos | Exportar abril, mayo, septiembre, octubre, noviembre y diciembre de 2026 | Se descarga el Excel. Totales iguales a los conocidos. Aparecen las personas inactivas con designaciones pagables (las 7 personas y 14 designaciones de la revisión) | No | A | < 5 s por mes |
| 2 | Reportes por asociación, club y tipo de rodeo | 2026 completo | Los bonos **no** aparecen en $0 y las designaciones rechazadas no suman | No | A | < 3 s |
| 3 | Detalle por asociación | Elegir una asociación con designaciones | La lista se muestra; una designación rechazada aparece con montos en $0 | No | A | < 2 s |
| 4 | Bonos por persona | 2026 completo | Total y montos coherentes; sin bonos de designaciones rechazadas | No | A | < 3 s |
| 5 | Excel agregado | Tipo asociación, club y tipo de rodeo | Los 3 se descargan con pago base y bonos | No | A | < 3 s |
| 6 | Excel de bonos | Exportar "todos" y uno por estado | **Todas** las filas, sin corte en 1.000, la más reciente primero | No | A | < 5 s |
| 7 | Excel de pendientes de importación | Exportar | Todas las filas pendientes | No | B | < 5 s |
| 8 | Historial de Designaciones | Abrir la temporada 2026 | Se carga con reemplazos, propuestas y auditoría | No | A | < 2 s |
| 9 | Exportación del Historial | Exportar la temporada 2026 | Excel con 3 hojas (Resumen, Historial cronológico, Propuesta original) | No | B | < 4 s |
| 10 | Rodeos | Listado con filtro "estado del jurado", búsqueda libre por nombre de jurado y página 2 o siguientes | Totales y páginas sin duplicados ni HTTP 500 | No | A | < 3 s |
| 11 | Contadores de pendientes y "Priorizar pendientes" | Abrir | Los contadores coinciden con el listado | No | B | < 3 s |
| 12 | Excel de Rodeos | Exportar con y sin filtros | Las cantidades coinciden con el listado | No | B | < 3 s |
| 13 | Análisis de Casos | Filtros "con respuestas" y "sin respuestas", rango de fechas, búsqueda por jurado y exportar | Con respuestas y sin ellas suman el total; la exportación incluye todo | No | A | < 4 s |
| 14 | Reportes de Evaluación y su dashboard | Abrir pantallas y CSV de Evaluaciones y Jurados | Muestran datos (no "Sin resultados"); la categoría de jurados es la histórica | No | B | < 3 s |
| 15 | Reporte Deportivo | Pantalla y las 4 exportaciones | Archivos completos | No | B | < 7 s |
| 16 | Evaluación de Desempeño | Pantalla y `/excel` del año | Datos completos | No | B | < 3 s |
| 17 | Matriz de Participación y Dashboard | Abrir el año 2026 | Datos visibles; las alertas solo consideran personas activas | No | C | < 3 s |
| 18 | Informe de Gestión | Abrir con un período definido | Se genera sin error | No | C | < 8 s |
| 19 | Hoja de Vida | Un jurado con muchas designaciones | Notas, comparaciones y frecuencia visibles | No | B | < 4 s |
| 20 | Propuestas de Designación | Abrir una propuesta existente, sin aplicarla | Candidatos, advertencias y evidencia visibles | No | B | — |
| 21 | Designación manual | Designar con disponibilidad y sin cruce; repetir con un cruce de fechas | La primera se crea; la segunda se rechaza con un mensaje claro | **Sí** | A | — |
| 22 | Km desde administración | Registrar km en una designación con bono existente | Se actualiza **ese** bono; no aparece un segundo | **Sí** | A | — |
| 23 | Resolver un pendiente de importación | Insertar un pendiente | Se crea una sola designación y el pendiente queda resuelto | **Sí** | B | — |
| 24 | Cerrar ciclo (descuento automático y apelación) | Cerrar un ciclo de prueba | Casos resueltos según las reglas; si hay derivados a Comisión, no permite cerrar | **Sí** | A | — |
| 25 | Aprobar y publicar evaluación | Aprobar una evaluación de prueba con un rechazo ya decidido por el analista | La resolución respeta la decisión del analista; la nota coincide con la esperada | **Sí** | A | — |
| 26 | Finalizar evaluación | Finalizar una evaluación de prueba con casos pendientes | Resuelve con los descuentos correctos; no publica con casos sin resolver | **Sí** | A | — |
| 27 | Eliminación definitiva de evaluación | Eliminar una evaluación anulada de prueba | Se elimina por completo, o informa un error sin indicar éxito | **Sí** | B | — |
| 28 | Quitar asignación de capacitación | Quitar una asignación con intentos y otra sin intentos | La primera se rechaza; la segunda se quita | **Sí** | B | — |

## Portal del Jurado

| # | Funcionalidad | Prueba | Resultado esperado | Modifica | Prioridad | Tiempo esperado |
|---|---|---|---|---|---|---|
| 29 | Mis designaciones e historial | Abrir | Designaciones completas y vigentes | No | A | < 3 s |
| 30 | Mi desempeño | Abrir | Promedio propio y de la categoría visibles (no "sin promedio" por error) | No | B | < 3 s |
| 31 | Hoja de Vida | Abrir | Datos completos | No | B | < 4 s |
| 32 | Solicitar bono | Solicitar en una designación de prueba y repetir | El segundo intento se rechaza ("ya existe un bono") | **Sí** | A | — |
| 33 | Cambio de km | Cambiar el km de una designación de prueba con bono | Se actualiza el bono existente; no se crea otro | **Sí** | A | — |
| 34 | Responder un caso (modo apelación) | Responder un caso de prueba | Se registra una vez; un segundo envío indica "Ya respondiste" | **Sí** | B | — |

## Portal Institucional (asociaciones)

| # | Funcionalidad | Prueba | Resultado esperado | Modifica | Prioridad | Tiempo esperado |
|---|---|---|---|---|---|---|
| 35 | Rodeos de la asociación | Abrir el listado | Rodeos completos de la asociación | No | B | < 3 s |
| 36 | Seleccionar delegado | En un rodeo **con** Delegado Rentado vigente | Se rechaza: "tiene un Delegado Rentado designado" | **Sí** (solo si no lo rechaza) | A | — |

## Comisión Técnica

| # | Funcionalidad | Prueba | Resultado esperado | Modifica | Prioridad | Tiempo esperado |
|---|---|---|---|---|---|---|
| 37 | Revisiones pendientes | Abrir el listado y su detalle | Casos y antecedentes completos | No | B | < 3 s |
| 38 | Decisión de la Comisión | Decidir una revisión de prueba | La evaluación sigue su flujo; no vuelve a "en proceso" con derivados pendientes | **Sí** | B | — |

## Si algo falla
Anote la fecha, la hora, el portal, la pantalla, los filtros usados y el mensaje mostrado.
- Los mensajes no incluyen detalles técnicos: el detalle queda en el log del servidor (Render) con la misma hora.
- No reintente operaciones que escriben datos hasta revisar el log.

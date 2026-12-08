const express = require('express');
const router = express.Router();
const supabase = require('../../config/supabase');
const ExcelJS = require('exceljs');
const { obtenerCollerasCompletas } = require('../../services/colleras-completas');
const { cargarComparativaColleras } = require('../../services/informeGestion/collerasComparativa');
const { seleccionarPorLotes, seleccionarPaginado } = require('../../services/consultaPorLotes');
// Release 5 (rendimiento): lotes en paralelo (resultado en el mismo orden; mismas garantías).
const CONCURRENCIA_LOTES = 4;

// ── Integridad de la información (incidente 2026-12-02, Release 2) ─────────
// Antes, salvo la consulta de rodeos, TODAS las consultas de obtenerDatos()
// y de las exportaciones ignoraban su `error`: con períodos amplios el
// `.in()` superaba el límite de cabeceras de Node (o el de URL de la API,
// HTTP 400) y el Excel se generaba igual, con jurados, notas, monitoreo,
// cartillas y casos VACÍOS como si no existieran. Ahora:
//   · `.in()` por lotes de 150 IDs y paginación completa (consultaPorLotes.js);
//   · cualquier error de consulta se propaga y la ruta NO genera el archivo
//     (responde 500 con el motivo) — datos ausentes en la base siguen
//     mostrándose como antes ("—", vacío, 0), datos NO recuperados nunca.
// Mantiene el prefijo funcional de cada consulta en el mensaje de error.
async function conPrefijo(prefijo, promesa) {
    try { return await promesa; } catch (e) { throw new Error(prefijo + ': ' + e.message); }
}
function verificar(prefijo, { data, error }) {
    if (error) throw new Error(prefijo + ': ' + (error.message || String(error)));
    return data;
}
// Orden estable de los rodeos: fecha descendente (criterio existente) y, a
// igual fecha, por id — antes el desempate dependía del orden físico de la
// tabla y podía cambiar entre una descarga y otra.
function ordenarRodeos(a, b) {
    return (b.fecha || '').localeCompare(a.fecha || '') || String(b.id).localeCompare(String(a.id));
}

// ── Cartillas de varios jurados (Release 2 — regla aprobada 2026-12-07) ───
// Un rodeo puede tener más de un jurado con designación vigente y, por lo
// tanto, más de una cartilla oficial. Antes se mostraba la "primera" cartilla
// leída (orden físico; luego, orden por UUID): una selección arbitraria que
// podía ocultar, por ejemplo, que un jurado informó faltas.
// Cartillas OFICIALES de un rodeo = versión vigente (es_actual), enviada (no
// borrador ni reabierta) y de un jurado con designación vigente en el rodeo
// (asignación activa, no rechazada — el mismo criterio de la columna
// "Jurado(s)"); los jurados reemplazados que no ejercieron quedan fuera. Se
// presentan en orden estable por nombre del jurado (id de usuario solo como
// desempate), nunca por UUID de la cartilla, fecha de envío ni orden de lectura.
// Campos de un solo valor: si todas las cartillas informan lo mismo se muestra
// una vez; si difieren, "Valor (Jurado 1) / Valor (Jurado 2)". Una respuesta
// ausente se rotula "Sin respuesta" (nunca se interpreta como "No").
const SIN_RESPUESTA_CARTILLA = 'Sin respuesta';
const CAMPOS_CARTILLA_REPORTE = ['hora_inicio', 'serie_campeones_2_vueltas', 'caseta_adecuada', 'hubo_faltas', 'descripcion_faltas',
    'hubo_ganado_fuera_peso', 'clasificacion_peso', 'filas_ganado', 'hubo_movimiento_rienda', 'registros_rienda', 'observaciones_finales'];
const cartillaSiNo = (v) => v === 'si' ? 'Sí' : v === 'no' ? 'No' : null;
const cartillaCumple = (v) => v === 'si' ? 'Cumple' : v === 'no' ? 'No cumple' : null;
const cartillaTexto = (v) => (typeof v === 'string' && v.trim() !== '') ? v.trim() : null;

function compararCartillasOficiales(a, b) {
    return a.jurado.localeCompare(b.jurado, 'es', { sensitivity: 'base' }) || a.jurado.localeCompare(b.jurado)
        || String(a.usuario_pagado_id).localeCompare(String(b.usuario_pagado_id))
        // Solo determinismo de presentación si un mismo jurado tuviera dos
        // cartillas vigentes (hoy no ocurre): no decide qué cartilla se muestra.
        || String(a.id).localeCompare(String(b.id));
}
function componerRespuestaCartillas(oficiales, campo, mapear) {
    if (oficiales.length === 0) return null;
    const valores = oficiales.map(o => mapear(o.datos[campo]));
    if (valores.every(v => v === valores[0])) return valores[0];
    return oficiales.map((o, i) => `${valores[i] ?? SIN_RESPUESTA_CARTILLA} (${o.jurado})`).join(' / ');
}
function algunaCartillaResponde(oficiales, campo, valor) {
    return oficiales.some(o => o.datos[campo] === valor);
}
// Textos libres (descripción de faltas, observaciones): se conservan TODOS;
// con más de una cartilla oficial, cada texto lleva el nombre de su jurado.
function textosCartillas(oficiales, campo, filtro = () => true) {
    const textos = oficiales.filter(filtro)
        .map(o => ({ jurado: o.jurado, texto: cartillaTexto(o.datos[campo]) }))
        .filter(x => x.texto);
    if (textos.length === 0) return null;
    return oficiales.length > 1 ? textos.map(x => `${x.jurado}: ${x.texto}`).join(' | ') : textos[0].texto;
}
// Detalle de ganado / rienda (Excel Detallado y Detalle de Fin de Semana): un
// bloque por cada cartilla oficial que respondió "Sí"; con varias cartillas,
// cada bloque se encabeza con el nombre del jurado.
function bloquesCartillas(f, campoSi, construir) {
    const oficiales = f.cartillas_oficiales || [];
    const conSi = oficiales.filter(o => o.datos[campoSi] === 'si');
    if (conSi.length === 0) return '—';
    return conSi.map(o => {
        const txt = construir(o.datos).join('\n') || 'Sí (sin registros)';
        return oficiales.length > 1 ? `${o.jurado}:\n${txt}` : txt;
    }).join('\n');
}
function fmtGanadoCartillas(f) {
    return bloquesCartillas(f, 'hubo_ganado_fuera_peso', (d) => {
        const partes = [];
        if (d.clasificacion_peso) partes.push(`Clasificación: ${d.clasificacion_peso}`);
        for (const fg of (Array.isArray(d.filas_ganado) ? d.filas_ganado : [])) {
            const linea = [
                fg.serie ? `Serie: ${fg.serie}` : '',
                fg.cantidad ? `Cant: ${fg.cantidad}` : '',
                fg.porcentaje ? `%: ${fg.porcentaje}` : '',
                fg.observacion ? `Obs: ${fg.observacion}` : ''
            ].filter(Boolean).join(' — ');
            if (linea) partes.push(linea);
        }
        return partes;
    });
}
function fmtRiendaCartillas(f) {
    return bloquesCartillas(f, 'hubo_movimiento_rienda', (d) => (Array.isArray(d.registros_rienda) ? d.registros_rienda : []).map(rr => [
        rr.nombre_socio ? `${rr.nombre_socio}${rr.rut_socio ? ' (' + rr.rut_socio + ')' : ''}` : '',
        rr.nro_socio ? `N° socio: ${rr.nro_socio}` : '',
        rr.nombre_equino ? `Equino: ${rr.nombre_equino}${rr.nro_inscripcion ? ' (N° ' + rr.nro_inscripcion + ')' : ''}` : '',
        rr.categoria ? `Categoría: ${rr.categoria}` : '',
        rr.sistema ? `Sistema: ${rr.sistema}` : '',
        rr.puntaje ? `Puntaje: ${rr.puntaje}` : ''
    ].filter(Boolean).join(' — ')).filter(Boolean));
}
// Ciclos, casos NO anulados y comentario del jefe para las hojas "Detalle"
// (/export-detalle y /export-fin-semana). Mismas consultas y columnas que
// antes, ahora por lotes y con errores propagados. El orden original lo
// daba el SQL (`order ciclo_id, numero_caso`); al leer por lotes se
// reproduce en memoria con el mismo criterio (uuid en minúsculas compara
// igual que en Postgres; NULLs al final, como ORDER BY ... ASC), y con id
// como desempate estable.
async function cargarCasosDetalle(evalIds) {
    const cicloMap = {};
    const casosByEval = {};
    const comentJefeByEval = {};
    if (!evalIds.length) return { cicloMap, casosByEval, comentJefeByEval };

    const ciclos = await conPrefijo('evaluacion_ciclos', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
        construirConsulta: (opc) => supabase.from('evaluacion_ciclos').select('id, evaluacion_id, numero_ciclo', opc),
        columna: 'evaluacion_id', ids: evalIds, ordenarPor: 'id'
    }));
    for (const c of ciclos) cicloMap[c.id] = c;

    const cicloIds = Object.keys(cicloMap);
    const casos = await conPrefijo('evaluacion_casos', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
        construirConsulta: (opc) => supabase.from('evaluacion_casos')
            .select(`
                id, ciclo_id, evaluacion_id, numero_caso,
                tipo_caso, descripcion, video_url,
                descuento_puntos, resolucion_final,
                comentario_analista, decision_analista,
                comentario_comision, decision_comision,
                anulado
            `, opc)
            .eq('anulado', false),
        columna: 'ciclo_id', ids: cicloIds, ordenarPor: 'id'
    }));
    const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
    casos.sort((a, b) => cmp(String(a.ciclo_id), String(b.ciclo_id))
        || ((a.numero_caso === null) - (b.numero_caso === null))
        || ((a.numero_caso ?? 0) - (b.numero_caso ?? 0))
        || cmp(String(a.id), String(b.id)));
    for (const c of casos) {
        if (!casosByEval[c.evaluacion_id]) casosByEval[c.evaluacion_id] = [];
        casosByEval[c.evaluacion_id].push(c);
    }

    const evJefe = await conPrefijo('evaluaciones (comentario jefe)', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
        construirConsulta: (opc) => supabase.from('evaluaciones').select('id, comentario_jefe', opc),
        columna: 'id', ids: evalIds, ordenarPor: 'id'
    }));
    for (const e of evJefe) comentJefeByEval[e.id] = e.comentario_jefe || '';
    return { cicloMap, casosByEval, comentJefeByEval };
}

function mensajeExport(nombre, e) {
    return `No se pudo generar ${nombre}: ${e.message}. No se generó ningún archivo; intente nuevamente.`;
}

const HEADER_STYLE = {
    font: { bold: true, color: { argb: 'FFFFFFFF' } },
    fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1e3a5f' } },
    alignment: { horizontal: 'center', vertical: 'middle' },
    border: { top: { style: 'thin' }, bottom: { style: 'thin' }, left: { style: 'thin' }, right: { style: 'thin' } }
};

function fmtFecha(f) {
    if (!f) return '';
    const [y, m, d] = f.split('T')[0].split('-');
    return `${d}/${m}/${y}`;
}

// resolucion_final que implican descuento efectivo real
const RESOL_EFECTIVAS = new Set(['interpretativa_confirmada', 'reglamentaria_confirmada', 'apelacion_rechazada']);

// ── Consulta principal ─────────────────────────────────────────────
async function obtenerDatos(q, paginar = true) {
    const {
        fecha_desde, fecha_hasta, club, asociacion, tipo_rodeo_id,
        estado_evaluacion, resultados_alterados, buscar, jurado_id, delegado_id,
        modo_flujo,
        page = 1, limit = 50
    } = q;

    // Pre-filtro por persona
    let rodeoIdsFiltro = null;
    if (jurado_id) {
        const data = await conPrefijo('asignaciones (filtro jurado)', seleccionarPaginado({
            construirConsulta: (opc) => supabase.from('asignaciones').select('id, rodeo_id', opc)
                .eq('usuario_pagado_id', jurado_id).eq('tipo_persona', 'jurado').eq('estado', 'activo'),
            ordenarPor: 'id'
        }));
        rodeoIdsFiltro = [...new Set(data.map(r => r.rodeo_id))];
        if (rodeoIdsFiltro.length === 0) return { data: [], total: 0 };
    }
    if (delegado_id) {
        const data = await conPrefijo('asignaciones (filtro delegado)', seleccionarPaginado({
            construirConsulta: (opc) => supabase.from('asignaciones').select('id, rodeo_id', opc)
                .eq('usuario_pagado_id', delegado_id).eq('tipo_persona', 'delegado_rentado').eq('estado', 'activo'),
            ordenarPor: 'id'
        }));
        const ids = [...new Set(data.map(r => r.rodeo_id))];
        rodeoIdsFiltro = rodeoIdsFiltro ? rodeoIdsFiltro.filter(id => ids.includes(id)) : ids;
        if (rodeoIdsFiltro.length === 0) return { data: [], total: 0 };
    }

    // Rodeos — mismos filtros que antes.
    const filtrarRodeos = (q) => {
        q = q.eq('estado', 'activo');
        if (fecha_desde)     q = q.gte('fecha', fecha_desde);
        if (fecha_hasta)     q = q.lte('fecha', fecha_hasta);
        if (club)            q = q.ilike('club', `%${club}%`);
        if (asociacion)      q = q.ilike('asociacion', `%${asociacion}%`);
        if (tipo_rodeo_id)   q = q.eq('tipo_rodeo_id', tipo_rodeo_id);
        if (buscar)          q = q.or(`club.ilike.%${buscar}%,asociacion.ilike.%${buscar}%`);
        return q;
    };
    const COLS_RODEO = 'id, club, asociacion, fecha, tipo_rodeo_nombre, categoria_rodeo_nombre, observacion';

    let rodeos, count;
    if (paginar) {
        // Pantalla: una página. Desempate por id para que la paginación no
        // repita ni salte rodeos de la misma fecha entre páginas.
        let rq = filtrarRodeos(supabase.from('rodeos').select(COLS_RODEO, { count: 'exact' }))
            .order('fecha', { ascending: false })
            .order('id', { ascending: false });
        if (rodeoIdsFiltro) rq = rq.in('id', rodeoIdsFiltro);
        const offset = (parseInt(page) - 1) * parseInt(limit);
        const r = await rq.range(offset, offset + parseInt(limit) - 1);
        if (r.error) throw new Error(r.error.message);
        rodeos = r.data || [];
        count = r.count;
    } else {
        // Exportaciones: TODOS los rodeos del filtro (antes `.limit(5000)`,
        // que la API corta en 1000 sin avisar), por lotes si hay filtro de
        // persona y paginados siempre.
        rodeos = rodeoIdsFiltro
            ? await conPrefijo('rodeos', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
                construirConsulta: (opc) => filtrarRodeos(supabase.from('rodeos').select(COLS_RODEO, opc)),
                columna: 'id', ids: rodeoIdsFiltro, ordenarPor: 'id'
            }))
            : await conPrefijo('rodeos', seleccionarPaginado({
                construirConsulta: (opc) => filtrarRodeos(supabase.from('rodeos').select(COLS_RODEO, opc)),
                ordenarPor: 'id'
            }));
        rodeos.sort(ordenarRodeos);
        count = rodeos.length;
    }
    if (!rodeos || rodeos.length === 0) return { data: [], total: count || 0 };

    const rodeoIds = rodeos.map(r => r.id);

    // Cinco consultas independientes entre sí → en paralelo (5 a la vez como
    // máximo; cada una recorre sus lotes en secuencia). Promise.all propaga
    // el primer error y no deja rechazos sin manejar. Mismas consultas,
    // filtros y columnas que antes.
    const [evaluaciones, datosMonitorList, notasSecList, asigs, cartillas] = await Promise.all([
        // Evaluaciones (evaluaciones.rodeo_id es UNIQUE: el orden no cambia el mapa).
        conPrefijo('evaluaciones', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
            construirConsulta: (opc) => {
                let q = supabase.from('evaluaciones')
                    .select(`
                        id, rodeo_id, estado, nota_final, updated_at,
                        puntaje_analista_1er, puntaje_analista_2do, puntaje_analista_3er,
                        observacion_general, modo_flujo,
                        resultados_alterados, comentario_resultados_alterados,
                        casos_whatsapp
                    `, opc)
                    .eq('anulada', false)
                    .eq('es_historica_importacion', false);          // los registros históricos (solo Casos por WhatsApp) no son análisis deportivos
                if (estado_evaluacion)            q = q.eq('estado', estado_evaluacion);
                if (resultados_alterados === 'si') q = q.eq('resultados_alterados', true);
                if (resultados_alterados === 'no') q = q.eq('resultados_alterados', false);
                return q;
            },
            columna: 'rodeo_id', ids: rodeoIds, ordenarPor: 'id'
        })),
        // Datos del monitor (1 fila por rodeo).
        conPrefijo('datos_monitor_rodeo', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
            construirConsulta: (opc) => supabase.from('datos_monitor_rodeo')
                .select('rodeo_id, puntaje_oficial_1er, puntaje_oficial_2do, puntaje_oficial_3er, comentario_monitor', opc),
            columna: 'rodeo_id', ids: rodeoIds, ordenarPor: 'id'
        })),
        // Notas secundarias por rodeo (Nota Delegado / Nota Comisión) — misma tabla/columnas
        // que ya usa el resto del sistema (rodeosListado.js: cargarNotasPorRodeo(),
        // matrizParticipacion.js), 1 fila por rodeo (rodeo_id UNIQUE, migración 028). Se usa
        // en /export (columnas "Nota Delegado"/"Nota Comisión"); el resto de los endpoints de
        // este archivo simplemente no leen estas claves nuevas de `filas`.
        conPrefijo('rodeo_notas_secundarias', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
            construirConsulta: (opc) => supabase.from('rodeo_notas_secundarias')
                .select('rodeo_id, nota_delegado, nota_comision', opc),
            columna: 'rodeo_id', ids: rodeoIds, ordenarPor: 'id'
        })),
        // Asignaciones (orden por id: el orden de los nombres dentro de
        // "Jurado(s)"/"Delegado Rentado" queda estable entre descargas).
        conPrefijo('asignaciones', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
            construirConsulta: (opc) => supabase.from('asignaciones')
                .select('id, rodeo_id, tipo_persona, estado_designacion, nombre_importado, usuarios_pagados(id, nombre_completo)', opc)
                .eq('estado', 'activo')
                .neq('estado_designacion', 'rechazado'),
            columna: 'rodeo_id', ids: rodeoIds, ordenarPor: 'id'
        })),
        // Cartillas vigentes (es_actual). El orden por id solo sirve a la
        // paginación: NUNCA decide qué cartilla se muestra (ver "Cartillas de
        // varios jurados" arriba).
        conPrefijo('cartillas_jurado', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
            construirConsulta: (opc) => supabase.from('cartillas_jurado')
                .select('id, rodeo_id, usuario_pagado_id, estado, datos, enviada_en, storage_path_pdf', opc)
                .eq('es_actual', true),
            columna: 'rodeo_id', ids: rodeoIds, ordenarPor: 'id'
        }))
    ]);

    // Filtro modo_flujo en JS (null se trata como apelacion_jurado)
    let evsFiltradas = evaluaciones || [];
    if (modo_flujo === 'descuento_automatico') {
        evsFiltradas = evsFiltradas.filter(e => e.modo_flujo === 'descuento_automatico');
    } else if (modo_flujo === 'apelacion_jurado') {
        evsFiltradas = evsFiltradas.filter(e => !e.modo_flujo || e.modo_flujo === 'apelacion_jurado');
    }

    const evalPorRodeo = {};
    for (const ev of evsFiltradas) evalPorRodeo[ev.rodeo_id] = ev;
    const evalIds = evsFiltradas.map(e => e.id);

    const monitorPorRodeo = {};
    for (const dm of (datosMonitorList || [])) monitorPorRodeo[dm.rodeo_id] = dm;

    const notasSecPorRodeo = {};
    for (const n of (notasSecList || [])) notasSecPorRodeo[n.rodeo_id] = n;

    const juradosPorRodeo = {}, delegadosPorRodeo = {};
    // Nombre por usuario_pagado_id (mismas asignaciones ya leídas, sin otra
    // consulta) — solo para rotular comentarios de falta de VARIAS cartillas
    // del mismo rodeo (ver cartilla_faltas_comentarios).
    const nombrePorUsuario = {};
    // Jurados con designación vigente por rodeo — define qué cartillas son
    // oficiales (ver "Cartillas de varios jurados" arriba).
    const juradosVigentesPorRodeo = {};
    for (const a of (asigs || [])) {
        if (a.usuarios_pagados?.id && a.usuarios_pagados.nombre_completo) {
            nombrePorUsuario[a.usuarios_pagados.id] = a.usuarios_pagados.nombre_completo;
        }
        if (a.tipo_persona === 'jurado' && a.usuarios_pagados?.id) {
            if (!juradosVigentesPorRodeo[a.rodeo_id]) juradosVigentesPorRodeo[a.rodeo_id] = new Set();
            juradosVigentesPorRodeo[a.rodeo_id].add(a.usuarios_pagados.id);
        }
        const nombre = a.usuarios_pagados?.nombre_completo || a.nombre_importado;
        if (!nombre) continue;
        if (a.tipo_persona === 'jurado') {
            if (!juradosPorRodeo[a.rodeo_id]) juradosPorRodeo[a.rodeo_id] = [];
            juradosPorRodeo[a.rodeo_id].push(nombre);
        } else if (a.tipo_persona === 'delegado_rentado') {
            if (!delegadosPorRodeo[a.rodeo_id]) delegadosPorRodeo[a.rodeo_id] = [];
            delegadosPorRodeo[a.rodeo_id].push(nombre);
        }
    }

    // Ciclos, casos y comentarios DA
    const statsPorEval = {};
    const cicloMap = {};
    const cicloPorEvalNum = {};
    const comentDAMap = {};

    if (evalIds.length > 0) {
        const ciclos = await conPrefijo('evaluacion_ciclos', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
            construirConsulta: (opc) => supabase.from('evaluacion_ciclos')
                .select('id, evaluacion_id, numero_ciclo, estado, es_ciclo_sin_casos, comentario_sin_casos', opc),
            columna: 'evaluacion_id', ids: evalIds, ordenarPor: 'id'
        }));

        const cicloIds = (ciclos || []).map(c => c.id);
        for (const c of (ciclos || [])) {
            cicloMap[c.id] = c;
            if (!cicloPorEvalNum[c.evaluacion_id]) cicloPorEvalNum[c.evaluacion_id] = {};
            cicloPorEvalNum[c.evaluacion_id][c.numero_ciclo] = c;
        }

        if (cicloIds.length > 0) {
            // Antes: un solo `.in()` de ~640 ciclos (URL de ~28 KB → la API
            // respondía HTTP 400) y sin paginar (1.491 casos > max_rows 1000).
            const casos = await conPrefijo('evaluacion_casos', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
                construirConsulta: (opc) => supabase.from('evaluacion_casos')
                    .select('ciclo_id, tipo_caso, descuento_puntos, resolucion_final, estado', opc),
                columna: 'ciclo_id', ids: cicloIds, ordenarPor: 'id'
            }));

            for (const caso of (casos || [])) {
                const ciclo = cicloMap[caso.ciclo_id];
                if (!ciclo) continue;
                const eid = ciclo.evaluacion_id;
                const num = ciclo.numero_ciclo;
                if (!statsPorEval[eid]) statsPorEval[eid] = {
                    c1_total: 0, c1_desc_efectivo: 0, c1_revertidos: 0, c1_pendiente_comision: 0,
                    c2_total: 0, c2_desc_efectivo: 0, c2_revertidos: 0, c2_pendiente_comision: 0,
                    reglamentarias: 0, interpretativas: 0, informativos: 0,
                    apelaciones_acogidas: 0, apelaciones_rechazadas: 0, derivadas_comision: 0
                };
                const s = statsPorEval[eid];
                if (num === 1) {
                    s.c1_total++;
                    if (RESOL_EFECTIVAS.has(caso.resolucion_final)) s.c1_desc_efectivo += (caso.descuento_puntos || 0);
                    if (caso.resolucion_final === 'sin_descuento') s.c1_revertidos++;
                    if (caso.estado === 'derivado_comision') s.c1_pendiente_comision++;
                }
                if (num === 2) {
                    s.c2_total++;
                    if (RESOL_EFECTIVAS.has(caso.resolucion_final)) s.c2_desc_efectivo += (caso.descuento_puntos || 0);
                    if (caso.resolucion_final === 'sin_descuento') s.c2_revertidos++;
                    if (caso.estado === 'derivado_comision') s.c2_pendiente_comision++;
                }
                if (caso.tipo_caso === 'reglamentaria')  s.reglamentarias++;
                if (caso.tipo_caso === 'interpretativa') s.interpretativas++;
                if (caso.tipo_caso === 'informativo')    s.informativos++;
                if (caso.resolucion_final === 'apelacion_acogida')   s.apelaciones_acogidas++;
                if (caso.resolucion_final === 'apelacion_rechazada') s.apelaciones_rechazadas++;
                if (caso.estado === 'derivado_comision')             s.derivadas_comision++;
            }

            // Comentarios del jurado por ciclo (modo descuento_automatico)
            const comentariosDA = await conPrefijo('evaluacion_comentarios_jurado_ciclo', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
                construirConsulta: (opc) => supabase.from('evaluacion_comentarios_jurado_ciclo')
                    .select('ciclo_id, comentario, asignacion_id', opc)
                    .eq('estado', 'enviado'),
                columna: 'ciclo_id', ids: cicloIds, ordenarPor: 'id'
            }));

            if (comentariosDA?.length > 0) {
                const comentAsigIds = [...new Set(comentariosDA.map(c => c.asignacion_id))];
                const asigNames = await conPrefijo('asignaciones (nombres de comentarios)', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
                    construirConsulta: (opc) => supabase.from('asignaciones')
                        .select('id, nombre_importado, usuarios_pagados(nombre_completo)', opc),
                    columna: 'id', ids: comentAsigIds, ordenarPor: 'id'
                }));
                const asigNombreMap = {};
                for (const a of (asigNames || [])) {
                    asigNombreMap[a.id] = a.usuarios_pagados?.nombre_completo || a.nombre_importado || 'Jurado';
                }
                for (const c of comentariosDA) {
                    if (!comentDAMap[c.ciclo_id]) comentDAMap[c.ciclo_id] = [];
                    comentDAMap[c.ciclo_id].push({
                        nombre: asigNombreMap[c.asignacion_id] || 'Jurado',
                        comentario: c.comentario
                    });
                }
            }
        }
    }

    // Cartillas
    // Cartillas (ya cargadas arriba, en paralelo con el resto).
    const cartillasPorRodeo = {};
    for (const c of (cartillas || [])) {
        if (!cartillasPorRodeo[c.rodeo_id]) cartillasPorRodeo[c.rodeo_id] = [];
        cartillasPorRodeo[c.rodeo_id].push(c);
    }

    // Construir filas
    const filas = rodeos.map(rodeo => {
        const ev    = evalPorRodeo[rodeo.id] || null;
        const dm    = monitorPorRodeo[rodeo.id] || null;
        const ns    = notasSecPorRodeo[rodeo.id] || null;
        const stats = ev ? (statsPorEval[ev.id] || null) : null;
        const carts = cartillasPorRodeo[rodeo.id] || [];
        const vigentes = juradosVigentesPorRodeo[rodeo.id] || new Set();
        const cartillasOficiales = carts
            .filter(c => c.estado === 'enviada' && vigentes.has(c.usuario_pagado_id))
            .map(c => {
                const datos = {};
                for (const k of CAMPOS_CARTILLA_REPORTE) datos[k] = c.datos?.[k] ?? null;
                return { id: c.id, usuario_pagado_id: c.usuario_pagado_id, jurado: nombrePorUsuario[c.usuario_pagado_id] || 'Jurado',
                    enviada_en: c.enviada_en || null, tiene_pdf: !!c.storage_path_pdf, datos };
            })
            .sort(compararCartillasOficiales);
        const modoFlujo = ev?.modo_flujo || 'apelacion_jurado';

        const c1Obj = ev ? (cicloPorEvalNum[ev.id]?.[1] || null) : null;
        const c2Obj = ev ? (cicloPorEvalNum[ev.id]?.[2] || null) : null;
        const c1_sin_casos = !!(c1Obj?.es_ciclo_sin_casos);
        const c2_sin_casos = !!(c2Obj?.es_ciclo_sin_casos);

        // Obs jurado legacy (cartillas)
        const obsJuradoLegacy = textosCartillas(cartillasOficiales, 'observaciones_finales') || '';

        // Obs jurado DA (comentarios generales por ciclo)
        let obsJuradoDA = '';
        if (modoFlujo === 'descuento_automatico') {
            const partes = [];
            for (const [num, cicloObj] of [[1, c1Obj], [2, c2Obj]]) {
                if (!cicloObj || cicloObj.estado === 'pendiente_carga') continue;
                const prefix = `C${num}`;
                if (cicloObj.es_ciclo_sin_casos) {
                    partes.push(`${prefix}: No requiere comentario - ciclo sin casos`);
                } else {
                    const coms = comentDAMap[cicloObj.id] || [];
                    if (coms.length === 0) {
                        partes.push(`${prefix}: Sin comentario del jurado`);
                    } else {
                        partes.push(...coms.map(c => `${prefix} - ${c.nombre}: ${c.comentario}`));
                    }
                }
            }
            obsJuradoDA = partes.join(' | ');
        }

        // Corrección — SOLO para "Observación Jurado de Análisis de Jura" del
        // Excel general (/export): comentarios REALES del jurado dentro del
        // ciclo de evaluación (evaluacion_comentarios_jurado_ciclo, misma
        // fuente que obsJuradoDA), pero SIN el gate por modo_flujo y SIN el
        // texto informativo sintético ("Sin comentario del jurado"/"No
        // requiere comentario") ni el respaldo a observaciones_finales
        // (Bloque 7 de la cartilla) que sí usa obs_jurado/obsJuradoLegacy
        // para pantalla y Excel Detallado — esos NO se tocan. Si no hay
        // ningún comentario real, queda vacío (nunca se copia texto de otra
        // fuente para "rellenar" la celda).
        const comentariosAnalisisJura = [];
        for (const [num, cicloObj] of [[1, c1Obj], [2, c2Obj]]) {
            if (!cicloObj) continue;
            const coms = comentDAMap[cicloObj.id] || [];
            comentariosAnalisisJura.push(...coms.map(c => `C${num} - ${c.nombre}: ${c.comentario}`));
        }
        const obsAnalisisJuraSoloExcelGeneral = comentariosAnalisisJura.join(' | ');

        const estadoCartilla = carts.length > 0
            ? (carts.some(c => c.estado === 'enviada') ? 'enviada'
                : carts.some(c => c.estado === 'reabierta') ? 'reabierta' : 'borrador')
            : 'sin_cartilla';
        // Con una sola cartilla oficial se informan su id/fecha como antes; con
        // varias no se elige ninguna: la pantalla muestra un botón por cartilla
        // (cartillas_oficiales).
        const unicaOficial       = cartillasOficiales.length === 1 ? cartillasOficiales[0] : null;
        const fechaEnvioCartilla = unicaOficial?.enviada_en || null;
        const cartilla_id        = unicaOficial?.id || null;
        const cartilla_tiene_pdf = cartillasOficiales.some(o => o.tiene_pdf);

        // Mejora Reporte Deportivo — campos operativos de la cartilla del
        // jurado (cartillas_jurado.datos, misma cartilla "enviada" que ya se
        // usa arriba para cartilla_id/cartilla_tiene_pdf — no se agrega
        // ninguna consulta nueva). 'si'/'no' → Sí/No/— igual que en el
        // Reporte Cartillas Jurado (reporte-cartillas.js: helper siNo()).
        const respuesta = (campo, mapear) => componerRespuestaCartillas(cartillasOficiales, campo, mapear);

        // Comentarios de "Faltas disciplinarias/reglamentarias" de TODAS las
        // cartillas enviadas del rodeo (no solo la primera, a diferencia de
        // cartilla_hubo_faltas/cartilla_descripcion_faltas, que no cambian).
        // Misma clave estructurada que el Reporte Cartillas Digitales —
        // Jurados (reporte-cartillas.js, campo_key 'hubo_faltas'): solo
        // datos.hubo_faltas === 'si' con datos.descripcion_faltas no vacía.
        // Sin duplicados (mismo texto con distinto espaciado = uno solo).
        // Usado hoy solo por /export-fin-semana.
        const vistosFaltas = new Set();
        const cartilla_faltas_comentarios = cartillasOficiales
            .filter(o => o.datos.hubo_faltas === 'si' && cartillaTexto(o.datos.descripcion_faltas))
            .map(o => ({ jurado: o.jurado, comentario: o.datos.descripcion_faltas.trim() }))
            .filter(x => {
                const clave = x.comentario.replace(/\s+/g, ' ').toLowerCase();
                if (vistosFaltas.has(clave)) return false;
                vistosFaltas.add(clave);
                return true;
            });

        const po1 = dm?.puntaje_oficial_1er ?? null;
        const po2 = dm?.puntaje_oficial_2do ?? null;
        const po3 = dm?.puntaje_oficial_3er ?? null;

        // Diferencia solo calculable si ambos valores son enteros simples (sin "+")
        const _numPuro = (v) => { if (v == null) return null; const n = parseFloat(String(v)); return isNaN(n) || String(v).includes('+') ? null : n; };
        const dif1 = _numPuro(po1) != null && _numPuro(ev?.puntaje_analista_1er) != null
            ? parseFloat((_numPuro(po1) - _numPuro(ev.puntaje_analista_1er)).toFixed(2)) : null;
        const dif2 = _numPuro(po2) != null && _numPuro(ev?.puntaje_analista_2do) != null
            ? parseFloat((_numPuro(po2) - _numPuro(ev.puntaje_analista_2do)).toFixed(2)) : null;
        const dif3 = _numPuro(po3) != null && _numPuro(ev?.puntaje_analista_3er) != null
            ? parseFloat((_numPuro(po3) - _numPuro(ev.puntaje_analista_3er)).toFixed(2)) : null;

        const c1_desc_efectivo      = stats?.c1_desc_efectivo      || 0;
        const c2_desc_efectivo      = stats?.c2_desc_efectivo      || 0;
        const c1_pendiente_comision = stats?.c1_pendiente_comision || 0;
        const c2_pendiente_comision = stats?.c2_pendiente_comision || 0;

        return {
            rodeo_id:   rodeo.id,
            eval_id:    ev?.id || null,
            fecha:      rodeo.fecha,
            club:       rodeo.club,
            asociacion: rodeo.asociacion,
            tipo_rodeo: rodeo.tipo_rodeo_nombre || '',
            categoria_rodeo: rodeo.categoria_rodeo_nombre || '',
            jurados:    (juradosPorRodeo[rodeo.id] || []).join(', '),
            delegados:  (delegadosPorRodeo[rodeo.id] || []).join(', '),
            estado_evaluacion: ev?.estado || null,
            modo_flujo:        modoFlujo,
            nota_final: ev?.nota_final != null ? parseFloat(ev.nota_final).toFixed(2) : null,
            puntaje_oficial_1er:  po1,
            puntaje_oficial_2do:  po2,
            puntaje_oficial_3er:  po3,
            puntaje_analista_1er: ev?.puntaje_analista_1er ?? null,
            puntaje_analista_2do: ev?.puntaje_analista_2do ?? null,
            puntaje_analista_3er: ev?.puntaje_analista_3er ?? null,
            // Nota Delegado / Nota Comisión (rodeo_notas_secundarias, 1 fila por rodeo) y Total
            // Casos WSP (evaluaciones.casos_whatsapp) — usados hoy solo por /export; null/ausencia
            // se devuelve tal cual (nunca se infiere ni se recalcula), igual criterio que el resto
            // de los campos de este objeto (ej. puntaje_oficial_1er arriba).
            nota_delegado:  ns?.nota_delegado ?? null,
            nota_comision:  ns?.nota_comision ?? null,
            casos_whatsapp: ev?.casos_whatsapp ?? null,
            diferencia_1er: dif1,
            diferencia_2do: dif2,
            diferencia_3er: dif3,
            resultados_alterados:            ev?.resultados_alterados || false,
            comentario_resultados_alterados: ev?.comentario_resultados_alterados || '',
            // C1
            c1_total:             stats?.c1_total || 0,
            c1_desc:              c1_desc_efectivo,
            c1_revertidos:        stats?.c1_revertidos        || 0,
            c1_pendiente_comision: c1_pendiente_comision,
            c1_sin_casos:         c1_sin_casos,
            c1_comentario_sin_casos: c1Obj?.comentario_sin_casos || '',
            // C2
            c2_total:             stats?.c2_total || 0,
            c2_desc:              c2_desc_efectivo,
            c2_revertidos:        stats?.c2_revertidos        || 0,
            c2_pendiente_comision: c2_pendiente_comision,
            c2_sin_casos:         c2_sin_casos,
            c2_comentario_sin_casos: c2Obj?.comentario_sin_casos || '',
            // Totales
            total_desc:              c1_desc_efectivo + c2_desc_efectivo,
            pendiente_comision_total: c1_pendiente_comision + c2_pendiente_comision,
            // Tipo
            reglamentarias:         stats?.reglamentarias || 0,
            interpretativas:        stats?.interpretativas || 0,
            informativos:           stats?.informativos    || 0,
            apelaciones_acogidas:   stats?.apelaciones_acogidas   || 0,
            apelaciones_rechazadas: stats?.apelaciones_rechazadas || 0,
            derivadas_comision:     stats?.derivadas_comision     || 0,
            // Observaciones
            obs_jurado:   modoFlujo === 'descuento_automatico' ? obsJuradoDA : obsJuradoLegacy,
            // Corrección — SOLO usado por /export ("Observación Jurado de
            // Análisis de Jura"); ver nota junto a su cálculo arriba.
            obs_jurado_analisis_jura: obsAnalisisJuraSoloExcelGeneral || null,
            obs_admin:    rodeo.observacion || '',
            obs_monitor:  dm?.comentario_monitor || '',
            obs_analista: ev?.observacion_general || '',
            // Cartilla
            estado_cartilla:      estadoCartilla,
            cartilla_recibida:    estadoCartilla === 'enviada',
            cartilla_id:          cartilla_id,
            cartilla_tiene_pdf:   cartilla_tiene_pdf,
            fecha_envio_cartilla: fechaEnvioCartilla,
            eval_updated_at: ev?.updated_at || null,
            // Cartilla — campos operativos (mejora Reporte Deportivo). null
            // cuando la cartilla no existe/no fue enviada o el campo no fue
            // respondido (cartillas antiguas o borrador) — nunca inventado.
            // Con varias cartillas oficiales discrepantes: "No (Jurado 1) / Sí (Jurado 2)".
            cartilla_hora_inicio:               respuesta('hora_inicio', cartillaTexto),
            cartilla_serie_campeones_2_vueltas: respuesta('serie_campeones_2_vueltas', cartillaSiNo),
            cartilla_caseta_adecuada:           respuesta('caseta_adecuada', cartillaSiNo),
            cartilla_caseta_texto:              respuesta('caseta_adecuada', cartillaCumple),
            cartilla_hubo_faltas:               respuesta('hubo_faltas', cartillaSiNo),
            cartilla_hubo_ganado_fuera_peso:    respuesta('hubo_ganado_fuera_peso', cartillaSiNo),
            cartilla_hubo_movimiento_rienda:    respuesta('hubo_movimiento_rienda', cartillaSiNo),
            // "Algún jurado informó…": resaltados y detalles. Un caso con
            // faltas nunca queda fuera por una respuesta discrepante.
            cartilla_alguna_falta:              algunaCartillaResponde(cartillasOficiales, 'hubo_faltas', 'si'),
            cartilla_algun_ganado_fuera_peso:   algunaCartillaResponde(cartillasOficiales, 'hubo_ganado_fuera_peso', 'si'),
            cartilla_algun_movimiento_rienda:   algunaCartillaResponde(cartillasOficiales, 'hubo_movimiento_rienda', 'si'),
            cartilla_alguna_caseta_no_cumple:   algunaCartillaResponde(cartillasOficiales, 'caseta_adecuada', 'no'),
            // Bloque 7 de la cartilla ("Otros antecedentes / varios") — fuente
            // para la nueva columna "Observaciones de Jurado en Rodeo" del
            // Excel general. Distinta de obs_jurado (que en modo apelacion_
            // jurado también lee este mismo campo, pero unido de TODAS las
            // cartillas enviadas del rodeo — ver nota en el diff de esta ronda).
            cartilla_observaciones_finales: textosCartillas(cartillasOficiales, 'observaciones_finales'),
            // Detalle asociado (Excel Detallado) — mismos campos reales,
            // sin transformar todavía; el formateo a texto ocurre en
            // /export-detalle, que es quien decide cómo mostrarlos.
            cartilla_descripcion_faltas: textosCartillas(cartillasOficiales, 'descripcion_faltas', o => o.datos.hubo_faltas === 'si'),
            cartilla_faltas_comentarios,
            // Cartillas oficiales (orden estable por jurado) — fuente de los
            // detalles de ganado/rienda y de los botones "Ver cartilla".
            cartillas_oficiales: cartillasOficiales
        };
    });

    return { data: filas, total: count || 0 };
}

// GET /api/admin/reporte-deportivo
router.get('/', async (req, res) => {
    try {
        const resultado = await obtenerDatos(req.query);
        res.json(resultado);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// GET /api/admin/reporte-deportivo/export
router.get('/export', async (req, res) => {
    try {
        const { data: filas } = await obtenerDatos(req.query, false);

        const wb = new ExcelJS.Workbook();
        wb.creator = 'Sistema Jurados - Rodeo Chileno';
        wb.created = new Date();
        const ws = wb.addWorksheet('Reporte Deportivo');

        // Revisión (ocultar/renombrar/agregar UNA columna): las columnas
        // marcadas para "ocultar" solo se quitan de ESTE arreglo (lo único
        // que decide qué aparece en el Excel) — sus cálculos siguen intactos
        // en obtenerDatos()/filas, disponibles para quien los necesite (ej.
        // la vista en pantalla vía GET /, que no se tocó). "Obs. Jurado"
        // conserva su key (obs_jurado) y su dato — solo cambia el texto del
        // encabezado. "Observaciones de Jurado en Rodeo" es la única
        // columna nueva, insertada justo después de "Conceptual".
        ws.columns = [
            { header: 'Fecha',                      key: 'fecha',            width: 14 },
            { header: 'Club',                       key: 'club',             width: 28 },
            { header: 'Asociación',                 key: 'asociacion',       width: 22 },
            { header: 'Tipo Rodeo',                 key: 'tipo_rodeo',       width: 22 },
            { header: 'Categoría',                  key: 'categoria_rodeo',  width: 16 },
            { header: 'Jurado(s)',                  key: 'jurados',          width: 30 },
            { header: 'Delegado Rentado',           key: 'delegados',        width: 25 },
            { header: 'Nota Final',                 key: 'nota_final',       width: 10 },
            // ── 3 columnas nuevas, justo después de "Nota Final" ──
            // Nota Delegado / Nota Comisión: rodeo_notas_secundarias (1 fila por rodeo); null →
            // 'SIN INFORMACIÓN' (texto exacto pedido). Ancho suficiente para ese texto.
            { header: 'Nota Delegado',              key: 'nota_delegado',    width: 16 },
            { header: 'Nota Comisión',               key: 'nota_comision',    width: 16 },
            // Total Casos WSP: evaluaciones.casos_whatsapp (INTEGER, DEFAULT 0); 0 es un valor
            // válido y se muestra tal cual — nunca 'SIN INFORMACIÓN' (ver nota en el loop de filas).
            { header: 'Total Casos WSP',             key: 'casos_whatsapp',   width: 16 },
            { header: 'Oficial 1er Lugar',          key: 'puntaje_oficial_1er',  width: 14, style: { numFmt: '@' } },
            { header: 'Oficial 2do Lugar',          key: 'puntaje_oficial_2do',  width: 14, style: { numFmt: '@' } },
            { header: 'Oficial 3er Lugar',          key: 'puntaje_oficial_3er',  width: 14, style: { numFmt: '@' } },
            { header: 'Revisado 1er Lugar',         key: 'puntaje_analista_1er', width: 14, style: { numFmt: '@' } },
            { header: 'Revisado 2do Lugar',         key: 'puntaje_analista_2do', width: 14, style: { numFmt: '@' } },
            { header: 'Revisado 3er Lugar',         key: 'puntaje_analista_3er', width: 14, style: { numFmt: '@' } },
            { header: 'Resultado Alterado',         key: 'resultados_alterados', width: 16 },
            { header: 'Com. Alteración',            key: 'comentario_resultados_alterados', width: 35 },
            { header: 'Total Situaciones',          key: 'total_sit',        width: 16 },
            { header: 'Sit. Ciclo 1 - Primeros 3', key: 'c1_total',         width: 20 },
            { header: 'Sit. Ciclo 2 - Campeones',  key: 'c2_total',         width: 20 },
            { header: 'Apreciación',                key: 'interpretativas',  width: 14 },
            { header: 'Reglamentaria',              key: 'reglamentarias',   width: 14 },
            { header: 'Conceptual',                 key: 'informativos',     width: 14 },
            // ── Nueva columna — Bloque 7 de la cartilla del jurado ──
            { header: 'Observaciones de Jurado en Rodeo', key: 'cartilla_observaciones_finales', width: 50 },
            // ── "Obs. Jurado" renombrada (misma key/dato, otro encabezado) ──
            { header: 'Observación Jurado de Análisis de Jura', key: 'obs_jurado', width: 50 },
            { header: 'Obs. Jefe Deportivo',        key: 'obs_admin',        width: 40 },
            { header: 'Obs. Monitor',               key: 'obs_monitor',      width: 40 },
            { header: 'Obs. Análisis Técnico',      key: 'obs_analista',     width: 40 },
            // ── Campos operativos de la cartilla del jurado ──
            { header: 'Serie Campeones - 2 Vueltas',          key: 'cartilla_serie_campeones_2_vueltas',  width: 20 },
            { header: 'Caseta Adecuada',                      key: 'cartilla_caseta_adecuada',            width: 16 },
            { header: 'Faltas Disciplinarias/Reglamentarias', key: 'cartilla_hubo_faltas',                width: 24 },
            { header: 'Ganado Fuera del Peso Reglamentario',  key: 'cartilla_hubo_ganado_fuera_peso',     width: 26 },
            { header: 'Movimiento a la Rienda',               key: 'cartilla_hubo_movimiento_rienda',     width: 20 },
        ];

        ws.getRow(1).eachCell(cell => {
            cell.font      = HEADER_STYLE.font;
            cell.fill      = HEADER_STYLE.fill;
            cell.alignment = HEADER_STYLE.alignment;
            cell.border    = HEADER_STYLE.border;
        });
        ws.getRow(1).height = 22;
        ws.views = [{ state: 'frozen', ySplit: 1 }];

        const ROJO_FILL  = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDEBD0' } };
        const VERDE_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE9F7EF' } };

        for (const f of filas) {
            const row = ws.addRow({
                fecha:            fmtFecha(f.fecha),
                club:             f.club,
                asociacion:       f.asociacion,
                tipo_rodeo:       f.tipo_rodeo,
                categoria_rodeo:  f.categoria_rodeo,
                jurados:          f.jurados,
                delegados:        f.delegados,
                nota_final:       f.nota_final != null ? Number(f.nota_final) : '',
                // null/undefined → 'SIN INFORMACIÓN' (texto exacto pedido); valor presente → número.
                nota_delegado:    f.nota_delegado != null ? Number(f.nota_delegado) : 'SIN INFORMACIÓN',
                nota_comision:    f.nota_comision != null ? Number(f.nota_comision) : 'SIN INFORMACIÓN',
                // Entero exacto almacenado; null/undefined (incluye "sin evaluación") → 0, nunca
                // 'SIN INFORMACIÓN' (0 es un dato válido: cero casos registrados).
                casos_whatsapp:   f.casos_whatsapp ?? 0,
                puntaje_oficial_1er:  f.puntaje_oficial_1er  ?? '',
                puntaje_oficial_2do:  f.puntaje_oficial_2do  ?? '',
                puntaje_oficial_3er:  f.puntaje_oficial_3er  ?? '',
                puntaje_analista_1er: f.puntaje_analista_1er ?? '',
                puntaje_analista_2do: f.puntaje_analista_2do ?? '',
                puntaje_analista_3er: f.puntaje_analista_3er ?? '',
                resultados_alterados: f.resultados_alterados ? 'SÍ' : 'NO',
                comentario_resultados_alterados: f.comentario_resultados_alterados,
                total_sit:        f.c1_total + f.c2_total,
                c1_total:         f.c1_total,
                c2_total:         f.c2_total,
                interpretativas:  f.interpretativas,
                reglamentarias:   f.reglamentarias,
                informativos:     f.informativos,
                // Bloque 7 de la cartilla ("Otros antecedentes / varios") —
                // columna nueva, fuente distinta de obs_jurado (ver nota arriba).
                cartilla_observaciones_finales: f.cartilla_observaciones_finales || '',
                // Corrección: "Observación Jurado de Análisis de Jura" usa
                // EXCLUSIVAMENTE obs_jurado_analisis_jura (comentarios reales
                // del ciclo de evaluación) — nunca f.obs_jurado (que para el
                // flujo apelación_jurado cae de vuelta al Bloque 7 de la
                // cartilla, la misma fuente que ya se muestra en la columna
                // "Observaciones de Jurado en Rodeo" de al lado).
                obs_jurado:       f.obs_jurado_analisis_jura || '',
                obs_admin:        f.obs_admin,
                obs_monitor:      f.obs_monitor,
                obs_analista:     f.obs_analista,
                // Cartilla — campos operativos (mejora). '' cuando no hay
                // cartilla enviada o el campo no fue respondido — mismo
                // criterio que el resto de las columnas de este Excel
                // (ej. puntaje_oficial_1er) para valores ausentes.
                cartilla_serie_campeones_2_vueltas: f.cartilla_serie_campeones_2_vueltas || '',
                cartilla_caseta_adecuada:           f.cartilla_caseta_adecuada || '',
                cartilla_hubo_faltas:               f.cartilla_hubo_faltas || '',
                cartilla_hubo_ganado_fuera_peso:    f.cartilla_hubo_ganado_fuera_peso || '',
                cartilla_hubo_movimiento_rienda:    f.cartilla_hubo_movimiento_rienda || '',
            });

            if (f.resultados_alterados) {
                row.eachCell(cell => { cell.fill = ROJO_FILL; });
            } else if (f.modo_flujo === 'descuento_automatico') {
                row.eachCell(cell => { cell.fill = VERDE_FILL; });
            }
        }

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="reporte_deportivo_${new Date().toISOString().slice(0,10)}.xlsx"`);
        await wb.xlsx.write(res);
        res.end();
    } catch (e) {
        if (!res.headersSent) res.status(500).json({ error: mensajeExport('el Reporte Deportivo', e) });
    }
});

// ── Exportación Excel con detalle por caso ──────────────────────────────────
// Genera una fila por situación/caso de cada rodeo.
// Respeta exactamente los mismos filtros del endpoint principal.
router.get('/export-detalle', async (req, res) => {
    try {
        const { data: filas } = await obtenerDatos(req.query, false);

        const evalIds = filas.filter(f => f.eval_id).map(f => f.eval_id);

        // Ciclos, casos no anulados (ordenados) y comentario del jefe — misma
        // carga que /export-fin-semana (cargarCasosDetalle, por lotes y con
        // errores propagados).
        const { cicloMap, casosByEval, comentJefeByEval } = await cargarCasosDetalle(evalIds);

        // ── Formateo de detalle deportivo (mejora) ──────────────────────────────
        // Consolida filas_ganado[]/registros_rienda[] en UN texto multilínea por
        // rodeo (mismo criterio ya usado en este archivo para "observaciones" —
        // varias fuentes en una sola celda) en vez de generar filas nuevas: estas
        // listas no tienen relación con los "casos" de evaluación (dimensión
        // distinta), así que cruzarlas fila a fila no tendría sentido y podría
        // multiplicar filas sin motivo. Nunca lanza con datos ausentes/parciales.
        // (fmtGanadoCartillas / fmtRiendaCartillas, a nivel de módulo: un bloque
        // por cada cartilla oficial que respondió "Sí".)

        const TIPO_CASO_LABEL = {
            interpretativa: 'Apreciación',
            reglamentaria:  'Reglamentaria',
            informativo:    'Conceptual/Informativo'
        };
        const RESOL_LABEL = {
            sin_descuento:               'Sin descuento (revertido)',
            interpretativa_confirmada:   'Apreciación confirmada',
            reglamentaria_confirmada:    'Reglamentaria confirmada',
            apelacion_acogida:           'Apelación acogida',
            apelacion_rechazada:         'Apelación rechazada'
        };

        // ── Construir filas del Excel ──────────────────────────────────────────
        const excelRows = [];
        for (const f of filas) {
            const casos     = f.eval_id ? (casosByEval[f.eval_id] || []) : [];
            const cJefe     = f.eval_id ? (comentJefeByEval[f.eval_id] || '') : '';

            // Puntajes formateados
            const fmtP = (v) => (v != null && v !== '') ? String(v) : '—';
            const puntajeOficial  = `${fmtP(f.puntaje_oficial_1er)} - ${fmtP(f.puntaje_oficial_2do)} - ${fmtP(f.puntaje_oficial_3er)}`;
            const puntajeRevisado = `${fmtP(f.puntaje_analista_1er)} - ${fmtP(f.puntaje_analista_2do)} - ${fmtP(f.puntaje_analista_3er)}`;

            // Observaciones consolidadas
            const obsPartes = [];
            if (f.obs_jurado?.trim())   obsPartes.push(`JURADO: ${f.obs_jurado.trim()}`);
            if (f.obs_analista?.trim()) obsPartes.push(`ANALISTA: ${f.obs_analista.trim()}`);
            if (cJefe?.trim())          obsPartes.push(`JEFE DEPORTIVO: ${cJefe.trim()}`);
            if (f.obs_monitor?.trim())  obsPartes.push(`MONITOR: ${f.obs_monitor.trim()}`);
            if (f.obs_admin?.trim())    obsPartes.push(`ADMINISTRADOR: ${f.obs_admin.trim()}`);
            const obsConsolidadas = obsPartes.join('\n') || '—';

            // Resultado alterado
            const altTexto = f.resultados_alterados
                ? `Sí${f.comentario_resultados_alterados ? ': ' + f.comentario_resultados_alterados : ''}`
                : 'No';

            const base = {
                club_asociacion:  `${f.club || ''} - ${f.asociacion || ''}`,
                fecha:            fmtFecha(f.fecha),
                tipo_rodeo:       f.tipo_rodeo || '—',
                jurados:          f.jurados   || '—',
                delegados:        f.delegados || '—',
                puntaje_oficial:  puntajeOficial,
                puntaje_revisado: puntajeRevisado,
                analisis:         f.obs_analista || '—',
                resultado_alterado: altTexto,
                observaciones:    obsConsolidadas,
                // Información deportiva de la cartilla (mejora) — se repite
                // por cada fila de caso del mismo rodeo, igual que club_asociacion/
                // fecha/etc. arriba, para que cada fila del Excel quede autocontenida.
                cartilla_hora_inicio:               f.cartilla_hora_inicio || '—',
                cartilla_serie_campeones_2_vueltas: f.cartilla_serie_campeones_2_vueltas || '—',
                cartilla_caseta_adecuada:           f.cartilla_caseta_adecuada || '—',
                cartilla_hubo_faltas:               f.cartilla_hubo_faltas || '—',
                cartilla_descripcion_faltas:        f.cartilla_alguna_falta ? (f.cartilla_descripcion_faltas || '—') : '—',
                cartilla_hubo_ganado_fuera_peso:    f.cartilla_hubo_ganado_fuera_peso || '—',
                cartilla_detalle_ganado:            fmtGanadoCartillas(f),
                cartilla_hubo_movimiento_rienda:    f.cartilla_hubo_movimiento_rienda || '—',
                cartilla_detalle_rienda:            fmtRiendaCartillas(f)
            };

            if (casos.length === 0) {
                excelRows.push({ ...base, ciclo_caso: '—', video_url: '—', descripcion_caso: '—', tipo_situacion: '—', resolucion: '—', descuento: '—', comentario_analista: '—', comentario_comision: '—' });
            } else {
                for (const caso of casos) {
                    const cicloNum = cicloMap[caso.ciclo_id]?.numero_ciclo ?? '?';
                    excelRows.push({
                        ...base,
                        ciclo_caso:           `C${cicloNum}-${caso.numero_caso}`,
                        video_url:            caso.video_url          || '—',
                        descripcion_caso:     caso.descripcion        || '—',
                        tipo_situacion:       TIPO_CASO_LABEL[caso.tipo_caso] || caso.tipo_caso || '—',
                        resolucion:           RESOL_LABEL[caso.resolucion_final] || caso.resolucion_final || '—',
                        descuento:            caso.descuento_puntos   ?? 0,
                        comentario_analista:  caso.comentario_analista  || '—',
                        comentario_comision:  caso.comentario_comision  || '—'
                    });
                }
            }
        }

        // ── Generar Excel ──────────────────────────────────────────────────────
        const wb = new ExcelJS.Workbook();
        wb.creator = 'Sistema Jurados - Rodeo Chileno';
        wb.created = new Date();
        const ws = wb.addWorksheet('Reporte Deportivo Detalle');

        ws.columns = [
            { header: 'Club / Asociación',                          key: 'club_asociacion',    width: 38 },
            { header: 'Fecha',                                       key: 'fecha',              width: 13 },
            { header: 'Tipo de Rodeo',                               key: 'tipo_rodeo',         width: 26 },
            { header: 'Jurado(s)',                                   key: 'jurados',            width: 34 },
            { header: 'Delegado Rentado',                            key: 'delegados',          width: 28 },
            { header: 'Puntaje Serie Campeones 1° - 2° - 3°',       key: 'puntaje_oficial',    width: 24, style: { numFmt: '@' } },
            { header: 'Revisión Puntaje 1° - 2° - 3°',              key: 'puntaje_revisado',   width: 24, style: { numFmt: '@' } },
            { header: 'Análisis de la Jura',                         key: 'analisis',           width: 48 },
            { header: 'Resultado Alterado',                          key: 'resultado_alterado', width: 20 },
            { header: 'Caso',                                        key: 'ciclo_caso',         width: 10 },
            { header: 'Enlace a Situación / Video',                  key: 'video_url',          width: 46, style: { numFmt: '@' } },
            { header: 'Comentario / Descripción',                    key: 'descripcion_caso',   width: 46 },
            { header: 'Tipo Situación',                              key: 'tipo_situacion',     width: 20 },
            { header: 'Resolución Final',                            key: 'resolucion',         width: 26 },
            { header: 'Desc. Pts',                                   key: 'descuento',          width: 10 },
            { header: 'Comentario Analista',                         key: 'comentario_analista',width: 44 },
            { header: 'Comentario Comisión',                         key: 'comentario_comision',width: 44 },
            { header: 'Observaciones (Jurado / Analista / Jefe / Monitor / Admin)', key: 'observaciones', width: 60 },
            // ── Información deportiva de la cartilla (mejora) — agregadas al final,
            //    ninguna columna existente se elimina ni cambia de lugar ──
            { header: 'Hora de Inicio',                       key: 'cartilla_hora_inicio',               width: 14 },
            { header: 'Serie Campeones - 2 Vueltas',          key: 'cartilla_serie_campeones_2_vueltas',  width: 20 },
            { header: 'Caseta Adecuada',                      key: 'cartilla_caseta_adecuada',            width: 16 },
            { header: 'Faltas Disciplinarias/Reglamentarias', key: 'cartilla_hubo_faltas',                width: 24 },
            { header: 'Descripción de la Falta',              key: 'cartilla_descripcion_faltas',         width: 46 },
            { header: 'Ganado Fuera del Peso Reglamentario',  key: 'cartilla_hubo_ganado_fuera_peso',     width: 26 },
            { header: 'Detalle Ganado Fuera de Peso',         key: 'cartilla_detalle_ganado',             width: 46 },
            { header: 'Movimiento a la Rienda',               key: 'cartilla_hubo_movimiento_rienda',     width: 20 },
            { header: 'Detalle Movimiento a la Rienda',       key: 'cartilla_detalle_rienda',             width: 50 },
        ];

        // Estilo encabezado
        ws.getRow(1).eachCell(cell => {
            cell.font      = HEADER_STYLE.font;
            cell.fill      = HEADER_STYLE.fill;
            cell.alignment = HEADER_STYLE.alignment;
            cell.border    = HEADER_STYLE.border;
        });
        ws.getRow(1).height = 28;
        ws.views = [{ state: 'frozen', ySplit: 1 }];

        const CELL_BORDER = {
            top: { style: 'thin', color: { argb: 'FFD0D0D0' } },
            bottom: { style: 'thin', color: { argb: 'FFD0D0D0' } },
            left: { style: 'thin', color: { argb: 'FFD0D0D0' } },
            right: { style: 'thin', color: { argb: 'FFD0D0D0' } }
        };
        const ROJO_FILL  = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDEBD0' } };
        const ALT_TEXT_COLS = new Set([
            'analisis', 'descripcion_caso', 'comentario_analista', 'comentario_comision', 'observaciones',
            'cartilla_descripcion_faltas', 'cartilla_detalle_ganado', 'cartilla_detalle_rienda'
        ]);
        const LINK_COL = 'video_url';

        for (const r of excelRows) {
            const row = ws.addRow(r);
            row.height = 16;
            const isAlt = r.resultado_alterado && r.resultado_alterado.startsWith('Sí');

            row.eachCell({ includeEmpty: true }, (cell, colNum) => {
                const colKey = ws.columns[colNum - 1]?.key;
                cell.border    = CELL_BORDER;
                cell.alignment = {
                    vertical: 'top',
                    wrapText: ALT_TEXT_COLS.has(colKey) || colKey === LINK_COL
                };
                if (isAlt) cell.fill = ROJO_FILL;

                // Enlace clickeable si tiene URL válida
                if (colKey === LINK_COL && r.video_url && r.video_url !== '—' && r.video_url.startsWith('http')) {
                    cell.value = { text: r.video_url, hyperlink: r.video_url };
                    cell.font  = { color: { argb: 'FF1e3a5f' }, underline: true };
                    if (isAlt) cell.font = { ...cell.font, color: { argb: 'FF1e3a5f' } };
                }
            });
        }

        const fecha = new Date().toISOString().slice(0, 10);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="reporte_deportivo_detalle_${fecha}.xlsx"`);
        await wb.xlsx.write(res);
        res.end();
    } catch (e) {
        if (!res.headersSent) res.status(500).json({ error: mensajeExport('el Reporte Deportivo Detalle', e) });
    }
});

// ── Reporte Directorio — Hoja 1 "Reporte Deportivo" (14 columnas) + Hoja 2
// "Colleras completas" (fuente externa en vivo). Endpoint independiente:
// no modifica /export ni /export-detalle. Reutiliza obtenerDatos(), sin
// queries nuevas para la Hoja 1. ────────────────────────────────────────
const ROJO_FONT = { color: { argb: 'FFC0392B' }, bold: true };
// Mismo tono ya usado en /export para resultados_alterados (ROJO_FILL) —
// aquí se aplica a la fila completa del Reporte Directorio.
const FILA_ALTERADA_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDEBD0' } };

router.get('/export-directorio', async (req, res) => {
    try {
        // 1. Colleras Completas ANTES de construir el workbook: si la fuente
        // externa falla, no se genera ningún archivo (nunca solo Hoja 1).
        let colleras;
        try {
            colleras = await obtenerCollerasCompletas();
        } catch (e) {
            return res.status(502).json({
                error: `No fue posible generar el Reporte Directorio porque la fuente externa de Colleras Completas no está disponible. (${e.message})`
            });
        }

        const { data: filas } = await obtenerDatos(req.query, false);

        const wb = new ExcelJS.Workbook();
        wb.creator = 'Sistema Jurados - Rodeo Chileno';
        wb.created = new Date();

        // ── Hoja 1: Reporte Deportivo (versión Directorio, 14 columnas) ──
        const ws1 = wb.addWorksheet('Reporte Deportivo');
        ws1.columns = [
            { header: 'Fecha',                                      key: 'fecha',            width: 13 },
            { header: 'Club',                                       key: 'club',             width: 26 },
            { header: 'Asociación',                                 key: 'asociacion',       width: 20 },
            { header: 'Tipo Rodeo',                                 key: 'tipo_rodeo',       width: 20 },
            { header: 'Jurado(s)',                                  key: 'jurados',          width: 28 },
            { header: 'Resultado Alterado',                         key: 'resultado_alterado', width: 15 },
            { header: 'Descripción de lo observado',                key: 'descripcion_observado', width: 44 },
            { header: 'Total Situaciones',                          key: 'total_situaciones', width: 15 },
            { header: 'Serie Campeones - 2 Vueltas',                 key: 'serie_campeones',  width: 20 },
            { header: 'Caseta Jurado',                               key: 'caseta_jurado',    width: 16 },
            { header: 'Faltas Disciplinarias/Reglamentarias',        key: 'faltas',           width: 24 },
            { header: 'Ganado Fuera del Peso Reglamentario',         key: 'ganado_fuera_peso', width: 24 },
            { header: 'Movimiento a la Rienda',                      key: 'movimiento_rienda', width: 18 },
            { header: 'Acciones Área Deportiva',                     key: 'acciones_area_deportiva', width: 44 },
            // Columna técnica 15 (O) — AGREGADA, fuera de las 14 columnas
            // visibles/autoFilter originales (A:N, sin cambios). UUID real de
            // rodeos.id, sin transformar ni abreviar, oculta por defecto: es
            // la entrada que la Importación de Control de Gestión (Excel
            // CG-1.0 generado por GPT a partir de ESTE mismo Reporte
            // Directorio) usa para identificar el rodeo de forma 100%
            // determinística en vez de depender del fallback por
            // Fecha+Asociación+Club+Jurado.
            { header: 'Rodeo ID', key: 'rodeo_id', width: 38, hidden: true },
        ];

        ws1.getRow(1).eachCell(cell => {
            cell.font      = HEADER_STYLE.font;
            cell.fill      = HEADER_STYLE.fill;
            cell.alignment = HEADER_STYLE.alignment;
            cell.border    = HEADER_STYLE.border;
        });
        ws1.getRow(1).height = 26;
        ws1.views = [{ state: 'frozen', ySplit: 1 }];
        ws1.autoFilter = { from: 'A1', to: 'N1' };

        const WRAP_COLS = new Set(['descripcion_observado', 'acciones_area_deportiva']);

        for (const f of filas) {
            const casetaTxt = f.cartilla_caseta_texto || '—';
            const accionesTxt = (f.obs_admin || '').trim() || 'No aplica';

            const row = ws1.addRow({
                fecha:            fmtFecha(f.fecha),
                club:             f.club,
                asociacion:       f.asociacion,
                tipo_rodeo:       f.tipo_rodeo,
                jurados:          f.jurados,
                resultado_alterado: f.resultados_alterados ? 'Sí' : 'No',
                descripcion_observado: f.comentario_resultados_alterados?.trim() || '—',
                total_situaciones: f.c1_total + f.c2_total,
                serie_campeones:   f.cartilla_serie_campeones_2_vueltas || '—',
                caseta_jurado:     casetaTxt,
                faltas:            f.cartilla_hubo_faltas || '—',
                ganado_fuera_peso: f.cartilla_hubo_ganado_fuera_peso || '—',
                movimiento_rienda: f.cartilla_hubo_movimiento_rienda || '—',
                acciones_area_deportiva: accionesTxt,
                rodeo_id: f.rodeo_id, // UUID real, sin transformar — ver comentario en ws1.columns
            });

            row.eachCell({ includeEmpty: true }, (cell, colNum) => {
                const colKey = ws1.columns[colNum - 1]?.key;
                cell.alignment = { vertical: 'top', wrapText: WRAP_COLS.has(colKey) };
                // Resaltado de fila completa cuando el resultado fue alterado
                // — se aplica primero (solo fondo); las reglas de celda de
                // abajo pisan encima el font (rojo/negrita) sin perder este
                // fondo, ya que fill y font son propiedades independientes.
                if (f.resultados_alterados) cell.fill = FILA_ALTERADA_FILL;
            });
            row.height = 28;

            // Reglas de color OBLIGATORIAS — rojo + negrita en la celda
            // correspondiente (conviven con el fondo de fila de arriba).
            if (f.resultados_alterados)                     row.getCell('resultado_alterado').font = ROJO_FONT;
            if (f.cartilla_alguna_caseta_no_cumple)  row.getCell('caseta_jurado').font = ROJO_FONT;
            if (f.cartilla_alguna_falta)             row.getCell('faltas').font = ROJO_FONT;
            if (f.cartilla_algun_ganado_fuera_peso)  row.getCell('ganado_fuera_peso').font = ROJO_FONT;
        }

        // ── Hoja 2: Colleras completas (fuente externa, en vivo, sin filtros) ──
        const ws2 = wb.addWorksheet('Colleras completas');
        ws2.columns = [
            { width: 24 }, { width: 24 }, { width: 16 }, { width: 7 }, { width: 6 }, { width: 6 },
            { width: 40 }, { width: 12 }, { width: 22 }, { width: 16 }
        ];

        const totalReal = colleras.filas.length;
        const fechaHoy = fmtFecha(new Date().toISOString());
        ws2.mergeCells(1, 1, 1, 10);
        const tituloCell = ws2.getCell(1, 1);
        tituloCell.value = `${totalReal} COLLERAS COMPLETAS AL ${fechaHoy}`;
        tituloCell.font = { bold: true, size: 14, color: { argb: 'FF1e3a5f' } };
        tituloCell.alignment = { horizontal: 'center', vertical: 'middle' };
        ws2.getRow(1).height = 26;

        let r = 3;
        const addResumenRow = (pares) => {
            let col = 1;
            for (const [label, val] of pares) {
                const cLabel = ws2.getCell(r, col);
                cLabel.value = label;
                cLabel.font = { bold: true };
                const cVal = ws2.getCell(r, col + 1);
                cVal.value = (val !== null && val !== undefined) ? val : '—';
                col += 2;
            }
            r++;
        };
        addResumenRow([['Total colleras completas:', colleras.resumen.totalCompletas]]);
        addResumenRow([['Total zona norte:', colleras.resumen.zonaNorte], ['Colleras centro norte:', colleras.resumen.centroNorte]]);
        addResumenRow([['Total zona centro:', colleras.resumen.zonaCentro], ['Colleras centro sur:', colleras.resumen.centroSur]]);
        addResumenRow([['Total zona sur:', colleras.resumen.zonaSur]]);
        r++; // fila en blanco

        const headerRowNum = r;
        const HEADERS_CC = ['CABALLO 1', 'CABALLO 2', 'SEXO (CRIADERO)', 'PTJ', 'R', 'C', 'JINETES', 'ZONA', 'ASOCIACIÓN', 'ZONA CLASIF.'];
        HEADERS_CC.forEach((h, i) => { ws2.getCell(headerRowNum, i + 1).value = h; });
        ws2.getRow(headerRowNum).eachCell(cell => {
            cell.font      = HEADER_STYLE.font;
            cell.fill      = HEADER_STYLE.fill;
            cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
            cell.border    = HEADER_STYLE.border;
        });
        ws2.getRow(headerRowNum).height = 26;
        ws2.views = [{ state: 'frozen', ySplit: headerRowNum }];
        ws2.autoFilter = { from: { row: headerRowNum, column: 1 }, to: { row: headerRowNum, column: 10 } };

        const CELL_BORDER_CC = {
            top: { style: 'thin', color: { argb: 'FFD0D0D0' } },
            bottom: { style: 'thin', color: { argb: 'FFD0D0D0' } },
            left: { style: 'thin', color: { argb: 'FFD0D0D0' } },
            right: { style: 'thin', color: { argb: 'FFD0D0D0' } }
        };

        r++;
        for (const c of colleras.filas) {
            const valores = [c.caballo1, c.caballo2, c.sexoCriadero, c.ptj, c.r, c.c, c.jinetes, c.zona, c.asociacion, c.zonaClasif];
            const row = ws2.getRow(r);
            row.values = valores;
            row.eachCell({ includeEmpty: true }, cell => {
                cell.alignment = { wrapText: true, vertical: 'top' };
                cell.border = CELL_BORDER_CC;
            });
            const maxLineas = valores.reduce((max, v) => {
                const n = (String(v ?? '').match(/\n/g) || []).length + 1;
                return Math.max(max, n);
            }, 1);
            row.height = Math.max(15, maxLineas * 14);
            r++;
        }

        const fecha = new Date().toISOString().slice(0, 10);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="reporte_directorio_${fecha}.xlsx"`);
        await wb.xlsx.write(res);
        res.end();
    } catch (e) {
        if (!res.headersSent) res.status(500).json({ error: mensajeExport('el Reporte Directorio', e) });
    }
});

// ── Reporte Fin de Semana — 3 hojas fijas: "Reporte Fin de Semana" (14
// columnas, A:N), "Detalle" (27 columnas, A:AA, idénticas a las de
// /export-detalle) y "Colleras completas". Usa obtenerDatos() (mismos
// filtros que el resto de este archivo) para la Hoja 1 y como base de la
// Hoja 2. Endpoint independiente: /export, /export-detalle y
// /export-directorio NO se modifican — toda la lógica de Hoja 1/Hoja 2 se
// duplica aquí a propósito en vez de extraer un helper compartido, mismo
// criterio que ya usa este archivo (ver comentario de /export-directorio).
//
// Hoja 1 — columnas y fuentes exactas:
//   Fecha/Club/Asociación/Tipo Rodeo/Jurado(s): obtenerDatos() tal cual.
//   Resultado Alterado: evaluaciones.resultados_alterados → "Sí"/"No".
//   Puntaje Serie Campeones / Revisión Puntaje: mismos campos y formato
//     (fmtP + "1er - 2do - 3er") que usa /export-detalle.
//   Descripción de lo observado: evaluaciones.comentario_resultados_
//     alterados tal cual (NUNCA observacion_general ni ningún otro
//     comentario) — es el campo "Comentario sobre la alteración" de
//     Evaluación Técnica.
//   Total Situaciones / Serie Campeones - 2 Vueltas: obtenerDatos() tal cual.
//   Monitoreo: datos_monitor_rodeo.comentario_monitor íntegro, sin trim ni
//     resumen ni composición con otros datos (NUNCA la cadena consolidada
//     "Rodeo:/Fecha:/N° situaciones:/Categorías:" que arma /export general)
//     — vacío/NULL → celda vacía.
//   Falta disciplinaria / reglamentaria: cartillas_jurado.datos.
//     descripcion_faltas de TODAS las cartillas enviadas del rodeo con
//     datos.hubo_faltas === 'si' (vínculo por cartillas_jurado.rodeo_id).
//   Acciones Área Deportiva: rodeos.observacion ("Obs. Jefe Deportivo /
//     Acciones Área Deportiva" del modal de Rodeos) — nunca Monitoreo.
const ANCHO_OBS_MONITOR = 60;
const ANCHO_FALTA_DISCIPLINARIA = 50;
const ANCHO_ACCIONES_AREA = 45;

router.get('/export-fin-semana', async (req, res) => {
    try {
        let colleras;
        try {
            colleras = await obtenerCollerasCompletas();
        } catch (e) {
            return res.status(502).json({
                error: `No fue posible generar el Reporte Fin de Semana porque la fuente externa de Colleras Completas no está disponible. (${e.message})`
            });
        }

        const { data: filas } = await obtenerDatos(req.query, false);

        const wb = new ExcelJS.Workbook();
        wb.creator = 'Sistema Jurados - Rodeo Chileno';
        wb.created = new Date();

        const ws1 = wb.addWorksheet('Reporte Fin de Semana');
        ws1.columns = [
            { header: 'Fecha',                                      key: 'fecha',            width: 13 },
            { header: 'Club',                                       key: 'club',             width: 26 },
            { header: 'Asociación',                                 key: 'asociacion',       width: 20 },
            { header: 'Tipo Rodeo',                                 key: 'tipo_rodeo',       width: 20 },
            { header: 'Jurado(s)',                                  key: 'jurados',          width: 28 },
            { header: 'Resultado Alterado',                         key: 'resultado_alterado', width: 15 },
            // Mismas 2 columnas, misma fuente y lógica que el Reporte Deportivo
            // Detalle (fmtP + "1er - 2do - 3er"; ver /export-detalle) — ver
            // comentario de cabecera de este endpoint.
            { header: 'Puntaje Serie Campeones 1° - 2° - 3°',       key: 'puntaje_oficial',    width: 24, style: { numFmt: '@' } },
            { header: 'Revisión Puntaje 1° - 2° - 3°',              key: 'puntaje_revisado',   width: 24, style: { numFmt: '@' } },
            { header: 'Descripción de lo observado',                key: 'descripcion_observado', width: 44 },
            { header: 'Total Situaciones',                          key: 'total_situaciones', width: 15 },
            { header: 'Serie Campeones - 2 Vueltas',                 key: 'serie_campeones',  width: 20 },
            { header: 'Monitoreo',                                   key: 'obs_monitor',      width: ANCHO_OBS_MONITOR },
            { header: 'Falta disciplinaria / reglamentaria',         key: 'falta_disciplinaria', width: ANCHO_FALTA_DISCIPLINARIA },
            { header: 'Acciones Área Deportiva',                     key: 'acciones_area_deportiva', width: ANCHO_ACCIONES_AREA },
        ];

        ws1.getRow(1).eachCell(cell => {
            cell.font      = HEADER_STYLE.font;
            cell.fill      = HEADER_STYLE.fill;
            cell.alignment = HEADER_STYLE.alignment;
            cell.border    = HEADER_STYLE.border;
        });
        ws1.getRow(1).height = 26;
        ws1.views = [{ state: 'frozen', ySplit: 1 }];
        ws1.autoFilter = { from: 'A1', to: 'N1' };

        const WRAP_COLS = new Set(['descripcion_observado', 'obs_monitor', 'falta_disciplinaria', 'acciones_area_deportiva']);

        // Falta disciplinaria / reglamentaria: comentarios de la cartilla
        // digital del jurado (ver cartilla_faltas_comentarios en
        // obtenerDatos). Uno solo → el comentario tal cual; varios → cada
        // uno rotulado con su jurado, separados por una línea en blanco.
        // Ninguno → celda vacía (nunca un texto de relleno).
        const textoFaltas = (lista) => {
            if (!lista || lista.length === 0) return null;
            if (lista.length === 1) return lista[0].comentario;
            return lista.map(x => `[${x.jurado}] ${x.comentario}`).join('\n\n');
        };
        const lineasTexto = (texto, ancho) => !texto ? 1 : texto.split(/\r?\n/)
            .reduce((n, l) => n + Math.max(1, Math.ceil(l.length / ancho)), 0);

        // Mismo formateo que /export-detalle (fmtP) para Puntaje Serie Campeones /
        // Revisión Puntaje — duplicado a propósito (ver comentario de cabecera).
        const fmtP = (v) => (v != null && v !== '') ? String(v) : '—';

        // Corrección posterior (a pedido del usuario): datos_monitor_rodeo NO tiene
        // ninguna columna separada con el texto puro del monitor (confirmado en el
        // esquema: solo existen comentario_monitor y control_gestion_ultimo_bloque,
        // migraciones 026/056 — ninguna de las dos es "el texto puro" por sí sola).
        // Para rodeos importados por Control de Gestión ANTES de la corrección
        // "Punto 9/11" de controlGestion.js, comentario_monitor quedó guardado con
        // el bloque compuesto completo (Rodeo:/Fecha:/N° situaciones:/Categorías:/
        // Comentario del monitor:), que construirComentarioCompacto() ya NO genera
        // (fue retirada de ese archivo) pero cuyo resultado histórico sigue en la
        // base de datos tal cual. Ese bloque SIEMPRE termina con el marcador literal
        // fijo "Comentario del monitor:" seguido del texto puro — se extrae
        // solamente lo que sigue a la ÚLTIMA aparición de ese marcador exacto,
        // nunca otra cosa. Para datos nuevos (ya sin composición, por esa misma
        // corrección) el marcador no existe y el valor se usa directamente, sin
        // ningún recorte — igual que antes.
        const MARCADOR_COMENTARIO_MONITOR_LEGADO = 'Comentario del monitor:';
        const extraerComentarioMonitorPuro = (valor) => {
            if (typeof valor !== 'string') return null;
            const idx = valor.lastIndexOf(MARCADOR_COMENTARIO_MONITOR_LEGADO);
            const texto = idx >= 0 ? valor.slice(idx + MARCADOR_COMENTARIO_MONITOR_LEGADO.length) : valor;
            const limpio = texto.trim();
            return limpio !== '' ? limpio : null;
        };

        for (const f of filas) {
            const puntajeOficial  = `${fmtP(f.puntaje_oficial_1er)} - ${fmtP(f.puntaje_oficial_2do)} - ${fmtP(f.puntaje_oficial_3er)}`;
            const puntajeRevisado = `${fmtP(f.puntaje_analista_1er)} - ${fmtP(f.puntaje_analista_2do)} - ${fmtP(f.puntaje_analista_3er)}`;

            // comentario_monitor PURO (ver extraerComentarioMonitorPuro arriba); vacío/NULL → celda vacía.
            const obsMonitor = extraerComentarioMonitorPuro(f.obs_monitor);
            const faltaDisciplinaria = textoFaltas(f.cartilla_faltas_comentarios);
            // rodeos.observacion ("Obs. Jefe Deportivo / Acciones Área
            // Deportiva" del modal de Rodeos) — vacío → celda vacía.
            const accionesArea = (typeof f.obs_admin === 'string' && f.obs_admin.trim() !== '') ? f.obs_admin.trim() : null;

            const row = ws1.addRow({
                fecha:            fmtFecha(f.fecha),
                club:             f.club,
                asociacion:       f.asociacion,
                tipo_rodeo:       f.tipo_rodeo,
                jurados:          f.jurados,
                resultado_alterado: f.resultados_alterados ? 'Sí' : 'No',
                puntaje_oficial:   puntajeOficial,
                puntaje_revisado:  puntajeRevisado,
                descripcion_observado: f.comentario_resultados_alterados?.trim() || '—',
                total_situaciones: f.c1_total + f.c2_total,
                serie_campeones:   f.cartilla_serie_campeones_2_vueltas || '—',
                obs_monitor:      obsMonitor,
                falta_disciplinaria:     faltaDisciplinaria,
                acciones_area_deportiva: accionesArea,
            });

            row.eachCell({ includeEmpty: true }, (cell, colNum) => {
                const colKey = ws1.columns[colNum - 1]?.key;
                cell.alignment = { vertical: 'top', wrapText: WRAP_COLS.has(colKey) };
                if (f.resultados_alterados) cell.fill = FILA_ALTERADA_FILL;
            });

            // Altura explícita (como en el Directorio, mínimo 28) pero crecida
            // según la columna de texto más alta (Monitoreo, Falta
            // disciplinaria o Acciones Área Deportiva) para que no quede
            // recortado; tope 409 = máximo de fila en Excel.
            const lineasObs = Math.max(
                lineasTexto(obsMonitor, ANCHO_OBS_MONITOR),
                lineasTexto(faltaDisciplinaria, ANCHO_FALTA_DISCIPLINARIA),
                lineasTexto(accionesArea, ANCHO_ACCIONES_AREA)
            );
            row.height = Math.min(409, Math.max(28, lineasObs * 14));

            if (f.resultados_alterados) row.getCell('resultado_alterado').font = ROJO_FONT;
        }

        // ── Hoja 2: Detalle — misma estructura/lógica/27 columnas que
        // "Reporte Deportivo Detalle" de /export-detalle (réplica a propósito,
        // ese endpoint NO se modifica). Reutiliza `filas` ya obtenida arriba
        // (misma obtenerDatos(), sin repetir esa consulta) + las mismas
        // consultas adicionales de casos/ciclos/comentario del jefe que usa
        // /export-detalle (no vienen en obtenerDatos()).
        const evalIdsDetalle = filas.filter(f => f.eval_id).map(f => f.eval_id);
        const { cicloMap, casosByEval, comentJefeByEval } = await cargarCasosDetalle(evalIdsDetalle);


        const TIPO_CASO_LABEL_DETALLE = {
            interpretativa: 'Apreciación',
            reglamentaria:  'Reglamentaria',
            informativo:    'Conceptual/Informativo'
        };
        const RESOL_LABEL_DETALLE = {
            sin_descuento:               'Sin descuento (revertido)',
            interpretativa_confirmada:   'Apreciación confirmada',
            reglamentaria_confirmada:    'Reglamentaria confirmada',
            apelacion_acogida:           'Apelación acogida',
            apelacion_rechazada:         'Apelación rechazada'
        };

        const excelRowsDetalle = [];
        for (const f of filas) {
            const casos = f.eval_id ? (casosByEval[f.eval_id] || []) : [];
            const cJefe = f.eval_id ? (comentJefeByEval[f.eval_id] || '') : '';

            const fmtP = (v) => (v != null && v !== '') ? String(v) : '—';
            const puntajeOficial  = `${fmtP(f.puntaje_oficial_1er)} - ${fmtP(f.puntaje_oficial_2do)} - ${fmtP(f.puntaje_oficial_3er)}`;
            const puntajeRevisado = `${fmtP(f.puntaje_analista_1er)} - ${fmtP(f.puntaje_analista_2do)} - ${fmtP(f.puntaje_analista_3er)}`;

            const obsPartes = [];
            if (f.obs_jurado?.trim())   obsPartes.push(`JURADO: ${f.obs_jurado.trim()}`);
            if (f.obs_analista?.trim()) obsPartes.push(`ANALISTA: ${f.obs_analista.trim()}`);
            if (cJefe?.trim())          obsPartes.push(`JEFE DEPORTIVO: ${cJefe.trim()}`);
            if (f.obs_monitor?.trim())  obsPartes.push(`MONITOR: ${f.obs_monitor.trim()}`);
            if (f.obs_admin?.trim())    obsPartes.push(`ADMINISTRADOR: ${f.obs_admin.trim()}`);
            const obsConsolidadas = obsPartes.join('\n') || '—';

            const altTexto = f.resultados_alterados
                ? `Sí${f.comentario_resultados_alterados ? ': ' + f.comentario_resultados_alterados : ''}`
                : 'No';

            const base = {
                club_asociacion:  `${f.club || ''} - ${f.asociacion || ''}`,
                fecha:            fmtFecha(f.fecha),
                tipo_rodeo:       f.tipo_rodeo || '—',
                jurados:          f.jurados   || '—',
                delegados:        f.delegados || '—',
                puntaje_oficial:  puntajeOficial,
                puntaje_revisado: puntajeRevisado,
                analisis:         f.obs_analista || '—',
                resultado_alterado: altTexto,
                observaciones:    obsConsolidadas,
                cartilla_hora_inicio:               f.cartilla_hora_inicio || '—',
                cartilla_serie_campeones_2_vueltas: f.cartilla_serie_campeones_2_vueltas || '—',
                cartilla_caseta_adecuada:           f.cartilla_caseta_adecuada || '—',
                cartilla_hubo_faltas:               f.cartilla_hubo_faltas || '—',
                cartilla_descripcion_faltas:        f.cartilla_alguna_falta ? (f.cartilla_descripcion_faltas || '—') : '—',
                cartilla_hubo_ganado_fuera_peso:    f.cartilla_hubo_ganado_fuera_peso || '—',
                cartilla_detalle_ganado:            fmtGanadoCartillas(f),
                cartilla_hubo_movimiento_rienda:    f.cartilla_hubo_movimiento_rienda || '—',
                cartilla_detalle_rienda:            fmtRiendaCartillas(f)
            };

            if (casos.length === 0) {
                excelRowsDetalle.push({ ...base, ciclo_caso: '—', video_url: '—', descripcion_caso: '—', tipo_situacion: '—', resolucion: '—', descuento: '—', comentario_analista: '—', comentario_comision: '—' });
            } else {
                for (const caso of casos) {
                    const cicloNum = cicloMap[caso.ciclo_id]?.numero_ciclo ?? '?';
                    excelRowsDetalle.push({
                        ...base,
                        ciclo_caso:           `C${cicloNum}-${caso.numero_caso}`,
                        video_url:            caso.video_url          || '—',
                        descripcion_caso:     caso.descripcion        || '—',
                        tipo_situacion:       TIPO_CASO_LABEL_DETALLE[caso.tipo_caso] || caso.tipo_caso || '—',
                        resolucion:           RESOL_LABEL_DETALLE[caso.resolucion_final] || caso.resolucion_final || '—',
                        descuento:            caso.descuento_puntos   ?? 0,
                        comentario_analista:  caso.comentario_analista  || '—',
                        comentario_comision:  caso.comentario_comision  || '—'
                    });
                }
            }
        }

        const wsDetalle = wb.addWorksheet('Detalle');
        wsDetalle.columns = [
            { header: 'Club / Asociación',                          key: 'club_asociacion',    width: 38 },
            { header: 'Fecha',                                       key: 'fecha',              width: 13 },
            { header: 'Tipo de Rodeo',                               key: 'tipo_rodeo',         width: 26 },
            { header: 'Jurado(s)',                                   key: 'jurados',            width: 34 },
            { header: 'Delegado Rentado',                            key: 'delegados',          width: 28 },
            { header: 'Puntaje Serie Campeones 1° - 2° - 3°',       key: 'puntaje_oficial',    width: 24, style: { numFmt: '@' } },
            { header: 'Revisión Puntaje 1° - 2° - 3°',              key: 'puntaje_revisado',   width: 24, style: { numFmt: '@' } },
            { header: 'Análisis de la Jura',                         key: 'analisis',           width: 48 },
            { header: 'Resultado Alterado',                          key: 'resultado_alterado', width: 20 },
            { header: 'Caso',                                        key: 'ciclo_caso',         width: 10 },
            { header: 'Enlace a Situación / Video',                  key: 'video_url',          width: 46, style: { numFmt: '@' } },
            { header: 'Comentario / Descripción',                    key: 'descripcion_caso',   width: 46 },
            { header: 'Tipo Situación',                              key: 'tipo_situacion',     width: 20 },
            { header: 'Resolución Final',                            key: 'resolucion',         width: 26 },
            { header: 'Desc. Pts',                                   key: 'descuento',          width: 10 },
            { header: 'Comentario Analista',                         key: 'comentario_analista',width: 44 },
            { header: 'Comentario Comisión',                         key: 'comentario_comision',width: 44 },
            { header: 'Observaciones (Jurado / Analista / Jefe / Monitor / Admin)', key: 'observaciones', width: 60 },
            { header: 'Hora de Inicio',                       key: 'cartilla_hora_inicio',               width: 14 },
            { header: 'Serie Campeones - 2 Vueltas',          key: 'cartilla_serie_campeones_2_vueltas',  width: 20 },
            { header: 'Caseta Adecuada',                      key: 'cartilla_caseta_adecuada',            width: 16 },
            { header: 'Faltas Disciplinarias/Reglamentarias', key: 'cartilla_hubo_faltas',                width: 24 },
            { header: 'Descripción de la Falta',              key: 'cartilla_descripcion_faltas',         width: 46 },
            { header: 'Ganado Fuera del Peso Reglamentario',  key: 'cartilla_hubo_ganado_fuera_peso',     width: 26 },
            { header: 'Detalle Ganado Fuera de Peso',         key: 'cartilla_detalle_ganado',             width: 46 },
            { header: 'Movimiento a la Rienda',               key: 'cartilla_hubo_movimiento_rienda',     width: 20 },
            { header: 'Detalle Movimiento a la Rienda',       key: 'cartilla_detalle_rienda',             width: 50 },
        ];

        wsDetalle.getRow(1).eachCell(cell => {
            cell.font      = HEADER_STYLE.font;
            cell.fill      = HEADER_STYLE.fill;
            cell.alignment = HEADER_STYLE.alignment;
            cell.border    = HEADER_STYLE.border;
        });
        wsDetalle.getRow(1).height = 28;
        wsDetalle.views = [{ state: 'frozen', ySplit: 1 }];

        const CELL_BORDER_DETALLE = {
            top: { style: 'thin', color: { argb: 'FFD0D0D0' } },
            bottom: { style: 'thin', color: { argb: 'FFD0D0D0' } },
            left: { style: 'thin', color: { argb: 'FFD0D0D0' } },
            right: { style: 'thin', color: { argb: 'FFD0D0D0' } }
        };
        const ROJO_FILL_DETALLE = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFDEBD0' } };
        const ALT_TEXT_COLS_DETALLE = new Set([
            'analisis', 'descripcion_caso', 'comentario_analista', 'comentario_comision', 'observaciones',
            'cartilla_descripcion_faltas', 'cartilla_detalle_ganado', 'cartilla_detalle_rienda'
        ]);
        const LINK_COL_DETALLE = 'video_url';

        for (const r of excelRowsDetalle) {
            const row = wsDetalle.addRow(r);
            row.height = 16;
            const isAlt = r.resultado_alterado && r.resultado_alterado.startsWith('Sí');

            row.eachCell({ includeEmpty: true }, (cell, colNum) => {
                const colKey = wsDetalle.columns[colNum - 1]?.key;
                cell.border    = CELL_BORDER_DETALLE;
                cell.alignment = {
                    vertical: 'top',
                    wrapText: ALT_TEXT_COLS_DETALLE.has(colKey) || colKey === LINK_COL_DETALLE
                };
                if (isAlt) cell.fill = ROJO_FILL_DETALLE;

                if (colKey === LINK_COL_DETALLE && r.video_url && r.video_url !== '—' && r.video_url.startsWith('http')) {
                    cell.value = { text: r.video_url, hyperlink: r.video_url };
                    cell.font  = { color: { argb: 'FF1e3a5f' }, underline: true };
                    if (isAlt) cell.font = { ...cell.font, color: { argb: 'FF1e3a5f' } };
                }
            });
        }

        // ── Hoja 3: Colleras completas (réplica exacta de /export-directorio) ──
        const ws2 = wb.addWorksheet('Colleras completas');
        ws2.columns = [
            { width: 24 }, { width: 24 }, { width: 16 }, { width: 7 }, { width: 6 }, { width: 6 },
            { width: 40 }, { width: 12 }, { width: 22 }, { width: 16 }
        ];

        const totalReal = colleras.filas.length;
        const fechaHoy = fmtFecha(new Date().toISOString());
        ws2.mergeCells(1, 1, 1, 10);
        const tituloCell = ws2.getCell(1, 1);
        tituloCell.value = `${totalReal} COLLERAS COMPLETAS AL ${fechaHoy}`;
        tituloCell.font = { bold: true, size: 14, color: { argb: 'FF1e3a5f' } };
        tituloCell.alignment = { horizontal: 'center', vertical: 'middle' };
        ws2.getRow(1).height = 26;

        let r = 3;
        const addResumenRow = (pares) => {
            let col = 1;
            for (const [label, val] of pares) {
                const cLabel = ws2.getCell(r, col);
                cLabel.value = label;
                cLabel.font = { bold: true };
                const cVal = ws2.getCell(r, col + 1);
                cVal.value = (val !== null && val !== undefined) ? val : '—';
                col += 2;
            }
            r++;
        };
        addResumenRow([['Total colleras completas:', colleras.resumen.totalCompletas]]);
        addResumenRow([['Total zona norte:', colleras.resumen.zonaNorte], ['Colleras centro norte:', colleras.resumen.centroNorte]]);
        addResumenRow([['Total zona centro:', colleras.resumen.zonaCentro], ['Colleras centro sur:', colleras.resumen.centroSur]]);
        addResumenRow([['Total zona sur:', colleras.resumen.zonaSur]]);
        r++;

        // ── Comparativa "Colleras completas": temporada actual vs anterior, a fecha equivalente ──
        // Reutiliza el MISMO dato `colleras` ya obtenido arriba (sin re-scrapear la fuente externa) +
        // historico_colleras_medicion / colleras_completas_snapshots (misma fuente que el Informe de
        // Gestión). Ver services/informeGestion/collerasComparativa.js. Va ANTES de la tabla detalle,
        // que solo queda desplazada hacia abajo (sin cambios en su contenido ni columnas).
        const comparativa = await cargarComparativaColleras({ colleras });
        const fechaComparativaTxt = fmtFecha(comparativa.fecha_dato) || fechaHoy;
        ws2.mergeCells(r, 1, r, 6);
        const tituloComp = ws2.getCell(r, 1);
        tituloComp.value = `COMPARATIVA COLLERAS COMPLETAS AL ${fechaComparativaTxt}`;
        tituloComp.font = { bold: true, size: 12, color: { argb: 'FF1e3a5f' } };
        r++;

        const filaEtiquetaValor = (etiqueta, valor) => {
            ws2.getCell(r, 1).value = etiqueta;
            ws2.getCell(r, 1).font = { bold: true };
            ws2.getCell(r, 2).value = (valor === null || valor === undefined) ? '—' : valor;
            r++;
        };
        filaEtiquetaValor(`Temporada actual (${comparativa.temporada_actual || '—'}):`, comparativa.resumen.actual);
        filaEtiquetaValor(
            `Temporada anterior (${comparativa.temporada_anterior || '—'}, fecha equivalente):`,
            comparativa.disponible ? comparativa.resumen.historico : 'Sin dato histórico comparable'
        );
        filaEtiquetaValor('Diferencia:', comparativa.disponible
            ? (comparativa.resumen.diferencia > 0 ? `+${comparativa.resumen.diferencia}` : String(comparativa.resumen.diferencia))
            : '—');
        filaEtiquetaValor('Variación:', (comparativa.disponible && comparativa.resumen.variacion_pct !== null)
            ? `${comparativa.resumen.variacion_pct > 0 ? '+' : ''}${comparativa.resumen.variacion_pct}%`
            : '—');
        r++;

        // Corrección posterior (a pedido del usuario): esta hoja NUNCA debe
        // llevar gráficos — a diferencia de /export-directorio (que SÍ inserta
        // el PNG de comparativa vía generarGraficoComparativoColleras, sin
        // cambios ahí), esta réplica para Reporte Fin de Semana se queda
        // deliberadamente sin llamar a esa función ni a wb.addImage/
        // ws2.addImage. La información comparativa en texto (Temporada
        // actual/anterior/Diferencia/Variación, ya escrita arriba) se
        // conserva íntegra — solo se omite el gráfico.
        //
        // Corrección posterior (a pedido del usuario): esta hoja, SOLO en
        // Reporte Fin de Semana, se queda exclusivamente con el resumen
        // superior + la comparativa en texto — se quita la tabla completa de
        // colleras (encabezados CABALLO 1/CABALLO 2/SEXO (CRIADERO)/PTJ/R/C/
        // JINETES/ZONA/ASOCIACIÓN/ZONA CLASIF. y cada fila individual).
        // /export-directorio conserva esa tabla sin cambios (código propio,
        // no tocado).

        const fecha = new Date().toISOString().slice(0, 10);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="reporte_fin_semana_${fecha}.xlsx"`);
        await wb.xlsx.write(res);
        res.end();
    } catch (e) {
        if (!res.headersSent) res.status(500).json({ error: mensajeExport('el Reporte Fin de Semana', e) });
    }
});

module.exports = router;

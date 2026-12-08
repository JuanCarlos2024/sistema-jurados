// ═════════════════════════════════════════════════════════════════════════
// reportesEvaluacionTecnicaExport.js — carga COMPLETA de datos para las
// exportaciones CSV del módulo Evaluación Técnica (Release 3, 2026-12-07):
//   GET /admin/reportes/evaluaciones/exportar
//   GET /admin/reportes/jurados/exportar
//
// Antes, ambas exportaciones pedían `.in('rodeo_id', TODOS los rodeos del
// año)` (501 IDs en 2026 → cabeceras > 16 KB en Node, UND_ERR_HEADERS_
// OVERFLOW) e IGNORABAN el error: el CSV se descargaba con HTTP 200 y SOLO
// el encabezado (0 filas). La consulta de rodeos tampoco estaba paginada y
// los casos (1.594 en total) superan el corte silencioso de 1000 filas.
//
// Ahora: consultas por lotes de 150 IDs y paginadas (consultaPorLotes.js);
// cualquier error se propaga (la ruta responde 500 y NO genera el archivo).
// Mismas tablas, filtros, columnas y reglas que antes; solo se agrega un
// orden estable de filas (antes dependía del orden físico de la tabla).
// ═════════════════════════════════════════════════════════════════════════
const supabase = require('../config/supabase');
const { seleccionarPorLotes, seleccionarPaginado } = require('./consultaPorLotes');
// Release 5 (rendimiento): lotes en paralelo (resultado en el mismo orden; mismas garantías).
const CONCURRENCIA_LOTES = 4;

async function conPrefijo(prefijo, promesa) {
    try { return await promesa; } catch (e) { throw new Error(prefijo + ': ' + e.message); }
}

// Rodeos del filtro (año = "temporada" en estas pantallas, asociación) —
// mismos filtros que antes, ahora paginados.
async function leerRodeosDelFiltro({ temporada, asociacion }) {
    return conPrefijo('rodeos', seleccionarPaginado({
        construirConsulta: (opc) => {
            let q = supabase.from('rodeos').select('id, club, asociacion, fecha, tipo_rodeo_nombre', opc);
            if (temporada) {
                const anio = parseInt(temporada);
                if (!isNaN(anio)) q = q.gte('fecha', `${anio}-01-01`).lte('fecha', `${anio}-12-31`);
            }
            if (asociacion) q = q.ilike('asociacion', `%${asociacion}%`);
            return q;
        },
        ordenarPor: 'id'
    }));
}

// Asignaciones de jurado vigentes de esos rodeos — mismo criterio que antes
// (activa, no rechazada, función ejercida = jurado).
async function leerAsignacionesJurado(rodeoIds) {
    return conPrefijo('asignaciones', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
        construirConsulta: (opc) => supabase.from('asignaciones')
            .select('id, rodeo_id, usuario_pagado_id, categoria_aplicada', opc)
            .eq('estado', 'activo')
            .neq('estado_designacion', 'rechazado')
            .eq('tipo_persona', 'jurado'),
        columna: 'rodeo_id', ids: rodeoIds, ordenarPor: 'id'
    }));
}

/**
 * Datos de "Exportar" Evaluaciones: una entrada por evaluación (no histórica),
 * con sus casos y la cantidad de jurados del rodeo.
 */
async function cargarDatosExportEvaluaciones({ temporada, asociacion, estado }) {
    const rodeos = await leerRodeosDelFiltro({ temporada, asociacion });
    if (rodeos.length === 0) return { evaluaciones: [], rodeoMap: {}, casosPorEval: {}, juradosPorRodeo: {} };
    const rodeoMap = {};
    rodeos.forEach(r => { rodeoMap[r.id] = r; });
    const rodeoIds = rodeos.map(r => r.id);

    const evaluaciones = await conPrefijo('evaluaciones', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
        construirConsulta: (opc) => {
            let q = supabase.from('evaluaciones')
                .select('id, rodeo_id, estado, nota_final, puntaje_final, created_at, fecha_decision_jefe', opc)
                .eq('es_historica_importacion', false);   // los registros históricos (solo Casos por WhatsApp) no son evaluaciones deportivas
            if (estado) q = q.eq('estado', estado);
            return q;
        },
        columna: 'rodeo_id', ids: rodeoIds, ordenarPor: 'id'
    }));
    if (evaluaciones.length === 0) return { evaluaciones: [], rodeoMap, casosPorEval: {}, juradosPorRodeo: {} };
    // Orden estable: más recientes primero (mismo criterio que la pantalla), id como desempate.
    evaluaciones.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')) || String(b.id).localeCompare(String(a.id)));

    const [casos, asigs] = await Promise.all([
        conPrefijo('evaluacion_casos', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
            construirConsulta: (opc) => supabase.from('evaluacion_casos')
                .select('id, evaluacion_id, resolucion_final, decision_analista, estado', opc),
            columna: 'evaluacion_id', ids: evaluaciones.map(e => e.id), ordenarPor: 'id'
        })),
        leerAsignacionesJurado(rodeoIds)
    ]);
    const casosPorEval = {};
    casos.forEach(c => { (casosPorEval[c.evaluacion_id] = casosPorEval[c.evaluacion_id] || []).push(c); });
    const juradosPorRodeo = {};
    // Mismo criterio que el `usuarios_pagados!inner` anterior: solo
    // asignaciones vinculadas a una persona (no nombres importados sueltos).
    asigs.filter(a => a.usuario_pagado_id)
        .forEach(a => { juradosPorRodeo[a.rodeo_id] = (juradosPorRodeo[a.rodeo_id] || 0) + 1; });
    return { evaluaciones, rodeoMap, casosPorEval, juradosPorRodeo };
}

/**
 * Datos de "Exportar" Jurados: una entrada por asignación de jurado vigente,
 * con su nota (notas_rodeo, a lo más una por asignación) y el conteo de
 * respuestas acepta/rechaza.
 */
async function cargarDatosExportJurados({ temporada, asociacion }) {
    const rodeos = await leerRodeosDelFiltro({ temporada, asociacion });
    if (rodeos.length === 0) return [];
    const rodeoMap = {};
    rodeos.forEach(r => { rodeoMap[r.id] = r; });

    const asigs = await leerAsignacionesJurado(rodeos.map(r => r.id));
    const conUsuario = asigs.filter(a => a.usuario_pagado_id);
    if (conUsuario.length === 0) return [];
    const asigIds = conUsuario.map(a => a.id);
    const usuarioIds = [...new Set(conUsuario.map(a => a.usuario_pagado_id))];

    const [usuarios, notas, respuestas] = await Promise.all([
        conPrefijo('usuarios_pagados', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
            construirConsulta: (opc) => supabase.from('usuarios_pagados').select('id, nombre_completo, rut, categoria', opc),
            columna: 'id', ids: usuarioIds, ordenarPor: 'id'
        })),
        conPrefijo('notas_rodeo', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
            construirConsulta: (opc) => supabase.from('notas_rodeo')
                .select('id, asignacion_id, nota, puntaje_evaluacion, calificacion_cualitativa, fuente', opc),
            columna: 'asignacion_id', ids: asigIds, ordenarPor: 'id'
        })),
        conPrefijo('evaluacion_respuestas_jurado', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
            construirConsulta: (opc) => supabase.from('evaluacion_respuestas_jurado').select('id, asignacion_id, decision', opc),
            columna: 'asignacion_id', ids: asigIds, ordenarPor: 'id'
        }))
    ]);
    const usuarioMap = {};
    usuarios.forEach(u => { usuarioMap[u.id] = u; });
    const notaMap = {};
    notas.forEach(n => { if (!notaMap[n.asignacion_id]) notaMap[n.asignacion_id] = n; });
    const respMap = {};
    respuestas.forEach(r => {
        if (!respMap[r.asignacion_id]) respMap[r.asignacion_id] = { acepta: 0, rechaza: 0 };
        respMap[r.asignacion_id][r.decision] = (respMap[r.asignacion_id][r.decision] || 0) + 1;
    });

    return conUsuario
        .filter(a => usuarioMap[a.usuario_pagado_id])
        .map(a => ({
            asignacion_id: a.id,
            // Categoría HISTÓRICA: la aplicada (congelada) en la designación —
            // la usada para su pago —, no la categoría actual de la persona.
            categoria_aplicada: a.categoria_aplicada ?? null,
            usuario: usuarioMap[a.usuario_pagado_id],
            rodeo: rodeoMap[a.rodeo_id] || {},
            nota: notaMap[a.id] || null,
            respuestas: respMap[a.id] || { acepta: 0, rechaza: 0 }
        }))
        // Orden estable: fecha del rodeo descendente, luego jurado, luego id.
        .sort((x, y) => String(y.rodeo.fecha || '').localeCompare(String(x.rodeo.fecha || ''))
            || String(x.usuario.nombre_completo || '').localeCompare(String(y.usuario.nombre_completo || ''), 'es')
            || String(x.asignacion_id).localeCompare(String(y.asignacion_id)));
}

module.exports = { cargarDatosExportEvaluaciones, cargarDatosExportJurados };

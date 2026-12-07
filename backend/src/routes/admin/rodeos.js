const express = require('express');
const router = express.Router();

// Hotfix 2026-12-07 — las fuentes del listado y de los pendientes ahora
// PROPAGAN sus errores (antes se ignoraban y el panel quedaba en 0). En
// Express 4 una excepción en una ruta async deja la petición colgada: este
// envoltorio responde 500 con el motivo.
const capturar = (contexto, fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(e => {
    console.error('[rodeos]', contexto, e.message);
    if (!res.headersSent) res.status(500).json({ error: contexto + ': ' + e.message });
});
const supabase = require('../../config/supabase');
const auditoria = require('../../services/auditoria');
const { obtenerTarifas, calcularPagoBase } = require('../../services/calculo');
const { soloNoMonitor, soloNoAnalista, soloNoComisionTecnica, soloRolEvaluacion } = require('../../middleware/auth');
const { responderSiConflictoDesignacionRentado } = require('../../services/designacionRentadoConflicto');
// Fase 3.5 — reemplazo administrativo autorizado del Delegado de Asociación
// responsable de un rodeo. Reutiliza el MISMO resolutor de asociación (nunca
// ILIKE) que institucional/rodeos.js y cartilla.js, para validar que el
// nuevo delegado pertenece a la asociación REAL del rodeo (el admin, a
// diferencia de la cuenta institucional, no está acotado a una sola
// asociación, por eso se resuelve la del propio rodeo en vez de comparar
// contra req.usuario.asociacion_id).
const { construirIndiceCatalogo, resolverAsociacion } = require('../../services/informeGestion/asociaciones');
const {
    evaluarAsignacionIndividual, evaluarAsignacionLote,
    resolverFiltroTemporadaRodeos, construirAuditoriaAsignacionTemporada
} = require('../../services/temporadas');
const {
    construirQueryRodeosFiltrada, construirConsultaRodeosFiltrada, leerRodeosDeConsulta, requiereLecturaRobusta,
    obtenerTodosLosIdsFiltrados, cargarStatsAsignacionesPorRodeo,
    calcularPendientesPorRodeo, cargarNotasPorRodeo, cargarNotaAreaDeportivaPorRodeo
} = require('../../services/rodeosListado');
// Auditoría de elegibilidad (Etapa A) — GET /:id/jurados-disponibles (usado
// por "Designar jurado") solo validaba disponibilidad + cruce de fechas,
// nunca MISMA_ASOCIACION/categoría-matriz/distancia como sí hace Propuesta
// de Designación — mismo mecanismo ÚNICO que corrige ese hueco también en
// POST /admin/asignaciones (asignaciones.js). Nunca excluye a nadie
// adicional de la lista — solo agrega el estado real de cada candidato que
// ya pasó el filtro de disponibilidad/cruce (ver comentario en el endpoint).
const { cargarDatosMotor } = require('../../services/motorPropuestaDesignacion');
const { cargarConfiguracionDesignacionActiva } = require('../../services/configuracionDesignacionRepositorio');
const { evaluarElegibilidadJurado } = require('../../services/elegibilidadJurado');

// Asignar/quitar temporada a un rodeo es una acción restringida a
// administrador pleno (rol_evaluacion === null) — a diferencia del resto de
// la edición de rodeos, que sí permiten monitor/director/etc. Se aplica
// como chequeo puntual sobre el campo, no como middleware de ruta, para no
// restringir el resto de PATCH /:id (club, fecha, tipo, comuna...), que
// sigue funcionando exactamente igual que hoy para esos roles.
function esAdminPleno(req) {
    return (req.usuario.rol_evaluacion || null) === null;
}

// GET /api/admin/rodeos — filtros avanzados. Filtrado real vive en
// services/rodeosListado.js (fuente única, reutilizada también por la
// exportación a Excel — ver bug "Exportar no respeta los filtros").
router.get('/', soloNoAnalista, soloNoComisionTecnica, capturar('No se pudo cargar el listado de Rodeos', async (req, res) => {
    const { page = 1, limit = 50 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);
    const SELECT_RODEOS = `
            id, club, asociacion, fecha, tipo_rodeo_nombre, tipo_rodeo_id,
            categoria_rodeo_id, categoria_rodeo_nombre, duracion_dias, origen, estado, created_at,
            comuna_id, comunas_chile(nombre),
            temporada_id, temporadas(nombre),
            tipos_rodeo(categoria_rodeo_id, categorias_rodeo(nombre))
    `;

    // "Priorizar pendientes" (Prioridad 5, cierre): antes reordenaba SOLO la
    // página ya traída (25/50 filas) — nunca movía un rodeo pendiente desde
    // la página 2 a la 1. Ahora, cuando se pide, se resuelve el universo
    // COMPLETO de ids que coinciden con los filtros (obtenerTodosLosIdsFiltrados
    // — sin el tope de 1000 filas de Supabase/PostgREST), se calculan sus
    // pendientes UNA sola vez (calcularPendientesPorRodeo, misma fuente que
    // el resto del panel, Prioridad 6) y se reordena ese universo completo
    // (pendientes primero; dentro de cada grupo se conserva el orden por
    // fecha descendente ya resuelto por la query) ANTES de cortar la página
    // pedida, así page=2 ya refleja el orden global.
    const priorizarPendientes = ['true', '1'].includes(String(req.query.priorizar_pendientes || '').toLowerCase());

    let rodeos, count;
    let pendPrecalculado = null;

    if (priorizarPendientes) {
        const { ids: todosIds, vacioPorFiltro } = await obtenerTodosLosIdsFiltrados(req.query);
        if (vacioPorFiltro || todosIds.length === 0) {
            return res.json({ data: [], total: 0, page: parseInt(page), limit: parseInt(limit) });
        }

        pendPrecalculado = await calcularPendientesPorRodeo(todosIds);
        const conIndice = todosIds.map((id, i) => ({ id, i }));
        conIndice.sort((a, b) => {
            const pa = pendPrecalculado[a.id]?.tiene_pendientes ? 1 : 0;
            const pb = pendPrecalculado[b.id]?.tiene_pendientes ? 1 : 0;
            return (pb - pa) || (a.i - b.i);
        });
        const idsOrdenados = conIndice.map(x => x.id);
        count = idsOrdenados.length;
        const idsPagina = idsOrdenados.slice(offset, offset + parseInt(limit));

        if (idsPagina.length === 0) {
            rodeos = [];
        } else {
            // Release 3: los ids de la página YA cumplen todos los filtros
            // (obtenerTodosLosIdsFiltrados); se leen directamente por id. Antes
            // se volvía a aplicar `.in('id', incluir)` con cientos de IDs y la
            // consulta fallaba con los filtros de estado/cartillas/designaciones.
            const { data, error } = await supabase.from('rodeos').select(SELECT_RODEOS).in('id', idsPagina);
            if (error) return res.status(500).json({ error: error.message });
            const porId = {};
            (data || []).forEach(r => { porId[r.id] = r; });
            rodeos = idsPagina.map(id => porId[id]).filter(Boolean);
            if (rodeos.length !== idsPagina.length) return res.status(500).json({ error: 'No se pudieron recuperar todos los rodeos de la página. Intenta nuevamente.' });
        }
    } else {
        // Release 4: con filtros que producen listas de cientos de rodeos
        // (estado del jurado, designaciones, cartillas, notas, búsqueda por
        // jurado…) el `.in('id', …)` de la consulta paginada rompía las
        // cabeceras (HTTP 500). Ahora: misma selección que la exportación y
        // los contadores (leerRodeosDeConsulta), se cuenta el total exacto y se
        // lee solo la página por id. Sin listas, la paginación sigue en la base
        // con el mismo orden único (fecha desc, id asc) — el id evita que
        // rodeos de la misma fecha se repitan u omitan entre páginas.
        const consulta = await construirConsultaRodeosFiltrada(req.query, SELECT_RODEOS);
        if (consulta.vacioPorFiltro) return res.json({ data: [], total: 0, page: parseInt(page), limit: parseInt(limit) });

        if (requiereLecturaRobusta(consulta)) {
            const todos = await leerRodeosDeConsulta(consulta, 'id, fecha');
            count = todos.length;
            const idsPagina = todos.slice(offset, offset + parseInt(limit)).map(r => r.id);
            rodeos = [];
            if (idsPagina.length > 0) {
                const { data, error } = await supabase.from('rodeos').select(SELECT_RODEOS).in('id', idsPagina);
                if (error) return res.status(500).json({ error: error.message });
                const porId = {};
                (data || []).forEach(r => { porId[r.id] = r; });
                rodeos = idsPagina.map(id => porId[id]).filter(Boolean);
                if (rodeos.length !== idsPagina.length) return res.status(500).json({ error: 'No se pudieron recuperar todos los rodeos de la página. Intenta nuevamente.' });
            }
        } else {
            const { data, error, count: countQuery } = await consulta.construir({ count: 'exact' })
                .order('fecha', { ascending: false }).order('id', { ascending: true })
                .range(offset, offset + parseInt(limit) - 1);
            if (error) return res.status(500).json({ error: error.message });
            rodeos = data;
            count = countQuery;
        }
    }

    // Herencia de categoría desde tipo_rodeo si el rodeo no tiene categoría propia
    if (rodeos) {
        rodeos.forEach(r => {
            if (!r.categoria_rodeo_nombre) {
                const catNombre = r.tipos_rodeo?.categorias_rodeo?.nombre;
                if (catNombre) {
                    r.categoria_rodeo_nombre = catNombre;
                    r.categoria_heredada = true; // flag para el frontend si se necesita
                }
            }
            r.comuna_nombre = r.comunas_chile?.nombre || null;
            r.temporada_nombre = r.temporadas?.nombre || null;
            // Limpiar los joins auxiliares de la respuesta
            delete r.tipos_rodeo;
            delete r.comunas_chile;
            delete r.temporadas;
        });
    }

    // Stats de asignaciones split por J/D y estado (jurados/delegado,
    // publicación, respuesta) — misma fuente que usa la exportación.
    // Pendientes (Panel de Gestión Deportiva, Prioridad 5): array de claves
    // reutilizando EXCLUSIVAMENTE fuentes ya cargadas (calcularPendientesPorRodeo
    // internamente vuelve a resolver stats/cartillas/notas de forma atómica
    // para la página actual — nunca una condición paralela, Prioridad 6).
    // Notas (Prioridad 4): Nota Comisión/Delegado por rodeo + Nota Área
    // Deportiva por jurado — mismas fuentes exactas que la exportación a
    // Excel, nunca recalculadas aparte (Prioridad 6).
    if (rodeos && rodeos.length > 0) {
        const ids = rodeos.map(r => r.id);
        // pendPrecalculado ya fue calculado sobre el universo completo
        // (rama "priorizar pendientes" arriba) — reutilizarlo evita un
        // segundo cálculo redundante para la misma página (Prioridad 6).
        const [sp, pend, notas, notaAD] = await Promise.all([
            cargarStatsAsignacionesPorRodeo(ids),
            pendPrecalculado ? Promise.resolve(pendPrecalculado) : calcularPendientesPorRodeo(ids),
            cargarNotasPorRodeo(ids),
            cargarNotaAreaDeportivaPorRodeo(ids)
        ]);
        rodeos.forEach(r => {
            Object.assign(r, sp[r.id]);
            r.pendientes = pend[r.id]?.pendientes || [];
            r.tiene_pendientes = pend[r.id]?.tiene_pendientes || false;
            r.nota_comision = notas[r.id]?.nota_comision ?? null;
            r.nota_delegado = notas[r.id]?.nota_delegado ?? null;
            r.nota_area_deportiva = notaAD[r.id] || { actuales: [], historicas: [] };
        });
    }

    res.json({ data: rodeos, total: count, page: parseInt(page), limit: parseInt(limit) });
}));

// GET /api/admin/rodeos/contadores-pendientes — Prioridad 2 (Panel de
// Gestión Deportiva): contadores de pendientes SOBRE TODOS los rodeos que
// coincidan con los filtros actuales (nunca solo la página de 25/50
// visible) — mismos filtros exactos que la tabla/exportación
// (construirQueryRodeosFiltrada, fuente única). Delega el cálculo de cada
// pendiente en calcularPendientesPorRodeo (Prioridad 6 — nunca una
// condición paralela a la ya usada por la columna de indicadores y por el
// filtro "Gestión general").
// Cierre: el `.range(0, 9999)` original era un tope fijo que dependía de
// que el volumen real de rodeos nunca lo superara. obtenerTodosLosIdsFiltrados
// pagina en bloques de 1000 hasta agotar los resultados, así el conteo es
// exacto sin importar cuántos rodeos coincidan con los filtros.
router.get('/contadores-pendientes', soloNoAnalista, soloNoComisionTecnica, async (req, res) => {
    const vacio = { total: 0, designaciones: 0, cartilla_jurado: 0, cartilla_delegado: 0, cartilla_correccion: 0, notas: 0 };

    let ids;
    try {
        const { ids: todosIds, vacioPorFiltro } = await obtenerTodosLosIdsFiltrados(req.query);
        if (vacioPorFiltro) return res.json(vacio);
        ids = todosIds;
    } catch (error) {
        return res.status(500).json({ error: error.message });
    }
    if (ids.length === 0) return res.json(vacio);

    // Hotfix 2026-12-07: un error ya NO se muestra como '0 pendientes'.
    let pend;
    try {
        pend = await calcularPendientesPorRodeo(ids);
    } catch (error) {
        console.error('[rodeos] contadores-pendientes', error.message);
        return res.status(500).json({ error: 'No se pudieron calcular los pendientes: ' + error.message, code: 'PENDIENTES_NO_DISPONIBLES' });
    }
    const valores = Object.values(pend);
    const contar = (clave) => valores.filter(p => p.pendientes.includes(clave)).length;
    const contarAlguna = (...claves) => valores.filter(p => claves.some(c => p.pendientes.includes(c))).length;

    res.json({
        total: ids.length,
        designaciones: contarAlguna('jurado_sin_responder', 'designacion_no_publicada'),
        cartilla_jurado: contar('cartilla_jurado_pendiente'),
        cartilla_delegado: contar('cartilla_delegado_pendiente'),
        cartilla_correccion: contar('cartilla_requiere_correccion'),
        notas: contarAlguna('nota_comision_pendiente', 'nota_delegado_pendiente', 'nota_area_deportiva_pendiente')
    });
});

// GET /api/admin/rodeos/:id (con asignaciones)
router.get('/:id', soloNoAnalista, soloNoComisionTecnica, async (req, res) => {
    const { data: rodeo, error } = await supabase
        .from('rodeos')
        .select('*, tipos_rodeo(nombre, duracion_dias, categoria_rodeo_id, categorias_rodeo(nombre)), comunas_chile(nombre)')
        .eq('id', req.params.id)
        .single();

    if (error) return res.status(404).json({ error: 'Rodeo no encontrado' });

    // Herencia de categoría desde tipo_rodeo si el rodeo no tiene categoría propia
    if (rodeo && !rodeo.categoria_rodeo_nombre) {
        const catNombre = rodeo.tipos_rodeo?.categorias_rodeo?.nombre;
        if (catNombre) {
            rodeo.categoria_rodeo_nombre = catNombre;
            rodeo.categoria_heredada = true;
        }
    }
    if (rodeo) {
        rodeo.comuna_nombre = rodeo.comunas_chile?.nombre || null;
        delete rodeo.comunas_chile;
    }

    const [{ data: asignaciones }, { data: evaluacion }, { data: datosMonitor }, { data: notasSecundarias }, { count: situacionesCG }] = await Promise.all([
        supabase
            .from('asignaciones')
            .select(`
                id, tipo_persona, nombre_importado, categoria_aplicada,
                valor_diario_aplicado, duracion_dias_aplicada, pago_base_calculado,
                estado, estado_designacion, distancia_km, aceptado_en, observacion, comentario_admin, created_at,
                publicado, publicado_en,
                usuarios_pagados(id, codigo_interno, nombre_completo, tipo_persona, categoria)
            `)
            .eq('rodeo_id', req.params.id)
            .neq('estado', 'anulado'),
        supabase
            .from('evaluaciones')
            .select('id, estado, nota_final, anulada, puntaje_analista_1er, puntaje_analista_2do, puntaje_analista_3er, observacion_general, resultados_alterados, comentario_resultados_alterados, es_historica_importacion, casos_whatsapp')
            .eq('rodeo_id', req.params.id)
            .eq('anulada', false)
            .maybeSingle(),
        supabase
            .from('datos_monitor_rodeo')
            .select('puntaje_oficial_1er, puntaje_oficial_2do, puntaje_oficial_3er, comentario_monitor, updated_at')
            .eq('rodeo_id', req.params.id)
            .maybeSingle(),
        supabase
            .from('rodeo_notas_secundarias')
            .select('nota_comision, nota_delegado, actualizado_por, actualizado_en')
            .eq('rodeo_id', req.params.id)
            .maybeSingle(),
        // Solo el conteo (head:true, sin traer filas) — el detalle completo
        // se pide aparte, bajo demanda, cuando el usuario abre "Ver detalle"
        // (GET /admin/control-gestion/rodeo/:id/situaciones).
        supabase
            .from('control_gestion_situaciones')
            .select('id', { count: 'exact', head: true })
            .eq('rodeo_id', req.params.id)
    ]);

    // Un registro histórico (solo Casos por WhatsApp) NO es la evaluación del rodeo: se expone aparte para que el dato siga consultable.
    const evaluacionHistorica = evaluacion && evaluacion.es_historica_importacion === true
        ? { id: evaluacion.id, casos_whatsapp: evaluacion.casos_whatsapp } : null;
    const evaluacionReal = evaluacionHistorica ? null : evaluacion;

    res.json({
        ...rodeo, asignaciones: asignaciones || [], evaluacion: evaluacionReal || null, evaluacion_historica: evaluacionHistorica,
        datos_monitor: datosMonitor || null, notas_secundarias: notasSecundarias || null,
        situaciones_control_gestion_count: situacionesCG || 0
    });
});

// PUT /api/admin/rodeos/:id/datos-monitor — upsert datos del monitor por rodeo_id
// Accesible para Administrador pleno y Monitor
router.put('/:id/datos-monitor', async (req, res) => {
    const rolEval = req.usuario.rol_evaluacion || null;
    const esMonitor = rolEval === 'monitor';
    const esAdminPleno = !rolEval;

    if (!esMonitor && !esAdminPleno) {
        return res.status(403).json({ error: 'Solo el Monitor o Administrador pueden guardar datos del monitor' });
    }

    // Uno o más desempates (30+5, 23-2, 22+5+3) — mismo criterio que la
    // Importación de Control de Gestión (migración 101).
    const REGEX_PUNTAJE = /^\d+(\s*[+-]\s*\d+)*$/;
    const validarPuntaje = (v) => v === null || v === undefined || v === '' || REGEX_PUNTAJE.test(String(v).trim());
    const normalizarPuntaje = (v) => {
        if (v === null || v === undefined || v === '') return null;
        const s = String(v).trim();
        return s === '' ? null : s.replace(/\s*([+-])\s*/g, '$1');
    };

    const { puntaje_oficial_1er, puntaje_oficial_2do, puntaje_oficial_3er, comentario_monitor } = req.body;

    const camposInvalidos = [
        ['1er lugar', puntaje_oficial_1er],
        ['2do lugar', puntaje_oficial_2do],
        ['3er lugar', puntaje_oficial_3er]
    ].filter(([, v]) => !validarPuntaje(v)).map(([label]) => label);

    if (camposInvalidos.length > 0) {
        return res.status(400).json({
            error: `El puntaje debe ser un número entero o un puntaje de desempate con formato 30+5, 23-2 o 22+5+3 (campos inválidos: ${camposInvalidos.join(', ')})`
        });
    }

    const payload = {
        rodeo_id:            req.params.id,
        puntaje_oficial_1er: normalizarPuntaje(puntaje_oficial_1er),
        puntaje_oficial_2do: normalizarPuntaje(puntaje_oficial_2do),
        puntaje_oficial_3er: normalizarPuntaje(puntaje_oficial_3er),
        comentario_monitor:  comentario_monitor || null,
        updated_at:          new Date().toISOString()
    };

    const { data, error } = await supabase
        .from('datos_monitor_rodeo')
        .upsert(payload, { onConflict: 'rodeo_id' })
        .select()
        .single();

    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
});

// GET /api/admin/rodeos/:id/notas-secundarias
router.get('/:id/notas-secundarias', soloNoAnalista, soloNoComisionTecnica, async (req, res) => {
    const { data, error } = await supabase
        .from('rodeo_notas_secundarias')
        .select('nota_comision, nota_delegado, actualizado_por, actualizado_en')
        .eq('rodeo_id', req.params.id)
        .maybeSingle();

    if (error) return res.status(500).json({ error: error.message });
    res.json(data || null);
});

// PUT /api/admin/rodeos/:id/notas-secundarias
// Accesible para Admin pleno, Monitor y Director (Jefe Deportivo).
//
// Comisión de Asociación (079): ya NO hace un upsert directo — delega en
// actualizar_notas_secundarias_con_auditoria, que actualiza Comisión y
// Delegado de forma INDEPENDIENTE (nunca uno limpia al otro), exige
// confirmación explícita para sobrescribir una Nota Comisión protegida
// (histórica/completa/corregida — ver estado_nota_comision) y rechaza si el
// rodeo tiene una revisión administrativa pendiente (debe resolverse primero
// por POST /:id/resolver-revision-comision). p_actualizar_* se infiere de
// qué claves manda el body — el formulario actual de admin/rodeos.html sigue
// enviando ambas cada vez (compatible, sin cambios de contrato).
router.put('/:id/notas-secundarias', async (req, res) => {
    const rolEval    = req.usuario.rol_evaluacion || null;
    const esAdminPleno = !rolEval;
    const esMonitor    = rolEval === 'monitor';
    const esDirector   = rolEval === 'director';

    if (!esAdminPleno && !esMonitor && !esDirector) {
        return res.status(403).json({ error: 'Solo Admin, Monitor o Jefe Deportivo pueden guardar notas secundarias' });
    }
    // Hallazgo 7 (Comisión de Asociación, 079): sobrescribir una Nota
    // Comisión PROTEGIDA (histórica/completa/corregida) es exclusivo de
    // administrador pleno — Monitor y Director nunca pueden confirmarlo,
    // aunque sí pueden seguir editando notas NO protegidas como siempre.
    if (req.body.confirma_sobrescritura_historica && !esAdminPleno) {
        return res.status(403).json({ error: 'Solo el administrador pleno puede sobrescribir una Nota Comisión protegida.' });
    }

    const toNota = (v) => {
        if (v === null || v === '' || v === undefined) return null;
        const n = parseFloat(v);
        if (isNaN(n)) return null;
        if (n < 1.0 || n > 7.0) throw new Error(`Nota fuera de rango (1.0–7.0): ${n}`);
        return Math.round(n * 10) / 10;
    };

    let nota_comision, nota_delegado;
    try {
        nota_comision = toNota(req.body.nota_comision);
        nota_delegado = toNota(req.body.nota_delegado);
    } catch (err) {
        return res.status(400).json({ error: err.message });
    }

    // Corrección (reportada en producción): el formulario de admin/rodeos.html
    // SIEMPRE envía ambas claves nota_comision/nota_delegado en el body (aunque
    // una esté vacía) — usar hasOwnProperty acá las trataba como "editada" sin
    // importar su valor, así que guardar SOLO la Nota Delegado marcaba también
    // la Nota Comisión como 'corregida_admin' con valor NULL (nunca hubo
    // intención real de tocarla). La intención real se refleja en si el valor
    // YA PARSEADO es un número real, no en si la clave existe en el body.
    const actualizarComision = nota_comision !== null;
    const actualizarDelegado = nota_delegado !== null;
    const confirmaSobrescritura = !!req.body.confirma_sobrescritura_historica;
    const motivoReal = (req.body.motivo || '').toString().trim();

    // Hallazgo 7: al sobrescribir una Nota Comisión protegida, el motivo
    // debe ser un texto REAL ingresado por el administrador — nunca el
    // texto genérico que se usa para una edición normal/no protegida (ese
    // genérico siempre sería no-vacío y burlaría la exigencia de la RPC).
    if (confirmaSobrescritura && !motivoReal) {
        return res.status(400).json({ error: 'El motivo es obligatorio para sobrescribir una Nota Comisión protegida.' });
    }

    // Protección de Nota Delegado (088, ajuste final) — REGLA PRINCIPAL: el
    // administrador SIEMPRE puede modificarla; el comentario solo se exige
    // ante un CAMBIO EFECTIVO (valor numérico distinto del ya guardado).
    // Esta ruta NO puede decidir eso sin leer el valor actual de la base —
    // decidirlo acá igual (comparando contra lo que el cliente dice que
    // "había antes") permitiría que una solicitud directa fabricara una
    // corrección ficticia con un "antes" falso. Por eso la única autoridad
    // es la RPC (candado FOR UPDATE sobre el valor real): se le envía el
    // comentario tal como vino (o null) y es ella quien exige
    // COMENTARIO_DELEGADO_OBLIGATORIO únicamente si detecta un cambio real.
    const comentarioDelegadoReal = (req.body.comentario_delegado || '').toString().trim();

    const { data, error } = await supabase.rpc('actualizar_notas_secundarias_con_auditoria', {
        p_rodeo_id: req.params.id,
        p_actualizar_comision: actualizarComision,
        p_nota_comision: nota_comision,
        p_actualizar_delegado: actualizarDelegado,
        p_nota_delegado: nota_delegado,
        p_confirma_sobrescritura_historica: confirmaSobrescritura,
        p_motivo: motivoReal || `Notas secundarias rodeo ${req.params.id}: comisión=${nota_comision}, delegado=${nota_delegado}`,
        p_administrador_id: req.usuario.id,
        p_comentario_delegado: actualizarDelegado ? comentarioDelegadoReal : null
    });

    if (error) {
        if (error.message?.includes('RODEO_NO_ENCONTRADO')) return res.status(404).json({ error: 'Rodeo no encontrado.' });
        if (error.message?.includes('REQUIERE_RESOLUCION_ADMINISTRATIVA_PRIMERO')) {
            return res.status(409).json({
                error: 'Este rodeo tiene una revisión administrativa pendiente (cambio de nómina después de publicada la Nota Comisión). Resuélvala primero.',
                code: 'REQUIERE_RESOLUCION_ADMINISTRATIVA_PRIMERO'
            });
        }
        if (error.message?.includes('MOTIVO_OBLIGATORIO')) {
            return res.status(400).json({ error: 'El motivo es obligatorio para sobrescribir una Nota Comisión protegida.' });
        }
        if (error.message?.includes('COMENTARIO_DELEGADO_OBLIGATORIO')) {
            return res.status(400).json({ error: 'El comentario es obligatorio para registrar o modificar la Nota Delegado.' });
        }
        if (error.message?.includes('NOTA_DELEGADO_FUERA_DE_RANGO')) {
            return res.status(400).json({ error: 'La Nota Delegado debe estar entre 1.0 y 7.0.' });
        }
        if (error.message?.includes('NOTA_FUERA_DE_RANGO')) {
            return res.status(400).json({ error: 'La Nota Comisión debe estar entre 1.0 y 7.0.' });
        }
        if (error.message?.includes('NOTA_COMISION_PROTEGIDA_REQUIERE_CONFIRMACION')) {
            return res.status(409).json({
                error: 'Esta Nota Comisión está protegida (histórica, completa o ya corregida). Confirme explícitamente para sobrescribirla.',
                code: 'NOTA_COMISION_PROTEGIDA_REQUIERE_CONFIRMACION'
            });
        }
        return res.status(500).json({ error: error.message });
    }

    res.json(data);
});

// POST /api/admin/rodeos
router.post('/', soloNoMonitor, async (req, res) => {
    const { club, asociacion, fecha, tipo_rodeo_id, categoria_rodeo_id, observacion, comuna_id, temporada_id, confirmar_fuera_rango } = req.body;

    if (!club || !asociacion || !fecha || !tipo_rodeo_id) {
        return res.status(400).json({ error: 'club, asociacion, fecha y tipo_rodeo_id son requeridos' });
    }

    if (temporada_id && !esAdminPleno(req)) {
        return res.status(403).json({ error: 'Solo un administrador pleno puede asignar temporada' });
    }

    let temporadaResuelta = null;
    if (temporada_id) {
        const { data: temp } = await supabase.from('temporadas').select('id, nombre, fecha_inicio, fecha_fin').eq('id', temporada_id).single();
        if (!temp) return res.status(400).json({ error: 'Temporada no encontrada' });
        temporadaResuelta = temp;
        const evalu = evaluarAsignacionIndividual(fecha, temporadaResuelta, !!confirmar_fuera_rango);
        if (!evalu.permitido) return res.status(409).json({ error: evalu.mensaje, fueraDeRango: true, temporada: temporadaResuelta });
    }

    const { data: tipo } = await supabase
        .from('tipos_rodeo')
        .select('id, nombre, duracion_dias')
        .eq('id', tipo_rodeo_id)
        .eq('activo', true)
        .single();

    if (!tipo) return res.status(400).json({ error: 'Tipo de rodeo no encontrado o inactivo' });

    // Snapshot del nombre de categoría
    let categoria_rodeo_nombre = null;
    if (categoria_rodeo_id) {
        const { data: cat } = await supabase.from('categorias_rodeo').select('nombre').eq('id', categoria_rodeo_id).single();
        if (cat) categoria_rodeo_nombre = cat.nombre;
    }

    const { data, error } = await supabase
        .from('rodeos')
        .insert({
            club: club.trim(),
            asociacion: asociacion.trim(),
            fecha,
            tipo_rodeo_id,
            tipo_rodeo_nombre: tipo.nombre,
            duracion_dias: tipo.duracion_dias,
            categoria_rodeo_id: categoria_rodeo_id || null,
            categoria_rodeo_nombre,
            comuna_id: comuna_id || null,
            temporada_id: temporada_id || null,
            observacion,
            origen: 'manual',
            created_by: req.usuario.id
        })
        .select()
        .single();

    if (error) return res.status(500).json({ error: error.message });

    await auditoria.registrar({
        tabla: 'rodeos',
        registro_id: data.id,
        accion: 'crear',
        datos_nuevos: { club, asociacion, fecha, tipo_rodeo_nombre: tipo.nombre, temporada_id: temporada_id || null },
        actor_id: req.usuario.id,
        actor_tipo: 'administrador',
        descripcion: `Rodeo creado: ${club} - ${tipo.nombre} - ${fecha}`,
        ip_address: req.ip
    });

    res.status(201).json(data);
});

// PATCH /api/admin/rodeos/:id
router.patch('/:id', soloNoAnalista, soloNoComisionTecnica, async (req, res) => {
    const { club, asociacion, fecha, tipo_rodeo_id, categoria_rodeo_id, observacion, estado, comuna_id, temporada_id, confirmar_fuera_rango } = req.body;

    if (temporada_id !== undefined && !esAdminPleno(req)) {
        return res.status(403).json({ error: 'Solo un administrador pleno puede asignar temporada' });
    }

    const { data: anterior } = await supabase
        .from('rodeos')
        .select('*')
        .eq('id', req.params.id)
        .single();

    if (!anterior) return res.status(404).json({ error: 'Rodeo no encontrado' });

    // Validar fecha vs. rango de la temporada ANTES de tocar nada — nunca se
    // modifica rodeo.fecha por esto, solo se advierte/bloquea la asignación.
    let temporadaResuelta = null;
    if (temporada_id) {
        const { data: temp } = await supabase.from('temporadas').select('id, nombre, fecha_inicio, fecha_fin').eq('id', temporada_id).single();
        if (!temp) return res.status(400).json({ error: 'Temporada no encontrada' });
        temporadaResuelta = temp;
        const fechaEfectiva = fecha || anterior.fecha;
        const evalu = evaluarAsignacionIndividual(fechaEfectiva, temporadaResuelta, !!confirmar_fuera_rango);
        if (!evalu.permitido) {
            return res.status(409).json({ error: evalu.mensaje, fueraDeRango: true, temporada: temporadaResuelta });
        }
    }

    const cambios = { updated_at: new Date().toISOString() };
    if (club) cambios.club = club.trim();
    if (asociacion) cambios.asociacion = asociacion.trim();
    if (fecha) cambios.fecha = fecha;
    if (observacion !== undefined) cambios.observacion = observacion;
    if (estado) cambios.estado = estado;
    if (comuna_id !== undefined) cambios.comuna_id = comuna_id || null;
    if (temporada_id !== undefined) cambios.temporada_id = temporada_id || null;

    // Corrección transaccional (bug ANCUD/CHILOÉ, revisión correctiva): el
    // cambio de tipo_rodeo_id (y por lo tanto de duracion_dias) NUNCA se
    // mete en `cambios` — se aplica vía la RPC
    // actualizar_tipo_rodeo_y_sincronizar_asignaciones (migración 091), que
    // actualiza `rodeos` Y sincroniza sus asignaciones activas en UNA sola
    // transacción de Postgres. La primera versión de esta corrección hacía
    // esto en dos pasos por REST (update de rodeos + sincronización en JS);
    // si el segundo paso fallaba, el rodeo quedaba editado con las
    // asignaciones a medio sincronizar — exactamente lo que esta RPC evita.
    let nuevoTipo = null;
    if (tipo_rodeo_id && tipo_rodeo_id !== anterior.tipo_rodeo_id) {
        const { data: tipo } = await supabase
            .from('tipos_rodeo')
            .select('nombre, duracion_dias')
            .eq('id', tipo_rodeo_id)
            .single();

        if (!tipo) return res.status(400).json({ error: 'Tipo de rodeo no encontrado' });
        nuevoTipo = { id: tipo_rodeo_id, nombre: tipo.nombre, duracion_dias: tipo.duracion_dias };
    }

    if (categoria_rodeo_id !== undefined) {
        if (categoria_rodeo_id) {
            const { data: cat } = await supabase.from('categorias_rodeo').select('nombre').eq('id', categoria_rodeo_id).single();
            cambios.categoria_rodeo_id = categoria_rodeo_id;
            cambios.categoria_rodeo_nombre = cat?.nombre || null;
        } else {
            cambios.categoria_rodeo_id = null;
            cambios.categoria_rodeo_nombre = null;
        }
    }

    let data = null;

    // Paso 1 (si cambió el tipo): RPC atómica — actualiza rodeos.tipo_rodeo_id/
    // nombre/duracion_dias Y sincroniza las asignaciones activas no históricas
    // de este rodeo, ambas escrituras en UNA sola transacción. Si falla
    // cualquiera de las dos, Postgres revierte ambas — nunca queda el rodeo
    // editado con asignaciones a medio sincronizar.
    if (nuevoTipo) {
        const { data: rpcData, error: rpcError } = await supabase.rpc('actualizar_tipo_rodeo_y_sincronizar_asignaciones', {
            p_rodeo_id: req.params.id,
            p_tipo_rodeo_id: nuevoTipo.id,
            p_tipo_rodeo_nombre: nuevoTipo.nombre,
            p_nueva_duracion_dias: nuevoTipo.duracion_dias,
            p_actor_id: req.usuario.id,
            p_actor_tipo: 'administrador',
            p_ip_address: req.ip
        });

        if (rpcError) {
            const msg = rpcError.message || '';
            if (msg.includes('RODEO_NO_ENCONTRADO')) return res.status(404).json({ error: 'Rodeo no encontrado' });
            return res.status(500).json({ error: 'No se pudo actualizar el tipo de rodeo: ' + msg });
        }
        data = rpcData.rodeo;
    }

    // Paso 2: el resto de los campos (club, fecha, observación, estado,
    // comuna, temporada, categoría de rodeo) sigue exactamente igual que
    // antes — un único UPDATE plano, con su propia auditoría. Se omite por
    // completo cuando el único cambio de esta edición fue el tipo de rodeo
    // (ya aplicado y auditado por la RPC del paso 1), para no generar una
    // segunda escritura/auditoría vacía sobre `rodeos`.
    const hayOtrosCambios = Object.keys(cambios).length > 1; // más que solo updated_at
    if (!nuevoTipo || hayOtrosCambios) {
        const { data: dataUpdate, error } = await supabase
            .from('rodeos')
            .update(cambios)
            .eq('id', req.params.id)
            .select()
            .single();

        if (error) return res.status(500).json({ error: error.message });
        data = dataUpdate;

        await auditoria.registrar({
            tabla: 'rodeos',
            registro_id: req.params.id,
            accion: 'editar',
            datos_anteriores: anterior,
            datos_nuevos: cambios,
            actor_id: req.usuario.id,
            actor_tipo: 'administrador',
            descripcion: `Rodeo editado: ${anterior.club}`,
            ip_address: req.ip
        });

        // Auditoría dedicada de temporada — además de la genérica de arriba, para
        // poder filtrar/reportar cambios de temporada por separado (sección 13).
        if (temporada_id !== undefined && anterior.temporada_id !== cambios.temporada_id) {
            await auditoria.registrar({
                ...construirAuditoriaAsignacionTemporada(anterior, anterior.temporada_id, cambios.temporada_id, req.usuario.id),
                ip_address: req.ip
            });
        }
    }

    res.json(data);
});

// POST /api/admin/rodeos/:id/reparar-sincronizacion-asignaciones
// Herramienta de reparación (bug ANCUD/CHILOÉ, revisión correctiva): para
// rodeos que YA quedaron desincronizados antes de esta corrección — sin
// necesidad de cambiar artificialmente su tipo. Relee la duración VIGENTE
// del rodeo (no la modifica) y sincroniza sus asignaciones activas no
// históricas contra ese valor, de forma transaccional, segura e idempotente
// (ver reparar_sincronizacion_asignaciones_rodeo, migración 091). Útil junto
// con el diagnóstico de solo lectura database/maintenance/014_diagnostico_
// duracion_desincronizada.js para corregir los casos que ese script detecte.
router.post('/:id/reparar-sincronizacion-asignaciones', soloNoAnalista, soloNoComisionTecnica, async (req, res) => {
    const { data, error } = await supabase.rpc('reparar_sincronizacion_asignaciones_rodeo', {
        p_rodeo_id: req.params.id,
        p_actor_id: req.usuario.id,
        p_actor_tipo: 'administrador',
        p_ip_address: req.ip
    });

    if (error) {
        const msg = error.message || '';
        if (msg.includes('RODEO_NO_ENCONTRADO')) return res.status(404).json({ error: 'Rodeo no encontrado' });
        return res.status(500).json({ error: 'No se pudo sincronizar: ' + msg });
    }

    res.json(data);
});

// POST /api/admin/rodeos/asignar-temporada-lote
// Asignación manual por lote — nunca automática, nunca cambia rodeo.fecha.
// Solo administrador pleno. 4 queries fijas sin importar el tamaño del lote
// (temporada, rodeos, update, auditoría) — nunca una consulta por rodeo.
router.post('/asignar-temporada-lote', soloRolEvaluacion(), async (req, res) => {
    const { rodeo_ids, temporada_id, confirmar_fuera_rango } = req.body;

    if (!Array.isArray(rodeo_ids) || rodeo_ids.length === 0) {
        return res.status(400).json({ error: 'rodeo_ids debe ser un arreglo no vacío' });
    }
    if (!temporada_id) return res.status(400).json({ error: 'temporada_id es requerido' });

    const { data: temporada, error: errT } = await supabase
        .from('temporadas').select('id, nombre, fecha_inicio, fecha_fin').eq('id', temporada_id).single();
    if (errT || !temporada) return res.status(400).json({ error: 'Temporada no encontrada' });

    const { data: rodeos, error: errR } = await supabase
        .from('rodeos')
        .select('id, club, asociacion, fecha, temporada_id')
        .in('id', rodeo_ids)
        .eq('estado', 'activo');
    if (errR) return res.status(500).json({ error: errR.message });

    const evalu = evaluarAsignacionLote(rodeos || [], temporada, !!confirmar_fuera_rango);
    if (evalu.requiereConfirmacion) {
        return res.status(409).json({
            requiereConfirmacion: true,
            mensaje: '⚠ Algunos rodeos seleccionados quedan fuera del rango de la temporada elegida.',
            resumen: evalu.resumen,
            fuera_de_rango: evalu.fuera.map(r => ({ id: r.id, club: r.club, fecha: r.fecha }))
        });
    }

    const idsAAplicar = (rodeos || []).map(r => r.id);
    if (idsAAplicar.length === 0) return res.json({ actualizados: 0, resumen: evalu.resumen });

    const { error: errU } = await supabase
        .from('rodeos')
        .update({ temporada_id, updated_at: new Date().toISOString() })
        .in('id', idsAAplicar);
    if (errU) return res.status(500).json({ error: errU.message });

    // Auditoría: un registro por rodeo (trazabilidad individual, sección 20)
    // + un resumen de la acción de lote — un único INSERT batch, no N+1.
    const registrosPorRodeo = rodeos.map(r => ({
        ...construirAuditoriaAsignacionTemporada(r, r.temporada_id, temporada_id, req.usuario.id),
        ip_address: req.ip
    }));
    const registroLote = {
        tabla: 'rodeos',
        registro_id: null,
        accion: 'asignar_temporada_lote',
        datos_anteriores: null,
        datos_nuevos: { temporada_id, temporada_nombre: temporada.nombre, rodeo_ids: idsAAplicar },
        actor_id: String(req.usuario.id),
        actor_tipo: 'administrador',
        descripcion: `Asignación en lote de temporada "${temporada.nombre}" a ${idsAAplicar.length} rodeo(s)`,
        ip_address: req.ip
    };
    await supabase.from('auditoria').insert([...registrosPorRodeo, registroLote]);

    res.json({ actualizados: idsAAplicar.length, resumen: evalu.resumen });
});

// DELETE /api/admin/rodeos/:id (eliminar — soft delete en cascada)
router.delete('/:id', soloNoMonitor, soloNoAnalista, soloNoComisionTecnica, async (req, res) => {
    const { data: r } = await supabase
        .from('rodeos')
        .select('club, fecha')
        .eq('id', req.params.id)
        .single();

    if (!r) return res.status(404).json({ error: 'Rodeo no encontrado' });

    const ahora = new Date().toISOString();

    // 1. Obtener asignaciones del rodeo para luego rechazar sus bonos
    const { data: asigs } = await supabase
        .from('asignaciones')
        .select('id')
        .eq('rodeo_id', req.params.id);

    // 2. Rechazar bonos pendientes de esas asignaciones
    if (asigs && asigs.length > 0) {
        const asigIds = asigs.map(a => a.id);
        await supabase
            .from('bonos_solicitados')
            .update({ estado: 'rechazado', updated_at: ahora })
            .in('asignacion_id', asigIds)
            .eq('estado', 'pendiente');
    }

    // 3. Anular asignaciones
    await supabase
        .from('asignaciones')
        .update({ estado: 'anulado', updated_at: ahora })
        .eq('rodeo_id', req.params.id);

    // 4. Anular rodeo
    await supabase
        .from('rodeos')
        .update({ estado: 'anulado', updated_at: ahora })
        .eq('id', req.params.id);

    await auditoria.registrar({
        tabla: 'rodeos',
        registro_id: req.params.id,
        accion: 'eliminar',
        actor_id: req.usuario.id,
        actor_tipo: 'administrador',
        descripcion: `Rodeo eliminado: ${r.club} - ${r.fecha} (${asigs?.length || 0} asignaciones anuladas)`,
        ip_address: req.ip
    });

    res.json({ mensaje: 'Rodeo eliminado correctamente junto con sus asignaciones y bonos pendientes' });
});

// POST /api/admin/rodeos/:id/publicar-designaciones
// Publica (hace visibles al jurado/delegado) todas las designaciones activas
// y aún no publicadas de este rodeo. NO crea ni duplica asignaciones, NO
// recalcula pagos, NO toca ninguna otra validación existente — solamente
// cambia publicado: false → true. Es un único UPDATE (atómico por definición
// en Postgres: o se aplica a todas las filas que matchean, o a ninguna).
router.post('/:id/publicar-designaciones', soloNoMonitor, soloNoAnalista, soloNoComisionTecnica, async (req, res) => {
    const { data: rodeo } = await supabase
        .from('rodeos')
        .select('id, club, asociacion, fecha')
        .eq('id', req.params.id)
        .single();

    if (!rodeo) return res.status(404).json({ error: 'Rodeo no encontrado' });

    const ahora = new Date().toISOString();

    const { data: publicadas, error } = await supabase
        .from('asignaciones')
        .update({ publicado: true, publicado_en: ahora, publicado_por: req.usuario.id })
        .eq('rodeo_id', req.params.id)
        .eq('estado', 'activo')
        .eq('publicado', false)
        .select('id, tipo_persona, nombre_importado, usuarios_pagados(nombre_completo)');

    if (error) {
        // Fase 3.1 (cierre): si ESTA publicación incluye la designación de un
        // Delegado Rentado para un rodeo que ya tiene cartilla institucional,
        // el trigger de 067 aborta el UPDATE completo (ninguna fila de este
        // rodeo queda publicada, ni siquiera las de jurados) — es una
        // decisión consciente: fuerza a resolver el conflicto antes de
        // publicar cualquier cosa para ese rodeo, en vez de publicar parcial.
        if (responderSiConflictoDesignacionRentado(error, res,
            'No se publicó ninguna designación de este rodeo: incluye un Delegado Rentado que ya tiene una cartilla institucional en curso. Esto también dejó sin publicar las designaciones de jurados de este mismo rodeo — resuelva el conflicto del Rentado y vuelva a publicar.'
        )) return;
        return res.status(500).json({ error: error.message });
    }

    if (!publicadas || publicadas.length === 0) {
        return res.json({ mensaje: 'No había designaciones pendientes de publicación en este rodeo.', publicadas: [] });
    }

    const nombres = publicadas.map(a => a.usuarios_pagados?.nombre_completo || a.nombre_importado || 'Sin nombre');

    await auditoria.registrar({
        tabla: 'asignaciones',
        registro_id: req.params.id,
        accion: 'publicar_designaciones',
        // Trazabilidad: qué asignaciones exactas se publicaron (registro_id
        // es el rodeo). Aditivo, no cambia el comportamiento.
        datos_nuevos: { rodeo_id: req.params.id, asignacion_ids: publicadas.map(a => a.id) },
        actor_id: req.usuario.id,
        actor_tipo: 'administrador',
        descripcion: `Designaciones publicadas para ${rodeo.club} - ${rodeo.fecha} (${publicadas.length}): ${nombres.join(', ')}`,
        ip_address: req.ip
    });

    res.json({
        mensaje: `${publicadas.length} designación(es) publicada(s) correctamente.`,
        publicadas: publicadas.map(a => ({ id: a.id, nombre: a.usuarios_pagados?.nombre_completo || a.nombre_importado || null, tipo_persona: a.tipo_persona }))
    });
});

// ─── Cambio de Delegado de Asociación (corrección de designación) ─────────
// Helpers compartidos por GET /:id/delegado-institucional/opciones y POST
// /:id/reemplazar-delegado-institucional — una sola lectura del contexto
// (rodeo, asociación REAL vía catálogo+alias, designación confirmada y
// cartilla institucional), nunca dos lógicas paralelas.
async function cargarContextoCambioDelegado(rodeoId) {
    const { data: rodeo } = await supabase
        .from('rodeos')
        .select('id, club, asociacion, fecha')
        .eq('id', rodeoId)
        .maybeSingle();
    if (!rodeo) return { error: { status: 404, body: { error: 'Rodeo no encontrado.' } } };

    // Resolver la asociación REAL del rodeo (mismo catálogo+alias que el
    // resto del sistema, nunca ILIKE) — el admin no está acotado a una sola
    // asociación como la cuenta institucional, así que nunca se confía en
    // que el frontend ya filtró correctamente al nuevo delegado.
    const [{ data: catalogo }, { data: alias }] = await Promise.all([
        supabase.from('asociaciones').select('id, nombre, nombre_normalizado, activa'),
        supabase.from('asociacion_alias').select('asociacion_id, alias, alias_normalizado')
    ]);
    const indice = construirIndiceCatalogo(catalogo || [], alias || []);
    const asoc = resolverAsociacion(rodeo.asociacion, indice);
    if (!asoc) return { error: { status: 409, body: { error: 'No fue posible resolver la asociación real de este rodeo en el catálogo.', code: 'ASOCIACION_NO_RESUELTA' } } };

    const { data: designacion } = await supabase
        .from('rodeos_delegado_institucional')
        .select('id, rodeo_id, delegado_asociacion_id')
        .eq('rodeo_id', rodeo.id)
        .maybeSingle();

    // Misma cartilla que bloquea la RPC (069): la de origen institucional
    // del rodeo (delegado_asociacion_id IS NOT NULL). Las de Delegado
    // Rentado nunca entran en este flujo.
    const { data: cartilla } = await supabase
        .from('cartillas_delegado')
        .select('id, estado, version, delegado_asociacion_id, delegado_nombre')
        .eq('rodeo_id', rodeo.id)
        .not('delegado_asociacion_id', 'is', null)
        .maybeSingle();

    return { rodeo, asoc, designacion: designacion || null, cartilla: cartilla || null };
}

// Este flujo SOLO corrige borradores: cualquier estado con versión oficial
// (enviada/reenviada/aprobada/cerrada) o en revisión (observada/reabierta)
// requiere otro procedimiento. La RPC 069 bloquea por sí misma los
// terminales; observada/reabierta se bloquean aquí.
const ETIQUETA_ESTADO_CARTILLA = {
    enviada: 'enviada', reenviada: 'reenviada', observada: 'observada', reabierta: 'reabierta',
    aprobada: 'aprobada', cerrada: 'cerrada'
};
function bloqueoPorEstadoCartilla(cartilla) {
    if (!cartilla || cartilla.estado === 'borrador') return null;
    const etiqueta = ETIQUETA_ESTADO_CARTILLA[cartilla.estado] || cartilla.estado;
    return {
        error: `La cartilla de este rodeo está ${etiqueta}. El cambio de Delegado de Asociación solo está habilitado para cartillas en Borrador; no se realizó ningún cambio.`,
        code: 'CARTILLA_NO_BORRADOR',
        estado: cartilla.estado
    };
}

// GET /api/admin/rodeos/:id/delegado-institucional/opciones
// Datos para el modal "Cambiar delegado de asociación": responsable vigente,
// estado/versión de la cartilla y la nómina ELEGIBLE (misma asociación real,
// activo, certificado, distinto del vigente). Reutiliza la tabla
// delegados_asociacion del catálogo administrativo (misma fuente que GET
// /admin/delegados-asociacion/:asociacionId) pero resolviendo la asociación
// desde el rodeo en el backend — el frontend solo conoce su nombre visible.
router.get('/:id/delegado-institucional/opciones', soloRolEvaluacion(), async (req, res) => {
    try {
        const ctx = await cargarContextoCambioDelegado(req.params.id);
        if (ctx.error) return res.status(ctx.error.status).json(ctx.error.body);
        const { rodeo, asoc, designacion, cartilla } = ctx;

        const { data: delegados, error } = await supabase
            .from('delegados_asociacion')
            .select('id, nombre, activo, certificado')
            .eq('asociacion_id', asoc.id)
            .order('nombre');
        if (error) return res.status(500).json({ error: error.message });

        const actualId = designacion?.delegado_asociacion_id || null;
        const actual = (delegados || []).find(d => d.id === actualId);
        const bloqueo = !designacion
            ? { error: 'Este rodeo todavía no tiene un Delegado de Asociación confirmado.', code: 'SIN_DESIGNACION_PREVIA' }
            : bloqueoPorEstadoCartilla(cartilla);

        res.json({
            rodeo,
            asociacion: { id: asoc.id, nombre: asoc.nombre },
            designacion: designacion ? {
                id: designacion.id,
                delegado_asociacion_id: actualId,
                delegado_nombre: cartilla?.delegado_nombre || actual?.nombre || null
            } : null,
            cartilla: cartilla ? { id: cartilla.id, estado: cartilla.estado, version: cartilla.version, delegado_nombre: cartilla.delegado_nombre } : null,
            puede_cambiar: !bloqueo,
            bloqueo,
            delegados: (delegados || [])
                .filter(d => d.activo && d.certificado && d.id !== actualId)
                .map(d => ({ id: d.id, nombre: d.nombre }))
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// POST /api/admin/rodeos/:id/reemplazar-delegado-institucional
// Fase 3.5 — único camino autorizado para reemplazar al Delegado de
// Asociación responsable YA CONFIRMADO de un rodeo (institucional/rodeos.js
// POST /:rodeo_id/seleccionar-delegado bloquea cualquier cambio directo
// desde el portal). Requiere motivo explícito; la designación anterior
// nunca se borra ni se duplica, solo queda superada — el historial real
// (nunca fabricado) se construye después, a partir de auditoria, vía
// services/historialResponsableInstitucional.js. Antes usaba la RPC 069
// (reemplazar_delegado_institucional_rodeo, que sigue existiendo sin
// cambios); ahora usa la 102, más estricta (ver abajo).
//
// Corrección de designación desde "Informe del Delegado Oficial del Rodeo"
// (migración 102 — cambiar_delegado_asociacion_borrador):
//   - Solo Administrador pleno (rol_evaluacion NULL): antes bastaba con no
//     ser Monitor/Analista/Comisión Técnica, lo que dejaba pasar a Director
//     (solo lectura), Jefe de Área y Capacitador.
//   - TODA la integridad se valida DENTRO de la transacción de la RPC 102,
//     con bloqueos de fila (nunca solo aquí, para no dejar ventana de
//     carrera): cartilla en 'borrador' (cualquier otro estado se rechaza),
//     versión de la cartilla = cartilla_version vista, responsable vigente =
//     delegado_actual_id visto (dos administradores con información
//     desactualizada nunca se pisan), nuevo ≠ vigente, nuevo activo/
//     certificado/de la asociación real del rodeo.
//   - La asociación real se resuelve aquí (catálogo + alias, nunca ILIKE) y
//     se pasa a la RPC, que la compara contra el delegado bloqueado.
//   - Un único evento de auditoría con nombres anterior y nuevo, escrito por
//     la RPC en la misma transacción que el cambio (nunca una auditoría
//     aparte que pudiera quedar contradictoria o faltar).
// La RPC escribe exactamente lo mismo que la 069 (designación +
// delegado_asociacion_id/delegado_nombre/version/updated_at de la cartilla)
// — el resto del borrador no se toca. La 069 queda sin cambios.
const ERRORES_RPC_CAMBIO_DELEGADO = [
    ['MOTIVO_REQUERIDO', 422, 'El motivo del cambio es obligatorio.'],
    ['MOTIVO_DEMASIADO_LARGO', 422, 'El motivo no puede superar los 1000 caracteres.'],
    ['SIN_DESIGNACION_PREVIA', 409, 'Este rodeo todavía no tiene un Delegado de Asociación confirmado — no hay nada que reemplazar. Use la confirmación inicial desde el portal institucional.'],
    ['RESPONSABLE_CAMBIO_CONCURRENTE', 409, 'El Delegado Oficial de este rodeo cambió mientras tenía abierta la ventana. Recargue el informe para ver el responsable vigente; no se realizó ningún cambio.'],
    ['MISMO_DELEGADO', 422, 'El nuevo Delegado Oficial debe ser distinto del actual.'],
    ['VERSION_DESACTUALIZADA', 409, 'La cartilla fue modificada mientras tenía abierta la ventana. Recargue el informe y vuelva a intentarlo; no se realizó ningún cambio.'],
    ['DELEGADO_NO_VALIDO', 403, 'El delegado indicado no es válido para la asociación real de este rodeo (debe estar activo y certificado).'],
    ['RODEO_NO_ENCONTRADO', 404, 'Rodeo no encontrado.'],
    ['ASOCIACION_NO_RESUELTA', 409, 'No fue posible resolver en el catálogo la asociación organizadora de este rodeo; no se realizó ningún cambio.'],
    ['ASOCIACION_AMBIGUA', 409, 'La asociación organizadora de este rodeo coincide con más de una asociación del catálogo (nombre y alias); corrija el catálogo antes de cambiar el delegado. No se realizó ningún cambio.'],
    ['ASOCIACION_NO_COINCIDE', 409, 'La asociación organizadora del rodeo cambió o no coincide con la indicada. Recargue el informe; no se realizó ningún cambio.']
];

router.post('/:id/reemplazar-delegado-institucional', soloRolEvaluacion(), async (req, res) => {
    const { nuevo_delegado_asociacion_id, motivo, delegado_actual_id, cartilla_version } = req.body || {};
    if (!nuevo_delegado_asociacion_id) return res.status(400).json({ error: 'nuevo_delegado_asociacion_id es requerido.' });
    if (!motivo || String(motivo).trim() === '') return res.status(422).json({ error: 'El motivo del cambio es obligatorio.', code: 'MOTIVO_REQUERIDO' });
    if (String(motivo).trim().length > 1000) return res.status(422).json({ error: 'El motivo no puede superar los 1000 caracteres.', code: 'MOTIVO_DEMASIADO_LARGO' });
    if (!delegado_actual_id) return res.status(400).json({ error: 'delegado_actual_id es requerido (responsable que se está reemplazando).' });
    if (cartilla_version !== undefined && cartilla_version !== null && !Number.isInteger(Number(cartilla_version))) {
        return res.status(400).json({ error: 'cartilla_version inválida.' });
    }

    const ctx = await cargarContextoCambioDelegado(req.params.id);
    if (ctx.error) return res.status(ctx.error.status).json(ctx.error.body);
    const { rodeo, asoc } = ctx;

    const { data, error } = await supabase.rpc('cambiar_delegado_asociacion_borrador', {
        p_rodeo_id: rodeo.id,
        p_asociacion_id: asoc.id,
        p_delegado_actual_id: delegado_actual_id,
        p_nuevo_delegado_asociacion_id: nuevo_delegado_asociacion_id,
        p_cartilla_version: (cartilla_version === undefined || cartilla_version === null) ? null : Number(cartilla_version),
        p_administrador_id: req.usuario.id,
        p_motivo: String(motivo).trim()
    });

    if (error) {
        const msg = error.message || '';
        // La función no existe todavía (migración 102 sin aplicar): nada se
        // modificó; se informa claramente en vez de un 500 genérico.
        if (error.code === 'PGRST202' || /cambiar_delegado_asociacion_borrador/.test(msg) && /(not find|does not exist|no existe)/i.test(msg)) {
            return res.status(503).json({
                error: 'El cambio de delegado aún no está disponible: falta aplicar la migración 102 en la base de datos. No se realizó ningún cambio.',
                code: 'MIGRACION_102_PENDIENTE'
            });
        }
        const estadoNoBorrador = msg.match(/CARTILLA_NO_BORRADOR:\s*(\w+)/);
        if (estadoNoBorrador || msg.includes('CARTILLA_NO_BORRADOR')) {
            const est = estadoNoBorrador ? estadoNoBorrador[1] : null;
            return res.status(409).json({
                ...bloqueoPorEstadoCartilla({ estado: est || 'desconocido' }),
                estado: est
            });
        }
        const conocido = ERRORES_RPC_CAMBIO_DELEGADO.find(([codigo]) => msg.includes(codigo));
        if (conocido) return res.status(conocido[1]).json({ error: conocido[2], code: conocido[0] });
        return res.status(500).json({ error: msg });
    }

    const resultado = Array.isArray(data) ? data[0] : data;
    res.json({
        mensaje: `Delegado de Asociación reemplazado correctamente para ${rodeo.club} - ${rodeo.fecha}.`,
        designacion: { id: resultado?.designacion_id, rodeo_id: rodeo.id, delegado_asociacion_id: resultado?.delegado_nuevo?.id },
        cartilla: resultado?.cartilla_id ? { id: resultado.cartilla_id, version: resultado.cartilla_version } : null,
        delegado_anterior: resultado?.delegado_anterior || null,
        delegado_nuevo: resultado?.delegado_nuevo || null
    });
});

// ─────────────────────────────────────────────
// TIPOS DE RODEO
// ─────────────────────────────────────────────

// GET /api/admin/rodeos/tipos/lista
router.get('/tipos/lista', async (req, res) => {
    const { activo } = req.query;
    let query = supabase
        .from('tipos_rodeo')
        .select('*')
        .order('nombre', { ascending: true });

    if (activo !== undefined) query = query.eq('activo', activo === 'true');

    const { data, error } = await query;
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
});

// POST /api/admin/rodeos/tipos
router.post('/tipos', async (req, res) => {
    const { nombre, duracion_dias, observacion, categoria_rodeo_id } = req.body;

    if (!nombre || !duracion_dias) {
        return res.status(400).json({ error: 'nombre y duracion_dias son requeridos' });
    }
    if (duracion_dias < 1 || duracion_dias > 5) {
        return res.status(400).json({ error: 'La duración debe ser entre 1 y 5 días' });
    }

    const { data, error } = await supabase
        .from('tipos_rodeo')
        .insert({
            nombre: nombre.trim(),
            duracion_dias: parseInt(duracion_dias),
            observacion,
            categoria_rodeo_id: categoria_rodeo_id || null
        })
        .select()
        .single();

    if (error) return res.status(500).json({ error: error.message });
    res.status(201).json(data);
});

// PATCH /api/admin/rodeos/tipos/:id
router.patch('/tipos/:id', async (req, res) => {
    const { nombre, duracion_dias, observacion, activo, categoria_rodeo_id } = req.body;
    const cambios = { updated_at: new Date().toISOString() };

    if (nombre) cambios.nombre = nombre.trim();
    if (duracion_dias) cambios.duracion_dias = parseInt(duracion_dias);
    if (observacion !== undefined) cambios.observacion = observacion;
    if (activo !== undefined) cambios.activo = !!activo;
    if (categoria_rodeo_id !== undefined) cambios.categoria_rodeo_id = categoria_rodeo_id || null;

    const { data, error } = await supabase
        .from('tipos_rodeo')
        .update(cambios)
        .eq('id', req.params.id)
        .select()
        .single();

    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
});

// DELETE /api/admin/rodeos/tipos/:id
router.delete('/tipos/:id', async (req, res) => {
    const { count } = await supabase
        .from('rodeos')
        .select('id', { count: 'exact', head: true })
        .eq('tipo_rodeo_id', req.params.id);

    if (count > 0) {
        return res.status(400).json({
            error: `No se puede eliminar: hay ${count} rodeo(s) con este tipo. Desactívelo en su lugar.`
        });
    }

    await supabase.from('tipos_rodeo').delete().eq('id', req.params.id);
    res.json({ mensaje: 'Tipo de rodeo eliminado' });
});

// ── Helpers compartidos entre /jurados-disponibles (Designar jurado) y ──────
// /jurados-candidatos-reemplazo (Reemplazar jurado) — extraídos tal cual
// (mismo cálculo, mismas consultas) para que el nuevo buscador de reemplazo
// reutilice exactamente la misma lógica de historial/designaciones sin
// duplicarla, SIN alterar en nada el comportamiento ya aprobado de Designar.
//
// Rango de fechas de un rodeo (YYYY-MM-DD de cada día de su duración) + el
// último día, usado tanto para la disponibilidad declarada como para
// detectar solapamiento con otros rodeos.
function _rangoFechasRodeo(fecha, duracionDias) {
    const duracion    = duracionDias || 1;
    const fechasRodeo = [];
    const baseDate    = new Date(fecha + 'T00:00:00Z');
    for (let i = 0; i < duracion; i++) {
        const d = new Date(baseDate);
        d.setUTCDate(baseDate.getUTCDate() + i);
        fechasRodeo.push(d.toISOString().slice(0, 10));
    }
    return { fechas: fechasRodeo, fin: fechasRodeo[fechasRodeo.length - 1] };
}

// Historial completo (paginado) de asignaciones no anuladas de cada jurado de
// `idsDisp`: conteo histórico de designaciones (rodeos distintos) y hasta 3
// "últimos rodeos" con club/fecha/tipo/asociación/nota. Mismas consultas que
// ya usaba /jurados-disponibles antes de esta extracción.
async function _historialYDesignaciones(idsDisp) {
    const PAGINA_HIST = 900;
    let ultRodeos = [];
    {
        let offset = 0;
        while (true) {
            const { data: pagina, error: errHist } = await supabase
                .from('asignaciones')
                .select('id, usuario_pagado_id, rodeo_id, rodeos!inner(club, fecha, tipo_rodeo_nombre, asociacion)')
                .in('usuario_pagado_id', idsDisp)
                .neq('estado', 'anulado')
                .order('created_at', { ascending: false })
                .range(offset, offset + PAGINA_HIST - 1);
            if (errHist) break;
            const filas = pagina || [];
            ultRodeos = ultRodeos.concat(filas);
            if (filas.length < PAGINA_HIST) break;
            offset += PAGINA_HIST;
        }
    }

    const designacionesMap = {};
    for (const a of ultRodeos) {
        if (!designacionesMap[a.usuario_pagado_id]) designacionesMap[a.usuario_pagado_id] = new Set();
        designacionesMap[a.usuario_pagado_id].add(a.rodeo_id);
    }

    const historialMap = {};
    const asigIdsHistorial = [];
    for (const a of ultRodeos) {
        if (!historialMap[a.usuario_pagado_id]) historialMap[a.usuario_pagado_id] = [];
        if (historialMap[a.usuario_pagado_id].length < 3) {
            historialMap[a.usuario_pagado_id].push({
                _asig_id:  a.id,
                club:       a.rodeos?.club,
                fecha:      a.rodeos?.fecha,
                tipo_rodeo: a.rodeos?.tipo_rodeo_nombre,
                asociacion: a.rodeos?.asociacion || null,
                nota:       null
            });
            asigIdsHistorial.push(a.id);
        }
    }

    if (asigIdsHistorial.length > 0) {
        const { data: notasData } = await supabase
            .from('notas_rodeo')
            .select('asignacion_id, nota')
            .in('asignacion_id', asigIdsHistorial);

        const notasPorAsig = {};
        for (const n of (notasData || [])) {
            notasPorAsig[n.asignacion_id] = n.nota;
        }

        for (const entradas of Object.values(historialMap)) {
            for (const e of entradas) {
                if (e._asig_id in notasPorAsig) {
                    e.nota = notasPorAsig[e._asig_id];
                }
                delete e._asig_id;
            }
        }
    } else {
        for (const entradas of Object.values(historialMap)) {
            for (const e of entradas) { delete e._asig_id; }
        }
    }

    return { designacionesMap, historialMap };
}

// Jurados de `idsDisp` que ya tienen historial (no anulado) en la MISMA
// asociación de `asociacionRodeo` — mismo criterio ya usado por "Designar
// jurado" (advertencia simple de lista; el detalle completo para el diálogo
// de confirmación sigue viniendo de POST /admin/asignaciones/validar-historial,
// sin duplicarlo acá).
async function _repiteAsociacionSet(idsDisp, asociacionRodeo) {
    if (!asociacionRodeo) return new Set();
    const { data } = await supabase
        .from('asignaciones')
        .select('usuario_pagado_id, rodeos!inner(asociacion)')
        .in('usuario_pagado_id', idsDisp)
        .eq('rodeos.asociacion', asociacionRodeo)
        .neq('estado', 'anulado');
    return new Set((data || []).map(a => a.usuario_pagado_id));
}

// GET /api/admin/rodeos/:id/jurados-disponibles?q=&categoria=
// Lista jurados disponibles (con disponibilidad declarada y sin asignaciones cruzadas)
router.get('/:id/jurados-disponibles', soloNoAnalista, soloNoComisionTecnica, async (req, res) => {
    const { q = '', categoria = '' } = req.query;

    const { data: rodeo } = await supabase
        .from('rodeos')
        .select('id, asociacion, fecha, duracion_dias')
        .eq('id', req.params.id)
        .single();

    if (!rodeo) return res.status(404).json({ error: 'Rodeo no encontrado' });

    // Generar rango de fechas del rodeo
    const { fechas: fechasRodeo, fin: fechaRodeoFin } = _rangoFechasRodeo(rodeo.fecha, rodeo.duracion_dias);

    // Cargar todos los jurados activos (con filtros de búsqueda)
    let query = supabase
        .from('usuarios_pagados')
        .select('id, nombre_completo, categoria, codigo_interno, asociacion, comuna')
        .eq('activo', true)
        .eq('tipo_persona', 'jurado')
        .order('nombre_completo');

    if (q.trim().length >= 2) query = query.ilike('nombre_completo', `%${q.trim()}%`);
    if (categoria) query = query.eq('categoria', categoria);

    const { data: jurados, error: errJ } = await query.limit(200);
    if (errJ) return res.status(500).json({ error: errJ.message });

    if (!jurados || jurados.length === 0) return res.json({ jurados: [], asociacion_rodeo: rodeo.asociacion });

    const ids = jurados.map(j => j.id);

    // ── Filtro 1: disponibilidad declarada ─────────────────────────
    // El jurado debe tener fila en disponibilidad_usuarios para CADA fecha del rodeo
    const { data: dispData } = await supabase
        .from('disponibilidad_usuarios')
        .select('usuario_pagado_id, fecha')
        .in('usuario_pagado_id', ids)
        .in('fecha', fechasRodeo);

    const dispMap = {};
    for (const row of (dispData || [])) {
        if (!dispMap[row.usuario_pagado_id]) dispMap[row.usuario_pagado_id] = new Set();
        dispMap[row.usuario_pagado_id].add(row.fecha);
    }
    const disponiblesSet = new Set(
        ids.filter(id => fechasRodeo.every(f => dispMap[id]?.has(f)))
    );

    // ── Filtro 2: sin asignaciones en fechas que se cruzan ─────────
    // Excluir jurados con otro rodeo activo cuyo rango solapa con este rodeo
    const { data: otrasAsig } = await supabase
        .from('asignaciones')
        .select('usuario_pagado_id, rodeos!inner(fecha, duracion_dias)')
        .in('usuario_pagado_id', ids)
        .neq('rodeo_id', req.params.id)
        .neq('estado', 'anulado');

    const conflictosSet = new Set();
    for (const a of (otrasAsig || [])) {
        const rf  = a.rodeos?.fecha;
        const rd  = a.rodeos?.duracion_dias || 1;
        if (!rf) continue;
        const rfFin = new Date(rf + 'T00:00:00Z');
        rfFin.setUTCDate(rfFin.getUTCDate() + rd - 1);
        const rfFinStr = rfFin.toISOString().slice(0, 10);
        // Overlap: otro rodeo termina después de que este empieza Y empieza antes de que este termine
        if (rfFinStr >= rodeo.fecha && rf <= fechaRodeoFin) {
            conflictosSet.add(a.usuario_pagado_id);
        }
    }

    // Jurados que pasaron ambos filtros
    const juradosDisp = jurados.filter(j =>
        disponiblesSet.has(j.id) && !conflictosSet.has(j.id)
    );

    if (juradosDisp.length === 0) return res.json({ jurados: [], asociacion_rodeo: rodeo.asociacion });

    const idsDisp = juradosDisp.map(j => j.id);

    // Asignaciones actuales en este rodeo (para saber si ya está asignado)
    const { data: asigRodeo } = await supabase
        .from('asignaciones')
        .select('usuario_pagado_id')
        .eq('rodeo_id', req.params.id)
        .neq('estado', 'anulado')
        .in('usuario_pagado_id', idsDisp);

    const yaAsignadosSet = new Set((asigRodeo || []).map(a => a.usuario_pagado_id));

    // Historial previo en la misma asociación
    const repiteAsocSet = await _repiteAsociacionSet(idsDisp, rodeo.asociacion);

    // Historial completo (paginado) + contador de designaciones — helper
    // compartido con /jurados-candidatos-reemplazo.
    const { designacionesMap, historialMap } = await _historialYDesignaciones(idsDisp);

    // Auditoría de elegibilidad (Etapa A) — NUNCA excluye a nadie adicional
    // de esta lista (los únicos filtros que quitan candidatos siguen siendo
    // disponibilidad declarada y cruce de fechas, arriba — ambos son
    // restricciones obligatorias reales, igual que en el motor). Lo que
    // agrega es el estado real (igual criterio que usa Propuesta de
    // Designación) de cada candidato que YA pasó ese filtro — antes, un
    // candidato con conflicto de interés (MISMA_ASOCIACION) o categoría no
    // habilitada aparecía sin ninguna señal. Degrada con gracia: si la
    // configuración de designación no está resuelta, la lista sigue
    // funcionando igual que antes (estado_elegibilidad queda null).
    const estadoElegibilidadPorId = new Map();
    try {
        const cargaConfig = await cargarConfiguracionDesignacionActiva();
        if (!cargaConfig.error) {
            const contextoElegibilidad = await cargarDatosMotor([req.params.id]);
            // Designación MANUAL (corrección 2026-11-19): clasificación propia
            // de este flujo — la repetición por intervalo se presenta como
            // advertencia con excepción administrativa (checkbox + motivo +
            // bitácora), nunca como bloqueo absoluto; el motor automático no
            // cambia. Mismo criterio que revalida POST /admin/asignaciones.
            for (const id of idsDisp) {
                estadoElegibilidadPorId.set(id, evaluarElegibilidadJurado(contextoElegibilidad, req.params.id, id, cargaConfig.configuracion, { flujo: 'designacion_manual' }));
            }
        }
    } catch (err) {
        console.error('[jurados-disponibles] no se pudo evaluar elegibilidad completa:', err.message);
    }

    const resultado = juradosDisp.map(j => {
        const elegibilidad = estadoElegibilidadPorId.get(j.id) || null;
        // Aviso de repetición de asociación (corrección 2026-11-19): cuando
        // la elegibilidad se evaluó, sale del MISMO cálculo del motor
        // (antecedentes efectivos + ventana ±N meses, cumplido/incumplido);
        // _repiteAsociacionSet queda solo como respaldo si la configuración
        // no pudo cargarse (comportamiento previo, sin fechas).
        const repeticionEvaluada = !!elegibilidad && !elegibilidad.error && Object.prototype.hasOwnProperty.call(elegibilidad, 'repeticion_asociacion');
        const repeticion = repeticionEvaluada ? elegibilidad.repeticion_asociacion : null;
        return {
            id:                   j.id,
            nombre_completo:      j.nombre_completo,
            categoria:            j.categoria,
            codigo_interno:       j.codigo_interno,
            asociacion:           j.asociacion || null,
            comuna:               j.comuna || null,
            designaciones:        designacionesMap[j.id] ? designacionesMap[j.id].size : 0,
            ya_asignado:          yaAsignadosSet.has(j.id),
            repite_asociacion:    repeticionEvaluada ? !!repeticion : repiteAsocSet.has(j.id),
            repeticion_asociacion: repeticion,
            historial:            historialMap[j.id] || [],
            estado_elegibilidad:  elegibilidad?.estado ?? null,
            causas_obligatorias:  elegibilidad?.causas_obligatorias ?? [],
            causas_relajables:    elegibilidad?.causas_relajables ?? [],
            detalle_advertencias: elegibilidad?.detalle_advertencias ?? [],
            distancia_km:         elegibilidad?.distancia_km ?? null
        };
    });

    // Orden de presentación (no altera quiénes califican, solo el orden ya
    // calculado arriba): NO_HABILITADO al final (mismo criterio que
    // /jurados-candidatos-reemplazo — nunca se oculta, solo se antepone lo
    // realmente usable); dentro de cada grupo, menos designaciones primero,
    // empate alfabético por nombre.
    resultado.sort((a, b) => {
        const noHabA = a.estado_elegibilidad === 'NO_HABILITADO';
        const noHabB = b.estado_elegibilidad === 'NO_HABILITADO';
        if (noHabA !== noHabB) return noHabA ? 1 : -1;
        if (a.designaciones !== b.designaciones) return a.designaciones - b.designaciones;
        return a.nombre_completo.localeCompare(b.nombre_completo, 'es');
    });

    res.json({ jurados: resultado, asociacion_rodeo: rodeo.asociacion });
});

// GET /api/admin/rodeos/:id/jurados-candidatos-reemplazo?asignacion_id=&q=&categoria=
//
// Buscador de reemplazo (mejora sobre el buscador genérico de "Reemplazar
// jurado", que solo mostraba nombre y categoría). A diferencia de
// /jurados-disponibles (Designar jurado), que EXCLUYE a los candidatos con
// conflicto, este endpoint los INCLUYE siempre y describe exactamente por
// qué no están disponibles — el administrador necesita verlos para entender
// por qué no se pueden usar, no que desaparezcan de la lista.
//
// Reutiliza los mismos helpers de historial/designaciones/repetición de
// asociación que /jurados-disponibles (ver arriba), y el mismo criterio de
// solapamiento de fechas ya usado por POST /admin/asignaciones/:id/reemplazar
// y por su RPC transaccional (migración 084) — nunca una reimplementación
// distinta: si esta lectura dice "disponible", el reemplazo real debe poder
// confirmarse; la RPC sigue siendo la única autoridad final (bajo su propio
// candado), esto es solo para no sorprender al administrador con un 409.
router.get('/:id/jurados-candidatos-reemplazo', soloNoAnalista, soloNoComisionTecnica, async (req, res) => {
    const { q = '', categoria = '', asignacion_id = '' } = req.query;
    if (!asignacion_id) return res.status(400).json({ error: 'asignacion_id es requerido' });

    const { data: asigActual } = await supabase
        .from('asignaciones')
        .select('id, rodeo_id, usuario_pagado_id, tipo_persona')
        .eq('id', asignacion_id)
        .maybeSingle();
    if (!asigActual) return res.status(404).json({ error: 'Asignación no encontrada' });
    if (asigActual.rodeo_id !== req.params.id) {
        return res.status(400).json({ error: 'La asignación indicada no pertenece a este rodeo' });
    }
    if (asigActual.tipo_persona !== 'jurado') {
        return res.status(400).json({ error: 'Este buscador de reemplazo solo aplica a asignaciones de jurado' });
    }

    const { data: rodeo } = await supabase
        .from('rodeos')
        .select('id, asociacion, fecha, duracion_dias')
        .eq('id', req.params.id)
        .single();
    if (!rodeo) return res.status(404).json({ error: 'Rodeo no encontrado' });

    const { fechas: fechasRodeo, fin: fechaRodeoFin } = _rangoFechasRodeo(rodeo.fecha, rodeo.duracion_dias);

    let query = supabase
        .from('usuarios_pagados')
        .select('id, nombre_completo, categoria, codigo_interno, asociacion, comuna')
        .eq('activo', true)
        .eq('tipo_persona', 'jurado')
        .neq('id', asigActual.usuario_pagado_id)   // no se puede "reemplazar" por la misma persona
        .order('nombre_completo');

    if (q.trim().length >= 2) query = query.ilike('nombre_completo', `%${q.trim()}%`);
    if (categoria) query = query.eq('categoria', categoria);

    const { data: candidatosBase, error: errJ } = await query.limit(200);
    if (errJ) return res.status(500).json({ error: errJ.message });

    if (!candidatosBase || candidatosBase.length === 0) {
        return res.json({ candidatos: [], asociacion_rodeo: rodeo.asociacion });
    }

    const ids = candidatosBase.map(j => j.id);

    // Disponibilidad declarada — se informa, NUNCA se usa para excluir a nadie.
    const { data: dispData } = await supabase
        .from('disponibilidad_usuarios')
        .select('usuario_pagado_id, fecha')
        .in('usuario_pagado_id', ids)
        .in('fecha', fechasRodeo);
    const dispMap = {};
    for (const row of (dispData || [])) {
        if (!dispMap[row.usuario_pagado_id]) dispMap[row.usuario_pagado_id] = new Set();
        dispMap[row.usuario_pagado_id].add(row.fecha);
    }

    // Ya designado VIGENTE en este mismo rodeo (otra asignación) — mismo
    // criterio exacto que la RPC reemplazar_jurado_asignacion_con_bitacora
    // (estado='activo' y estado_designacion <> 'rechazado').
    const { data: enEsteRodeo } = await supabase
        .from('asignaciones')
        .select('usuario_pagado_id, estado_designacion')
        .eq('rodeo_id', req.params.id)
        .eq('estado', 'activo')
        .neq('id', asignacion_id)
        .in('usuario_pagado_id', ids);
    const yaAsignadoEnRodeoSet = new Set(
        (enEsteRodeo || [])
            .filter(a => (a.estado_designacion || 'pendiente') !== 'rechazado')
            .map(a => a.usuario_pagado_id)
    );

    // Designaciones vigentes en OTROS rodeos que se cruzan en fecha — mismo
    // criterio exacto que la RPC (estado <> 'anulado' + solapamiento de
    // rango completo, no solo el primer día). A diferencia de
    // /jurados-disponibles, se conserva el DETALLE de cada conflicto (no
    // solo un booleano) para poder mostrar club/asociación/fechas.
    const { data: otrasAsig } = await supabase
        .from('asignaciones')
        .select('usuario_pagado_id, estado_designacion, rodeos!inner(id, club, asociacion, fecha, duracion_dias, tipo_rodeo_nombre)')
        .in('usuario_pagado_id', ids)
        .neq('rodeo_id', req.params.id)
        .neq('estado', 'anulado');
    const conflictosMap = {};
    for (const a of (otrasAsig || [])) {
        const r = a.rodeos;
        if (!r?.fecha) continue;
        const { fin: rfFin } = _rangoFechasRodeo(r.fecha, r.duracion_dias || 1);
        if (rfFin >= rodeo.fecha && r.fecha <= fechaRodeoFin) {
            if (!conflictosMap[a.usuario_pagado_id]) conflictosMap[a.usuario_pagado_id] = [];
            conflictosMap[a.usuario_pagado_id].push({
                rodeo_id:          r.id,
                club:              r.club || null,
                asociacion:        r.asociacion || null,
                fecha_inicio:      r.fecha,
                fecha_fin:         rfFin,
                tipo_rodeo:        r.tipo_rodeo_nombre || null,
                estado_designacion: a.estado_designacion || 'pendiente'
            });
        }
    }

    const repiteAsocSet = await _repiteAsociacionSet(ids, rodeo.asociacion);
    const { designacionesMap, historialMap } = await _historialYDesignaciones(ids);

    // Corrección final de seguridad, sección 2 — este buscador nunca había
    // sido enriquecido con elegibilidad real (MISMA_ASOCIACION, categoría/
    // matriz, distancia, mismo finde): un candidato que "Designar jurado"
    // bloquea de forma permanente podía reemplazar a un jurado sin ninguna
    // advertencia. Mismo mecanismo único que /jurados-disponibles —
    // evaluarElegibilidadJurado() sobre EL MISMO contexto/configuración,
    // NUNCA una regla nueva. Autoexclusión: ningún causa del motor está
    // indexada por asignación — todas se calculan por identidad del jurado
    // candidato (bloquesPorJurado/asociacionesPorJurado en
    // construirEstadoDesdeBD, motorPropuestaDesignacion.js), así que la
    // asignación que se está reemplazando (de OTRO usuario_pagado_id, el
    // anterior) nunca puede generar un conflicto falso contra el candidato.
    const estadoElegibilidadPorId = new Map();
    try {
        const cargaConfig = await cargarConfiguracionDesignacionActiva();
        if (!cargaConfig.error) {
            const contextoElegibilidad = await cargarDatosMotor([req.params.id]);
            for (const id of ids) {
                estadoElegibilidadPorId.set(id, evaluarElegibilidadJurado(contextoElegibilidad, req.params.id, id, cargaConfig.configuracion));
            }
        }
    } catch (err) {
        console.error('[jurados-candidatos-reemplazo] no se pudo evaluar elegibilidad completa:', err.message);
    }

    const candidatos = candidatosBase.map(j => {
        const elegibilidad = estadoElegibilidadPorId.get(j.id) || null;
        return {
            id:                       j.id,
            nombre_completo:          j.nombre_completo,
            categoria:                j.categoria,
            codigo_interno:           j.codigo_interno,
            asociacion:               j.asociacion || null,
            comuna:                   j.comuna || null,
            designaciones:            designacionesMap[j.id] ? designacionesMap[j.id].size : 0,
            historial:                historialMap[j.id] || [],
            repite_asociacion:        repiteAsocSet.has(j.id),
            disponibilidad_declarada: fechasRodeo.every(f => dispMap[j.id]?.has(f)),
            ya_asignado_en_rodeo:     yaAsignadoEnRodeoSet.has(j.id),
            conflictos:               conflictosMap[j.id] || [],
            estado_elegibilidad:      elegibilidad?.estado ?? null,
            causas_obligatorias:      elegibilidad?.causas_obligatorias ?? [],
            causas_relajables:        elegibilidad?.causas_relajables ?? [],
            distancia_km:             elegibilidad?.distancia_km ?? null
        };
    });

    // Orden: candidatos sin ningún impedimento real primero (disponibilidad/
    // cruce de fechas/ya asignado en este rodeo, igual que antes, más ahora
    // NO_HABILITADO por restricción obligatoria real); dentro de cada grupo,
    // menos designaciones primero y empate alfabético — mismo criterio de
    // /jurados-disponibles. Nunca se oculta a nadie, solo se reordena.
    candidatos.sort((a, b) => {
        const bloqA = a.ya_asignado_en_rodeo || a.conflictos.length > 0 || !a.disponibilidad_declarada || a.estado_elegibilidad === 'NO_HABILITADO';
        const bloqB = b.ya_asignado_en_rodeo || b.conflictos.length > 0 || !b.disponibilidad_declarada || b.estado_elegibilidad === 'NO_HABILITADO';
        if (bloqA !== bloqB) return bloqA ? 1 : -1;
        if (a.designaciones !== b.designaciones) return a.designaciones - b.designaciones;
        return a.nombre_completo.localeCompare(b.nombre_completo, 'es');
    });

    res.json({ candidatos, asociacion_rodeo: rodeo.asociacion });
});

module.exports = router;

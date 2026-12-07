const express = require('express');
const router  = express.Router();
const supabase = require('../../config/supabase');
const { calcularSituacionesPorRodeo, acumularResumenSituaciones } = require('../../services/situacionesEvaluacion');
const { resolverFiltroTemporadaRodeos } = require('../../services/temporadas');

const ESTADOS_VISIBLES_CASO = ['visible_jurado','pendiente_analista','derivado_comision','resuelto','consolidado'];
const HISTORIAL_LIMITE_DEFAULT = 20;

// ─── Feature flag: comentario general del jurado por ciclo ─────────────────
// Deshabilitado temporalmente por decisión administrativa. Sin la variable
// (o distinta de 'true') queda deshabilitado por defecto. No afecta los
// registros "(Sin comentario al cierre)" que genera el cierre automático del
// ciclo (admin/ciclos.js) ni la lectura administrativa de comentarios
// históricos (admin/evaluaciones.js GET /:id/comentarios-jurado).
function comentarioCicloHabilitado() {
    return process.env.ENABLE_COMENTARIO_CICLO_JURADO === 'true';
}

// GET / — tres grupos: para_responder | en_revision | resultados
// Retorna por cada evaluación activa: { id, estado, rodeo, ciclo1, ciclo2 }
router.get('/', async (req, res) => {
    const uid = req.usuario.id;

    const { data: usuario } = await supabase
        .from('usuarios_pagados')
        .select('tipo_persona')
        .eq('id', uid)
        .single();

    if (!usuario || usuario.tipo_persona !== 'jurado') {
        return res.json({ para_responder: [], en_revision: [], resultados: [] });
    }

    const { data: asignaciones } = await supabase
        .from('asignaciones')
        .select('id, rodeo_id')
        .eq('usuario_pagado_id', uid)
        .eq('estado', 'activo')
        .eq('publicado', true)
        .neq('estado_designacion', 'rechazado');

    if (!asignaciones?.length) {
        return res.json({ para_responder: [], en_revision: [], resultados: [] });
    }

    const rodeoIds = [...new Set(asignaciones.map(a => a.rodeo_id))];
    const asigIds  = asignaciones.map(a => a.id);

    const { data: evaluaciones } = await supabase
        .from('evaluaciones')
        .select(`
            id, estado, nota_final, puntaje_final, rodeo_id, created_at,
            rodeo:rodeos(id, club, fecha, asociacion, tipo_rodeo_nombre)
        `)
        .in('rodeo_id', rodeoIds)
        .eq('anulada', false)
        .eq('es_historica_importacion', false)     // el jurado no ve los registros históricos (solo Casos por WhatsApp): no son evaluaciones
        .order('created_at', { ascending: false });

    const evs        = evaluaciones || [];
    const resultados = evs.filter(e => ['publicado', 'cerrado'].includes(e.estado));
    const activas    = evs.filter(e => !['publicado', 'cerrado'].includes(e.estado));

    if (!activas.length) {
        return res.json({ para_responder: [], en_revision: [], resultados });
    }

    const evalIds = activas.map(e => e.id);

    // Batch: ciclos y casos
    const [{ data: ciclosData }, { data: casosData }] = await Promise.all([
        supabase.from('evaluacion_ciclos')
            .select('id, evaluacion_id, numero_ciclo, estado, es_ciclo_sin_casos, comentario_sin_casos')
            .in('evaluacion_id', evalIds)
            .order('numero_ciclo'),
        supabase.from('evaluacion_casos')
            .select('id, ciclo_id, evaluacion_id, estado, descuento_puntos')
            .in('evaluacion_id', evalIds)
            .eq('anulado', false)
    ]);

    const casoIds = (casosData || []).map(c => c.id);
    const casosPorCiclo = {};
    for (const c of (casosData || [])) {
        (casosPorCiclo[c.ciclo_id] = casosPorCiclo[c.ciclo_id] || []).push(c);
    }

    // Respuestas del jurado en batch
    const respMap = {};
    if (casoIds.length) {
        const { data: respuestas } = await supabase
            .from('evaluacion_respuestas_jurado')
            .select('caso_id, decision, decision_analista, decision_comite, descuento_final')
            .in('caso_id', casoIds)
            .in('asignacion_id', asigIds);
        for (const r of (respuestas || [])) respMap[r.caso_id] = r;
    }

    // Agrupar ciclos por eval y numero
    const ciclosPorEval = {};
    for (const c of (ciclosData || [])) {
        if (!ciclosPorEval[c.evaluacion_id]) ciclosPorEval[c.evaluacion_id] = {};
        ciclosPorEval[c.evaluacion_id][c.numero_ciclo] = c;
    }

    function buildResumen(ciclo) {
        if (!ciclo || ciclo.estado === 'pendiente_carga') return null;
        const casos = (casosPorCiclo[ciclo.id] || []).filter(c => ESTADOS_VISIBLES_CASO.includes(c.estado));

        let respondidos = 0, sinRespAuto = 0, pendientes = 0;
        let pendientesAnalista = 0, pendientesComite = 0, descuentoAcumulado = 0;

        for (const caso of casos) {
            const r = respMap[caso.id];
            if (!r) {
                if (ciclo.estado === 'abierto') pendientes++;
            } else if (r.decision === 'sin_respuesta') {
                sinRespAuto++;
                descuentoAcumulado += (r.descuento_final ?? caso.descuento_puntos ?? 0);
            } else {
                respondidos++;
                if (r.decision === 'rechaza' && !r.decision_analista) pendientesAnalista++;
                if (r.decision_analista === 'derivada_comite' && !r.decision_comite) pendientesComite++;
                if (r.descuento_final !== null && r.descuento_final !== undefined) {
                    descuentoAcumulado += r.descuento_final;
                }
            }
        }

        return {
            id:                  ciclo.id,
            numero_ciclo:        ciclo.numero_ciclo,
            estado:              ciclo.estado,
            es_ciclo_sin_casos:  !!ciclo.es_ciclo_sin_casos,
            comentario_sin_casos: ciclo.comentario_sin_casos || null,
            total_casos:         casos.length,
            respondidos,
            sin_respuesta:       sinRespAuto,
            pendientes,
            descuento_acumulado: descuentoAcumulado,
            pendientes_analista: pendientesAnalista,
            pendientes_comite:   pendientesComite,
            puede_responder:     ciclo.estado === 'abierto' && pendientes > 0
        };
    }

    const para_responder = [];
    const en_revision    = [];

    for (const ev of activas) {
        const cm     = ciclosPorEval[ev.id] || {};
        const ciclo1 = buildResumen(cm[1]);
        const ciclo2 = buildResumen(cm[2]);

        const card = { id: ev.id, estado: ev.estado, rodeo: ev.rodeo || {}, ciclo1, ciclo2 };

        const tienePendientes = [ciclo1, ciclo2].some(c => c?.puede_responder);
        const tieneRespuestas = [ciclo1, ciclo2].some(c => c && (c.respondidos > 0 || c.sin_respuesta > 0));

        if (tienePendientes) {
            para_responder.push(card);
        } else if (tieneRespuestas) {
            en_revision.push(card);
        }
    }

    res.json({ para_responder, en_revision, resultados });
});

// GET /:id/casos — ambos ciclos con casos y mi_respuesta por caso
router.get('/:id/casos', async (req, res) => {
    const evalId = req.params.id;

    const { data: ev } = await supabase
        .from('evaluaciones')
        .select(`
            id, estado, rodeo_id, modo_flujo,
            rodeo:rodeos(club, fecha, asociacion, tipo_rodeo_nombre)
        `)
        .eq('id', evalId)
        .eq('es_historica_importacion', false)
        .single();

    if (!ev) return res.status(404).json({ error: 'Evaluación no encontrada' });

    const { data: asignacion } = await supabase
        .from('asignaciones')
        .select('id')
        .eq('usuario_pagado_id', req.usuario.id)
        .eq('rodeo_id', ev.rodeo_id)
        .eq('estado', 'activo')
        .eq('publicado', true)
        .neq('estado_designacion', 'rechazado')
        .limit(1)
        .single();

    if (!asignacion) return res.status(403).json({ error: 'No tienes asignación activa en este rodeo' });

    const { data: ciclos } = await supabase
        .from('evaluacion_ciclos')
        .select('*')
        .eq('evaluacion_id', evalId)
        .order('numero_ciclo');

    const ciclosMap = {};
    for (const c of (ciclos || [])) ciclosMap[c.numero_ciclo] = c;

    const ciclosValidos = (ciclos || []).filter(c => c.estado !== 'pendiente_carga');
    const cicloIds = ciclosValidos.map(c => c.id);

    // Casos de todos los ciclos válidos en batch
    const casosPorCiclo = {};
    let casoIds = [];

    if (cicloIds.length) {
        const { data: casosData } = await supabase
            .from('evaluacion_casos')
            .select('id, numero_caso, tipo_caso, estado, descripcion, video_url, descuento_puntos, ciclo_id')
            .in('ciclo_id', cicloIds)
            .in('estado', ESTADOS_VISIBLES_CASO)
            .eq('anulado', false)
            .order('numero_caso');

        for (const c of (casosData || [])) {
            (casosPorCiclo[c.ciclo_id] = casosPorCiclo[c.ciclo_id] || []).push(c);
        }
        casoIds = (casosData || []).map(c => c.id);
    }

    // Respuestas del jurado en batch
    const respMap = {};
    if (casoIds.length) {
        const { data: respuestasArr } = await supabase
            .from('evaluacion_respuestas_jurado')
            .select(`
                id, caso_id, decision, comentario,
                decision_analista, comentario_analista, decidido_analista_en,
                decision_comite, comentario_comite, decidido_comite_en,
                descuento_final
            `)
            .in('caso_id', casoIds)
            .eq('asignacion_id', asignacion.id);
        for (const r of (respuestasArr || [])) respMap[r.caso_id] = r;
    }

    // Comentarios del jurado por ciclo (modo descuento_automatico)
    const comentMap = {};
    if (cicloIds.length) {
        const { data: comentsArr } = await supabase
            .from('evaluacion_comentarios_jurado_ciclo')
            .select('ciclo_id, comentario, estado, enviado_en')
            .in('ciclo_id', cicloIds)
            .eq('asignacion_id', asignacion.id);
        for (const c of (comentsArr || [])) comentMap[c.ciclo_id] = c;
    }

    const modoFlujo = ev.modo_flujo || 'apelacion_jurado';

    function buildCicloConCasos(ciclo) {
        if (!ciclo) return null;
        if (ciclo.estado === 'pendiente_carga') return { ...ciclo, casos: [], mi_comentario: null };
        const casos = (casosPorCiclo[ciclo.id] || []).map(caso => {
            const resp = respMap[caso.id] || null;
            const puede_responder = modoFlujo === 'apelacion_jurado'
                && ciclo.estado === 'abierto'
                && caso.estado === 'visible_jurado'
                && !resp;
            return { ...caso, mi_respuesta: resp, puede_responder };
        });
        return { ...ciclo, casos, mi_comentario: comentMap[ciclo.id] || null };
    }

    res.json({
        evaluacion: {
            id: ev.id, estado: ev.estado, modo_flujo: modoFlujo, rodeo: ev.rodeo || {},
            comentario_ciclo_habilitado: comentarioCicloHabilitado()
        },
        ciclo1: buildCicloConCasos(ciclosMap[1] || null),
        ciclo2: buildCicloConCasos(ciclosMap[2] || null)
    });
});

// GET /:id/resultado
router.get('/:id/resultado', async (req, res) => {
    const evalId = req.params.id;

    const { data: ev } = await supabase
        .from('evaluaciones')
        .select(`
            id, estado, nota_final, puntaje_final, observacion_general,
            rodeo:rodeos(id, club, fecha, asociacion, tipo_rodeo_nombre)
        `)
        .eq('id', evalId)
        .eq('es_historica_importacion', false)
        .single();

    if (!ev) return res.status(404).json({ error: 'Evaluación no encontrada' });
    if (!['publicado', 'cerrado'].includes(ev.estado)) {
        return res.status(403).json({ error: 'La evaluación aún no ha sido publicada' });
    }

    const { data: asignacion } = await supabase
        .from('asignaciones')
        .select('id')
        .eq('usuario_pagado_id', req.usuario.id)
        .eq('rodeo_id', ev.rodeo.id)
        .eq('estado', 'activo')
        .eq('publicado', true)
        .limit(1)
        .single();

    if (!asignacion) return res.status(403).json({ error: 'No tienes asignación activa en este rodeo' });

    const miResultado = ev.nota_final != null
        ? { nota: ev.nota_final, puntaje_evaluacion: ev.puntaje_final, calificacion_cualitativa: null }
        : null;

    const { data: ciclosRaw } = await supabase
        .from('evaluacion_ciclos')
        .select('id, numero_ciclo')
        .eq('evaluacion_id', evalId)
        .order('numero_ciclo');

    const cicloIds = (ciclosRaw || []).map(c => c.id);

    const [casosResult, cicloComentsResult, cfinalResult] = await Promise.all([
        cicloIds.length
            ? supabase.from('evaluacion_casos')
                .select('id, ciclo_id, numero_caso, tipo_caso, descripcion, descuento_puntos, video_url, resolucion_final, estado, decision_analista, comentario_analista, decision_comision, comentario_comision')
                .in('ciclo_id', cicloIds)
                .in('estado', ESTADOS_VISIBLES_CASO)
                .eq('anulado', false)
                .order('numero_caso')
            : Promise.resolve({ data: [] }),
        cicloIds.length
            ? supabase.from('evaluacion_comentarios_jurado_ciclo')
                .select('ciclo_id, comentario, enviado_en')
                .in('ciclo_id', cicloIds)
                .eq('asignacion_id', asignacion.id)
            : Promise.resolve({ data: [] }),
        supabase.from('evaluacion_comentarios_finales')
            .select('comentario, created_at')
            .eq('evaluacion_id', evalId)
            .eq('asignacion_id', asignacion.id)
            .limit(1)
            .maybeSingle()
    ]);

    const casosRaw = casosResult.data || [];
    const casoIds  = casosRaw.map(c => c.id);

    let respMap = {};
    if (casoIds.length) {
        const { data: resps } = await supabase
            .from('evaluacion_respuestas_jurado')
            .select('caso_id, decision, comentario, decision_analista, comentario_analista, decidido_analista_en, decision_comite, comentario_comite, decidido_comite_en, descuento_final')
            .in('caso_id', casoIds)
            .eq('asignacion_id', asignacion.id);
        for (const r of (resps || [])) respMap[r.caso_id] = r;
    }

    const casosPorCiclo = {};
    for (const c of casosRaw) {
        (casosPorCiclo[c.ciclo_id] = casosPorCiclo[c.ciclo_id] || []).push(c);
    }

    const comentCicloMap = {};
    for (const c of (cicloComentsResult.data || [])) comentCicloMap[c.ciclo_id] = c;

    const ciclos = (ciclosRaw || []).map(ciclo => ({
        numero_ciclo:   ciclo.numero_ciclo,
        mi_comentario:  comentCicloMap[ciclo.id] || null,
        casos: (casosPorCiclo[ciclo.id] || []).map(caso => ({
            id:                      caso.id,
            numero_caso:             caso.numero_caso,
            tipo_caso:               caso.tipo_caso,
            descripcion:             caso.descripcion || null,
            descuento_puntos:        caso.descuento_puntos,
            video_url:               caso.video_url || null,
            resolucion_final:        caso.resolucion_final || null,
            estado:                  caso.estado,
            comentario_comision:     caso.comentario_comision || null,
            decision_analista_caso:  caso.decision_analista || null,
            comentario_analista_caso: caso.comentario_analista || null,
            mi_respuesta:            respMap[caso.id] || null,
            requiere_respuesta:      caso.tipo_caso !== 'informativo'
        }))
    }));

    res.json({
        rodeo:              ev.rodeo || {},
        mi_resultado:       miResultado,
        ciclos,
        comentario_final:   cfinalResult.data || null,
        observacion_general: ev.observacion_general || null,
        estado:             ev.estado
    });
});

// POST /:id/comentario-final — comentario post-cierre del jurado (uno por evaluación)
router.post('/:id/comentario-final', async (req, res) => {
    const { comentario } = req.body;
    if (!comentario || !String(comentario).trim()) {
        return res.status(400).json({ error: 'El comentario no puede estar vacío' });
    }
    if (String(comentario).trim().length > 2000) {
        return res.status(400).json({ error: 'El comentario no puede superar 2000 caracteres' });
    }

    const { data: ev } = await supabase
        .from('evaluaciones')
        .select('id, rodeo_id, estado')
        .eq('id', req.params.id)
        .eq('es_historica_importacion', false)
        .single();

    if (!ev) return res.status(404).json({ error: 'Evaluación no encontrada' });
    if (!['publicado', 'cerrado'].includes(ev.estado)) {
        return res.status(403).json({ error: 'Solo puedes comentar evaluaciones publicadas' });
    }

    const { data: asignacion } = await supabase
        .from('asignaciones')
        .select('id')
        .eq('usuario_pagado_id', req.usuario.id)
        .eq('rodeo_id', ev.rodeo_id)
        .eq('estado', 'activo')
        .eq('publicado', true)
        .limit(1)
        .single();

    if (!asignacion) return res.status(403).json({ error: 'No tienes asignación activa en este rodeo' });

    const { data, error } = await supabase
        .from('evaluacion_comentarios_finales')
        .insert({ evaluacion_id: req.params.id, asignacion_id: asignacion.id, comentario: String(comentario).trim() })
        .select()
        .single();

    if (error) {
        if (error.code === '23505') return res.status(409).json({ error: 'Ya enviaste un comentario para esta evaluación' });
        return res.status(500).json({ error: error.message });
    }

    res.status(201).json(data);
});

// POST /:id/casos/:casoId/responder
router.post('/:id/casos/:casoId/responder', async (req, res) => {
    const _t0     = Date.now();
    const { decision, comentario } = req.body;
    const evalId  = req.params.id;
    const casoId  = req.params.casoId;
    const uid     = req.usuario?.id || 'desconocido';

    const _log = (estado, extra = '') => {
        const dur = Date.now() - _t0;
        console.log(`[eval/responder] ${estado} eval=${evalId} caso=${casoId} uid=${uid} dur=${dur}ms${extra ? ' ' + extra : ''}`);
    };

    try {
        // Verificar asignación activa
        const { data: ev } = await supabase
            .from('evaluaciones')
            .select('id, rodeo_id, modo_flujo')
            .eq('id', evalId)
            .single();
        if (!ev) { _log('404-eval'); return res.status(404).json({ error: 'Evaluación no encontrada' }); }
        if (ev.modo_flujo === 'descuento_automatico') {
            _log('409-modoDA');
            return res.status(409).json({ error: 'En modo Descuento Automático los casos se resuelven automáticamente al cierre del ciclo' });
        }

        const { data: asignacion } = await supabase
            .from('asignaciones')
            .select('id')
            .eq('usuario_pagado_id', req.usuario.id)
            .eq('rodeo_id', ev.rodeo_id)
            .eq('estado', 'activo')
            .eq('publicado', true)
            .neq('estado_designacion', 'rechazado')
            .limit(1)
            .single();
        if (!asignacion) { _log('403-asig'); return res.status(403).json({ error: 'No tienes asignación activa' }); }

        // Verificar caso
        const { data: caso } = await supabase
            .from('evaluacion_casos')
            .select('id, tipo_caso, estado, ciclo_id, descuento_puntos')
            .eq('id', casoId)
            .eq('evaluacion_id', evalId)
            .single();
        if (!caso) { _log('404-caso'); return res.status(404).json({ error: 'Caso no encontrado' }); }
        if (caso.estado !== 'visible_jurado') {
            _log(`409-estado(${caso.estado})`);
            return res.status(409).json({ error: 'El caso no está disponible para responder' });
        }

        // Verificar ciclo abierto y plazo
        const { data: ciclo } = await supabase
            .from('evaluacion_ciclos')
            .select('estado, fecha_limite_respuesta')
            .eq('id', caso.ciclo_id)
            .single();
        if (!ciclo || ciclo.estado !== 'abierto') {
            _log(`409-ciclo(${ciclo?.estado})`);
            return res.status(409).json({ error: 'El ciclo ya no está abierto' });
        }
        if (ciclo.fecha_limite_respuesta && new Date(ciclo.fecha_limite_respuesta) < new Date()) {
            _log('409-plazo-vencido');
            return res.status(409).json({ error: 'El plazo para responder este ciclo ha vencido.' });
        }

        const esInformativo = caso.tipo_caso === 'informativo';

        if (!esInformativo) {
            if (!decision || !['acepta', 'rechaza'].includes(decision)) {
                _log('400-decision');
                return res.status(400).json({ error: 'decision debe ser acepta o rechaza' });
            }
            if (decision === 'rechaza' && (!comentario || !comentario.trim())) {
                _log('400-comentario');
                return res.status(400).json({ error: 'comentario es obligatorio cuando rechazas' });
            }
        }

        // Auto-aprobación si acepta
        const decisionAnalista = (!esInformativo && decision === 'acepta') ? 'aprobada_auto' : null;
        const descuentoFinal   = decisionAnalista === 'aprobada_auto' ? caso.descuento_puntos : null;

        const payload = {
            caso_id:           casoId,
            asignacion_id:     asignacion.id,
            decision:          esInformativo ? 'acepta' : decision,
            comentario:        comentario?.trim() || null,
            decision_analista: decisionAnalista,
            descuento_final:   descuentoFinal
        };

        // Verificación rápida de respuesta previa (evita INSERT innecesario)
        const { data: existing } = await supabase
            .from('evaluacion_respuestas_jurado')
            .select('id')
            .eq('caso_id', casoId)
            .eq('asignacion_id', asignacion.id)
            .maybeSingle();

        if (existing) {
            _log(`409-ya-respondido id=${existing.id}`);
            return res.status(409).json({ error: 'Ya respondiste este caso', respuesta_id: existing.id, guardada: true });
        }

        const { data, error } = await supabase
            .from('evaluacion_respuestas_jurado')
            .insert(payload)
            .select()
            .single();

        if (error) {
            // Race condition: otro request guardó justo antes del INSERT
            if (error.code === '23505') {
                _log('409-race-condition');
                const { data: dup } = await supabase
                    .from('evaluacion_respuestas_jurado')
                    .select('id')
                    .eq('caso_id', casoId)
                    .eq('asignacion_id', asignacion.id)
                    .maybeSingle();
                return res.status(409).json({ error: 'Ya respondiste este caso', respuesta_id: dup?.id, guardada: true });
            }
            _log(`500-db error=${error.code}`);
            console.error('[eval/responder] DB error:', error.message);
            return res.status(500).json({ error: error.message });
        }

        _log(`201-ok decision=${payload.decision} respuesta=${data.id}`);
        res.status(201).json({ success: true, caso_id: casoId, respuesta_id: data.id, guardada: true });

    } catch (err) {
        _log(`500-excepcion error=${err.message}`);
        console.error('[eval/responder] Excepción inesperada:', err);
        res.status(500).json({ error: 'Error interno al guardar la respuesta.' });
    }
});

// POST /:id/ciclos/:cicloId/comentario — enviar comentario de ciclo (modo descuento_automatico)
router.post('/:id/ciclos/:cicloId/comentario', async (req, res) => {
    if (!comentarioCicloHabilitado()) {
        return res.status(403).json({
            error: 'El comentario general del ciclo está temporalmente deshabilitado.',
            comentario_ciclo_disabled: true
        });
    }

    const { comentario } = req.body;
    const evalId  = req.params.id;
    const cicloId = req.params.cicloId;

    if (!comentario || !comentario.trim()) {
        return res.status(400).json({ error: 'El comentario no puede estar vacío' });
    }
    if (comentario.trim().length > 1000) {
        return res.status(400).json({ error: 'El comentario no puede superar 1000 caracteres' });
    }

    const { data: ev } = await supabase
        .from('evaluaciones')
        .select('id, rodeo_id, modo_flujo')
        .eq('id', evalId)
        .single();
    if (!ev) return res.status(404).json({ error: 'Evaluación no encontrada' });
    if (ev.modo_flujo !== 'descuento_automatico') {
        return res.status(409).json({ error: 'Función solo disponible en modo Descuento Automático' });
    }

    const { data: asignacion } = await supabase
        .from('asignaciones')
        .select('id')
        .eq('usuario_pagado_id', req.usuario.id)
        .eq('rodeo_id', ev.rodeo_id)
        .eq('estado', 'activo')
        .eq('publicado', true)
        .neq('estado_designacion', 'rechazado')
        .limit(1)
        .single();
    if (!asignacion) return res.status(403).json({ error: 'No tienes asignación activa en este rodeo' });

    const { data: ciclo } = await supabase
        .from('evaluacion_ciclos')
        .select('id, evaluacion_id, estado')
        .eq('id', cicloId)
        .eq('evaluacion_id', evalId)
        .single();
    if (!ciclo) return res.status(404).json({ error: 'Ciclo no encontrado' });
    if (ciclo.estado !== 'abierto') return res.status(409).json({ error: 'El ciclo no está abierto' });

    const now = new Date().toISOString();

    const { data, error } = await supabase
        .from('evaluacion_comentarios_jurado_ciclo')
        .upsert({
            evaluacion_id: evalId,
            ciclo_id:      cicloId,
            asignacion_id: asignacion.id,
            comentario:    comentario.trim(),
            estado:        'enviado',
            enviado_en:    now,
            updated_at:    now
        }, { onConflict: 'ciclo_id,asignacion_id' })
        .select()
        .single();

    if (error) return res.status(500).json({ error: error.message });

    res.status(201).json(data);
});

// GET /temporadas — catálogo de temporadas para el filtro de "Mi historial de
// evaluaciones". Datos públicos de catálogo (igual que el selector admin de
// Rodeos), sin información del propio jurado.
router.get('/temporadas', async (req, res) => {
    const { data, error } = await supabase
        .from('temporadas')
        .select('id, nombre, fecha_inicio, fecha_fin, activa')
        .order('fecha_inicio', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    res.json(data || []);
});

// GET /historial — "Mi historial de evaluaciones" (Portal del Jurado, sección
// nueva bajo "Mi desempeño"). Reutiliza el mismo universo de "rodeos asistidos"
// que GET /usuario/resumen/desempeno (asignaciones activo+publicado+no
// rechazada) y el mismo desglose de situaciones que la Hoja de Vida admin
// (services/situacionesEvaluacion.js). Reglas de publicación: un rodeo sin
// evaluación publicada/cerrada es "pendiente" — nunca "no alteró" ni nota 0.
//
// Query params: temporada ('todas' default | 'sin_temporada' | <id>),
// resultado ('todos' default | 'si' | 'no' | 'pendiente'), pagina (1-based,
// default 1), limite (default 20, tope 100).
router.get('/historial', async (req, res) => {
    const uid = req.usuario.id;

    // Integridad (Release 2, 2026-12-02): un error técnico ya no se muestra
    // como un historial vacío ni como 0 situaciones — se informa (500).
    const { data: usuario, error: errUsuario } = await supabase
        .from('usuarios_pagados')
        .select('tipo_persona')
        .eq('id', uid)
        .maybeSingle();
    if (errUsuario) return res.status(500).json({ error: 'No se pudo cargar tu historial de evaluaciones: ' + errUsuario.message });

    if (!usuario || usuario.tipo_persona !== 'jurado') {
        return res.json({ total: 0, pagina: 1, limite: HISTORIAL_LIMITE_DEFAULT, filas: [] });
    }

    const { data: asignaciones, error: errAsignaciones } = await supabase
        .from('asignaciones')
        .select('id, categoria_aplicada, rodeos(id, club, fecha, asociacion, tipo_rodeo_nombre, temporada_id)')
        .eq('usuario_pagado_id', uid)
        .eq('estado', 'activo')
        .eq('publicado', true)
        .neq('estado_designacion', 'rechazado');
    if (errAsignaciones) return res.status(500).json({ error: 'No se pudo cargar tu historial de evaluaciones: ' + errAsignaciones.message });

    // Solo rodeos que YA OCURRIERON (fecha <= hoy en Chile) — mismo criterio
    // que GET /usuario/resumen/desempeno (ver su comentario): un rodeo futuro
    // con designación ya aceptada y publicada no pertenece todavía al
    // "historial" ni es un rodeo "pendiente de evaluación" (simplemente no se
    // ha jurado aún).
    const hoyChile = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date());
    let filasBase = (asignaciones || []).filter(a => a.rodeos?.id && a.rodeos.fecha && a.rodeos.fecha <= hoyChile);

    // Filtro de temporada — misma función pura que ya usa el panel admin de Rodeos
    // (services/temporadas.js), para no inventar una semántica de filtro distinta.
    const filtroTemporada = resolverFiltroTemporadaRodeos(req.query.temporada);
    if (filtroTemporada.tipo === 'sin_temporada') {
        filasBase = filasBase.filter(a => !a.rodeos.temporada_id);
    } else if (filtroTemporada.tipo === 'especifica') {
        filasBase = filasBase.filter(a => a.rodeos.temporada_id === filtroTemporada.valor);
    }

    const rodeoIds = [...new Set(filasBase.map(a => a.rodeos.id))];
    const asigIds  = filasBase.map(a => a.id);

    let evals, notas, situaciones;
    try {
    const [rEvals, rNotas, sit] = await Promise.all([
        rodeoIds.length
            ? supabase.from('evaluaciones')
                .select('id, rodeo_id, estado, resultados_alterados')
                .in('rodeo_id', rodeoIds)
                .eq('anulada', false)
                .eq('es_historica_importacion', false)
            : Promise.resolve({ data: [] }),
        // Sin filtrar por "fuente": notas_rodeo.fuente='manual' NO es un
        // residuo de importación histórica (esas asignaciones, si existieran,
        // nunca llegan acá por publicado=false) — es el valor por DEFAULT de
        // la columna (ver migración 017) que toma cualquier nota ingresada
        // por un administrador desde "Hoja de Vida → + Nota", para rodeos sin
        // evaluación técnica digital completa. Son notas reales de un rodeo
        // real, y la propia Hoja de Vida (notaChip) las muestra sin distinguir
        // fuente — filtrar acá rompería la paridad exigida con el admin y
        // ocultaría notas legítimas (confirmado contra producción: 65/65 notas
        // fuente='manual' corresponden a asignaciones publicadas reales, 0
        // coexisten con una evaluación ya publicada — la publicación siempre
        // sobrescribe fuente a 'evaluacion_tecnica', ver migración 083).
        asigIds.length
            ? supabase.from('notas_rodeo')
                .select('asignacion_id, nota')
                .in('asignacion_id', asigIds)
            : Promise.resolve({ data: [] }),
        calcularSituacionesPorRodeo(rodeoIds)
    ]);
    if (rEvals.error) throw new Error('evaluaciones: ' + rEvals.error.message);
    if (rNotas.error) throw new Error('notas_rodeo: ' + rNotas.error.message);
    evals = rEvals.data; notas = rNotas.data; situaciones = sit;
    } catch (e) {
        return res.status(500).json({ error: 'No se pudo cargar tu historial de evaluaciones: ' + e.message + '. Intenta nuevamente.' });
    }

    const evalMap = {};
    (evals || []).forEach(e => { evalMap[e.rodeo_id] = e; });
    const notaMap = {};
    (notas || []).forEach(n => { notaMap[n.asignacion_id] = n.nota; });

    let filas = filasBase.map(a => {
        const rodeo = a.rodeos;
        const ev = evalMap[rodeo.id];
        const publicada = !!ev && ['publicado', 'cerrado'].includes(ev.estado);
        const porTipo = situaciones.porTipoPorRodeo[rodeo.id] || {};

        return {
            rodeo_id: rodeo.id,
            fecha: rodeo.fecha || null,
            club: rodeo.club || null,
            asociacion: rodeo.asociacion || null,
            tipo_rodeo: rodeo.tipo_rodeo_nombre || null,
            categoria: a.categoria_aplicada || null,
            // true | false | 'pendiente' — nunca se infiere "no alteró" sin evaluación publicada.
            resultado_alterado: publicada ? !!ev.resultados_alterados : 'pendiente',
            situaciones_por_tipo: publicada ? porTipo : {},
            situaciones_total:    publicada ? (situaciones.porRodeo[rodeo.id] || 0) : 0,
            // La nota NO se condiciona a "publicada": igual que en Hoja de Vida,
            // se muestra siempre que notas_rodeo tenga un valor para esta
            // asignación (puede ser una nota manual de un rodeo sin evaluación
            // técnica digital — nunca una nota inventada en cero).
            nota: notaMap[a.id] ?? null,
            eval_id: publicada ? ev.id : null
        };
    });

    const resultadoParam = req.query.resultado || 'todos';
    if (resultadoParam === 'si') filas = filas.filter(f => f.resultado_alterado === true);
    else if (resultadoParam === 'no') filas = filas.filter(f => f.resultado_alterado === false);
    else if (resultadoParam === 'pendiente') filas = filas.filter(f => f.resultado_alterado === 'pendiente');

    filas.sort((a, b) => (b.fecha || '').localeCompare(a.fecha || ''));

    const total   = filas.length;
    const limite  = Math.min(parseInt(req.query.limite, 10) || HISTORIAL_LIMITE_DEFAULT, 100);
    const pagina  = Math.max(parseInt(req.query.pagina, 10) || 1, 1);
    const desde   = (pagina - 1) * limite;
    const filasPagina = filas.slice(desde, desde + limite);

    res.json({ total, pagina, limite, filas: filasPagina });
});

// GET /:id/detalle-historial — modal "Detalle de evaluación" de "Mi historial
// de evaluaciones". A diferencia de /:id/resultado (que sirve el flujo de
// apelación por casos de evaluaciones.html), este endpoint es deliberadamente
// mínimo y de solo lectura.
//
// FUENTE DEL COMENTARIO (corrección — antes usaba fundamento_jurado):
// "Observación general del análisis" en el formulario administrativo
// (frontend/admin/evaluacion-detalle.html, renderAnalisisDeportivo) es
// evaluaciones.observacion_general — confirmado leyendo ese archivo, no
// asumido. Autorizado explícitamente para mostrarse al jurado tal cual fue
// redactado (sin resumir ni alterar), bajo las reglas de publicación
// existentes (estado publicado/cerrado). migración 090 (fundamento_jurado /
// fundamento_jurado_publicado) se conserva por compatibilidad con el panel
// administrativo — ya no es la fuente de este endpoint, pero sus columnas y
// el PATCH /admin/evaluaciones/:id/datos-deportivos que las usa no se tocan.
//
// Confidencialidad: solo se selecciona observacion_general (nunca
// analista_id/jefe_id/comentario_resultados_alterados/comentario_monitor ni
// select('*')) y solo se entrega el texto ya resuelto — jamás el objeto
// completo de la evaluación.
//
// "Comparación de puntajes" (mejora): mismos campos reales que usa
// frontend/admin/evaluacion-detalle.html → renderAnalisisDeportivo → PUNTAJES
// (confirmado leyendo ese archivo, no asumido):
//   - Oficial  -> datos_monitor_rodeo.puntaje_oficial_1er/2do/3er (por rodeo_id)
//   - Revisado -> evaluaciones.puntaje_analista_1er/2do/3er (texto, puede ser
//     "30+5" en desempates — se muestra tal cual, nunca se recalcula)
// De datos_monitor_rodeo solo se seleccionan los 3 puntajes oficiales —
// nunca comentario_monitor (comentario interno del monitor, no autorizado).
router.get('/:id/detalle-historial', async (req, res) => {
    const evalId = req.params.id;

    const { data: ev, error: errEv } = await supabase
        .from('evaluaciones')
        .select(`
            id, estado, resultados_alterados, observacion_general,
            puntaje_analista_1er, puntaje_analista_2do, puntaje_analista_3er,
            rodeo:rodeos(id, club, fecha, asociacion, tipo_rodeo_nombre)
        `)
        .eq('id', evalId)
        .eq('es_historica_importacion', false)
        .eq('anulada', false)
        .maybeSingle();
    // Integridad (Release 2): un fallo de consulta no se presenta como "no encontrada".
    if (errEv) return res.status(500).json({ error: 'No se pudo cargar el detalle de la evaluación: evaluaciones: ' + errEv.message + '. Intenta nuevamente.' });

    if (!ev) return res.status(404).json({ error: 'Evaluación no encontrada' });
    if (!['publicado', 'cerrado'].includes(ev.estado)) {
        return res.status(403).json({ error: 'La evaluación aún no ha sido publicada' });
    }

    const { data: asignacion, error: errAsig } = await supabase
        .from('asignaciones')
        .select('id, categoria_aplicada')
        .eq('usuario_pagado_id', req.usuario.id)
        .eq('rodeo_id', ev.rodeo.id)
        .eq('estado', 'activo')
        .eq('publicado', true)
        .neq('estado_designacion', 'rechazado')
        .limit(1)
        .maybeSingle();
    if (errAsig) return res.status(500).json({ error: 'No se pudo cargar el detalle de la evaluación: asignaciones: ' + errAsig.message + '. Intenta nuevamente.' });

    if (!asignacion) return res.status(403).json({ error: 'No tienes asignación activa en este rodeo' });

    // Sin filtrar por "fuente" — mismo criterio que GET /historial (ver su
    // comentario): la nota se muestra tal cual está en notas_rodeo, igual que
    // en Hoja de Vida.
    let notaRow, datosMonitor, situaciones;
    try {
    const [rNota, rMonitor, sit] = await Promise.all([
        supabase.from('notas_rodeo').select('nota').eq('asignacion_id', asignacion.id).maybeSingle(),
        supabase.from('datos_monitor_rodeo')
            .select('puntaje_oficial_1er, puntaje_oficial_2do, puntaje_oficial_3er')
            .eq('rodeo_id', ev.rodeo.id)
            .maybeSingle(),
        calcularSituacionesPorRodeo([ev.rodeo.id])
    ]);
    if (rNota.error) throw new Error('notas_rodeo: ' + rNota.error.message);
    if (rMonitor.error) throw new Error('datos_monitor_rodeo: ' + rMonitor.error.message);
    notaRow = rNota.data; datosMonitor = rMonitor.data; situaciones = sit;
    } catch (e) {
        return res.status(500).json({ error: 'No se pudo cargar el detalle de la evaluación: ' + e.message + '. Intenta nuevamente.' });
    }

    // Mismo texto de respaldo tanto si alteró como si no — nunca se presenta
    // como "fundamento de una alteración" cuando resultados_alterados=false
    // (el frontend elige el encabezado según resultado_alterado).
    const textoObservacion = ev.observacion_general?.trim()
        ? ev.observacion_general.trim()
        : 'No existen observaciones disponibles para esta evaluación.';

    // Comparación de puntajes — valores tal cual están registrados, sin
    // recalcular ni interpretar null como 0 (el frontend decide "Sin
    // registro"). Se muestra para cualquier evaluación publicada, haya
    // alterado o no el resultado (punto 7 del requerimiento).
    const puntajes = [
        { lugar: '1er lugar', oficial: datosMonitor?.puntaje_oficial_1er ?? null, revisado: ev.puntaje_analista_1er ?? null },
        { lugar: '2do lugar', oficial: datosMonitor?.puntaje_oficial_2do ?? null, revisado: ev.puntaje_analista_2do ?? null },
        { lugar: '3er lugar', oficial: datosMonitor?.puntaje_oficial_3er ?? null, revisado: ev.puntaje_analista_3er ?? null }
    ];

    res.json({
        rodeo: ev.rodeo,
        categoria: asignacion.categoria_aplicada || null,
        resultado_alterado: !!ev.resultados_alterados,
        nota: notaRow?.nota ?? null,
        situaciones_por_tipo: situaciones.porTipoPorRodeo[ev.rodeo.id] || {},
        situaciones_total:    situaciones.porRodeo[ev.rodeo.id] || 0,
        puntajes,
        observacion_general: textoObservacion
    });
});

module.exports = router;

const express      = require('express');
const router       = express.Router();
const supabase     = require('../../config/supabase');
const multer       = require('multer');
const XLSX         = require('xlsx');
const emailService = require('../../services/emailService');
const { intentarAutoPublicar, generarRevisionResultadoAlterado } = require('../../services/publicacion');
const { soloRolEvaluacion, soloNoComisionTecnica } = require('../../middleware/auth');

// Calcula el próximo día-de-semana a partir de una fecha, con hora específica
function calcFechaLimite(fechaApertura, diaLimiteStr, horaLimiteStr) {
    const DIAS = { lunes:1, martes:2, miercoles:3, jueves:4, viernes:5, sabado:6, domingo:0 };
    const key  = (diaLimiteStr || 'lunes').toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const targetDay = DIAS[key];
    if (targetDay === undefined) return null;

    const apertura   = new Date(fechaApertura);
    let   daysAhead  = ((targetDay - apertura.getDay()) + 7) % 7;
    if (daysAhead === 0) daysAhead = 7; // mismo día → siguiente semana

    const limite = new Date(apertura);
    limite.setDate(limite.getDate() + daysAhead);
    const [h, m] = (horaLimiteStr || '23:59').split(':').map(Number);
    limite.setHours(h, m, 0, 0);
    return limite.toISOString();
}

// Obtiene jurados asignados activos con email para un rodeo
async function getJuradosConEmail(rodeoId) {
    const { data } = await supabase
        .from('asignaciones')
        .select('estado_designacion, usuario:usuarios_pagados!inner(id, nombre_completo, email)')
        .eq('rodeo_id', rodeoId)
        .eq('tipo_persona', 'jurado')
        .eq('estado', 'activo');

    return (data || [])
        .filter(a => a.estado_designacion !== 'rechazado')
        .map(a => a.usuario)
        .filter(Boolean);
}

const uploadExcel = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (file.originalname.match(/\.(xlsx|xls)$/i)) cb(null, true);
        else cb(new Error('Solo se permiten archivos Excel (.xlsx, .xls)'));
    }
});

// POST /:id/abrir — abrir ciclo al jurado
router.post('/:id/abrir', soloNoComisionTecnica, async (req, res) => {
    const { data: ciclo, error: cicloErr } = await supabase
        .from('evaluacion_ciclos')
        .select('*, evaluacion:evaluaciones(id, estado, rodeo_id, rodeo:rodeos(id, club, fecha, asociacion))')
        .eq('id', req.params.id)
        .single();

    if (cicloErr) return res.status(404).json({ error: 'Ciclo no encontrado' });

    const estadosAbribles = ['pendiente_carga', 'cargado', 'sin_casos'];
    if (!estadosAbribles.includes(ciclo.estado)) {
        return res.status(409).json({ error: `No se puede abrir el ciclo desde estado: ${ciclo.estado}` });
    }

    // Leer configuración para plazos
    const { data: cfg, error: errCfg } = await supabase
        .from('evaluacion_configuracion')
        .select('usar_plazo_respuesta, ciclo1_dia_limite, ciclo1_hora_limite, ciclo2_dia_limite, ciclo2_hora_limite, usar_aceptacion_silencio')
        .eq('activo', true)
        .single();
    // P1 (2026-12-08): un error técnico ya no abre el ciclo sin plazo ni
    // aceptación por silencio. Sin configuración activa (PGRST116) = igual que antes.
    if (errCfg && errCfg.code !== 'PGRST116') { console.error('[abrir ciclo] configuración:', errCfg.message); return res.status(500).json({ error: 'No se pudo leer la configuración de plazos. El ciclo no se abrió; intente nuevamente.' }); }

    const now = new Date().toISOString();

    // Calcular fecha_limite_respuesta si está activado
    let fechaLimite = null;
    if (cfg?.usar_plazo_respuesta) {
        const diaKey  = ciclo.numero_ciclo === 1 ? cfg.ciclo1_dia_limite  : cfg.ciclo2_dia_limite;
        const horaKey = ciclo.numero_ciclo === 1 ? cfg.ciclo1_hora_limite : cfg.ciclo2_hora_limite;
        fechaLimite = calcFechaLimite(now, diaKey, horaKey);
    }

    const { data: cicloAct, error: updErr } = await supabase
        .from('evaluacion_ciclos')
        .update({
            estado:                 'abierto',
            fecha_apertura:         now,
            abierto_por:            req.usuario.id,
            fecha_limite_respuesta: fechaLimite,
            updated_at:             now
        })
        .eq('id', req.params.id)
        .select()
        .single();

    if (updErr) return res.status(500).json({ error: updErr.message });

    // Casos cargados → visible_jurado
    await supabase
        .from('evaluacion_casos')
        .update({ estado: 'visible_jurado', updated_at: now })
        .eq('ciclo_id', req.params.id)
        .eq('estado', 'cargado');

    // Evaluacion borrador → en_proceso
    const ev = ciclo.evaluacion;
    if (ev && ev.estado === 'borrador') {
        await supabase
            .from('evaluaciones')
            .update({ estado: 'en_proceso', updated_at: now })
            .eq('id', ev.id);
    }

    await supabase.from('evaluacion_auditoria').insert({
        evaluacion_id: ciclo.evaluacion_id,
        ciclo_id:      req.params.id,
        accion:        'abrir_ciclo',
        detalle:       { numero_ciclo: ciclo.numero_ciclo, fecha_limite_respuesta: fechaLimite },
        actor_id:      req.usuario.id,
        actor_tipo:    'administrador',
        actor_nombre:  req.usuario.nombre,
        ip_address:    req.ip
    });

    // Enviar correos a jurados (no bloquea si falla)
    try {
        const jurados = await getJuradosConEmail(ev.rodeo_id);
        if (jurados.length > 0) {
            await emailService.notificarJuradosCicloAbierto({
                ciclo:         { ...cicloAct, numero_ciclo: ciclo.numero_ciclo },
                rodeo:         ev.rodeo,
                jurados,
                configuracion: cfg
            });
            await supabase
                .from('evaluacion_ciclos')
                .update({ notificacion_enviada_at: new Date().toISOString() })
                .eq('id', req.params.id);
            cicloAct.notificacion_enviada_at = new Date().toISOString();
        }
    } catch (emailErr) {
        console.warn('[ciclos/abrir] Error al enviar notificaciones:', emailErr.message);
    }

    res.json({ ...cicloAct, mensaje: 'Ciclo abierto correctamente' });
});

// POST /:id/reenviar-notificacion — reenviar correo a jurados
router.post('/:id/reenviar-notificacion', soloNoComisionTecnica, async (req, res) => {
    const { data: ciclo, error: cicloErr } = await supabase
        .from('evaluacion_ciclos')
        .select('*, evaluacion:evaluaciones(id, rodeo_id, rodeo:rodeos(id, club, fecha, asociacion))')
        .eq('id', req.params.id)
        .single();

    if (cicloErr) return res.status(404).json({ error: 'Ciclo no encontrado' });
    if (!['abierto', 'en_revision'].includes(ciclo.estado)) {
        return res.status(409).json({ error: `No se puede reenviar notificación en estado: ${ciclo.estado}` });
    }

    const { data: cfg } = await supabase
        .from('evaluacion_configuracion')
        .select('usar_plazo_respuesta, usar_aceptacion_silencio')
        .eq('activo', true)
        .single();

    const ev     = ciclo.evaluacion;
    const jurados = await getJuradosConEmail(ev.rodeo_id);

    if (jurados.length === 0) {
        return res.status(409).json({ error: 'No hay jurados activos con correo para notificar' });
    }

    const resultados = await emailService.notificarJuradosCicloAbierto({
        ciclo:         ciclo,
        rodeo:         ev.rodeo,
        jurados,
        configuracion: cfg
    });

    const now = new Date().toISOString();
    await supabase
        .from('evaluacion_ciclos')
        .update({ notificacion_reenviada_at: now })
        .eq('id', req.params.id);

    await supabase.from('evaluacion_auditoria').insert({
        evaluacion_id: ciclo.evaluacion_id,
        ciclo_id:      req.params.id,
        accion:        'reenviar_notificacion',
        detalle:       { enviados: resultados.filter(r => r.ok).length, total: resultados.length },
        actor_id:      req.usuario.id,
        actor_tipo:    'administrador',
        actor_nombre:  req.usuario.nombre,
        ip_address:    req.ip
    });

    const enviados = resultados.filter(r => r.ok).length;
    res.json({
        mensaje:    `Notificación reenviada a ${enviados} de ${resultados.length} jurado(s)`,
        resultados
    });
});

// POST /:id/reabrir — reabrir ciclo cerrado/en_revision
router.post('/:id/reabrir', soloNoComisionTecnica, async (req, res) => {
    const { motivo } = req.body;

    if (!motivo || !motivo.trim()) {
        return res.status(400).json({ error: 'motivo es obligatorio para reabrir el ciclo' });
    }

    const { data: ciclo, error: cicloErr } = await supabase
        .from('evaluacion_ciclos')
        .select('*, evaluacion:evaluaciones(id, estado, rodeo_id)')
        .eq('id', req.params.id)
        .single();

    if (cicloErr) return res.status(404).json({ error: 'Ciclo no encontrado' });

    const ESTADOS_REABRIBLES = ['cerrado', 'en_revision'];
    if (!ESTADOS_REABRIBLES.includes(ciclo.estado)) {
        return res.status(409).json({
            error: `Solo se puede reabrir un ciclo cerrado o en revisión (actual: ${ciclo.estado})`
        });
    }

    const ev = ciclo.evaluacion;
    if (ev && ['publicado', 'cerrado'].includes(ev.estado)) {
        return res.status(409).json({
            error: `No se puede reabrir el ciclo porque la evaluación está ${ev.estado}`
        });
    }

    const now           = new Date().toISOString();
    const estadoAnterior = ciclo.estado;
    const nuevasReaperturas = (ciclo.cantidad_reaperturas || 0) + 1;

    const { data: cicloAct, error: updErr } = await supabase
        .from('evaluacion_ciclos')
        .update({
            estado:               'abierto',
            fecha_reapertura:     now,
            reabierto_por:        req.usuario.id,
            motivo_reapertura:    motivo.trim(),
            cantidad_reaperturas: nuevasReaperturas,
            updated_at:           now
        })
        .eq('id', req.params.id)
        .select()
        .single();

    if (updErr) return res.status(500).json({ error: updErr.message });

    // Si la evaluación estaba en estados bloqueantes, volver a en_proceso
    if (ev && ['pendiente_aprobacion', 'devuelto'].includes(ev.estado)) {
        await supabase
            .from('evaluaciones')
            .update({ estado: 'en_proceso', updated_at: now })
            .eq('id', ev.id);
    }

    await supabase.from('evaluacion_auditoria').insert({
        evaluacion_id: ciclo.evaluacion_id,
        ciclo_id:      req.params.id,
        accion:        'reabrir_ciclo',
        detalle: {
            numero_ciclo:    ciclo.numero_ciclo,
            estado_anterior: estadoAnterior,
            estado_nuevo:    'abierto',
            motivo:          motivo.trim(),
            reapertura_n:    nuevasReaperturas
        },
        actor_id:     req.usuario.id,
        actor_tipo:   'administrador',
        actor_nombre: req.usuario.nombre,
        ip_address:   req.ip
    });

    res.json({ ...cicloAct, mensaje: 'Ciclo reabierto correctamente' });
});

// POST /:id/abrir-sin-casos — abrir ciclo sin casos (solo modo descuento_automatico)
router.post('/:id/abrir-sin-casos', soloNoComisionTecnica, async (req, res) => {
    const { comentario_sin_casos } = req.body;

    if (!comentario_sin_casos || !comentario_sin_casos.trim()) {
        return res.status(400).json({ error: 'comentario_sin_casos es obligatorio' });
    }
    if (comentario_sin_casos.trim().length > 500) {
        return res.status(400).json({ error: 'El comentario no puede superar 500 caracteres' });
    }

    const { data: ciclo, error: cicloErr } = await supabase
        .from('evaluacion_ciclos')
        .select('*, evaluacion:evaluaciones(id, estado, rodeo_id, modo_flujo, rodeo:rodeos(id, club, fecha, asociacion))')
        .eq('id', req.params.id)
        .single();

    if (cicloErr) return res.status(404).json({ error: 'Ciclo no encontrado' });

    if (ciclo.evaluacion?.modo_flujo !== 'descuento_automatico') {
        return res.status(409).json({ error: 'Esta función solo está disponible en evaluaciones con modo Descuento Automático' });
    }

    if (ciclo.estado !== 'pendiente_carga') {
        return res.status(409).json({ error: `Solo se puede abrir sin casos desde estado pendiente_carga (actual: ${ciclo.estado})` });
    }

    const { count } = await supabase
        .from('evaluacion_casos')
        .select('id', { count: 'exact', head: true })
        .eq('ciclo_id', req.params.id);

    if ((count || 0) > 0) {
        return res.status(409).json({ error: 'El ciclo ya tiene casos cargados; use el flujo normal de apertura' });
    }

    const now = new Date().toISOString();

    const { data: cfg, error: errCfg } = await supabase
        .from('evaluacion_configuracion')
        .select('usar_plazo_respuesta, ciclo1_dia_limite, ciclo1_hora_limite, ciclo2_dia_limite, ciclo2_hora_limite, usar_aceptacion_silencio')
        .eq('activo', true)
        .single();
    // P1 (2026-12-08): un error técnico ya no abre el ciclo sin plazo ni
    // aceptación por silencio. Sin configuración activa (PGRST116) = igual que antes.
    if (errCfg && errCfg.code !== 'PGRST116') { console.error('[abrir ciclo] configuración:', errCfg.message); return res.status(500).json({ error: 'No se pudo leer la configuración de plazos. El ciclo no se abrió; intente nuevamente.' }); }

    let fechaLimite = null;
    if (cfg?.usar_plazo_respuesta) {
        const diaKey  = ciclo.numero_ciclo === 1 ? cfg.ciclo1_dia_limite  : cfg.ciclo2_dia_limite;
        const horaKey = ciclo.numero_ciclo === 1 ? cfg.ciclo1_hora_limite : cfg.ciclo2_hora_limite;
        fechaLimite = calcFechaLimite(now, diaKey, horaKey);
    }

    const { data: cicloAct, error: updErr } = await supabase
        .from('evaluacion_ciclos')
        .update({
            estado:                 'abierto',
            es_ciclo_sin_casos:     true,
            comentario_sin_casos:   comentario_sin_casos.trim(),
            abierto_sin_casos_por:  req.usuario.id,
            abierto_sin_casos_en:   now,
            fecha_apertura:         now,
            abierto_por:            req.usuario.id,
            fecha_limite_respuesta: fechaLimite,
            updated_at:             now
        })
        .eq('id', req.params.id)
        .select()
        .single();

    if (updErr) return res.status(500).json({ error: updErr.message });

    const ev = ciclo.evaluacion;
    if (ev && ev.estado === 'borrador') {
        await supabase
            .from('evaluaciones')
            .update({ estado: 'en_proceso', updated_at: now })
            .eq('id', ev.id);
    }

    await supabase.from('evaluacion_auditoria').insert({
        evaluacion_id: ciclo.evaluacion_id,
        ciclo_id:      req.params.id,
        accion:        'abrir_ciclo_sin_casos',
        detalle:       { numero_ciclo: ciclo.numero_ciclo, comentario_sin_casos: comentario_sin_casos.trim() },
        actor_id:      req.usuario.id,
        actor_tipo:    'administrador',
        actor_nombre:  req.usuario.nombre,
        ip_address:    req.ip
    });

    try {
        const jurados = await getJuradosConEmail(ev.rodeo_id);
        if (jurados.length > 0) {
            await emailService.notificarJuradosCicloAbierto({
                ciclo:         { ...cicloAct, numero_ciclo: ciclo.numero_ciclo },
                rodeo:         ev.rodeo,
                jurados,
                configuracion: cfg
            });
            await supabase
                .from('evaluacion_ciclos')
                .update({ notificacion_enviada_at: new Date().toISOString() })
                .eq('id', req.params.id);
        }
    } catch (emailErr) {
        console.warn('[ciclos/abrir-sin-casos] Error al enviar notificaciones:', emailErr.message);
    }

    res.json({ ...cicloAct, mensaje: 'Ciclo abierto sin casos' });
});

// POST /:id/habilitar-respuesta-jurado — solo admin pleno
// Elimina sin_respuesta del ciclo, resetea casos a visible_jurado y reabre el ciclo
router.post('/:id/habilitar-respuesta-jurado', soloRolEvaluacion(), async (req, res) => {
    const { motivo } = req.body;

    const { data: ciclo, error: cicloErr } = await supabase
        .from('evaluacion_ciclos')
        .select('*, evaluacion:evaluaciones(id, estado)')
        .eq('id', req.params.id)
        .single();

    if (cicloErr || !ciclo) return res.status(404).json({ error: 'Ciclo no encontrado' });

    if (!['cerrado', 'en_revision'].includes(ciclo.estado)) {
        return res.status(409).json({
            error: `Solo se puede habilitar respuesta en un ciclo cerrado o en revisión (actual: ${ciclo.estado})`
        });
    }

    const ev = ciclo.evaluacion;
    if (ev && ['publicado', 'cerrado'].includes(ev.estado)) {
        return res.status(409).json({
            error: `No se puede modificar el ciclo porque la evaluación está ${ev.estado}`
        });
    }

    // Obtener todos los casos del ciclo
    const { data: casosTodos, error: casosErr } = await supabase
        .from('evaluacion_casos')
        .select('*')
        .eq('ciclo_id', req.params.id);

    if (casosErr) return res.status(500).json({ error: casosErr.message });

    // Migración 103: nunca se reabren (ni se les borra la resolución) los casos
    // con decisión de la Comisión o decisión administrativa excepcional, ni los
    // derivados a la Comisión aún pendientes — esas decisiones no se deshacen
    // en silencio al habilitar de nuevo las respuestas del jurado.
    const casos = (casosTodos || []).filter(c =>
        !c.decision_comision && !c.decision_admin_excepcional &&
        !(c.estado === 'derivado_comision' && c.decision_analista === 'derivar_comision'));

    const casoIds = (casos || []).map(c => c.id);

    let casosReseteados = 0;

    if (casoIds.length > 0) {
        // Eliminar registros sin_respuesta de estos casos
        await supabase
            .from('evaluacion_respuestas_jurado')
            .delete()
            .in('caso_id', casoIds)
            .eq('decision', 'sin_respuesta');

        // Para cada caso, verificar si quedan respuestas reales (acepta/rechaza)
        // Si no quedan → resetear a visible_jurado
        for (const casoId of casoIds) {
            const { count } = await supabase
                .from('evaluacion_respuestas_jurado')
                .select('id', { count: 'exact', head: true })
                .eq('caso_id', casoId)
                .in('decision', ['acepta', 'rechaza']);

            if ((count || 0) === 0) {
                await supabase
                    .from('evaluacion_casos')
                    .update({
                        estado:              'visible_jurado',
                        resolucion_final:    null,
                        estado_consolidado:  null,
                        updated_at:          new Date().toISOString()
                    })
                    .eq('id', casoId);
                casosReseteados++;
            }
        }
    }

    const now             = new Date().toISOString();
    const estadoAnterior  = ciclo.estado;

    const { data: cicloAct, error: updErr } = await supabase
        .from('evaluacion_ciclos')
        .update({ estado: 'abierto', updated_at: now })
        .eq('id', req.params.id)
        .select()
        .single();

    if (updErr) return res.status(500).json({ error: updErr.message });

    // Si la evaluación estaba en estados bloqueantes, volver a en_proceso
    if (ev && ['pendiente_aprobacion', 'devuelto'].includes(ev.estado)) {
        await supabase
            .from('evaluaciones')
            .update({ estado: 'en_proceso', updated_at: now })
            .eq('id', ev.id);
    }

    await supabase.from('evaluacion_auditoria').insert({
        evaluacion_id: ciclo.evaluacion_id,
        ciclo_id:      req.params.id,
        accion:        'habilitar_respuesta_jurado',
        detalle: {
            numero_ciclo:     ciclo.numero_ciclo,
            estado_anterior:  estadoAnterior,
            estado_nuevo:     'abierto',
            casos_reseteados: casosReseteados,
            motivo:           (motivo || '').trim() || null
        },
        actor_id:     req.usuario.id,
        actor_tipo:   'administrador',
        actor_nombre: req.usuario.nombre,
        ip_address:   req.ip
    });

    res.json({
        ...cicloAct,
        mensaje:          `Respuesta del jurado habilitada. ${casosReseteados} caso(s) reseteado(s).`,
        casos_reseteados: casosReseteados
    });
});

// POST /:id/cerrar — cerrar ciclo manualmente
// Cierre NORMAL de un ciclo (mismo procedimiento de siempre). Extraído como
// función con nombre (cuerpo sin cambios) para que el CIERRE EXCEPCIONAL —
// ADMINISTRADOR cierre ciclos exactamente con estas mismas reglas.
async function cerrarCicloNormal(req, res) {
    const { motivo_cierre } = req.body;

    const { data: ciclo, error: cicloErr } = await supabase
        .from('evaluacion_ciclos')
        .select('*, evaluacion:evaluaciones(id, rodeo_id, modo_flujo)')
        .eq('id', req.params.id)
        .single();

    if (cicloErr) return res.status(404).json({ error: 'Ciclo no encontrado' });
    if (ciclo.estado !== 'abierto') {
        return res.status(409).json({ error: `El ciclo debe estar abierto para cerrarlo (actual: ${ciclo.estado})` });
    }

    const now       = new Date().toISOString();
    const modoFlujo = ciclo.evaluacion?.modo_flujo || 'apelacion_jurado';

    // ── Modo descuento automático: resolver sin votación ─────────────────────
    if (modoFlujo === 'descuento_automatico') {
        // Bloquear si hay casos derivados a Comisión Técnica sin resolver
        const { count: derivadosPendientes, error: errDerivados } = await supabase
            .from('evaluacion_casos')
            .select('id', { count: 'exact', head: true })
            .eq('ciclo_id', req.params.id)
            .eq('estado', 'derivado_comision');
        // P1 (2026-12-08): antes, un error aquí permitía cerrar el ciclo con
        // situaciones derivadas a la Comisión pendientes.
        if (errDerivados) { console.error('[cerrar ciclo] derivados a Comisión:', errDerivados.message); return res.status(500).json({ error: 'No se pudo verificar si hay situaciones derivadas a la Comisión Técnica. El ciclo no se cerró; intente nuevamente.' }); }
        if (derivadosPendientes > 0) {
            return res.status(409).json({
                error: 'No se puede cerrar el ciclo porque existen situaciones derivadas a Comisión Técnica pendientes de resolución.'
            });
        }

        const { data: casosVisiblesDA, error: errVisiblesDA } = await supabase
            .from('evaluacion_casos')
            .select('id, tipo_caso, descuento_puntos')
            .eq('ciclo_id', req.params.id)
            .eq('estado', 'visible_jurado');
        // P1: antes, un error aquí cerraba el ciclo sin resolver sus casos.
        if (errVisiblesDA) { console.error('[cerrar ciclo] casos visibles:', errVisiblesDA.message); return res.status(500).json({ error: 'No se pudieron leer los casos del ciclo. El ciclo no se cerró; intente nuevamente.' }); }

        for (const caso of (casosVisiblesDA || [])) {
            let resolucion_final;
            if (caso.descuento_puntos === 0 || caso.tipo_caso === 'informativo') {
                resolucion_final = 'sin_descuento';
            } else {
                resolucion_final = caso.tipo_caso === 'interpretativa'
                    ? 'interpretativa_confirmada'
                    : 'reglamentaria_confirmada';
            }
            const { error: errResolverDA } = await supabase
                .from('evaluacion_casos')
                .update({ estado: 'resuelto', estado_consolidado: null, resolucion_final, updated_at: now })
                .eq('id', caso.id);
            // P0 (2026-12-08): una escritura fallida nunca da paso al cierre del ciclo.
            if (errResolverDA) { console.error('[cerrar ciclo] resolver caso', caso.id, errResolverDA.message); return res.status(500).json({ error: 'No se pudo actualizar uno de los casos. El ciclo no se cerró; los casos ya actualizados quedaron correctos y puede reintentar el cierre.' }); }
        }

        // Generar registros de cierre para jurados que no comentaron (solo ciclos con casos)
        if (!ciclo.es_ciclo_sin_casos) {
            const { data: juradoAsigsDA } = await supabase
                .from('asignaciones')
                .select('id, usuarios_pagados!inner(tipo_persona)')
                .eq('rodeo_id', ciclo.evaluacion.rodeo_id)
                .eq('estado', 'activo')
                .neq('estado_designacion', 'rechazado')
                .eq('tipo_persona', 'jurado'); // función con la que participó en ESA designación (no la vigente)

            const juradoIdsDA = (juradoAsigsDA || []).map(a => a.id);
            if (juradoIdsDA.length > 0) {
                const { data: comentExistentes } = await supabase
                    .from('evaluacion_comentarios_jurado_ciclo')
                    .select('asignacion_id')
                    .eq('ciclo_id', req.params.id);

                const yaComentaron  = new Set((comentExistentes || []).map(c => c.asignacion_id));
                const sinComentario = juradoIdsDA.filter(id => !yaComentaron.has(id));

                if (sinComentario.length > 0) {
                    await supabase.from('evaluacion_comentarios_jurado_ciclo').insert(
                        sinComentario.map(asignacion_id => ({
                            evaluacion_id: ciclo.evaluacion_id,
                            ciclo_id:      req.params.id,
                            asignacion_id,
                            comentario:    '(Sin comentario al cierre)',
                            estado:        'generado_por_cierre',
                            enviado_en:    now
                        }))
                    );
                }
            }
        }

        const { data: cicloActDA, error: updErrDA } = await supabase
            .from('evaluacion_ciclos')
            .update({
                estado:        'cerrado',
                fecha_cierre:  now,
                cerrado_por:   req.usuario.id,
                motivo_cierre: motivo_cierre || null,
                updated_at:    now
            })
            .eq('id', req.params.id)
            .select()
            .single();

        if (updErrDA) return res.status(500).json({ error: updErrDA.message });

        await supabase.from('evaluacion_auditoria').insert({
            evaluacion_id: ciclo.evaluacion_id,
            ciclo_id:      req.params.id,
            accion:        'cerrar_ciclo_manual',
            detalle:       { numero_ciclo: ciclo.numero_ciclo, motivo_cierre: motivo_cierre || null, modo_flujo: 'descuento_automatico' },
            actor_id:      req.usuario.id,
            actor_tipo:    'administrador',
            actor_nombre:  req.usuario.nombre,
            ip_address:    req.ip
        });

        // Migración 103: al cerrar el Ciclo 1 con resultados alterados nace la
        // revisión obligatoria de la Comisión (idempotente).
        if (ciclo.numero_ciclo === 1) await generarRevisionResultadoAlterado(ciclo.evaluacion_id, req.usuario.id, 'cierre_ciclo_1');
        await intentarAutoPublicar(ciclo.evaluacion_id, req.usuario.id, req.usuario.nombre, req.ip);
        return res.json(cicloActDA);
    }

    // ── Modo apelación jurado (legacy) ─────────────────────────────────────────
    // Contar total de casos del ciclo
    const { count: totalCasos, error: errTotalCasos } = await supabase
        .from('evaluacion_casos')
        .select('id', { count: 'exact', head: true })
        .eq('ciclo_id', req.params.id);
    if (errTotalCasos) { console.error('[cerrar ciclo] total de casos:', errTotalCasos.message); return res.status(500).json({ error: 'No se pudieron leer los casos del ciclo. El ciclo no se cerró; intente nuevamente.' }); }

    // Obtener casos aún visible_jurado (incluye descuento_puntos para sin_respuesta)
    const { data: casosVisibles, error: errVisibles } = await supabase
        .from('evaluacion_casos')
        .select('id, tipo_caso, descuento_puntos')
        .eq('ciclo_id', req.params.id)
        .eq('estado', 'visible_jurado');
    // P1: antes, un error aquí dejaba el ciclo "en revisión" con casos aún visibles.
    if (errVisibles) { console.error('[cerrar ciclo] casos visibles:', errVisibles.message); return res.status(500).json({ error: 'No se pudieron leer los casos del ciclo. El ciclo no se cerró; intente nuevamente.' }); }

    if (casosVisibles && casosVisibles.length > 0) {
        // Jurados activos del rodeo
        const { data: juradoAsigs, error: errJurados } = await supabase
            .from('asignaciones')
            .select('id, usuarios_pagados!inner(tipo_persona)')
            .eq('rodeo_id', ciclo.evaluacion.rodeo_id)
            .eq('estado', 'activo')
            .neq('estado_designacion', 'rechazado')
            .eq('tipo_persona', 'jurado'); // función con la que participó en ESA designación (no la vigente)
        // P0 (2026-12-08): antes, si esta lectura fallaba, no había jurados y cada
        // caso se resolvía como "aceptado" (descuento confirmado) ignorando los
        // rechazos reales. Se detiene ANTES de cualquier escritura.
        if (errJurados) { console.error('[cerrar ciclo] jurados del rodeo:', errJurados.message); return res.status(500).json({ error: 'No se pudieron leer los jurados del rodeo. El ciclo no se cerró; intente nuevamente.' }); }

        const juradoIds    = (juradoAsigs || []).map(a => a.id);
        const totalJurados = juradoIds.length;
        const casoIds      = casosVisibles.map(c => c.id);

        // Batch: todas las respuestas existentes para estos casos
        const { data: todasRespuestas, error: errRespuestas } = juradoIds.length > 0
            ? await supabase
                .from('evaluacion_respuestas_jurado')
                .select('caso_id, asignacion_id, decision')
                .in('caso_id', casoIds)
                .in('asignacion_id', juradoIds)
            : { data: [], error: null };
        // P0 (2026-12-08): antes, si esta lectura fallaba, todos los casos se
        // trataban como "sin respuestas" y se resolvían ignorando los rechazos.
        if (errRespuestas) { console.error('[cerrar ciclo] respuestas de los jurados:', errRespuestas.message); return res.status(500).json({ error: 'No se pudieron leer las respuestas de los jurados. El ciclo no se cerró; intente nuevamente.' }); }

        const respPorCaso = {};
        for (const r of (todasRespuestas || [])) {
            (respPorCaso[r.caso_id] = respPorCaso[r.caso_id] || []).push(r);
        }

        // Insertar sin_respuesta para jurados que no respondieron
        const sinRespInserts = [];
        for (const caso of casosVisibles) {
            const resps = respPorCaso[caso.id] || [];
            const yaRespondieron = new Set(resps.map(r => r.asignacion_id));
            for (const asig_id of juradoIds) {
                if (!yaRespondieron.has(asig_id)) {
                    sinRespInserts.push({
                        caso_id:         caso.id,
                        asignacion_id:   asig_id,
                        decision:        'sin_respuesta',
                        descuento_final: caso.descuento_puntos ?? 0,
                        created_at:      now
                    });
                }
            }
        }
        if (sinRespInserts.length > 0) {
            const { error: errSinResp } = await supabase.from('evaluacion_respuestas_jurado').insert(sinRespInserts);
            // P0 (2026-12-08): sin estos registros no se actualiza ningún caso.
            if (errSinResp) { console.error('[cerrar ciclo] registrar sin respuesta:', errSinResp.message); return res.status(500).json({ error: 'No se pudieron registrar las respuestas faltantes. El ciclo no se cerró; intente nuevamente.' }); }
        }

        // Actualizar estado de cada caso
        for (const caso of casosVisibles) {
            const resps  = respPorCaso[caso.id] || [];
            const acepta  = resps.filter(x => x.decision === 'acepta').length;
            const rechaza = resps.filter(x => x.decision === 'rechaza').length;

            // Si no hubo ninguna respuesta real (todos sin_respuesta) → auto-resolver
            if (acepta === 0 && rechaza === 0 && totalJurados > 0) {
                let resolucion_final;
                if (caso.descuento_puntos === 0 || caso.tipo_caso === 'informativo') {
                    resolucion_final = 'sin_descuento';
                } else {
                    resolucion_final = caso.tipo_caso === 'interpretativa'
                        ? 'interpretativa_confirmada'
                        : 'reglamentaria_confirmada';
                }
                const { error: errUpdInc } = await supabase
                    .from('evaluacion_casos')
                    .update({ estado: 'resuelto', estado_consolidado: 'incompleto', resolucion_final, updated_at: now })
                    .eq('id', caso.id);
                if (errUpdInc) { console.error('[cerrar ciclo] resolver caso', caso.id, errUpdInc.message); return res.status(500).json({ error: 'No se pudo actualizar uno de los casos. El ciclo no se cerró; los casos ya actualizados quedaron correctos y puede reintentar el cierre.' }); }
                continue;
            }

            // Si solo hay acepta (ningún rechazo) → el fallo fue aceptado por todos → auto-resolver
            if (rechaza === 0) {
                let resolucion_final;
                if (caso.descuento_puntos === 0 || caso.tipo_caso === 'informativo') {
                    resolucion_final = 'sin_descuento';
                } else {
                    resolucion_final = caso.tipo_caso === 'interpretativa'
                        ? 'interpretativa_confirmada'
                        : 'reglamentaria_confirmada';
                }
                const { error: errUpdAcep } = await supabase
                    .from('evaluacion_casos')
                    .update({ estado: 'resuelto', estado_consolidado: 'aceptado', resolucion_final, updated_at: now })
                    .eq('id', caso.id);
                if (errUpdAcep) { console.error('[cerrar ciclo] resolver caso', caso.id, errUpdAcep.message); return res.status(500).json({ error: 'No se pudo actualizar uno de los casos. El ciclo no se cerró; los casos ya actualizados quedaron correctos y puede reintentar el cierre.' }); }
                continue;
            }

            // Caso con al menos un rechazo → requiere revisión del analista
            let estado_consolidado = 'pendiente';
            if (totalJurados > 0) {
                if (acepta + rechaza < totalJurados) {
                    estado_consolidado = 'incompleto';
                } else if (rechaza > acepta) {
                    estado_consolidado = 'rechazado';
                } else {
                    estado_consolidado = 'aceptado';
                }
            }

            const { error: errUpdPend } = await supabase
                .from('evaluacion_casos')
                .update({ estado: 'pendiente_analista', estado_consolidado, updated_at: now })
                .eq('id', caso.id);
            if (errUpdPend) { console.error('[cerrar ciclo] caso a revisión', caso.id, errUpdPend.message); return res.status(500).json({ error: 'No se pudo actualizar uno de los casos. El ciclo no se cerró; los casos ya actualizados quedaron correctos y puede reintentar el cierre.' }); }
        }
    }

    // Cerrar directamente si no quedan casos en pendiente_analista
    const { count: pendientesAnalista, error: errPendAnalista } = await supabase
        .from('evaluacion_casos')
        .select('id', { count: 'exact', head: true })
        .eq('ciclo_id', req.params.id)
        .eq('estado', 'pendiente_analista');
    // P1: el estado del ciclo depende de este conteo; ante un error no se decide.
    // (Los casos ya actualizados quedan correctos; repetir el cierre lo completa.)
    if (errPendAnalista) { console.error('[cerrar ciclo] pendientes de analista:', errPendAnalista.message); return res.status(500).json({ error: 'No se pudo verificar los casos pendientes del analista. El ciclo no se cerró; intente nuevamente.' }); }

    const estadoCiclo = (totalCasos === 0 || pendientesAnalista === 0) ? 'cerrado' : 'en_revision';

    const { data: cicloAct, error: updErr } = await supabase
        .from('evaluacion_ciclos')
        .update({
            estado:        estadoCiclo,
            fecha_cierre:  now,
            cerrado_por:   req.usuario.id,
            motivo_cierre: motivo_cierre || null,
            updated_at:    now
        })
        .eq('id', req.params.id)
        .select()
        .single();

    if (updErr) return res.status(500).json({ error: updErr.message });

    await supabase.from('evaluacion_auditoria').insert({
        evaluacion_id: ciclo.evaluacion_id,
        ciclo_id:      req.params.id,
        accion:        'cerrar_ciclo_manual',
        detalle:       { numero_ciclo: ciclo.numero_ciclo, motivo_cierre: motivo_cierre || null },
        actor_id:      req.usuario.id,
        actor_tipo:    'administrador',
        actor_nombre:  req.usuario.nombre,
        ip_address:    req.ip
    });

    // Si el ciclo quedó completamente cerrado, intentar auto-publicar la evaluación
    if (estadoCiclo === 'cerrado') {
        // Migración 103: revisión de resultados alterados al cerrar el Ciclo 1.
        if (ciclo.numero_ciclo === 1) await generarRevisionResultadoAlterado(ciclo.evaluacion_id, req.usuario.id, 'cierre_ciclo_1');
        await intentarAutoPublicar(
            ciclo.evaluacion_id,
            req.usuario.id,
            req.usuario.nombre,
            req.ip
        );
    }

    res.json(cicloAct);
}
router.post('/:id/cerrar', soloNoComisionTecnica, cerrarCicloNormal);

// Ejecuta el cierre normal desde código (sin HTTP) y devuelve { status, body }.
function cerrarCicloInterno({ cicloId, usuario, motivo_cierre = null, ip = null }) {
    return new Promise((resolve, reject) => {
        const req = { params: { id: cicloId }, body: { motivo_cierre }, usuario, ip };
        const res = {
            statusCode: 200,
            status(c) { this.statusCode = c; return this; },
            json(b) { resolve({ status: this.statusCode, body: b }); return this; }
        };
        cerrarCicloNormal(req, res).catch(reject);
    });
}

async function getDescuentos() {
    const { data } = await supabase
        .from('evaluacion_configuracion')
        .select('descuento_interpretativa, descuento_reglamentaria, descuento_informativo')
        .eq('activo', true)
        .single();
    return {
        interpretativa: data?.descuento_interpretativa ?? 1,
        reglamentaria:  data?.descuento_reglamentaria  ?? 1,
        informativo:    data?.descuento_informativo    ?? 0
    };
}

// POST /:id/casos — agregar caso al ciclo
router.post('/:id/casos', soloNoComisionTecnica, async (req, res) => {
    const { tipo_caso, descripcion, video_url } = req.body;

    if (!tipo_caso || !['interpretativa', 'reglamentaria', 'informativo'].includes(tipo_caso)) {
        return res.status(400).json({ error: 'tipo_caso inválido (interpretativa|reglamentaria|informativo)' });
    }

    const { data: ciclo, error: cicloErr } = await supabase
        .from('evaluacion_ciclos')
        .select('id, numero_ciclo, evaluacion_id, estado, max_casos')
        .eq('id', req.params.id)
        .single();

    if (cicloErr) return res.status(404).json({ error: 'Ciclo no encontrado' });
    // Nota: tipo 'informativo' (Conceptual/Sin descuento) está permitido en ambos ciclos.

    const { count } = await supabase
        .from('evaluacion_casos')
        .select('id', { count: 'exact', head: true })
        .eq('ciclo_id', req.params.id);

    if (ciclo.max_casos && (count || 0) >= ciclo.max_casos) {
        return res.status(409).json({ error: `El ciclo ya tiene el máximo de casos permitidos (${ciclo.max_casos})` });
    }

    const numero_caso = (count || 0) + 1;
    const _desc = await getDescuentos();
    const descuento_puntos = _desc[tipo_caso] ?? 0;

    const { data: caso, error: casoErr } = await supabase
        .from('evaluacion_casos')
        .insert({
            ciclo_id:        req.params.id,
            evaluacion_id:   ciclo.evaluacion_id,
            numero_caso,
            tipo_caso,
            descuento_puntos,
            descripcion:     descripcion || null,
            video_url:       video_url || null,
            cargado_por:     req.usuario.id,
            estado:          ciclo.estado === 'abierto' ? 'visible_jurado' : 'cargado'
        })
        .select()
        .single();

    if (casoErr) return res.status(500).json({ error: casoErr.message });

    if (['pendiente_carga', 'sin_casos'].includes(ciclo.estado)) {
        await supabase
            .from('evaluacion_ciclos')
            .update({ estado: 'cargado', updated_at: new Date().toISOString() })
            .eq('id', req.params.id);
    }

    await supabase.from('evaluacion_auditoria').insert({
        evaluacion_id: ciclo.evaluacion_id,
        ciclo_id:      req.params.id,
        caso_id:       caso.id,
        accion:        'cargar_caso',
        detalle:       { tipo_caso, numero_caso },
        actor_id:      req.usuario.id,
        actor_tipo:    'administrador',
        actor_nombre:  req.usuario.nombre,
        ip_address:    req.ip
    });

    res.status(201).json(caso);
});

// GET /:id/plantilla — descargar plantilla Excel para carga masiva
router.get('/:id/plantilla', async (req, res) => {
    try {
        const ExcelJS = require('exceljs');
        const wb = new ExcelJS.Workbook();
        const ws = wb.addWorksheet('Casos');

        ws.columns = [
            { header: 'ciclo',        key: 'ciclo',        width: 8  },
            { header: 'numero_caso',  key: 'numero_caso',  width: 14 },
            { header: 'tipo_caso',    key: 'tipo_caso',    width: 18 },
            { header: 'descripcion',  key: 'descripcion',  width: 40 },
            { header: 'url_video',    key: 'url_video',    width: 30 },
        ];

        ws.addRow({ ciclo: 1, numero_caso: 1, tipo_caso: 'interpretativa', descripcion: 'Ejemplo descripción', url_video: '' });
        ws.addRow({ ciclo: 1, numero_caso: 2, tipo_caso: 'reglamentaria',  descripcion: 'Ejemplo descripción', url_video: 'https://...' });
        ws.addRow({ ciclo: 1, numero_caso: 3, tipo_caso: 'informativo',    descripcion: 'Conceptual (sin descuento, válido en ciclo 1 y 2)', url_video: '' });

        res.setHeader('Content-Disposition', 'attachment; filename="plantilla_casos.xlsx"');
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        await wb.xlsx.write(res);
        res.end();
    } catch (e) {
        console.error('[plantilla] error:', e);
        res.status(500).json({ error: 'Error al generar plantilla: ' + e.message });
    }
});

// POST /:id/importar — importar casos desde Excel (?preview=true para previsualizar sin insertar)
router.post('/:id/importar', soloNoComisionTecnica, uploadExcel.single('archivo'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No se recibió archivo' });

    const preview = req.query.preview === 'true';

    const { data: ciclo, error: cicloErr } = await supabase
        .from('evaluacion_ciclos')
        .select('id, numero_ciclo, evaluacion_id, estado, max_casos')
        .eq('id', req.params.id)
        .single();

    if (cicloErr) return res.status(404).json({ error: 'Ciclo no encontrado' });
    // Permite importar en estado abierto (casos se crean como visible_jurado)
    if (['cerrado', 'en_revision'].includes(ciclo.estado)) {
        return res.status(409).json({ error: `No se pueden cargar casos en estado: ${ciclo.estado}` });
    }

    // Parse Excel
    let filas;
    try {
        const wb  = XLSX.read(req.file.buffer, { type: 'buffer' });
        const ws  = wb.Sheets[wb.SheetNames[0]];
        filas = XLSX.utils.sheet_to_json(ws, { defval: '' });
    } catch (e) {
        return res.status(400).json({ error: 'No se pudo leer el archivo Excel: ' + e.message });
    }

    if (!filas || filas.length === 0) return res.status(400).json({ error: 'El archivo está vacío' });

    // Números de caso ya existentes
    const { data: existentes } = await supabase
        .from('evaluacion_casos')
        .select('numero_caso')
        .eq('ciclo_id', req.params.id);
    const numerosExistentes = new Set((existentes || []).map(c => Number(c.numero_caso)));

    const { count: totalActual } = await supabase
        .from('evaluacion_casos')
        .select('id', { count: 'exact', head: true })
        .eq('ciclo_id', req.params.id);

    const TIPOS_VALIDOS   = ['interpretativa', 'reglamentaria', 'informativo'];
    const DESCUENTO_EXCEL = await getDescuentos();
    const errores = [];
    const filasValidas = [];
    const numerosEnArchivo = new Set();

    for (let i = 0; i < filas.length; i++) {
        const f    = filas[i];
        const fila = i + 2;

        const tipo_caso   = String(f.tipo_caso   || '').trim().toLowerCase();
        const numero_caso = parseInt(f.numero_caso);
        const descripcion = String(f.descripcion || '').trim() || null;
        const url_video   = String(f.url_video   || '').trim() || null;

        if (!tipo_caso || !TIPOS_VALIDOS.includes(tipo_caso)) {
            errores.push({ fila, error: `tipo_caso inválido: "${f.tipo_caso}" (valores válidos: interpretativa, reglamentaria, informativo)` });
            continue;
        }
        if (isNaN(numero_caso) || numero_caso < 1) {
            errores.push({ fila, error: `numero_caso inválido: "${f.numero_caso}" (debe ser número >= 1)` });
            continue;
        }
        // Nota: tipo 'informativo' (Conceptual/Sin descuento) está permitido en ambos ciclos.
        if (numerosExistentes.has(numero_caso)) {
            errores.push({ fila, error: `numero_caso ${numero_caso} ya existe en este ciclo` });
            continue;
        }
        if (numerosEnArchivo.has(numero_caso)) {
            errores.push({ fila, error: `numero_caso ${numero_caso} duplicado en el archivo` });
            continue;
        }

        numerosEnArchivo.add(numero_caso);
        filasValidas.push({
            numero_caso,
            tipo_caso,
            descuento_puntos: DESCUENTO_EXCEL[tipo_caso],
            descripcion,
            video_url: url_video
        });
    }

    if (ciclo.max_casos && ((totalActual || 0) + filasValidas.length) > ciclo.max_casos) {
        return res.status(409).json({
            error: `Se superaría el máximo de ${ciclo.max_casos} casos (actuales: ${totalActual || 0}, a importar: ${filasValidas.length})`,
            errores
        });
    }

    if (preview) {
        return res.json({ filas_validas: filasValidas, errores, total: filas.length });
    }

    if (filasValidas.length === 0) {
        return res.status(400).json({ error: 'No hay filas válidas para importar', errores });
    }

    const ahora   = new Date().toISOString();
    const inserts = filasValidas.map(v => ({
        ciclo_id:         req.params.id,
        evaluacion_id:    ciclo.evaluacion_id,
        numero_caso:      v.numero_caso,
        tipo_caso:        v.tipo_caso,
        descuento_puntos: v.descuento_puntos,
        descripcion:      v.descripcion,
        video_url:        v.video_url,
        cargado_por:      req.usuario.id,
        estado:           ciclo.estado === 'abierto' ? 'visible_jurado' : 'cargado'
    }));

    const { data: insertados, error: insErr } = await supabase
        .from('evaluacion_casos')
        .insert(inserts)
        .select();

    if (insErr) return res.status(500).json({ error: insErr.message });

    if (['pendiente_carga', 'sin_casos'].includes(ciclo.estado) && insertados.length > 0) {
        await supabase
            .from('evaluacion_ciclos')
            .update({ estado: 'cargado', updated_at: ahora })
            .eq('id', req.params.id);
    }

    await supabase.from('evaluacion_auditoria').insert({
        evaluacion_id: ciclo.evaluacion_id,
        ciclo_id:      req.params.id,
        accion:        'importar_casos_excel',
        detalle:       { insertados: insertados.length, errores_omitidos: errores.length },
        actor_id:      req.usuario.id,
        actor_tipo:    'administrador',
        actor_nombre:  req.usuario.nombre,
        ip_address:    req.ip
    });

    res.json({
        mensaje:    `${insertados.length} caso(s) importado(s) correctamente`,
        insertados: insertados.length,
        errores
    });
});

// GET /:id/comentarios-jurado — obtener comentarios de jurados por ciclo (modo descuento_automatico)
router.get('/:id/comentarios-jurado', async (req, res) => {
    const { data: comentarios, error } = await supabase
        .from('evaluacion_comentarios_jurado_ciclo')
        .select(`
            id, comentario, estado, enviado_en,
            asignacion:asignaciones!asignacion_id(
                id,
                usuarios_pagados(id, nombre_completo, categoria)
            )
        `)
        .eq('ciclo_id', req.params.id)
        .order('enviado_en');

    if (error) return res.status(500).json({ error: error.message });

    const resultado = (comentarios || []).map(c => ({
        id:             c.id,
        comentario:     c.comentario,
        estado:         c.estado,
        enviado_en:     c.enviado_en,
        jurado_nombre:  c.asignacion?.usuarios_pagados?.nombre_completo || null,
        jurado_cat:     c.asignacion?.usuarios_pagados?.categoria || null
    }));

    res.json(resultado);
});

// Error handler multer
router.use((err, req, res, next) => {
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'Archivo demasiado grande (máximo 5 MB)' });
    }
    if (err) return res.status(400).json({ error: err.message });
    next();
});

module.exports = router;
module.exports.cerrarCicloInterno = cerrarCicloInterno;

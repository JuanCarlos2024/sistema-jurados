const express = require('express');
const router = express.Router();
const supabase = require('../../config/supabase');
const auditoria = require('../../services/auditoria');
const { obtenerTarifas, calcularPagoBase, obtenerBonoParaDistancia } = require('../../services/calculo');
const { soloNoMonitor } = require('../../middleware/auth');
const { normalizar } = require('../../services/importacion');
const { esAsignacionHistoricaImportada, MENSAJE_ASIGNACION_HISTORICA, MENSAJE_PAGO_ASIGNACION_HISTORICA } = require('../../services/asignacionHistorica');
const { responderSiConflictoDesignacionRentado } = require('../../services/designacionRentadoConflicto');
// Feriados/bloque de fin de semana: lógica centralizada en services/feriados.js
// (movida ahí tal cual, sin cambiar el algoritmo, para que el motor de propuesta
// de designación —Etapa 3— reutilice exactamente esta misma versión).
const { calcularBloqueRodeo, contarSabadosEntre } = require('../../services/feriados');
// Auditoría de elegibilidad (Etapa A) — POST / (Designar jurado) solo
// validaba disponibilidad declarada y cruce de fechas: nunca MISMA_ASOCIACION
// (conflicto de interés real), categoría/matriz ni distancia — una
// designación manual podía escribirse sin ninguna advertencia aunque
// violara una restricción obligatoria. Se reutiliza el mecanismo ÚNICO de
// elegibilidad (envuelve evaluarCandidato(), nunca una regla nueva) para
// cerrar ese hueco tanto al listar (rodeos.js) como al escribir (acá).
const { cargarDatosMotor } = require('../../services/motorPropuestaDesignacion');
const { cargarConfiguracionDesignacionActiva } = require('../../services/configuracionDesignacionRepositorio');
const { evaluarElegibilidadJurado, ESTADOS_ELEGIBILIDAD } = require('../../services/elegibilidadJurado');
const { normalizarCausasAceptadas, compararCausas } = require('../../services/confirmacionAdvertencias');

// ─── Helper: crea o actualiza bono de distancia (flujo admin) ──────────────────
// Lógica idéntica al flujo usuario:
//   - sin tramo (km < 350)  → aprobado_auto, $0  (sin revisión manual)
//   - con tramo (km >= 350) → pendiente, monto del tramo (requiere aprobación admin)
// No modifica bonos ya aprobados/modificados cuyo km no cambió.
async function upsertBonoDistanciaAdmin(asigId, usuarioPagadoId, km, ahora) {
    if (!km || km <= 0) return { mensajeBono: '', bonoCreado: null };

    let config;
    try { config = await obtenerBonoParaDistancia(km); }
    catch (e) {
        console.error(`[BONO-ADMIN] Error obteniendo config para ${km} km: ${e.message}`);
        return { mensajeBono: 'No se pudo calcular bono (error interno).', bonoCreado: null };
    }

    // sin tramo → km < 350 → auto-aprobar en $0
    const esAuto  = config === null;
    const monto   = config ? config.monto : 0;
    const nuevoEstado = esAuto ? 'aprobado_auto' : 'pendiente';

    // Buscar bono activo (no rechazado, no desvinculado por un reemplazo de
    // jurado — Fase 1B: ese estado congela la fila del titular anterior,
    // nunca debe reabrirse ni reescribirse aquí) más reciente para esta asignación
    const { data: bonosExist, error: errBonosExist } = await supabase
        .from('bonos_solicitados')
        .select('id, estado, distancia_declarada')
        .eq('asignacion_id', asigId)
        .neq('estado', 'rechazado')
        .neq('estado', 'desvinculado_por_cambio_designacion')
        .order('created_at', { ascending: false })
        .limit(1);
    // P0 (2026-12-08): antes, si esta lectura fallaba, se insertaba un bono
    // NUEVO aunque ya existiera uno (bono duplicado). Mismo tratamiento que
    // los demás errores de esta función: no se escribe y se informa.
    if (errBonosExist) {
        console.error(`[BONO-ADMIN] Error leyendo bono existente de ${asigId}: ${errBonosExist.message}`);
        return { mensajeBono: 'No se pudo verificar la solicitud de bono existente; no se registró ningún bono. Vuelva a guardar los km para reintentar.', bonoCreado: null };
    }
    const existing = bonosExist?.[0];

    // Si el bono ya está aprobado/modificado y el km no cambió → dejarlo intacto
    if (existing && ['aprobado', 'modificado'].includes(existing.estado) && existing.distancia_declarada === km) {
        return { mensajeBono: `${km} km ya registrado — bono aprobado sin cambios.`, bonoCreado: existing };
    }

    const payload = {
        distancia_declarada: km,
        monto_solicitado:    monto,
        bono_config_id:      config ? config.id : null,
        estado:              nuevoEstado,
        monto_aprobado:      esAuto ? 0 : null,
        observacion_admin:   null,
        revisado_por:        null,
        revisado_at:         null,
        updated_at:          ahora
    };

    let bonoCreado = null;
    let mensajeBono = '';

    if (existing) {
        const prevEstado = existing.estado;
        const { data: b, error } = await supabase
            .from('bonos_solicitados').update(payload).eq('id', existing.id).select().single();
        if (error) {
            console.error(`[BONO-ADMIN] Error actualizando bono ${existing.id}: ${error.message}`);
            return { mensajeBono: 'No se pudo actualizar solicitud de bono.', bonoCreado: null };
        }
        bonoCreado = b;
        if (esAuto) {
            mensajeBono = `${km} km registrado — sin bono aplicable (< 350 km).`;
        } else if (prevEstado === 'pendiente') {
            mensajeBono = `Solicitud de bono actualizada: $${monto.toLocaleString('es-CL')}.`;
        } else {
            mensajeBono = `Bono reabierto a revisión — nuevo monto: $${monto.toLocaleString('es-CL')}.`;
        }
    } else {
        const { data: b, error } = await supabase
            .from('bonos_solicitados')
            .insert({ asignacion_id: asigId, usuario_pagado_id: usuarioPagadoId, ...payload })
            .select().single();
        if (error) {
            console.error(`[BONO-ADMIN] Error creando bono: ${error.message}`);
            return { mensajeBono: 'No se pudo crear solicitud de bono.', bonoCreado: null };
        }
        bonoCreado = b;
        mensajeBono = esAuto
            ? `${km} km registrado — sin bono aplicable (< 350 km).`
            : `Bono de $${monto.toLocaleString('es-CL')} creado (pendiente de aprobación).`;
    }

    console.log(`[BONO-ADMIN] asig=${asigId} km=${km} estado=${nuevoEstado} bono=${bonoCreado?.id} config=${config ? config.nombre + ' $' + monto : 'null'}`);
    return { mensajeBono, bonoCreado };
}

// ─── Helper: disponibilidad declarada + cruce de fechas con otro rodeo ────
// Fase 1B — POST /:id/reemplazar: mismo criterio ya usado por POST / (crear
// asignación) más abajo en este archivo, generalizado a un solo candidato +
// excluyendo la propia asignación que se está reemplazando (su rodeo es el
// mismo rodeo que se está validando, así que nunca debe contar como
// "cruce"). El PATCH /:id anterior al reemplazo transaccional NUNCA
// verificaba esto al cambiar de persona — se cierra ese vacío acá, en el
// camino nuevo, sin tocar el PATCH (que ya no permite cambios de persona).
async function validarDisponibilidadYCruceFechas(usuarioPagadoId, rodeoId, rodeoFecha, rodeoDuracionDias, asignacionIdExcluir) {
    if (!rodeoFecha) return { ok: true };

    const duracion = rodeoDuracionDias || 1;
    const fechasRodeo = [];
    const base = new Date(rodeoFecha + 'T00:00:00Z');
    for (let i = 0; i < duracion; i++) {
        const d = new Date(base);
        d.setUTCDate(base.getUTCDate() + i);
        fechasRodeo.push(d.toISOString().slice(0, 10));
    }
    const fechaFin = fechasRodeo[fechasRodeo.length - 1];

    const { data: dispRows } = await supabase
        .from('disponibilidad_usuarios')
        .select('fecha')
        .eq('usuario_pagado_id', usuarioPagadoId)
        .in('fecha', fechasRodeo);
    const dispSet = new Set((dispRows || []).map(d => d.fecha));
    if (!fechasRodeo.every(f => dispSet.has(f))) {
        return { ok: false, motivo: 'El jurado nuevo no tiene disponibilidad declarada para todas las fechas de este rodeo.' };
    }

    const { data: otrasAsig } = await supabase
        .from('asignaciones')
        .select('id, rodeos!inner(fecha, duracion_dias, club)')
        .eq('usuario_pagado_id', usuarioPagadoId)
        .neq('rodeo_id', rodeoId)
        .neq('estado', 'anulado');
    for (const a of (otrasAsig || [])) {
        if (a.id === asignacionIdExcluir) continue;
        const rf = a.rodeos?.fecha;
        const rd = a.rodeos?.duracion_dias || 1;
        if (!rf) continue;
        const rfFin = new Date(rf + 'T00:00:00Z');
        rfFin.setUTCDate(rfFin.getUTCDate() + rd - 1);
        const rfFinStr = rfFin.toISOString().slice(0, 10);
        if (rfFinStr >= rodeoFecha && rf <= fechaFin) {
            return { ok: false, motivo: `El jurado nuevo ya está asignado a otro rodeo en fechas que se cruzan (${a.rodeos?.club || ''} — ${rf}).` };
        }
    }
    return { ok: true };
}

// POST /api/admin/asignaciones — crear una o varias asignaciones para un rodeo
router.post('/', async (req, res) => {
    const { rodeo_id, personas } = req.body;
    // personas: [{ usuario_pagado_id, tipo_persona, confirmar_advertencias?,
    //              motivo_codigo?, motivo_detalle? }]
    // confirmar_advertencias (Auditoría de elegibilidad, Etapa A) — true
    // SOLO cuando el administrador ya revisó y aceptó explícitamente una
    // advertencia de preferencia flexible (distancia, repetición de
    // asociación, finde consecutivo, comuna no resoluble) para ESTE jurado y
    // ESTE rodeo — nunca se asume, nunca tiene default true.

    if (!rodeo_id || !personas || !Array.isArray(personas) || personas.length === 0) {
        return res.status(400).json({ error: 'rodeo_id y al menos una persona son requeridos' });
    }

    const { data: rodeo } = await supabase
        .from('rodeos')
        .select('id, duracion_dias, estado, fecha')
        .eq('id', rodeo_id)
        .single();

    if (!rodeo || rodeo.estado !== 'activo') {
        return res.status(400).json({ error: 'Rodeo no encontrado o anulado' });
    }

    // Auditoría de elegibilidad (Etapa A) — contexto cargado UNA sola vez
    // para todo el lote (nunca una consulta por persona). Si no hay ninguna
    // persona de tipo jurado, no se carga nada (mismo costo que hoy).
    let contextoElegibilidad = null, configuracionElegibilidad = null, elegibilidadErrorCarga = null;
    if (personas.some(p => p.tipo_persona === 'jurado')) {
        try {
            const cargaConfig = await cargarConfiguracionDesignacionActiva();
            if (cargaConfig.error) {
                elegibilidadErrorCarga = cargaConfig.detalle || cargaConfig.error;
            } else {
                configuracionElegibilidad = cargaConfig.configuracion;
                contextoElegibilidad = await cargarDatosMotor([rodeo_id]);
            }
        } catch (err) {
            elegibilidadErrorCarga = err.message;
        }
    }

    // Generar rango de fechas del rodeo (para validación de disponibilidad)
    const _duracion    = rodeo.duracion_dias || 1;
    const _fechasRodeo = [];
    const _baseDate    = new Date(rodeo.fecha + 'T00:00:00Z');
    for (let i = 0; i < _duracion; i++) {
        const d = new Date(_baseDate);
        d.setUTCDate(_baseDate.getUTCDate() + i);
        _fechasRodeo.push(d.toISOString().slice(0, 10));
    }
    const _fechaRodeoFin = _fechasRodeo[_fechasRodeo.length - 1];

    const tarifas = await obtenerTarifas();
    const creadas = [];
    const erroresCreacion = [];
    // Corrección final de seguridad (sección 3) — excepciones confirmadas
    // (CON_ADVERTENCIAS + confirmar_advertencias:true + motivo_codigo
    // válido) por usuario_pagado_id, para crear esa asignación puntual vía
    // crear_asignacion_con_bitacora() (atómico con su registro en
    // bitacora_designaciones) en vez del INSERT simple de siempre.
    const excepcionConfirmadaPorPersona = new Map();

    for (const p of personas) {
        const { usuario_pagado_id, tipo_persona } = p;

        if (!usuario_pagado_id || !tipo_persona) {
            erroresCreacion.push({ error: 'usuario_pagado_id y tipo_persona son requeridos', data: p });
            continue;
        }

        const { data: usuario } = await supabase
            .from('usuarios_pagados')
            .select('id, nombre_completo, tipo_persona, categoria, activo')
            .eq('id', usuario_pagado_id)
            .single();

        if (!usuario || !usuario.activo) {
            erroresCreacion.push({ error: 'Usuario no encontrado o inactivo', usuario_pagado_id });
            continue;
        }

        // Validar que delegado rentado no sea jurado y viceversa
        if (tipo_persona !== usuario.tipo_persona) {
            erroresCreacion.push({
                error: `El usuario es ${usuario.tipo_persona}, no se puede asignar como ${tipo_persona}`,
                usuario_pagado_id
            });
            continue;
        }

        // Validar disponibilidad solo para jurados
        if (tipo_persona === 'jurado' && rodeo.fecha) {
            // 1. Disponibilidad declarada para todas las fechas del rodeo
            const { data: dispRows, error: errDisp } = await supabase
                .from('disponibilidad_usuarios')
                .select('fecha')
                .eq('usuario_pagado_id', usuario_pagado_id)
                .in('fecha', _fechasRodeo);
            // P0 (2026-12-07): un error de lectura ya no se interpreta como "no existe".
            if (errDisp) {
                console.error('[designaciones] verificación de disponibilidad:', errDisp.message);
                erroresCreacion.push({ error: 'No se pudo verificar la disponibilidad del jurado. No se creó la designación; intente nuevamente.', usuario_pagado_id });
                continue;
            }

            const dispDeclSet = new Set((dispRows || []).map(d => d.fecha));
            const faltaDisp = !_fechasRodeo.every(f => dispDeclSet.has(f));
            if (faltaDisp) {
                erroresCreacion.push({
                    error: 'El jurado no tiene disponibilidad declarada para todas las fechas del rodeo',
                    usuario_pagado_id
                });
                continue;
            }

            // 2. Sin asignaciones en otro rodeo que cruce fechas
            const { data: otrasAsig, error: errOtras } = await supabase
                .from('asignaciones')
                .select('id, rodeos!inner(fecha, duracion_dias, club)')
                .eq('usuario_pagado_id', usuario_pagado_id)
                .neq('rodeo_id', rodeo_id)
                .neq('estado', 'anulado');
            // P0 (2026-12-07): antes, si esta lectura fallaba, no se detectaba
            // ningún cruce de fechas y la designación se creaba igual.
            if (errOtras) {
                console.error('[designaciones] verificación de cruce de fechas:', errOtras.message);
                erroresCreacion.push({ error: 'No se pudo verificar el cruce de fechas del jurado. No se creó la designación; intente nuevamente.', usuario_pagado_id });
                continue;
            }

            let hayConflicto = false;
            for (const a of (otrasAsig || [])) {
                const rf  = a.rodeos?.fecha;
                const rd  = a.rodeos?.duracion_dias || 1;
                if (!rf) continue;
                const rfFin = new Date(rf + 'T00:00:00Z');
                rfFin.setUTCDate(rfFin.getUTCDate() + rd - 1);
                const rfFinStr = rfFin.toISOString().slice(0, 10);
                if (rfFinStr >= rodeo.fecha && rf <= _fechaRodeoFin) {
                    hayConflicto = true;
                    erroresCreacion.push({
                        error: `El jurado ya está asignado a otro rodeo en fechas que se cruzan (${a.rodeos?.club || ''} — ${rf})`,
                        usuario_pagado_id
                    });
                    break;
                }
            }
            if (hayConflicto) continue;

            // 3. Elegibilidad real (Etapa A) — mismo mecanismo que ya usa
            // Propuesta de Designación, nunca una regla distinta. Antes de
            // esta corrección, esta ruta nunca validaba MISMA_ASOCIACION
            // (conflicto de interés real), categoría/matriz ni distancia —
            // podía designarse a cualquiera que tuviera disponibilidad y
            // fechas libres, sin ninguna advertencia.
            if (!contextoElegibilidad || !configuracionElegibilidad) {
                erroresCreacion.push({
                    error: 'No se pudo validar la elegibilidad del jurado para este rodeo (configuración de designación no disponible)' + (elegibilidadErrorCarga ? ': ' + elegibilidadErrorCarga : ''),
                    usuario_pagado_id
                });
                continue;
            }
            // Designación MANUAL (corrección 2026-11-19): misma clasificación
            // que el listado de "Designar jurado" — la repetición por
            // intervalo es una advertencia excepcionable SOLO aquí (con
            // confirmación expresa + motivo + bitácora), nunca en el motor.
            const elegibilidad = evaluarElegibilidadJurado(contextoElegibilidad, rodeo_id, usuario_pagado_id, configuracionElegibilidad, { flujo: 'designacion_manual' });
            if (elegibilidad.estado === ESTADOS_ELEGIBILIDAD.NO_HABILITADO) {
                erroresCreacion.push({
                    error: 'El jurado no cumple una restricción obligatoria para este rodeo' + (elegibilidad.causas_obligatorias.length ? ' (' + elegibilidad.causas_obligatorias.join(', ') + ')' : ''),
                    usuario_pagado_id, estado_elegibilidad: elegibilidad.estado, causas: elegibilidad.causas_obligatorias
                });
                continue;
            }
            // Revalidación de la confirmación (corrección 2026-11-19): toda
            // designación con advertencias excepcionables exige la lista
            // EXACTA de causas aceptadas (causas_aceptadas), que debe
            // coincidir como conjunto con las que el motor detecta ahora —
            // mismo criterio que el reemplazo (confirmacionAdvertencias.js).
            // Un `confirmar_advertencias: true` genérico enviado directamente
            // por HTTP nunca basta: ausente, incompleta, con sobrantes,
            // duplicada o desactualizada -> rechazo, nada se crea.
            const aceptadasCreacion = normalizarCausasAceptadas(p.causas_aceptadas);
            if (!aceptadasCreacion.ok) {
                erroresCreacion.push({ error: aceptadasCreacion.error, usuario_pagado_id, code: 'CAUSAS_ACEPTADAS_INVALIDAS' });
                continue;
            }
            const causasActualesCreacion = elegibilidad.estado === ESTADOS_ELEGIBILIDAD.CON_ADVERTENCIAS
                ? [...(elegibilidad.causas_relajables || [])].sort()
                : [];
            if (aceptadasCreacion.causas !== null && aceptadasCreacion.causas.length > 0) {
                const cmp = compararCausas(causasActualesCreacion, aceptadasCreacion.causas);
                if (!cmp.coincide) {
                    erroresCreacion.push({
                        error: 'Las advertencias de este jurado cambiaron desde que se confirmaron. Revise las advertencias actuales y vuelva a confirmar.',
                        usuario_pagado_id, code: 'ADVERTENCIAS_CAMBIARON', estado_elegibilidad: elegibilidad.estado,
                        causas: causasActualesCreacion, causas_nuevas: cmp.nuevas, causas_ya_no_existen: cmp.ya_no_existen,
                        detalle_advertencias: elegibilidad.detalle_advertencias || [], requiere_confirmacion: true
                    });
                    continue;
                }
            }
            if (elegibilidad.estado === ESTADOS_ELEGIBILIDAD.CON_ADVERTENCIAS) {
                if (p.confirmar_advertencias !== true) {
                    erroresCreacion.push({
                        error: 'Esta designación tiene advertencias (preferencias flexibles) que deben confirmarse explícitamente antes de guardar',
                        usuario_pagado_id, estado_elegibilidad: elegibilidad.estado, causas: elegibilidad.causas_relajables, requiere_confirmacion: true
                    });
                    continue;
                }
                if (!(aceptadasCreacion.causas && aceptadasCreacion.causas.length > 0)) {
                    erroresCreacion.push({
                        error: 'Esta designación requiere confirmar expresamente cada advertencia (causas_aceptadas) antes de guardar',
                        usuario_pagado_id, code: 'REQUIERE_CONFIRMACION_ADVERTENCIAS', estado_elegibilidad: elegibilidad.estado,
                        causas: causasActualesCreacion, detalle_advertencias: elegibilidad.detalle_advertencias || [], requiere_confirmacion: true
                    });
                    continue;
                }
                // Corrección final de seguridad (sección 3) — una excepción
                // confirmada sin motivo del catálogo no queda registrada en
                // ningún lado (hallazgo de la revisión de cierre); ahora se
                // exige SIEMPRE un motivo antes de poder guardar la excepción,
                // igual que ya exige /reemplazar.
                if (!p.motivo_codigo) {
                    erroresCreacion.push({
                        error: 'Esta excepción (preferencias flexibles confirmadas) requiere un motivo del catálogo antes de guardarse',
                        usuario_pagado_id, estado_elegibilidad: elegibilidad.estado, causas: elegibilidad.causas_relajables, requiere_motivo: true
                    });
                    continue;
                }
                const { data: motivoExcepcion } = await supabase
                    .from('catalogo_motivos_designacion')
                    .select('id, activo')
                    .eq('codigo', p.motivo_codigo)
                    .maybeSingle();
                if (!motivoExcepcion || !motivoExcepcion.activo) {
                    erroresCreacion.push({ error: 'motivo_codigo inválido o inactivo', usuario_pagado_id });
                    continue;
                }
                excepcionConfirmadaPorPersona.set(usuario_pagado_id, {
                    motivoCatalogoId: motivoExcepcion.id,
                    motivoDetalle: p.motivo_detalle || null,
                    causasConfirmadas: elegibilidad.causas_relajables,
                    detalleAdvertencias: elegibilidad.detalle_advertencias || []
                });
            }
        }

        try {
            const calculo = calcularPagoBase(
                tipo_persona,
                usuario.categoria,
                rodeo.duracion_dias,
                tarifas
            );

            const excepcion = excepcionConfirmadaPorPersona.get(usuario_pagado_id);
            if (excepcion) {
                // Corrección final de seguridad (sección 3) — camino
                // EXCLUSIVO para una excepción confirmada: crea la
                // asignación Y registra la excepción en bitacora_
                // designaciones de forma atómica (crear_asignacion_con_
                // bitacora, migración 094) — nunca dos pasos separados
                // donde el segundo pueda fallar dejando al primero huérfano.
                const { data: rpcData, error: errRpc } = await supabase.rpc('crear_asignacion_con_bitacora', {
                    p_rodeo_id: rodeo_id,
                    p_usuario_pagado_id: usuario_pagado_id,
                    p_categoria_aplicada: calculo.categoria_aplicada,
                    p_valor_diario_aplicado: calculo.valor_diario_aplicado,
                    p_duracion_dias_aplicada: rodeo.duracion_dias,
                    p_pago_base_calculado: calculo.pago_base_calculado,
                    p_motivo_catalogo_id: excepcion.motivoCatalogoId,
                    p_actor_id: req.usuario.id,
                    // CORRECCIÓN (caso LO BARNECHEA) — p_causas_confirmadas es
                    // JSONB en la RPC (migración 094, exige
                    // jsonb_typeof(...) = 'array'). supabase-js serializa el
                    // BODY completo una sola vez: un array JS ya llega como
                    // arreglo JSON real. Pre-serializarlo acá con
                    // JSON.stringify() lo convertía en un STRING JSON (un
                    // escalar, jsonb_typeof='string'), así que la RPC
                    // SIEMPRE rechazaba la excepción con
                    // CAUSAS_CONFIRMADAS_REQUERIDAS — nunca se creaba la
                    // asignación, pero el error quedaba enterrado en
                    // erroresCreacion mientras el endpoint seguía
                    // respondiendo 201 (ver corrección del contrato de
                    // respuesta más abajo).
                    p_causas_confirmadas: excepcion.causasConfirmadas,
                    p_motivo_detalle: excepcion.motivoDetalle
                });
                if (errRpc) {
                    const msg = errRpc.message || '';
                    if (msg.includes('RODEO_ANULADO') || msg.includes('RODEO_NO_ENCONTRADO')) {
                        erroresCreacion.push({ error: 'Rodeo no encontrado o anulado', usuario_pagado_id });
                    } else if (msg.includes('JURADO_INVALIDO')) {
                        erroresCreacion.push({ error: 'Usuario no encontrado, inactivo, o no es jurado', usuario_pagado_id });
                    } else if (msg.includes('MOTIVO_INVALIDO') || msg.includes('MOTIVO_REQUERIDO')) {
                        erroresCreacion.push({ error: 'motivo_codigo inválido o inactivo', usuario_pagado_id });
                    } else if (msg.includes('JURADO_YA_DESIGNADO_EN_RODEO')) {
                        erroresCreacion.push({ error: 'El jurado ya está designado vigente en este mismo rodeo', usuario_pagado_id });
                    } else if (msg.includes('CRUCE_DISPONIBILIDAD')) {
                        erroresCreacion.push({ error: 'El jurado ya está asignado a otro rodeo en fechas que se cruzan', usuario_pagado_id });
                    } else if (msg.includes('CAUSA_CONFIRMADA_DESCONOCIDA') && (excepcion.causasConfirmadas || []).includes('ASOCIACION_REPETIDA_INTERVALO')) {
                        // La BD todavía no reconoce esta excepción (migración
                        // 104 pendiente): la RPC revirtió todo, nada se creó.
                        erroresCreacion.push({
                            error: 'La base de datos aún no admite registrar la excepción por repetición de asociación dentro del intervalo (migración 104 pendiente). No se creó la designación.',
                            usuario_pagado_id, code: 'MIGRACION_104_PENDIENTE'
                        });
                    } else {
                        // Mensaje comprensible para cualquier otro rechazo de
                        // la RPC (p.ej. CAUSAS_CONFIRMADAS_REQUERIDAS,
                        // CAUSA_CONFIRMADA_DESCONOCIDA, SIN_DISPONIBILIDAD_
                        // DECLARADA, DURACION_INCONSISTENTE_CON_RODEO,
                        // PAGO_BASE_INCONSISTENTE) sin mantener una lista
                        // paralela de códigos: el propio RAISE EXCEPTION de
                        // la función SQL ya redacta una frase humana después
                        // de "CODIGO: " — solo se quita el código técnico.
                        erroresCreacion.push({ error: msg.replace(/^[A-Z_]+:\s*/, '') || msg, usuario_pagado_id });
                    }
                    continue;
                }

                const asignacion = rpcData.asignacion;
                creadas.push(asignacion);

                await auditoria.registrar({
                    tabla: 'asignaciones',
                    registro_id: asignacion.id,
                    accion: 'crear',
                    datos_nuevos: {
                        rodeo_id, usuario_pagado_id, tipo_persona, pago_base_calculado: calculo.pago_base_calculado,
                        excepcion_confirmada: true, causas_relajables: excepcion.causasConfirmadas, motivo_codigo: p.motivo_codigo,
                        detalle_advertencias: excepcion.detalleAdvertencias
                    },
                    actor_id: req.usuario.id,
                    actor_tipo: 'administrador',
                    descripcion: `Asignación creada con excepción confirmada: ${usuario.nombre_completo} a rodeo ${rodeo_id} (bitácora ${rpcData.bitacora_id})`,
                    ip_address: req.ip
                });
                continue;
            }

            const { data: asignacion, error: errA } = await supabase
                .from('asignaciones')
                .insert({
                    rodeo_id,
                    usuario_pagado_id,
                    tipo_persona,
                    nombre_importado: usuario.nombre_completo,
                    categoria_aplicada: calculo.categoria_aplicada,
                    valor_diario_aplicado: calculo.valor_diario_aplicado,
                    duracion_dias_aplicada: rodeo.duracion_dias,
                    pago_base_calculado: calculo.pago_base_calculado,
                    estado: 'activo',
                    estado_designacion: 'pendiente',
                    publicado: false, // borrador: no visible para el jurado hasta "Publicar designaciones"
                    created_by: req.usuario.id
                })
                .select()
                .single();

            if (errA) {
                erroresCreacion.push({ error: errA.message, usuario_pagado_id });
                continue;
            }

            creadas.push(asignacion);

            await auditoria.registrar({
                tabla: 'asignaciones',
                registro_id: asignacion.id,
                accion: 'crear',
                datos_nuevos: { rodeo_id, usuario_pagado_id, tipo_persona, pago_base_calculado: calculo.pago_base_calculado },
                actor_id: req.usuario.id,
                actor_tipo: 'administrador',
                descripcion: `Asignación creada: ${usuario.nombre_completo} a rodeo ${rodeo_id}`,
                ip_address: req.ip
            });
        } catch (calcErr) {
            erroresCreacion.push({ error: calcErr.message, usuario_pagado_id });
        }
    }

    // CORRECCIÓN URGENTE (caso LO BARNECHEA) — este endpoint respondía
    // SIEMPRE 201, incluso cuando creadas.length===0 (ninguna asignación se
    // creó realmente): el frontend mostraba "designado correctamente" por el
    // solo hecho de recibir un HTTP 2xx, sin inspeccionar el cuerpo.
    //   - 0 creadas, con errores -> 422: fracaso total, nunca un 2xx.
    //   - creadas y errores mezclados (varias personas) -> 207: éxito
    //     parcial explícito, nunca "todo se guardó".
    //   - sin errores -> 201, igual que siempre.
    const huboErrores = erroresCreacion.length > 0;
    const huboCreadas = creadas.length > 0;
    const estadoHttp = !huboCreadas && huboErrores ? 422 : (huboCreadas && huboErrores ? 207 : 201);
    res.status(estadoHttp).json({
        creadas,
        errores: erroresCreacion,
        mensaje: huboCreadas
            ? `${creadas.length} asignación(es) creada(s)${huboErrores ? `, ${erroresCreacion.length} con error` : ''}`
            : 'No se pudo crear ninguna asignación.',
        // `error` (singular) es el campo que api.js/apiFetch lee para el
        // mensaje de la excepción en un fracaso total — nunca un texto
        // genérico cuando ya existe el motivo real de la RPC/validación.
        ...(estadoHttp === 422 ? { error: erroresCreacion[0]?.error || 'No se pudo crear ninguna asignación.' } : {})
    });
});

// GET /api/admin/asignaciones/motivos-designacion — catálogo de motivos
// activos (Fase 1B), para poblar el selector del reemplazo transaccional.
router.get('/motivos-designacion', async (req, res) => {
    const { data, error } = await supabase
        .from('catalogo_motivos_designacion')
        .select('id, codigo, etiqueta')
        .eq('activo', true)
        .order('orden');
    if (error) return res.status(500).json({ error: error.message });
    res.json({ motivos: data || [] });
});

// PATCH /api/admin/asignaciones/:id — editar una asignación
// Acepta: observacion, valor_diario_aplicado (override manual), distancia_km
// (genera/actualiza bono pendiente).
//
// Fase 1B: este PATCH YA NO acepta cambios de usuario_pagado_id — todo
// cambio de persona debe pasar por POST /:id/reemplazar (requiere motivo,
// queda registrado en bitacora_designaciones, atómico). Se cierra aquí el
// camino que antes permitía cambiar la identidad del jurado sin historial.
// El resto de los campos (observación, override de tarifa, km) sigue
// funcionando exactamente igual que antes — nada de esto cambia.
router.patch('/:id', async (req, res) => {
    const { usuario_pagado_id, observacion, valor_diario_aplicado, distancia_km } = req.body;

    const { data: anterior } = await supabase
        .from('asignaciones')
        .select('*, rodeos(duracion_dias)')
        .eq('id', req.params.id)
        .single();

    if (!anterior) return res.status(404).json({ error: 'Asignación no encontrada' });
    if (anterior.estado === 'anulado') return res.status(400).json({ error: 'No se puede editar una asignación anulada' });

    if (usuario_pagado_id && usuario_pagado_id !== anterior.usuario_pagado_id) {
        return res.status(409).json({
            error: 'Para cambiar la persona asignada use el reemplazo transaccional (requiere motivo y queda registrado en la bitácora): POST /:id/reemplazar.',
            code: 'USAR_ENDPOINT_REEMPLAZO'
        });
    }

    // Asignación HISTÓRICA importada (pago 0, ya pagada fuera del sistema): se bloquea todo lo que toque el pago —
    // override del valor diario y kilometraje (genera bono de distancia). La observación sigue editable.
    const tocaPago = valor_diario_aplicado !== undefined || distancia_km !== undefined;
    if (tocaPago && await esAsignacionHistoricaImportada(supabase, anterior)) {
        return res.status(409).json({ error: MENSAJE_PAGO_ASIGNACION_HISTORICA });
    }

    const cambios = { updated_at: new Date().toISOString() };
    if (observacion !== undefined) cambios.observacion = observacion;

    if (valor_diario_aplicado !== undefined) {
        // Override manual del valor diario (sin cambiar persona)
        const vd = parseFloat(valor_diario_aplicado);
        if (isNaN(vd) || vd < 0) return res.status(400).json({ error: 'valor_diario_aplicado inválido' });
        cambios.valor_diario_aplicado = vd;
        cambios.pago_base_calculado = Math.round(vd * anterior.duracion_dias_aplicada);
    }

    // Kilometraje — genera o actualiza bono de distancia (siempre queda pendiente)
    let mensajeKm = '';
    if (distancia_km !== undefined) {
        const km = parseInt(distancia_km);
        if (isNaN(km) || km <= 0) return res.status(400).json({ error: 'distancia_km debe ser un número positivo' });
        cambios.distancia_km = km;
        const ahora = new Date().toISOString();
        const { mensajeBono } = await upsertBonoDistanciaAdmin(req.params.id, anterior.usuario_pagado_id, km, ahora);
        mensajeKm = mensajeBono;
    }

    const { data, error } = await supabase
        .from('asignaciones')
        .update(cambios)
        .eq('id', req.params.id)
        .select()
        .single();

    if (error) {
        if (responderSiConflictoDesignacionRentado(error, res)) return;
        return res.status(500).json({ error: error.message });
    }

    await auditoria.registrar({
        tabla: 'asignaciones',
        registro_id: req.params.id,
        accion: 'editar',
        datos_anteriores: { pago_base_calculado: anterior.pago_base_calculado },
        datos_nuevos: cambios,
        actor_id: req.usuario.id,
        actor_tipo: 'administrador',
        descripcion: 'Asignación editada',
        ip_address: req.ip
    });

    res.json({ ...data, mensaje_bono: mensajeKm || undefined });
});

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/admin/asignaciones/:id/comentario-admin  (Monitor no puede)
// POST /api/admin/asignaciones/:id/reemplazar — Fase 1B: reemplazo
// transaccional de jurado con trazabilidad en bitacora_designaciones.
//
// A diferencia del PATCH de arriba (que sigue intacto, sin tocar, para no
// romper ningún flujo existente), este endpoint es la UNICA vía que conecta
// un cambio de jurado con la bitácora: la actualización de la asignación y
// el registro histórico se confirman o fallan JUNTOS, en una sola
// transacción de Postgres (RPC reemplazar_jurado_asignacion_con_bitacora,
// migración 084). Requiere motivo del catálogo — nunca un reemplazo sin
// motivo. Solo aplica a tipo_persona='jurado' (el Delegado Rentado sigue
// usando exclusivamente el PATCH existente).
//
// body: { usuario_pagado_id_nuevo, motivo_codigo, motivo_detalle?,
//          usuario_pagado_id_anterior_esperado?, tipo_movimiento?,
//          fecha_efectiva?, operacion_id?, confirmar_advertencias?, causas_aceptadas? }
// confirmar_advertencias (Corrección final de seguridad, sección 2) — true
// SOLO cuando el administrador ya revisó y aceptó explícitamente una
// advertencia de preferencia flexible del candidato nuevo para ESTE rodeo
// (reemplazos urgentes) — nunca se asume, nunca tiene default true, y NUNCA
// permite omitir una restricción obligatoria (ver gate más abajo).
// causas_aceptadas (hotfix reemplazo con advertencias, migración 099) — la
// lista EXACTA de causas relajables que el administrador vio y aceptó. Un
// `true` genérico nunca basta: debe coincidir, como conjunto, con las causas
// que el motor detecta al revalidar aquí; si cambió, 409 con el detalle.
router.post('/:id/reemplazar', async (req, res) => {
    const {
        usuario_pagado_id_nuevo, motivo_codigo, motivo_detalle,
        usuario_pagado_id_anterior_esperado, tipo_movimiento, fecha_efectiva, operacion_id,
        confirmar_advertencias, causas_aceptadas
    } = req.body;

    if (!usuario_pagado_id_nuevo) return res.status(400).json({ error: 'usuario_pagado_id_nuevo es requerido' });
    if (!motivo_codigo) return res.status(400).json({ error: 'motivo_codigo es requerido' });
    const aceptadas = normalizarCausasAceptadas(causas_aceptadas);
    if (!aceptadas.ok) return res.status(400).json({ error: aceptadas.error, code: 'CAUSAS_ACEPTADAS_INVALIDAS' });

    const { data: anterior } = await supabase
        .from('asignaciones')
        .select('*, rodeos(fecha, duracion_dias)')
        .eq('id', req.params.id)
        .single();
    if (!anterior) return res.status(404).json({ error: 'Asignación no encontrada' });
    if (anterior.tipo_persona !== 'jurado') {
        return res.status(400).json({ error: 'Este reemplazo transaccional solo aplica a asignaciones de jurado' });
    }

    const { data: motivo } = await supabase
        .from('catalogo_motivos_designacion')
        .select('id, activo')
        .eq('codigo', motivo_codigo)
        .maybeSingle();
    if (!motivo || !motivo.activo) return res.status(400).json({ error: 'motivo_codigo inválido o inactivo' });

    const { data: nuevoJurado } = await supabase
        .from('usuarios_pagados')
        .select('id, nombre_completo, tipo_persona, categoria, activo')
        .eq('id', usuario_pagado_id_nuevo)
        .single();
    if (!nuevoJurado || !nuevoJurado.activo || nuevoJurado.tipo_persona !== 'jurado') {
        return res.status(400).json({ error: 'Usuario no encontrado, inactivo, o no es jurado' });
    }

    const disponibilidad = await validarDisponibilidadYCruceFechas(
        usuario_pagado_id_nuevo, anterior.rodeo_id, anterior.rodeos?.fecha, anterior.rodeos?.duracion_dias, req.params.id
    );
    if (!disponibilidad.ok) return res.status(409).json({ error: disponibilidad.motivo, code: 'CRUCE_DISPONIBILIDAD' });

    // Corrección final de seguridad, sección 2 — este reemplazo nunca
    // evaluaba MISMA_ASOCIACION/categoría-matriz/distancia/mismo finde del
    // candidato nuevo: solo disponibilidad+cruce de fechas (arriba). Mismo
    // mecanismo único que POST / y /jurados-candidatos-reemplazo — se
    // revalida AQUÍ, justo antes de la RPC, con datos en vivo. Autoexclusión
    // por construcción: evaluarElegibilidadJurado() indexa sus causas por
    // usuario_pagado_id del CANDIDATO (nunca por asignacion_id), así que la
    // propia asignación que se está reemplazando (dueña del jurado anterior,
    // no del candidato) nunca puede generar un conflicto falso.
    let elegibilidad;
    try {
        const cargaConfig = await cargarConfiguracionDesignacionActiva();
        if (cargaConfig.error) {
            return res.status(409).json({ error: 'No se pudo validar la elegibilidad del jurado nuevo para este rodeo: ' + (cargaConfig.detalle || cargaConfig.error) });
        }
        const contextoElegibilidad = await cargarDatosMotor([anterior.rodeo_id]);
        elegibilidad = evaluarElegibilidadJurado(contextoElegibilidad, anterior.rodeo_id, usuario_pagado_id_nuevo, cargaConfig.configuracion);
    } catch (err) {
        return res.status(409).json({ error: 'No se pudo validar la elegibilidad del jurado nuevo para este rodeo: ' + err.message });
    }
    if (elegibilidad.estado === ESTADOS_ELEGIBILIDAD.NO_HABILITADO) {
        return res.status(409).json({
            error: 'El jurado nuevo no cumple una restricción obligatoria para este rodeo' + (elegibilidad.causas_obligatorias.length ? ' (' + elegibilidad.causas_obligatorias.join(', ') + ')' : ''),
            code: 'RESTRICCION_OBLIGATORIA', estado_elegibilidad: elegibilidad.estado, causas: elegibilidad.causas_obligatorias
        });
    }
    // Hotfix (099) — la confirmación debe ser EXPRESA y EXACTA. Las causas
    // relajables actuales salen de la revalidación de arriba (motor y
    // configuración vigentes), nunca de lo que diga el cliente.
    const causasActuales = elegibilidad.estado === ESTADOS_ELEGIBILIDAD.CON_ADVERTENCIAS
        ? [...(elegibilidad.causas_relajables || [])].sort()
        : [];
    let causasConfirmadas = null;
    if (causasActuales.length > 0) {
        if (confirmar_advertencias !== true || aceptadas.causas === null || aceptadas.causas.length === 0) {
            return res.status(409).json({
                error: 'El reemplazo tiene advertencias (preferencias flexibles) que deben confirmarse explícitamente antes de guardar',
                code: 'REQUIERE_CONFIRMACION_ADVERTENCIAS', estado_elegibilidad: elegibilidad.estado,
                causas: causasActuales, requiere_confirmacion: true
            });
        }
        const cmp = compararCausas(causasActuales, aceptadas.causas);
        if (!cmp.coincide) {
            return res.status(409).json({
                error: 'Las advertencias del jurado nuevo cambiaron desde que se confirmaron. Revise las advertencias actuales y vuelva a confirmar.',
                code: 'ADVERTENCIAS_CAMBIARON', estado_elegibilidad: elegibilidad.estado,
                causas: causasActuales, causas_nuevas: cmp.nuevas, causas_ya_no_existen: cmp.ya_no_existen,
                requiere_confirmacion: true
            });
        }
        causasConfirmadas = causasActuales;
    } else if (aceptadas.causas && aceptadas.causas.length > 0) {
        // Se aceptaron advertencias que hoy ya no existen: la decisión del
        // administrador se tomó sobre un estado distinto al actual.
        return res.status(409).json({
            error: 'Las advertencias confirmadas ya no corresponden: el jurado nuevo hoy no presenta advertencias. Revise y vuelva a confirmar el reemplazo.',
            code: 'ADVERTENCIAS_CAMBIARON', estado_elegibilidad: elegibilidad.estado,
            causas: [], causas_nuevas: [], causas_ya_no_existen: [...aceptadas.causas].sort(),
            requiere_confirmacion: true
        });
    }

    let calculo;
    try {
        const tarifas = await obtenerTarifas();
        const duracion = anterior.rodeos?.duracion_dias || anterior.duracion_dias_aplicada;
        calculo = calcularPagoBase(nuevoJurado.tipo_persona, nuevoJurado.categoria, duracion, tarifas);
    } catch (err) {
        return res.status(500).json({ error: 'No se pudo calcular el pago: ' + err.message });
    }

    const argsRpc = {
        p_asignacion_id: req.params.id,
        p_usuario_pagado_id_nuevo: usuario_pagado_id_nuevo,
        p_categoria_aplicada_nueva: calculo.categoria_aplicada,
        p_valor_diario_aplicado_nuevo: calculo.valor_diario_aplicado,
        p_pago_base_calculado_nuevo: calculo.pago_base_calculado,
        p_motivo_catalogo_id: motivo.id,
        p_actor_id: req.usuario.id,
        p_tipo_movimiento: tipo_movimiento || 'reemplazo',
        p_usuario_pagado_id_anterior_esperado: usuario_pagado_id_anterior_esperado || null,
        p_motivo_detalle: motivo_detalle || null,
        p_fecha_efectiva: fecha_efectiva || null,
        p_operacion_id: operacion_id || null
    };
    // Solo se envía cuando hay una excepción confirmada: un reemplazo sin
    // advertencias sigue siendo compatible con la firma anterior a 099.
    if (causasConfirmadas) argsRpc.p_causas_confirmadas = causasConfirmadas;
    const { data, error } = await supabase.rpc('reemplazar_jurado_asignacion_con_bitacora', argsRpc);

    if (error) {
        const msg = error.message || '';
        if (msg.includes('CAUSAS_CONFIRMADAS_INVALIDAS') || msg.includes('CAUSA_CONFIRMADA_DESCONOCIDA')) {
            return res.status(400).json({ error: 'Las causas confirmadas no son válidas: solo pueden aceptarse preferencias flexibles reconocidas. No se registró el reemplazo.', code: 'CAUSAS_CONFIRMADAS_INVALIDAS' });
        }
        // Excepción confirmada contra una BD sin la migración 099: falla
        // cerrado (nunca se guarda una excepción sin registrar sus causas).
        if (causasConfirmadas && (error.code === 'PGRST202' || msg.includes('p_causas_confirmadas'))) {
            return res.status(409).json({ error: 'El registro de advertencias confirmadas en reemplazos aún no está habilitado en la base de datos (migración 099 pendiente). No se registró el reemplazo.', code: 'MIGRACION_099_PENDIENTE' });
        }
        if (msg.includes('ASIGNACION_NO_ENCONTRADA')) return res.status(404).json({ error: 'Asignación no encontrada' });
        if (msg.includes('SOLO_JURADO')) return res.status(400).json({ error: 'Este reemplazo transaccional solo aplica a asignaciones de jurado' });
        if (msg.includes('ASIGNACION_ANULADA')) return res.status(400).json({ error: 'No se puede reemplazar una asignación anulada' });
        if (msg.includes('CONFLICTO_DESIGNACION_MODIFICADA')) {
            return res.status(409).json({ error: 'La asignación ya fue modificada por otro administrador. Vuelva a cargar los datos e intente de nuevo.', code: 'CONFLICTO_DESIGNACION_MODIFICADA' });
        }
        if (msg.includes('MOTIVO_INVALIDO')) return res.status(400).json({ error: 'El motivo indicado no existe o está inactivo' });
        if (msg.includes('JURADO_NUEVO_INVALIDO')) return res.status(400).json({ error: 'El jurado nuevo no existe, está inactivo, o no es jurado' });
        if (msg.includes('JURADO_NUEVO_IGUAL_AL_ANTERIOR')) return res.status(400).json({ error: 'El jurado nuevo es el mismo que ya está designado' });
        if (msg.includes('ANTECEDENTE_SENSIBLE_NOTA')) {
            return res.status(409).json({ error: 'Esta asignación ya tiene una nota de rodeo registrada — el reemplazo requiere un procedimiento administrativo aparte, todavía no habilitado.', code: 'ANTECEDENTE_SENSIBLE_NOTA' });
        }
        if (msg.includes('ANTECEDENTE_SENSIBLE_BONO')) {
            return res.status(409).json({ error: 'Esta asignación tiene un bono de distancia activo — el reemplazo requiere un procedimiento administrativo aparte, todavía no habilitado.', code: 'ANTECEDENTE_SENSIBLE_BONO' });
        }
        if (msg.includes('ANTECEDENTE_SENSIBLE_CARTILLA')) {
            return res.status(409).json({ error: 'Esta asignación ya tiene una cartilla de jurado registrada — el reemplazo requiere un procedimiento administrativo aparte, todavía no habilitado.', code: 'ANTECEDENTE_SENSIBLE_CARTILLA' });
        }
        if (msg.includes('CRUCE_DISPONIBILIDAD')) {
            // La propia RPC también puede detectar esto bajo su advisory lock
            // (carrera real entre dos reemplazos concurrentes) — el chequeo
            // de arriba en este endpoint es solo un aviso rápido, no la
            // garantía; esta rama cubre el caso en que la RPC es quien lo detecta.
            return res.status(409).json({ error: 'El jurado nuevo ya está asignado a otro rodeo en fechas que se cruzan.', code: 'CRUCE_DISPONIBILIDAD' });
        }
        if (msg.includes('JURADO_YA_DESIGNADO_EN_RODEO')) {
            return res.status(409).json({ error: 'El jurado nuevo ya está designado vigente en este mismo rodeo, en otra asignación.', code: 'JURADO_YA_DESIGNADO_EN_RODEO' });
        }
        if (msg.includes('TIPO_MOVIMIENTO_NO_PERMITIDO')) return res.status(400).json({ error: 'tipo_movimiento inválido para un reemplazo transaccional' });
        return res.status(500).json({ error: error.message });
    }

    await auditoria.registrar({
        tabla: 'asignaciones',
        registro_id: req.params.id,
        accion: 'editar',
        datos_anteriores: { usuario_pagado_id: data.usuario_pagado_id_anterior, nombre: data.nombre_anterior_snapshot },
        datos_nuevos: {
            usuario_pagado_id: usuario_pagado_id_nuevo, nombre: nuevoJurado.nombre_completo, motivo: motivo_codigo,
            motivo_detalle: motivo_detalle || null,
            excepcion_advertencias: !!causasConfirmadas,
            causas_confirmadas: causasConfirmadas
        },
        actor_id: req.usuario.id,
        actor_tipo: 'administrador',
        descripcion: `Reemplazo transaccional de jurado (bitácora ${data.bitacora_id}) — motivo: ${motivo_codigo}`
            + (causasConfirmadas ? ` — excepción administrativa: advertencias aceptadas ${causasConfirmadas.join(', ')}` : ''),
        ip_address: req.ip
    });

    res.json({ asignacion: data.asignacion, bitacora_id: data.bitacora_id });
});

router.patch('/:id/comentario-admin', soloNoMonitor, async (req, res) => {
    const { comentario_admin } = req.body;

    const { data: asig } = await supabase
        .from('asignaciones')
        .select('id, estado')
        .eq('id', req.params.id)
        .single();

    if (!asig) return res.status(404).json({ error: 'Asignación no encontrada' });
    if (asig.estado === 'anulado') return res.status(400).json({ error: 'La asignación está anulada' });

    const texto = typeof comentario_admin === 'string' ? comentario_admin.trim() : null;

    const { data, error } = await supabase
        .from('asignaciones')
        .update({ comentario_admin: texto || null, updated_at: new Date().toISOString() })
        .eq('id', req.params.id)
        .select('id, comentario_admin')
        .single();

    if (error) return res.status(500).json({ error: error.message });

    await auditoria.registrar({
        tabla: 'asignaciones',
        registro_id: req.params.id,
        accion: 'actualizar_comentario_admin_asignacion',
        entidad: 'asignaciones',
        entidad_id: req.params.id,
        datos_nuevos: { comentario_admin: texto || null },
        actor_id: req.usuario.id,
        actor_tipo: 'administrador',
        descripcion: texto ? `Comentario admin guardado en asignación ${req.params.id}` : `Comentario admin eliminado en asignación ${req.params.id}`,
        ip_address: req.ip
    });

    res.json({ mensaje: texto ? 'Comentario guardado' : 'Comentario eliminado', comentario_admin: data.comentario_admin });
});

// POST /api/admin/asignaciones/:id/estado
// Cambia estado_designacion sin restricción de fecha (solo admin).
// body: { accion: 'aceptar'|'rechazar'|'pendiente', distancia_km?: number, motivo?: string }
//
// Política de bonos al cambiar estado:
//   aceptar  → upsert bono si hay km + config (igual que usuario, pero sin fecha check)
//   rechazar → rechaza bonos pendientes de esa asignación (no puede cobrar si no asistió)
//   pendiente→ sin cambios en bonos (reabre la designación para que el usuario responda)
// ─────────────────────────────────────────────────────────────────────────────
router.post('/:id/estado', async (req, res) => {
    const { accion, distancia_km, motivo } = req.body;

    if (!['aceptar', 'rechazar', 'pendiente'].includes(accion)) {
        return res.status(400).json({ error: 'accion debe ser aceptar, rechazar o pendiente' });
    }

    const { data: asig } = await supabase
        .from('asignaciones')
        .select('id, rodeo_id, usuario_pagado_id, tipo_persona, estado, estado_designacion, distancia_km, rodeos(club, asociacion, fecha)')
        .eq('id', req.params.id)
        .single();

    if (!asig) return res.status(404).json({ error: 'Asignación no encontrada' });
    if (asig.estado === 'anulado') return res.status(400).json({ error: 'No se puede cambiar el estado de una asignación anulada' });

    const ahora        = new Date().toISOString();
    const estadoAntes  = asig.estado_designacion;
    const campos       = { updated_at: ahora };
    let mensajeBono    = '';
    let bonoCreado     = null;

    if (accion === 'aceptar') {
        campos.estado_designacion      = 'aceptado';
        campos.aceptado_en             = ahora;
        campos.observacion_designacion = null;

        // Km (opcional al aceptar desde admin; puede no tener km en rodeos pasados)
        const km = distancia_km ? parseInt(distancia_km) : null;
        if (km && km > 0) {
            campos.distancia_km = km;
            const { mensajeBono: mb, bonoCreado: b } = await upsertBonoDistanciaAdmin(
                req.params.id, asig.usuario_pagado_id, km, ahora
            );
            mensajeBono = mb;
            bonoCreado  = b;
        }

    } else if (accion === 'rechazar') {
        campos.estado_designacion = 'rechazado';
        if (motivo) campos.observacion_designacion = motivo.trim();

        // Rechazar bonos pendientes de esta asignación (no puede cobrar si no asistió)
        const { data: bonosRechazados } = await supabase
            .from('bonos_solicitados')
            .update({ estado: 'rechazado', observacion_admin: 'Designación rechazada por admin', updated_at: ahora })
            .eq('asignacion_id', req.params.id)
            .eq('estado', 'pendiente')
            .select('id');
        if (bonosRechazados?.length > 0) {
            mensajeBono = `${bonosRechazados.length} bono(s) pendiente(s) rechazado(s).`;
        }

    } else {
        // pendiente → reabre designación
        campos.estado_designacion       = 'pendiente';
        campos.aceptado_en              = null;
        campos.observacion_designacion  = null;
    }

    const { data: actualizado, error: errUpd } = await supabase
        .from('asignaciones')
        .update(campos)
        .eq('id', req.params.id)
        .select()
        .single();

    if (errUpd) {
        if (responderSiConflictoDesignacionRentado(errUpd, res)) return;
        return res.status(500).json({ error: errUpd.message });
    }

    const descripcionMap = {
        aceptar:   `Designación aceptada por admin: ${asig.rodeos?.club} (${asig.rodeos?.fecha})${distancia_km ? ` — ${distancia_km} km` : ''}`,
        rechazar:  `Designación rechazada por admin: ${asig.rodeos?.club} (${asig.rodeos?.fecha})${motivo ? ` — motivo: ${motivo}` : ''}`,
        pendiente: `Designación reabierta a pendiente por admin: ${asig.rodeos?.club} (${asig.rodeos?.fecha})`
    };

    await auditoria.registrar({
        tabla:            'asignaciones',
        registro_id:      req.params.id,
        accion:           'editar',
        datos_anteriores: { estado_designacion: estadoAntes },
        datos_nuevos:     { estado_designacion: campos.estado_designacion, distancia_km: distancia_km || undefined },
        actor_id:         req.usuario.id,
        actor_tipo:       'administrador',
        descripcion:      descripcionMap[accion],
        ip_address:       req.ip
    });

    console.log(`[ADMIN-ESTADO] asig=${req.params.id} accion=${accion} antes=${estadoAntes} ahora=${campos.estado_designacion} admin=${req.usuario.id} rodeo=${asig.rodeos?.fecha} club="${asig.rodeos?.club}"`);

    return res.json({
        mensaje:      `Designación ${accion === 'aceptar' ? 'aceptada' : accion === 'rechazar' ? 'rechazada' : 'reabierta'} correctamente. ${mensajeBono}`.trim(),
        estado_nuevo: campos.estado_designacion,
        bono_creado:  !!bonoCreado
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// PATCH /api/admin/asignaciones/:id/km
// Admin actualiza kilómetros de una asignación y crea/actualiza bono pendiente.
// Sin restricción de fecha (admin puede editar rodeos históricos).
// ─────────────────────────────────────────────────────────────────────────────
router.patch('/:id/km', async (req, res) => {
    const km = parseInt(req.body.distancia_km);
    if (!req.body.distancia_km || isNaN(km) || km <= 0) {
        return res.status(400).json({ error: 'distancia_km es requerida (número positivo)' });
    }

    const { data: asig } = await supabase
        .from('asignaciones')
        .select('id, usuario_pagado_id, estado, distancia_km, importacion_id')
        .eq('id', req.params.id)
        .single();

    if (!asig) return res.status(404).json({ error: 'Asignación no encontrada' });
    if (asig.estado === 'anulado') return res.status(400).json({ error: 'La asignación está anulada' });
    // El kilometraje genera un bono de distancia (pago): no aplica a asignaciones históricas importadas.
    if (await esAsignacionHistoricaImportada(supabase, asig)) return res.status(409).json({ error: MENSAJE_PAGO_ASIGNACION_HISTORICA });

    const ahora = new Date().toISOString();

    const { error: errUpd } = await supabase
        .from('asignaciones')
        .update({ distancia_km: km, updated_at: ahora })
        .eq('id', req.params.id);
    if (errUpd) return res.status(500).json({ error: errUpd.message });

    const { mensajeBono, bonoCreado } = await upsertBonoDistanciaAdmin(
        req.params.id, asig.usuario_pagado_id, km, ahora
    );

    await auditoria.registrar({
        tabla: 'asignaciones',
        registro_id: req.params.id,
        accion: 'editar',
        datos_anteriores: { distancia_km: asig.distancia_km },
        datos_nuevos: { distancia_km: km },
        actor_id: req.usuario.id,
        actor_tipo: 'administrador',
        descripcion: `Km actualizados por admin: ${km} km`,
        ip_address: req.ip
    });

    return res.json({
        mensaje: `Kilómetros actualizados: ${km} km. ${mensajeBono}`.trim(),
        bono_creado: !!bonoCreado
    });
});

// POST /api/admin/asignaciones/:id/recalcular
router.post('/:id/recalcular', async (req, res) => {
    const { data: asig } = await supabase
        .from('asignaciones')
        .select('*, rodeos(duracion_dias), usuarios_pagados(categoria, tipo_persona)')
        .eq('id', req.params.id)
        .single();

    if (!asig) return res.status(404).json({ error: 'Asignación no encontrada' });

    // Las asignaciones de una importación HISTÓRICA tienen pago 0 (ya pagadas fuera del sistema): no se recalculan con la tarifa actual.
    if (await esAsignacionHistoricaImportada(supabase, asig)) {
        return res.status(409).json({ error: MENSAJE_ASIGNACION_HISTORICA });
    }

    const tarifas = await obtenerTarifas();
    const calculo = calcularPagoBase(
        asig.tipo_persona,
        asig.usuarios_pagados?.categoria,
        asig.rodeos?.duracion_dias || asig.duracion_dias_aplicada,
        tarifas
    );

    const { data, error } = await supabase
        .from('asignaciones')
        .update({
            categoria_aplicada: calculo.categoria_aplicada,
            valor_diario_aplicado: calculo.valor_diario_aplicado,
            pago_base_calculado: calculo.pago_base_calculado,
            updated_at: new Date().toISOString()
        })
        .eq('id', req.params.id)
        .select()
        .single();

    if (error) return res.status(500).json({ error: error.message });

    await auditoria.registrar({
        tabla: 'asignaciones',
        registro_id: req.params.id,
        accion: 'editar',
        datos_anteriores: { valor_diario_aplicado: asig.valor_diario_aplicado, pago_base_calculado: asig.pago_base_calculado },
        datos_nuevos: { valor_diario_aplicado: calculo.valor_diario_aplicado, pago_base_calculado: calculo.pago_base_calculado },
        actor_id: req.usuario.id,
        actor_tipo: 'administrador',
        descripcion: 'Asignación recalculada con tarifas actuales',
        ip_address: req.ip
    });

    res.json(data);
});

// DELETE /api/admin/asignaciones/:id — anula asignación y rechaza sus bonos pendientes
router.delete('/:id', async (req, res) => {
    const { data: asig } = await supabase
        .from('asignaciones')
        .select('rodeo_id, usuario_pagado_id, tipo_persona, nombre_importado')
        .eq('id', req.params.id)
        .single();

    if (!asig) return res.status(404).json({ error: 'Asignación no encontrada' });

    const ahora = new Date().toISOString();

    // 1. Rechazar bonos pendientes de esta asignación
    await supabase
        .from('bonos_solicitados')
        .update({ estado: 'rechazado', updated_at: ahora })
        .eq('asignacion_id', req.params.id)
        .eq('estado', 'pendiente');

    // 2. Anular la asignación
    await supabase
        .from('asignaciones')
        .update({ estado: 'anulado', updated_at: ahora })
        .eq('id', req.params.id);

    // Trazabilidad (Historial Unificado de Designaciones): identidad
    // estructurada del jurado anulado y motivo opcional, en vez de solo el
    // texto de la descripción. No cambia el comportamiento de la anulación.
    const motivoAnulacion = typeof req.body?.motivo === 'string' && req.body.motivo.trim() ? req.body.motivo.trim().slice(0, 500) : null;
    await auditoria.registrar({
        tabla: 'asignaciones',
        registro_id: req.params.id,
        accion: 'eliminar',
        datos_anteriores: {
            rodeo_id: asig.rodeo_id, usuario_pagado_id: asig.usuario_pagado_id,
            tipo_persona: asig.tipo_persona, nombre: asig.nombre_importado || null
        },
        datos_nuevos: { estado: 'anulado', motivo: motivoAnulacion },
        actor_id: req.usuario.id,
        actor_tipo: 'administrador',
        descripcion: `Asignación eliminada: ${asig.nombre_importado || asig.usuario_pagado_id} del rodeo ${asig.rodeo_id}${motivoAnulacion ? ' — motivo: ' + motivoAnulacion : ''}`,
        ip_address: req.ip
    });

    res.json({ mensaje: 'Asignación eliminada y bonos pendientes rechazados' });
});

// POST /api/admin/asignaciones/validar-historial
// Verifica si un jurado ya fue asignado ANTERIORMENTE en la misma asociación del
// rodeo, y si tiene una designación en la fecha de rodeo inmediatamente anterior
// (mismo fin de semana/feriado consecutivo). Excluye siempre el propio rodeo_id
// actual (relevante al reasignar sobre un rodeo ya editado).
// body: { usuario_pagado_id, rodeo_id }
//
// Respuesta: se mantienen tiene_historial/asociacion/historial (consumidos hoy
// por guardarAsignacion() en rodeos.html — flujo de asignación manual genérica)
// y se agregan repite_asociacion / fecha_consecutiva (usados por el modal
// "Designar jurado").
router.post('/validar-historial', async (req, res) => {
    const { usuario_pagado_id, rodeo_id } = req.body;
    if (!usuario_pagado_id || !rodeo_id) {
        return res.status(400).json({ error: 'usuario_pagado_id y rodeo_id son requeridos' });
    }

    const { data: rodeo } = await supabase
        .from('rodeos')
        .select('id, asociacion, fecha, duracion_dias')
        .eq('id', rodeo_id)
        .single();

    if (!rodeo) return res.status(404).json({ error: 'Rodeo no encontrado' });
    if (!rodeo.asociacion) {
        return res.json({ tiene_historial: false, historial: [], repite_asociacion: null, fecha_consecutiva: null });
    }

    // Historial completo del jurado (paginado, sin depender del tope implícito de
    // filas de Supabase/PostgREST), excluyendo siempre el propio rodeo actual.
    const PAGINA = 900;
    let todasAsigs = [];
    {
        let offset = 0;
        while (true) {
            const { data: pagina, error } = await supabase
                .from('asignaciones')
                .select('id, rodeos!inner(id, club, asociacion, fecha, tipo_rodeo_nombre, duracion_dias)')
                .eq('usuario_pagado_id', usuario_pagado_id)
                .neq('estado', 'anulado')
                .neq('rodeo_id', rodeo_id)
                .order('created_at', { ascending: false })
                .range(offset, offset + PAGINA - 1);
            if (error) return res.status(500).json({ error: error.message });
            const filas = pagina || [];
            todasAsigs = todasAsigs.concat(filas);
            if (filas.length < PAGINA) break;
            offset += PAGINA;
        }
    }

    // ── Regla A: misma asociación (comparación normalizada, no texto crudo) ──
    const asocActualN = normalizar(rodeo.asociacion);
    const enAsociacion = todasAsigs.filter(a => normalizar(a.rodeos?.asociacion) === asocActualN);
    const historialCompat = enAsociacion.slice(0, 5).map(a => ({
        id:         a.id,
        club:       a.rodeos?.club,
        fecha:      a.rodeos?.fecha,
        tipo_rodeo: a.rodeos?.tipo_rodeo_nombre
    }));
    const masReciente = enAsociacion[0]; // ya viene ordenado desc por created_at
    const repite_asociacion = masReciente ? {
        club:           masReciente.rodeos?.club || null,
        asociacion:     masReciente.rodeos?.asociacion || null,
        fecha:          masReciente.rodeos?.fecha || null,
        tipo_rodeo:     masReciente.rodeos?.tipo_rodeo_nombre || null,
        duracion_dias:  masReciente.rodeos?.duracion_dias || null
    } : null;

    // ── Regla B: fecha de rodeo inmediatamente anterior (fin de semana / ─────
    //    feriado consecutivo, según calcularBloqueRodeo + contarSabadosEntre) ──
    const bloqueActual = calcularBloqueRodeo(rodeo.fecha, rodeo.duracion_dias || 1);
    let candidataConsecutiva = null;
    for (const a of todasAsigs) {
        const r = a.rodeos;
        if (!r?.fecha) continue;
        const bloqueH = calcularBloqueRodeo(r.fecha, r.duracion_dias || 1);
        if (bloqueH.fin >= bloqueActual.inicio) continue; // no es anterior al bloque actual
        if (contarSabadosEntre(bloqueH.fin, bloqueActual.inicio) !== 0) continue; // hubo un fin de semana libre entre medio
        if (!candidataConsecutiva || r.fecha > candidataConsecutiva.rodeos.fecha) candidataConsecutiva = a;
    }
    const fecha_consecutiva = candidataConsecutiva ? {
        club:          candidataConsecutiva.rodeos?.club || null,
        asociacion:    candidataConsecutiva.rodeos?.asociacion || null,
        fecha:         candidataConsecutiva.rodeos?.fecha || null,
        tipo_rodeo:    candidataConsecutiva.rodeos?.tipo_rodeo_nombre || null,
        duracion_dias: candidataConsecutiva.rodeos?.duracion_dias || null
    } : null;

    return res.json({
        tiene_historial: enAsociacion.length > 0,
        asociacion: rodeo.asociacion,
        historial: historialCompat,
        repite_asociacion,
        fecha_consecutiva
    });
});

// GET /api/admin/asignaciones/pendientes/sugerencias?q=texto
// Búsqueda en tiempo real de jurados por nombre (para el modal de resolver)
router.get('/pendientes/sugerencias', async (req, res) => {
    const { q = '' } = req.query;
    if (q.trim().length < 2) return res.json({ data: [] });

    const { data, error } = await supabase
        .from('usuarios_pagados')
        .select('id, nombre_completo, codigo_interno, categoria, tipo_persona')
        .eq('activo', true)
        .eq('tipo_persona', 'jurado')
        .ilike('nombre_completo', `%${q.trim()}%`)
        .order('nombre_completo')
        .limit(8);

    if (error) return res.status(500).json({ error: error.message });
    res.json({ data: data || [] });
});

// GET /api/admin/asignaciones/pendientes
router.get('/pendientes/lista', async (req, res) => {
    const { page = 1, limit = 50, problema } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let query = supabase
        .from('importaciones_pendientes')
        .select(`
            id, datos_originales, problema, estado, created_at,
            importaciones(nombre_archivo, created_at)
        `, { count: 'exact' })
        .eq('estado', 'pendiente')
        .order('created_at', { ascending: false })
        .range(offset, offset + parseInt(limit) - 1);

    if (problema) query = query.eq('problema', problema);

    const { data, error, count } = await query;
    if (error) return res.status(500).json({ error: error.message });

    res.json({ data, total: count });
});

// POST /api/admin/asignaciones/pendientes/:id/resolver
router.post('/pendientes/:id/resolver', async (req, res) => {
    const { usuario_pagado_id, tipo_rodeo_id, club, asociacion, fecha, accion } = req.body;
    // accion: 'insertar' | 'descartar'

    const { data: pendiente, error: errPend } = await supabase
        .from('importaciones_pendientes')
        .select('*')
        .eq('id', req.params.id)
        .maybeSingle();
    // P0 (2026-12-07): un error de lectura ya no se interpreta como "no existe".
    if (errPend) { console.error('[designaciones] No se pudo leer el registro pendiente:', errPend.message); return res.status(500).json({ error: 'No se pudo leer el registro pendiente.' }); }
    if (!pendiente) return res.status(404).json({ error: 'Registro pendiente no encontrado' });
    if (pendiente.estado !== 'pendiente') {
        return res.status(400).json({ error: 'Este registro ya fue resuelto' });
    }

    if (accion === 'descartar') {
        await supabase
            .from('importaciones_pendientes')
            .update({ estado: 'descartado', resuelto_por: req.usuario.id, resuelto_at: new Date().toISOString() })
            .eq('id', req.params.id);

        return res.json({ mensaje: 'Registro descartado' });
    }

    if (accion === 'insertar') {
        if (!usuario_pagado_id || !tipo_rodeo_id) {
            return res.status(400).json({ error: 'usuario_pagado_id y tipo_rodeo_id son requeridos para insertar' });
        }

        const { data: usuario } = await supabase
            .from('usuarios_pagados')
            .select('id, nombre_completo, tipo_persona, categoria')
            .eq('id', usuario_pagado_id)
            .single();

        const { data: tipo } = await supabase
            .from('tipos_rodeo')
            .select('id, nombre, duracion_dias')
            .eq('id', tipo_rodeo_id)
            .single();

        if (!usuario || !tipo) {
            return res.status(400).json({ error: 'Usuario o tipo de rodeo inválido' });
        }

        const tarifas = await obtenerTarifas();
        const calculo = calcularPagoBase('jurado', usuario.categoria, tipo.duracion_dias, tarifas);
        const fechaFinal = fecha || pendiente.datos_originales?.Fecha || pendiente.datos_originales?.fecha;
        const clubFinal = club || pendiente.datos_originales?.Club || pendiente.datos_originales?.club || '';
        const asocFinal = asociacion || pendiente.datos_originales?.Asociacion || '';

        // Crear rodeo si no existe
        let rodeoId;
        const { data: rodeoExistente, error: errRodeoEx } = await supabase
            .from('rodeos')
            .select('id')
            .eq('fecha', fechaFinal)
            .ilike('club', clubFinal)
            .eq('tipo_rodeo_id', tipo_rodeo_id)
            .limit(1);
        // P0 (2026-12-07): antes, si esta búsqueda fallaba, se creaba un rodeo DUPLICADO.
        if (errRodeoEx) { console.error('[designaciones] No se pudo verificar si el rodeo ya existe:', errRodeoEx.message); return res.status(500).json({ error: 'No se pudo verificar si el rodeo ya existe. No se registró nada; intente nuevamente.' }); }

        if (rodeoExistente && rodeoExistente.length > 0) {
            rodeoId = rodeoExistente[0].id;
        } else {
            const { data: nuevoRodeo, error: errNuevoRodeo } = await supabase
                .from('rodeos')
                .insert({
                    club: clubFinal,
                    asociacion: asocFinal,
                    fecha: fechaFinal,
                    tipo_rodeo_id,
                    tipo_rodeo_nombre: tipo.nombre,
                    duracion_dias: tipo.duracion_dias,
                    origen: 'importado',
                    importacion_id: pendiente.importacion_id,
                    created_by: req.usuario.id
                })
                .select()
                .single();
            if (errNuevoRodeo || !nuevoRodeo) { console.error('[designaciones] crear rodeo:', errNuevoRodeo?.message || 'sin respuesta'); return res.status(500).json({ error: 'No se pudo crear el rodeo. No se creó la designación; intente nuevamente.' }); }
            rodeoId = nuevoRodeo.id;
        }

        const { data: asignacion, error: errAsigIns } = await supabase
            .from('asignaciones')
            .insert({
                rodeo_id: rodeoId,
                usuario_pagado_id,
                tipo_persona: 'jurado',
                nombre_importado: usuario.nombre_completo,
                categoria_aplicada: calculo.categoria_aplicada,
                valor_diario_aplicado: calculo.valor_diario_aplicado,
                duracion_dias_aplicada: tipo.duracion_dias,
                pago_base_calculado: calculo.pago_base_calculado,
                estado: 'activo',
                estado_designacion: 'pendiente',
                publicado: false, // borrador: no visible para el jurado hasta "Publicar designaciones"
                created_by: req.usuario.id
            })
            .select()
            .single();

        if (errAsigIns || !asignacion) { console.error('[designaciones] crear designación:', errAsigIns?.message || 'sin respuesta'); return res.status(500).json({ error: 'No se pudo crear la designación; intente nuevamente (el rodeo, si se creó, se reutilizará).' }); }

        // P0 (2026-12-07): si no se marca como resuelto, el mismo pendiente
        // podría resolverse otra vez y duplicar la designación — se informa.
        const { error: errMarca } = await supabase
            .from('importaciones_pendientes')
            .update({
                estado: 'resuelto',
                asignacion_id: asignacion.id,
                rodeo_id: rodeoId,
                resuelto_por: req.usuario.id,
                resuelto_at: new Date().toISOString()
            })
            .eq('id', req.params.id);
        if (errMarca) { console.error('[designaciones] marcar pendiente resuelto:', errMarca.message); return res.status(500).json({ error: 'La designación se creó, pero no se pudo marcar el pendiente como resuelto. No lo resuelva otra vez; contacte al administrador del sistema.', asignacion }); }

        return res.json({ mensaje: 'Registro resuelto e insertado', asignacion });
    }

    res.status(400).json({ error: 'accion debe ser insertar o descartar' });
});

module.exports = router;

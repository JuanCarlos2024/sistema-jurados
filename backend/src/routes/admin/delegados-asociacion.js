// ─────────────────────────────────────────────────────────────────────────
// Módulo administrativo de Delegados de Asociación (catálogo de identidad en
// `delegados_asociacion`, migraciones 062/064). NO administra las cuentas de
// acceso institucional (`cuentas_institucionales`) — son conceptos distintos:
// esta pantalla gestiona a las PERSONAS seleccionables en el portal, no las
// credenciales de la asociación.
//
// Permisos: SOLO administrador pleno (rol_evaluacion === null), igual
// criterio allowlist que admin/propuesta-designacion.js, admin/temporadas.js
// e admin/informe-gestion.js (soloRolEvaluacion() sin argumentos). Director,
// Analista, Comisión Técnica, Monitor, Jefe de Área y Capacitador quedan
// bloqueados para TODO método (incluido GET) en todo este router — más
// estricto que lo mínimo pedido ("crear, suspender, reactivar o eliminar"),
// pero consistente con el resto de módulos sensibles del proyecto.
//
// Verificación previa a publicación (migración 073, pendiente de
// autorización): Crear/Suspender/Reactivar/Eliminar ya NO hacen la
// escritura principal y su auditoría en dos pasos separados — cada una pasa
// por una RPC que hace ambas cosas en UNA transacción (mismo patrón que
// 070 para el módulo institucional). Si el INSERT en auditoria falla, la
// operación principal tampoco queda aplicada: nunca se reporta éxito de una
// operación sin su registro de auditoría.
//
// Eliminación física (Caso A/B): `cartillas_delegado.delegado_asociacion_id`
// pasó de ON DELETE SET NULL a ON DELETE RESTRICT (migración 073) — ya no es
// posible, ni siquiera por una condición de carrera, que un DELETE pierda la
// identificación del responsable de una cartilla. La RPC
// eliminar_delegado_asociacion_con_auditoria() además chequea referencias en
// cartillas_delegado Y rodeos_delegado_institucional dentro de la MISMA
// transacción, con un lock FOR UPDATE sobre la fila del delegado — cierra la
// ventana de carrera, no solo la documenta (ver cabecera de 073). Si hay
// cualquier referencia, se bloquea el DELETE y se ofrece Suspender.
// ─────────────────────────────────────────────────────────────────────────
const express = require('express');
const router = express.Router();
const supabase = require('../../config/supabase');
const { soloRolEvaluacion } = require('../../middleware/auth');
const { claveExactaNombre, validarNombreDelegado, buscarPosiblesDuplicados } = require('../../services/delegadosAsociacion');

// Allowlist: solo administrador pleno (rol_evaluacion === null).
router.use(soloRolEvaluacion());

// Cuenta referencias reales a un delegado en las dos únicas tablas que lo
// referencian — nunca se asume, siempre se consulta.
async function contarReferencias(delegadoId) {
    const [{ data: cartillas, error: e1 }, { data: seleccionadas, error: e2 }] = await Promise.all([
        supabase.from('cartillas_delegado').select('id').eq('delegado_asociacion_id', delegadoId),
        supabase.from('rodeos_delegado_institucional').select('id').eq('delegado_asociacion_id', delegadoId)
    ]);
    if (e1) throw new Error(e1.message);
    if (e2) throw new Error(e2.message);
    return { cartillas: (cartillas || []).length, rodeosSeleccionado: (seleccionadas || []).length };
}

// ─── GET / — asociaciones ordinarias del catálogo oficial + conteos ───────
// Gestión de acceso institucional (078): además del conteo de delegados
// (sin cambios), incluye el estado de la CUENTA institucional de cada
// asociación (tabla distinta, join NUEVO en este archivo — primera vez que
// se consulta cuentas_institucionales desde este módulo). Nunca se expone
// password_hash: el SELECT la omite explícitamente.
//
// Fix (auditoría de producción, Nov-2026): el SELECT a cuentas_institucionales
// NO filtraba por rol_institucional, y el mapa `cuentaPorAsociacion` solo
// conserva UNA cuenta por asociación (la última recorrida) — si una
// asociación tiene cuenta de Delegado Y de Comisión (caso normal desde la
// 079), cuál de las dos "ganaba" dependía del orden en que Postgres
// devolviera las filas, pudiendo mostrar el correo de Comisión en lugar del
// de Delegado (ej. ARICA Y TARAPACA). Mismo criterio que
// comisiones-asociacion.js:GET /asociaciones, que ya filtraba correctamente
// por su propio rol — nunca se mezclan los dos roles institucionales.
router.get('/', async (req, res) => {
    const buscar = (req.query.buscar || '').toString().trim();

    let query = supabase
        .from('asociaciones')
        .select('id, nombre')
        .eq('activa', true)
        .eq('es_especial', false)
        .order('nombre');
    if (buscar) query = query.ilike('nombre', `%${buscar}%`);

    const { data: asociaciones, error: errAsoc } = await query;
    if (errAsoc) return res.status(500).json({ error: errAsoc.message });

    const [{ data: delegados, error: errDel }, { data: cuentas, error: errCuentas }] = await Promise.all([
        supabase.from('delegados_asociacion').select('asociacion_id, activo'),
        supabase.from('cuentas_institucionales')
            .select('id, email, asociacion_id, activo, primer_login, ultimo_acceso_en')
            .eq('rol_institucional', 'delegado_asociacion')
    ]);
    if (errDel) return res.status(500).json({ error: errDel.message });
    if (errCuentas) return res.status(500).json({ error: errCuentas.message });

    const conteos = {};
    for (const d of (delegados || [])) {
        if (!conteos[d.asociacion_id]) conteos[d.asociacion_id] = { activos: 0, suspendidos: 0 };
        if (d.activo) conteos[d.asociacion_id].activos++;
        else conteos[d.asociacion_id].suspendidos++;
    }

    const cuentaPorAsociacion = {};
    for (const c of (cuentas || [])) {
        cuentaPorAsociacion[c.asociacion_id] = c;
    }

    const resultado = (asociaciones || []).map(a => {
        const c = conteos[a.id] || { activos: 0, suspendidos: 0 };
        const cuenta = cuentaPorAsociacion[a.id] || null;
        return {
            asociacion_id: a.id,
            nombre: a.nombre,
            delegados_activos: c.activos,
            delegados_suspendidos: c.suspendidos,
            delegados_total: c.activos + c.suspendidos,
            // 'activa' | 'suspendida' | 'sin_cuenta' — nunca inferido de otra cosa.
            cuenta_institucional: cuenta ? {
                id: cuenta.id,
                email: cuenta.email,
                estado: cuenta.activo ? 'activa' : 'suspendida',
                primer_login: cuenta.primer_login,
                ultimo_acceso_en: cuenta.ultimo_acceso_en
            } : null
        };
    });

    res.json({ asociaciones: resultado });
});

// ─── GET /:asociacionId — nómina completa (activos Y suspendidos) ─────────
router.get('/:asociacionId', async (req, res) => {
    const { data: asociacion, error: errAsoc } = await supabase
        .from('asociaciones')
        .select('id, nombre')
        .eq('id', req.params.asociacionId)
        .maybeSingle();
    if (errAsoc) return res.status(500).json({ error: errAsoc.message });
    if (!asociacion) return res.status(404).json({ error: 'Asociación no encontrada.' });

    const buscar = (req.query.buscar || '').toString().trim();
    let query = supabase
        .from('delegados_asociacion')
        .select('id, nombre, activo, certificado, created_at')
        .eq('asociacion_id', asociacion.id)
        .order('nombre');
    if (buscar) query = query.ilike('nombre', `%${buscar}%`);

    const { data: delegados, error: errDel } = await query;
    if (errDel) return res.status(500).json({ error: errDel.message });

    res.json({
        asociacion: { id: asociacion.id, nombre: asociacion.nombre },
        delegados: (delegados || []).map(d => ({
            id: d.id,
            nombre: d.nombre,
            estado: d.activo ? 'activo' : 'suspendido',
            certificado: d.certificado,
            created_at: d.created_at
        }))
    });
});

// ─── POST / — crear delegado ───────────────────────────────────────────────
router.post('/', async (req, res) => {
    const nombre = (req.body?.nombre || '').toString().trim();
    const asociacionId = req.body?.asociacion_id;
    const certificado = req.body?.certificado === true;

    if (!nombre) return res.status(400).json({ error: 'El nombre completo es obligatorio.' });
    if (!asociacionId) return res.status(400).json({ error: 'La asociación es obligatoria.' });

    const { data: asociacion, error: errAsoc } = await supabase
        .from('asociaciones')
        .select('id, activa, es_especial')
        .eq('id', asociacionId)
        .maybeSingle();
    if (errAsoc) return res.status(500).json({ error: errAsoc.message });
    if (!asociacion || !asociacion.activa || asociacion.es_especial) {
        return res.status(400).json({ error: 'La asociación indicada no es válida para este módulo.' });
    }

    // Mismo criterio de normalización que usa el resto del catálogo (nunca
    // reimplementado): services/delegadosAsociacion.js:claveExactaNombre().
    const nombreNormalizado = claveExactaNombre(nombre);

    const { data: existente, error: errDup } = await supabase
        .from('delegados_asociacion')
        .select('id')
        .eq('asociacion_id', asociacionId)
        .eq('nombre_normalizado', nombreNormalizado)
        .maybeSingle();
    if (errDup) return res.status(500).json({ error: errDup.message });
    if (existente) return res.status(409).json({ error: 'Ya existe un delegado con ese nombre en esta asociación.', code: 'DUPLICADO' });

    // crear_delegado_asociacion_con_auditoria (migración 073): INSERT +
    // auditoría en una sola transacción — si la auditoría falla, el alta
    // tampoco queda aplicada.
    const { data: nuevo, error: errIns } = await supabase
        .rpc('crear_delegado_asociacion_con_auditoria', {
            p_nombre: nombre,
            p_nombre_normalizado: nombreNormalizado,
            p_asociacion_id: asociacionId,
            p_certificado: certificado,
            p_administrador_id: req.usuario.id
        });

    if (errIns) {
        // El mismo UNIQUE (nombre_normalizado, asociacion_id) de la
        // migración 062 sigue aplicando — red de seguridad ante una carrera
        // concurrente, sin alta ni auditoría en ese caso.
        if (errIns.code === '23505') {
            return res.status(409).json({ error: 'Ya existe un delegado con ese nombre en esta asociación.', code: 'DUPLICADO' });
        }
        return res.status(500).json({ error: errIns.message });
    }

    res.status(201).json({
        delegado: { id: nuevo.id, nombre: nuevo.nombre, estado: 'activo', certificado: nuevo.certificado, created_at: nuevo.created_at }
    });
});

// ─── PATCH /:id/nombre — corregir el nombre (migración 108) ──────────────
// Edita el MISMO registro (mismo id): nunca elimina ni recrea al delegado,
// nunca toca asociación, estado, certificación ni fecha de registro, ni
// selecciones de rodeo (referencian por id). Solo las cartillas en BORRADOR
// de este mismo delegado (por id) que nunca fueron enviadas oficialmente
// reciben el nombre corregido; las enviadas/oficiales/reabiertas y sus
// versiones históricas conservan su copia. Todo (delegado, borradores y
// auditoría) ocurre en una sola transacción dentro de la RPC. La identidad
// del administrador sale de req.usuario (JWT firmado), nunca del body.
//
// Duplicados: un nombre IDÉNTICO a otro delegado de la misma asociación se
// rechaza (la UNIQUE de la 062 lo impediría igual). Un nombre PARECIDO
// (variante de tildes/mayúsculas o nombre contenido en otro) devuelve 409
// POSIBLE_DUPLICADO con la lista para revisión; el administrador puede
// confirmar y guardar igualmente (`confirmar_posible_duplicado: true`).
// Nunca se fusionan registros.
router.patch('/:id/nombre', async (req, res) => {
    const validacion = validarNombreDelegado(req.body?.nombre);
    if (!validacion.ok) return res.status(400).json({ error: validacion.error, code: 'NOMBRE_INVALIDO' });
    const nombre = validacion.nombre;
    const confirmarPosibleDuplicado = req.body?.confirmar_posible_duplicado === true;

    const { data: actual, error: errActual } = await supabase
        .from('delegados_asociacion')
        .select('id, nombre, asociacion_id')
        .eq('id', req.params.id)
        .maybeSingle();
    if (errActual) return res.status(500).json({ error: errActual.message });
    if (!actual) return res.status(404).json({ error: 'Delegado no encontrado.' });

    if (actual.nombre === nombre) {
        return res.status(400).json({ error: 'El nombre ingresado es igual al actual; no hay cambios que guardar.', code: 'SIN_CAMBIOS' });
    }

    const { data: mismaAsociacion, error: errOtros } = await supabase
        .from('delegados_asociacion')
        .select('id, nombre, activo')
        .eq('asociacion_id', actual.asociacion_id);
    if (errOtros) return res.status(500).json({ error: errOtros.message });

    const otros = (mismaAsociacion || []).filter(d => d.id !== actual.id);
    const posibles = buscarPosiblesDuplicados(nombre, otros).map(d => ({
        id: d.id, nombre: d.nombre, estado: d.activo ? 'activo' : 'suspendido', motivo: d.motivo
    }));

    if (posibles.some(d => d.motivo === 'IDENTICO')) {
        return res.status(409).json({
            error: 'Ya existe otro delegado con ese nombre en esta asociación. No se guardó el cambio; los registros no se fusionan automáticamente.',
            code: 'DUPLICADO',
            posibles_duplicados: posibles
        });
    }
    if (posibles.length > 0 && !confirmarPosibleDuplicado) {
        return res.status(409).json({
            error: 'Existen delegados con un nombre parecido en esta asociación. Revise si se trata de la misma persona antes de guardar.',
            code: 'POSIBLE_DUPLICADO',
            posibles_duplicados: posibles
        });
    }

    const { data, error } = await supabase.rpc('editar_nombre_delegado_asociacion_con_auditoria', {
        p_delegado_id: actual.id,
        p_nombre: nombre,
        p_nombre_normalizado: claveExactaNombre(nombre),
        p_administrador_id: req.usuario.id
    });

    if (error) {
        if (error.message?.includes('DELEGADO_NO_ENCONTRADO')) return res.status(404).json({ error: 'Delegado no encontrado.' });
        if (error.message?.includes('NOMBRE_SIN_CAMBIOS')) {
            return res.status(400).json({ error: 'El nombre ingresado es igual al actual; no hay cambios que guardar.', code: 'SIN_CAMBIOS' });
        }
        if (error.message?.includes('ADMINISTRADOR_NO_VALIDO')) {
            return res.status(403).json({ error: 'La sesión no corresponde a un administrador válido.', code: 'ADMINISTRADOR_NO_VALIDO' });
        }
        if (error.message?.includes('NOMBRE_DELEGADO_INVALIDO')) {
            return res.status(400).json({ error: 'El nombre completo es obligatorio y no puede contener solo espacios.', code: 'NOMBRE_INVALIDO' });
        }
        // Red de seguridad ante una carrera: la UNIQUE de la 062 rechaza el
        // cambio completo (ni nombre nuevo ni auditoría).
        if (error.code === '23505') {
            return res.status(409).json({ error: 'Ya existe otro delegado con ese nombre en esta asociación. No se guardó el cambio.', code: 'DUPLICADO' });
        }
        return res.status(500).json({ error: error.message });
    }

    res.json({
        ok: true,
        nombre_anterior: actual.nombre,
        delegado: {
            id: data.id,
            nombre: data.nombre,
            estado: data.activo ? 'activo' : 'suspendido',
            certificado: data.certificado,
            created_at: data.created_at
        },
        posibles_duplicados: posibles
    });
});

// ─── PATCH /:id/suspender ───────────────────────────────────────────────
router.patch('/:id/suspender', async (req, res) => {
    // Informativo únicamente (no es un gate de corrección): nunca reemplaza
    // ni desvincula responsabilidades existentes, solo se muestra como
    // advertencia al administrador. No necesita ser race-free porque no
    // decide si la operación procede — eso ya no depende de este chequeo.
    let referencias = { cartillas: 0, rodeosSeleccionado: 0 };
    try {
        referencias = await contarReferencias(req.params.id);
    } catch (e) { /* si falla, se omite la advertencia, nunca bloquea la suspensión */ }

    const descripcion = `Suspensión de delegado`
        + (referencias.cartillas > 0 || referencias.rodeosSeleccionado > 0
            ? ` (con antecedentes: ${referencias.cartillas} cartilla(s), ${referencias.rodeosSeleccionado} selección(es) de rodeo — no se modificaron)`
            : '');

    // suspender_delegado_asociacion_con_auditoria (migración 073): UPDATE +
    // auditoría en una sola transacción.
    const { data, error } = await supabase.rpc('suspender_delegado_asociacion_con_auditoria', {
        p_delegado_id: req.params.id,
        p_administrador_id: req.usuario.id,
        p_descripcion: descripcion
    });

    if (error) {
        if (error.message?.includes('DELEGADO_NO_ENCONTRADO')) return res.status(404).json({ error: 'Delegado no encontrado.' });
        if (error.message?.includes('DELEGADO_YA_SUSPENDIDO')) return res.status(409).json({ error: 'El delegado ya está suspendido.' });
        return res.status(500).json({ error: error.message });
    }

    res.json({
        ok: true,
        delegado: { id: data.id, nombre: data.nombre, estado: 'suspendido' },
        advertencias: { cartillas_vinculadas: referencias.cartillas, rodeos_con_seleccion: referencias.rodeosSeleccionado }
    });
});

// ─── PATCH /:id/reactivar ───────────────────────────────────────────────
router.patch('/:id/reactivar', async (req, res) => {
    // reactivar_delegado_asociacion_con_auditoria (migración 073): UPDATE +
    // auditoría en una sola transacción. Nunca toca `certificado`.
    const { data, error } = await supabase.rpc('reactivar_delegado_asociacion_con_auditoria', {
        p_delegado_id: req.params.id,
        p_administrador_id: req.usuario.id
    });

    if (error) {
        if (error.message?.includes('DELEGADO_NO_ENCONTRADO')) return res.status(404).json({ error: 'Delegado no encontrado.' });
        if (error.message?.includes('DELEGADO_YA_ACTIVO')) return res.status(409).json({ error: 'El delegado ya está activo.' });
        return res.status(500).json({ error: error.message });
    }

    res.json({ ok: true, delegado: { id: data.id, nombre: data.nombre, estado: 'activo', certificado: data.certificado } });
});

// ─── DELETE /:id — Caso A (sin historial) o Caso B (bloqueado) ───────────
router.delete('/:id', async (req, res) => {
    if (req.body?.confirmar !== true) {
        return res.status(400).json({ error: 'Confirmación requerida para eliminar definitivamente.' });
    }

    // eliminar_delegado_asociacion_con_auditoria (migración 073): toma un
    // lock FOR UPDATE sobre el delegado y chequea referencias en
    // cartillas_delegado/rodeos_delegado_institucional DENTRO de la misma
    // transacción del DELETE — cierra la condición de carrera entre el
    // chequeo y el borrado (antes eran dos llamadas separadas). Reforzada
    // además por el ON DELETE RESTRICT de la FK (antes SET NULL).
    const { data, error } = await supabase.rpc('eliminar_delegado_asociacion_con_auditoria', {
        p_delegado_id: req.params.id,
        p_administrador_id: req.usuario.id
    });

    if (error) {
        if (error.message?.includes('DELEGADO_NO_ENCONTRADO')) return res.status(404).json({ error: 'Delegado no encontrado.' });
        if (error.message?.includes('DELEGADO_TIENE_HISTORIAL') || error.code === '23503') {
            return res.status(409).json({
                error: 'Este delegado tiene antecedentes asociados a rodeos o cartillas. Para conservar el historial, puede suspenderlo, pero no eliminarlo definitivamente.',
                code: 'TIENE_HISTORIAL'
            });
        }
        return res.status(500).json({ error: error.message });
    }

    res.json({ ok: true, eliminado: true, delegado: { id: data.id, nombre: data.nombre } });
});

module.exports = router;

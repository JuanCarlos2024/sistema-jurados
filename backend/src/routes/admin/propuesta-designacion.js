// ─────────────────────────────────────────────────────────────────────────
// Propuesta de Designación de Jurados — Etapa 2 (infraestructura de datos)
// + Etapa 3 (motor en modo DRY-RUN, POST /dry-run más abajo).
//
// Este router expone catálogos, diagnóstico, y el motor de propuesta en modo
// SIMULACIÓN (dry-run). El dry-run NO escribe nada en la base de datos: no
// inserta, no actualiza, no elimina asignaciones — es de solo lectura sobre
// rodeos/asignaciones/usuarios_pagados/disponibilidad. NO crea todavía el
// flujo real de "confirmar propuesta". Eso corresponde a una etapa posterior.
//
// Permisos: HOY, SOLO Administrador pleno (rol_evaluacion = null). Cualquier
// otro perfil —incluyendo monitor, analista, comisión técnica, director/Jefe
// Área Deportiva o cualquier sub-rol futuro— queda DENEGADO por defecto.
//
// Esto es una ALLOWLIST, no un blocklist: se usa `soloRolEvaluacion(...)` (ya
// existente en middleware/auth.js) SIN argumentos, lo que permite únicamente
// rol_evaluacion === null (admin pleno) y deniega cualquier otro valor. Para
// habilitar un perfil adicional en el futuro (ej. Jefe Área Deportiva, que en
// este sistema corresponde a rol_evaluacion 'director'), basta con agregar su
// código a la llamada: soloRolEvaluacion('director'). No requiere tocar la
// lógica de las rutas ni el middleware en sí.
// ─────────────────────────────────────────────────────────────────────────
const express = require('express');
const router = express.Router();
const supabase = require('../../config/supabase');
const auditoria = require('../../services/auditoria');
const { resolverComuna, cargarCatalogoResolucionComunas } = require('../../services/geografia');
const { soloRolEvaluacion } = require('../../middleware/auth');
const {
    generarSimulacion, cargarDatosMotor, ejecutarSimulacion, filtrarRodeosSinJuradoEfectivo, evaluarCandidatoDirecto, TOP_N_TODOS_LOS_CANDIDATOS,
    cargarHistorialRecienteBatch, construirEstadoDesdeBD, construirEquidadDesignacionesAgregada, construirEquidadDesignacionesCandidato,
    designacionesPorJuradoAConteos
} = require('../../services/motorPropuestaDesignacion');
// Fase 2B — motor GLOBAL (opcional, ver POST /dry-run): encuentra una
// asignación con cobertura total cuando el motor local (greedy, arriba) deja
// rodeos sin cubrir pudiendo cubrirlos. Nunca se activa por defecto — solo
// cuando el body del dry-run pide explícitamente motor:'global'.
const { generarSimulacionGlobal } = require('../../services/motorPropuestaDesignacionGlobal');
// Incidente 2026-11-25 — errores internos del dry-run: detalle solo en logs.
const { construirRespuestaErrorInterno } = require('../../services/erroresSeguros');
const { seleccionarPorLotes } = require('../../services/consultaPorLotes');
const { claveClubAsociacion, sugerirComunaParaClub, normalizarClub, normalizarAsociacionClub } = require('../../services/clubUbicaciones');
const { clasificarJurado } = require('../../services/diagnosticoJurados');
// Auditoría de elegibilidad (Etapa B) — mismo estado de 3 niveles que ahora
// también usa Rodeos → "Designar jurado" (rodeos.js/asignaciones.js), para
// que ambas pantallas describan a un candidato con el mismo criterio. Acá
// NO se reevalúa nada (ejecutarSimulacion() ya corrió evaluarCandidato()) —
// solo se clasifica el array `causas` que el motor ya devuelve.
const { clasificarCausas, separarCausas, evaluarElegibilidadJurado, ESTADOS_ELEGIBILIDAD } = require('../../services/elegibilidadJurado');
const { calcularBloqueRodeo } = require('../../services/feriados');
const {
    construirDetalleDesdeResultado, detectarConflictoInterno, decidirEstadoSeleccion, resumenPropuesta,
    resolverFilaALiberar, obtenerJuradoEfectivo, ESTADOS_REVISION,
    evaluarCambiosParaGuardar, construirComparacionVersiones,
    decidirEstadoAlGuardar, ordenarDetallePorPresentacion
} = require('../../services/propuestaDesignacion');

// Registro liviano de la ÚLTIMA acción administrativa vigente sobre una fila
// (quién y cuándo confirmó/modificó) — dentro de metricas_json, sin
// migración. La fuente oficial e inmutable de cada acción sigue siendo
// auditoria (+ bitacora_designaciones para cambios de jurado); este campo
// solo permite mostrar el check verde con su autor sin otra consulta.
function marcaRevisionAdministrativa(accion, actorId, extra = {}) {
    return { accion, actor_id: actorId, fecha: new Date().toISOString(), ...extra };
}
const { firmarPreview, verificarPreviewToken, mapaPorRodeo } = require('../../services/previewIntegridad');
const { cargarConfiguracionDesignacionActiva, cargarConfiguracionDesignacionPorId } = require('../../services/configuracionDesignacionRepositorio');
// Etapa 4, sección 41/43/44: resumen liviano (id/numero_version + reglas de
// distancia + orden de criterios) para que la UI muestre un indicador de
// versión y checks/explicaciones dinámicos — nunca hardcodeados a V1.
const { construirResumenParaUI } = require('../../services/configuracionDesignacion');
// "Aplicar propuesta a Rodeos" (más abajo, POST /propuestas/:id/aplicar):
// reutiliza el MISMO cálculo de pago que usa la designación manual (POST
// /api/admin/asignaciones) — única función de cálculo real, nunca reimplementada.
const { obtenerTarifas, calcularPagoBase } = require('../../services/calculo');
// Fase 2C, sección 5 — exportación Excel/PDF de una propuesta (borrador o
// ya aplicada), reutilizando exceljs/pdfkit (ya presentes en el proyecto).
const { exportarPropuestaExcel, exportarPropuestaPDF } = require('../../services/propuestaDesignacionExport');
const { DECISION, clasificarDecisionFila, indexarEvidencia, contarDecisiones } = require('../../services/evidenciaDecisionPropuesta');
const { categoriaJurado } = require('../../services/categoriaJurado');

// Asignaciones REALES creadas desde filas de propuesta (activas o anuladas).
// Una fila con asignación vinculada es registro histórico de una aplicación
// ya consumada: el borrador no se edita (los cambios van por Rodeos, con su
// propia trazabilidad de reemplazo/anulación).
async function asignacionesDeFilas(detalleIds) {
    const ids = (detalleIds || []).filter(Boolean);
    if (ids.length === 0) return [];
    const { data, error } = await supabase.from('asignaciones')
        .select('id, propuesta_detalle_id, estado, estado_designacion, publicado')
        .in('propuesta_detalle_id', ids);
    if (error) throw new Error(error.message);
    return data || [];
}
// Evidencia de decisión individual de varias filas (solo lecturas). Devuelve
// la función de indexarEvidencia, o null si alguna lectura falla.
async function cargarEvidenciaDecisionFilas(detalleIds) {
    const ids = (detalleIds || []).filter(Boolean);
    if (ids.length === 0) return indexarEvidencia({});
    try {
        const bit = [], aud = [];
        for (let i = 0; i < ids.length; i += 150) {
            const lote = ids.slice(i, i + 150);
            const [rb, ra] = await Promise.all([
                supabase.from('bitacora_designaciones').select('propuesta_detalle_id, tipo_movimiento').in('propuesta_detalle_id', lote),
                supabase.from('auditoria').select('tabla, registro_id, accion, datos_nuevos').eq('tabla', 'propuestas_designacion_detalle').in('registro_id', lote),
            ]);
            if (rb.error || ra.error) return null;
            bit.push(...(rb.data || [])); aud.push(...(ra.data || []));
        }
        return indexarEvidencia({ bitacora: bit, auditoria: aud });
    } catch (_) {
        return null;
    }
}
const DESCRIPCION_DECISION_APLICADA = {
    CONFIRMACION_COMPROBADA: 'confirmado individualmente por el administrador',
    MODIFICACION_COMPROBADA: 'modificación administrativa registrada',
    MODIFICACION_SIN_REGISTRO: 'jurado cambiado en el borrador sin registro individual',
    CLASIFICACION_AUTOMATICA: 'sin confirmación individual registrada — estado automático del borrador',
    PENDIENTE: 'sugerencia del motor, sin revisión manual',
    NO_VERIFICADA: 'revisión individual no verificable al momento de aplicar',
};

function responderFilaYaAplicada(res, asigs) {
    return res.status(409).json({
        code: 'FILA_YA_APLICADA',
        error: 'Este rodeo ya fue aplicado a Rodeos: existe una designación real creada desde esta fila. ' +
            'El borrador se conserva como registro histórico y no se modifica; cualquier cambio de jurado debe hacerse desde Rodeos (reemplazo o anulación).',
        asignaciones: asigs.length
    });
}

// ─── Respuesta uniforme cuando la configuración de designación no se pudo
// resolver o resultó inválida — NUNCA se ejecuta el motor en ese caso
// (sección 6/7 del pedido de Etapa 3: fallar cerrado, jamás
// construirConfiguracionDefaultV1() como respaldo productivo).
function responderConfiguracionNoResuelta(res, carga) {
    return res.status(500).json({ error: carga.error, detalle: carga.detalle });
}

// Allowlist: solo administrador pleno (rol_evaluacion === null) hoy.
router.use(soloRolEvaluacion());

const CODIGOS_CLASIFICACION = [
    'interclubes', 'provincial', 'interasociaciones', 'zonal', 'clasificatorio', 'nacional'
];

// ─── GET /comunas?q= — catálogo comunas_chile para selector con búsqueda ───
// Sin q: devuelve el catálogo completo (345 comunas, tamaño manejable para un
// <datalist>). Con q (2+ caracteres): filtra por nombre, útil para búsqueda.
router.get('/comunas', async (req, res) => {
    const { q = '' } = req.query;
    let query = supabase
        .from('comunas_chile')
        .select('id, nombre, region, latitud, longitud')
        .eq('activo', true)
        .order('nombre', { ascending: true })
        .limit(400);

    if (q.trim().length >= 2) {
        query = query.ilike('nombre', `%${q.trim()}%`).limit(50);
    }

    const { data, error } = await query;
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
});

// ─── GET /clasificaciones — las 6 clasificaciones + su matriz A/B/C ────────
router.get('/clasificaciones', async (req, res) => {
    const { data: clasificaciones, error } = await supabase
        .from('clasificaciones_designacion')
        .select('id, codigo, nombre, orden')
        .order('orden', { ascending: true });

    if (error) return res.status(500).json({ error: error.message });

    const { data: matriz, error: errMatriz } = await supabase
        .from('clasificacion_categoria_matriz')
        .select('clasificacion_id, categoria, elegible, prioridad');

    if (errMatriz) return res.status(500).json({ error: errMatriz.message });

    const matrizPorClasificacion = {};
    for (const fila of (matriz || [])) {
        if (!matrizPorClasificacion[fila.clasificacion_id]) matrizPorClasificacion[fila.clasificacion_id] = [];
        matrizPorClasificacion[fila.clasificacion_id].push({
            categoria: fila.categoria, elegible: fila.elegible, prioridad: fila.prioridad
        });
    }

    res.json((clasificaciones || []).map(c => ({
        ...c,
        matriz: (matrizPorClasificacion[c.id] || []).sort((a, b) => a.prioridad - b.prioridad)
    })));
});

// ─── GET /tipos-rodeo-clasificacion — tipos_rodeo con su clasificación actual ───
router.get('/tipos-rodeo-clasificacion', async (req, res) => {
    const { activo } = req.query;
    let query = supabase
        .from('tipos_rodeo')
        .select('id, nombre, duracion_dias, activo, clasificacion_designacion_id, clasificaciones_designacion(codigo, nombre)')
        .order('nombre', { ascending: true });

    if (activo !== undefined) query = query.eq('activo', activo === 'true');

    const { data, error } = await query;
    if (error) return res.status(500).json({ error: error.message });

    res.json((data || []).map(t => ({
        id: t.id,
        nombre: t.nombre,
        duracion_dias: t.duracion_dias,
        activo: t.activo,
        clasificacion_codigo: t.clasificaciones_designacion?.codigo || null,
        clasificacion_nombre: t.clasificaciones_designacion?.nombre || null
    })));
});

// ─── PATCH /tipos-rodeo/:id/clasificacion — editar clasificación de un tipo ───
// Body: { clasificacion_codigo: 'interclubes'|'provincial'|...|null }
// NO toca nombre/duracion_dias/categoria_rodeo_id del tipo — solo este campo.
router.patch('/tipos-rodeo/:id/clasificacion', async (req, res) => {
    const { clasificacion_codigo } = req.body;

    if (clasificacion_codigo !== null && clasificacion_codigo !== undefined && !CODIGOS_CLASIFICACION.includes(clasificacion_codigo)) {
        return res.status(400).json({
            error: `clasificacion_codigo inválido. Valores permitidos: ${CODIGOS_CLASIFICACION.join(', ')}, o null (sin clasificar)`
        });
    }

    const { data: tipoAnterior } = await supabase
        .from('tipos_rodeo')
        .select('id, nombre, clasificacion_designacion_id')
        .eq('id', req.params.id)
        .single();

    if (!tipoAnterior) return res.status(404).json({ error: 'Tipo de rodeo no encontrado' });

    let clasificacion_designacion_id = null;
    let clasificacionNombre = 'Sin clasificar';
    if (clasificacion_codigo) {
        const { data: clas } = await supabase
            .from('clasificaciones_designacion')
            .select('id, nombre')
            .eq('codigo', clasificacion_codigo)
            .single();
        if (!clas) return res.status(400).json({ error: 'Clasificación no encontrada' });
        clasificacion_designacion_id = clas.id;
        clasificacionNombre = clas.nombre;
    }

    const { data, error } = await supabase
        .from('tipos_rodeo')
        .update({ clasificacion_designacion_id, updated_at: new Date().toISOString() })
        .eq('id', req.params.id)
        .select('id, nombre, clasificacion_designacion_id')
        .single();

    if (error) return res.status(500).json({ error: error.message });

    await auditoria.registrar({
        tabla: 'tipos_rodeo',
        registro_id: req.params.id,
        accion: 'editar',
        datos_anteriores: { clasificacion_designacion_id: tipoAnterior.clasificacion_designacion_id },
        datos_nuevos: { clasificacion_designacion_id },
        actor_id: req.usuario.id,
        actor_tipo: 'administrador',
        descripcion: `Clasificación de designación de "${tipoAnterior.nombre}" → ${clasificacionNombre}`,
        ip_address: req.ip
    });

    res.json(data);
});

// ─── GET /asociaciones-existentes — valores DISTINCT ya usados en el sistema ──
// Alimenta el datalist de sugerencias al completar la asociación de un
// jurado (panel "Datos pendientes"). Devuelve exactamente los valores tal
// como están guardados hoy en rodeos.asociacion y usuarios_pagados.asociacion
// — SIN normalizar, SIN fusionar, SIN fuzzy matching. "BÍO-BÍO" y
// "RÍO BÍO-BÍO" (o cualquier otro par distinto) aparecen como dos entradas
// separadas, tal cual están en la base. Sigue siendo posible escribir un
// valor nuevo que no esté en la lista — esto es solo una sugerencia.
router.get('/asociaciones-existentes', async (req, res) => {
    const [{ data: rodeosAsoc, error: e1 }, { data: usuariosAsoc, error: e2 }] = await Promise.all([
        supabase.from('rodeos').select('asociacion').eq('estado', 'activo'),
        supabase.from('usuarios_pagados').select('asociacion').eq('activo', true)
    ]);
    if (e1) return res.status(500).json({ error: e1.message });
    if (e2) return res.status(500).json({ error: e2.message });

    const valores = new Set();
    for (const r of (rodeosAsoc || [])) if (r.asociacion && r.asociacion.trim()) valores.add(r.asociacion.trim());
    for (const u of (usuariosAsoc || [])) if (u.asociacion && u.asociacion.trim()) valores.add(u.asociacion.trim());

    res.json({ asociaciones: [...valores].sort((a, b) => a.localeCompare(b, 'es')) });
});

// ─── GET /diagnostico — contadores de datos incompletos (solo lectura) ────
// No muta nada. Pensado para saber, antes de construir el motor, qué datos
// faltan: comuna/clasificación en rodeos, categoría/comuna/asociación en
// jurados, y resolución de la comuna en texto libre del jurado contra el
// catálogo comunas_chile (comparación conservadora, sin fuzzy matching).
router.get('/diagnostico', async (req, res) => {
    // ── Rodeos activos: con/sin comuna, con/sin clasificación (heredada del tipo) ──
    const PAGINA = 900;
    let rodeos = [];
    {
        let offset = 0;
        while (true) {
            const { data: pagina, error } = await supabase
                .from('rodeos')
                .select('id, comuna_id, tipo_rodeo_id, tipos_rodeo(clasificacion_designacion_id)')
                .eq('estado', 'activo')
                .range(offset, offset + PAGINA - 1);
            if (error) return res.status(500).json({ error: error.message });
            const filas = pagina || [];
            rodeos = rodeos.concat(filas);
            if (filas.length < PAGINA) break;
            offset += PAGINA;
        }
    }

    const diagnosticoRodeos = {
        total: rodeos.length,
        con_comuna: rodeos.filter(r => !!r.comuna_id).length,
        sin_comuna: rodeos.filter(r => !r.comuna_id).length,
        con_clasificacion: rodeos.filter(r => !!r.tipos_rodeo?.clasificacion_designacion_id).length,
        sin_clasificacion: rodeos.filter(r => !r.tipos_rodeo?.clasificacion_designacion_id).length
    };

    // ── Tipos de rodeo: clasificados vs sin clasificar ──
    const { data: tipos, error: errTipos } = await supabase
        .from('tipos_rodeo')
        .select('id, clasificacion_designacion_id')
        .eq('activo', true);
    if (errTipos) return res.status(500).json({ error: errTipos.message });

    const diagnosticoTipos = {
        total: (tipos || []).length,
        clasificados: (tipos || []).filter(t => !!t.clasificacion_designacion_id).length,
        sin_clasificar: (tipos || []).filter(t => !t.clasificacion_designacion_id).length
    };

    // ── Jurados activos: categoría, comuna, asociación, resolución de comuna ──
    const { data: jurados, error: errJ } = await supabase
        .from('usuarios_pagados')
        .select('id, categoria, comuna, asociacion')
        .eq('activo', true)
        .eq('tipo_persona', 'jurado');
    if (errJ) return res.status(500).json({ error: errJ.message });

    // Catálogo de resolución de comuna (comunas_chile + comunas_chile_alias),
    // cargado una sola vez — mismo mecanismo central que usará el futuro motor.
    let catalogoComunas;
    try {
        catalogoComunas = await cargarCatalogoResolucionComunas();
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }

    // Misma función que usa GET /jurados-pendientes — un solo criterio, para
    // que el contador de aquí y la lista de allá nunca puedan divergir.
    let conCategoria = 0, sinCategoria = 0;
    let conComuna = 0, sinComuna = 0, comunaResuelta = 0, comunaNoReconocida = 0;
    let asociacionVacia = 0;

    for (const j of (jurados || [])) {
        const c = clasificarJurado(j, catalogoComunas);
        if (c.sinCategoria) sinCategoria++; else conCategoria++;
        if (c.sinComuna) sinComuna++; else conComuna++;
        if (c.comunaNoReconocida) comunaNoReconocida++; else if (!c.sinComuna) comunaResuelta++;
        if (c.sinAsociacion) asociacionVacia++;
    }

    const diagnosticoJurados = {
        total: (jurados || []).length,
        con_categoria: conCategoria,
        sin_categoria: sinCategoria,
        con_comuna_texto: conComuna,
        sin_comuna_texto: sinComuna,
        comuna_resuelta_contra_catalogo: comunaResuelta,
        comuna_no_reconocida_contra_catalogo: comunaNoReconocida,
        asociacion_vacia_o_nula: asociacionVacia
    };

    res.json({
        rodeos: diagnosticoRodeos,
        tipos_rodeo: diagnosticoTipos,
        jurados: diagnosticoJurados,
        generado_en: new Date().toISOString()
    });
});

// ─── GET /jurados-pendientes?tipo= — lista exacta de jurados afectados ────
// Complemento de /diagnostico: éste da contadores, este otro da las filas
// reales para poder corregirlas sin buscar manualmente. Usa exactamente el
// mismo criterio (clasificarJurado) que /diagnostico, así el número del
// indicador y la cantidad de filas devueltas siempre coinciden. Solo
// lectura — no modifica nada.
router.get('/jurados-pendientes', async (req, res) => {
    const { tipo } = req.query;
    const tiposValidos = ['sin_categoria', 'sin_comuna', 'sin_asociacion', 'comuna_no_reconocida'];
    if (!tiposValidos.includes(tipo)) {
        return res.status(400).json({ error: `tipo inválido. Valores permitidos: ${tiposValidos.join(', ')}` });
    }

    const { data: jurados, error } = await supabase
        .from('usuarios_pagados')
        .select('id, nombre_completo, codigo_interno, categoria, comuna, asociacion')
        .eq('activo', true)
        .eq('tipo_persona', 'jurado')
        .order('nombre_completo');
    if (error) return res.status(500).json({ error: error.message });

    let catalogoComunas;
    try {
        catalogoComunas = await cargarCatalogoResolucionComunas();
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }

    const CAMPO = { sin_categoria: 'sinCategoria', sin_comuna: 'sinComuna', sin_asociacion: 'sinAsociacion', comuna_no_reconocida: 'comunaNoReconocida' };
    const campo = CAMPO[tipo];

    const afectados = (jurados || [])
        .filter(j => clasificarJurado(j, catalogoComunas)[campo])
        .map(j => ({
            id: j.id, nombre_completo: j.nombre_completo, codigo_interno: j.codigo_interno,
            categoria: j.categoria, comuna: j.comuna, asociacion: j.asociacion
        }));

    res.json({ jurados: afectados });
});

// ─── GET /tipos-rodeo-afectando-rodeos — qué tipos causan "rodeos sin ────
// clasificación" (la clasificación se define en el TIPO, no en el rodeo).
// Devuelve solo tipos sin clasificar que además tienen al menos un rodeo
// activo — para que la acción "Corregir Tipo de Rodeo" apunte exactamente
// a los tipos que están causando el problema hoy, no a cualquier tipo sin
// clasificar aunque no lo use nadie. Solo lectura.
router.get('/tipos-rodeo-afectando-rodeos', async (req, res) => {
    const { data: rodeos, error } = await supabase
        .from('rodeos')
        .select('tipo_rodeo_id, tipo_rodeo_nombre, tipos_rodeo(clasificacion_designacion_id)')
        .eq('estado', 'activo');
    if (error) return res.status(500).json({ error: error.message });

    const conteo = new Map(); // tipo_rodeo_id -> { nombre, cantidad }
    for (const r of (rodeos || [])) {
        if (r.tipos_rodeo?.clasificacion_designacion_id) continue; // ya clasificado, no es el problema
        if (!r.tipo_rodeo_id) continue;
        if (!conteo.has(r.tipo_rodeo_id)) conteo.set(r.tipo_rodeo_id, { tipo_rodeo_id: r.tipo_rodeo_id, nombre: r.tipo_rodeo_nombre, cantidad_rodeos: 0 });
        conteo.get(r.tipo_rodeo_id).cantidad_rodeos++;
    }

    res.json({ tipos: [...conteo.values()].sort((a, b) => b.cantidad_rodeos - a.cantidad_rodeos) });
});

// Detecta "la tabla todavía no existe" tanto en el código de error crudo de
// Postgres (42P01) como en el de PostgREST/Supabase (que valida contra su
// caché de esquema antes de tocar la BD y devuelve PGRST205/PGRST202 con un
// mensaje tipo "Could not find the table ... in the schema cache").
function esErrorTablaInexistente(error) {
    if (!error) return false;
    if (error.code === '42P01' || error.code === 'PGRST205' || error.code === 'PGRST202') return true;
    return /could not find the table|does not exist/i.test(error.message || '');
}

// Carga el mapa de ubicaciones habituales (club_ubicaciones) activas, para
// las claves club+asociación pedidas. Si la tabla todavía no existe (la
// migración 046 aún no fue aplicada), degrada a "sin sugerencias de este
// tipo" en vez de romper el buscador — así el endpoint sigue funcionando
// exactamente igual que hoy hasta que la migración se autorice y aplique.
async function cargarMapaUbicacionesHabituales(pares) {
    const mapa = new Map();
    if (pares.length === 0) return mapa;

    const { data, error } = await supabase
        .from('club_ubicaciones')
        .select('club_nombre_normalizado, asociacion_normalizada, comuna_id, comunas_chile(nombre)')
        .eq('activo', true);

    if (error) {
        if (esErrorTablaInexistente(error)) return mapa; // tabla no existe todavía — degradar, no romper
        throw new Error(error.message);
    }

    for (const row of (data || [])) {
        const clave = `${row.club_nombre_normalizado}||${row.asociacion_normalizada}`;
        mapa.set(clave, { comuna_id: row.comuna_id, comuna_nombre: row.comunas_chile?.nombre || null });
    }
    return mapa;
}

// ─── GET /rodeos-disponibles — buscador de rodeos SIN jurado efectivo ─────
// Alimenta el buscador del laboratorio de simulación (Etapa 3.1). Devuelve
// exclusivamente rodeos activos que NO tengan ya una asignación de jurado
// efectiva — mismo criterio único que usa el motor (esAsignacionEfectiva):
// una asignación rechazada o anulada NO cuenta como "ya tiene jurado".
// No oculta rodeos por falta de comuna/clasificación — eso lo reporta el
// dry-run como NO_EVALUABLE; aquí solo se informa para que el admin lo vea.
// Incluye, para los rodeos sin comuna, una sugerencia SEGURA (nunca aplicada
// automáticamente): ver services/clubUbicaciones.js.
//
// Anti N+1: consultas fijas (rodeos + asignaciones + catálogo de comunas +
// ubicaciones habituales), sin importar cuántos rodeos falten comuna.
router.get('/rodeos-disponibles', async (req, res) => {
    const { fecha_desde, fecha_hasta, asociacion, tipo_rodeo_id, q, estado_datos } = req.query;

    let query = supabase
        .from('rodeos')
        .select(`
            id, club, asociacion, fecha, tipo_rodeo_id, tipo_rodeo_nombre, comuna_id,
            tipos_rodeo(clasificaciones_designacion(codigo, nombre)),
            comunas_chile(nombre)
        `)
        .eq('estado', 'activo')
        .order('fecha', { ascending: true })
        .limit(200);

    if (fecha_desde)    query = query.gte('fecha', fecha_desde);
    if (fecha_hasta)    query = query.lte('fecha', fecha_hasta);
    if (asociacion)     query = query.ilike('asociacion', `%${asociacion}%`);
    if (tipo_rodeo_id)  query = query.eq('tipo_rodeo_id', tipo_rodeo_id);
    if (q)              query = query.or(`club.ilike.%${q}%,asociacion.ilike.%${q}%`);

    const { data: rodeos, error } = await query;
    if (error) return res.status(500).json({ error: error.message });
    if (!rodeos || rodeos.length === 0) return res.json({ rodeos: [] });

    const rodeoIds = rodeos.map(r => r.id);
    const { data: asigs, error: errA } = await supabase
        .from('asignaciones')
        .select('rodeo_id, estado, estado_designacion')
        .in('rodeo_id', rodeoIds)
        .eq('tipo_persona', 'jurado');
    if (errA) return res.status(500).json({ error: errA.message });

    // Único criterio de "ya tiene jurado" — el mismo que usa el motor
    // (filtrarRodeosSinJuradoEfectivo reutiliza esAsignacionEfectiva).
    const sinJurado = filtrarRodeosSinJuradoEfectivo(rodeos, asigs);

    // Catálogo de comunas + ubicaciones habituales, solo si hace falta
    // (algún rodeo visible carece de comuna) — evita trabajo innecesario.
    const necesitaSugerencia = sinJurado.some(r => !r.comuna_id);
    let catalogoComunas = null, mapaHabitual = new Map();
    if (necesitaSugerencia) {
        try {
            catalogoComunas = await cargarCatalogoResolucionComunas();
            mapaHabitual = await cargarMapaUbicacionesHabituales(sinJurado);
        } catch (err) {
            return res.status(500).json({ error: err.message });
        }
    }

    let disponibles = sinJurado.map(r => {
        const clasificacion_codigo = r.tipos_rodeo?.clasificaciones_designacion?.codigo || null;
        const comuna_nombre = r.comunas_chile?.nombre || null;

        let sugerencia_comuna = null;
        if (!r.comuna_id && catalogoComunas) {
            sugerencia_comuna = sugerirComunaParaClub(r.club, r.asociacion, mapaHabitual, catalogoComunas);
        }

        return {
            id: r.id,
            club: r.club,
            asociacion: r.asociacion,
            fecha: r.fecha,
            tipo_rodeo_nombre: r.tipo_rodeo_nombre,
            clasificacion_codigo,
            clasificacion_nombre: r.tipos_rodeo?.clasificaciones_designacion?.nombre || null,
            comuna_id: r.comuna_id,
            comuna_nombre,
            sugerencia_comuna
        };
    });

    // Filtro "Estado de datos" (derivado, se aplica sobre lo ya calculado)
    if (estado_datos === 'sin_comuna')        disponibles = disponibles.filter(r => !r.comuna_nombre);
    else if (estado_datos === 'sin_clasificacion') disponibles = disponibles.filter(r => !r.clasificacion_codigo);
    else if (estado_datos === 'completo')     disponibles = disponibles.filter(r => r.comuna_nombre && r.clasificacion_codigo);

    res.json({ rodeos: disponibles });
});

// ─── POST /club-ubicacion — guardar/actualizar comuna habitual de un club ──
// Body: { club, asociacion, comuna_id }. Upsert por club+asociación
// normalizados (activo=true). Es solo una SUGERENCIA a futuro — no toca
// ningún rodeo. Solo Administrador (allowlist del router).
router.post('/club-ubicacion', async (req, res) => {
    const { club, asociacion, comuna_id } = req.body;
    if (!club || !asociacion || !comuna_id) {
        return res.status(400).json({ error: 'club, asociacion y comuna_id son requeridos' });
    }

    const { data: comuna } = await supabase.from('comunas_chile').select('id, nombre').eq('id', comuna_id).single();
    if (!comuna) return res.status(400).json({ error: 'Comuna no encontrada' });

    const payload = {
        club_nombre: club.trim(),
        club_nombre_normalizado: normalizarClub(club),
        asociacion: asociacion.trim(),
        asociacion_normalizada: normalizarAsociacionClub(asociacion),
        comuna_id,
        confirmado_por: req.usuario.id,
        confirmado_en: new Date().toISOString(),
        activo: true,
        updated_at: new Date().toISOString()
    };

    const { data, error } = await supabase
        .from('club_ubicaciones')
        .upsert(payload, { onConflict: 'club_nombre_normalizado,asociacion_normalizada' })
        .select()
        .single();

    if (error) {
        if (esErrorTablaInexistente(error)) {
            return res.status(409).json({ error: 'La tabla club_ubicaciones todavía no existe (migración 046 pendiente de aplicar)' });
        }
        return res.status(500).json({ error: error.message });
    }

    await auditoria.registrar({
        tabla: 'club_ubicaciones',
        registro_id: data.id,
        accion: 'crear',
        datos_nuevos: { club: payload.club_nombre, asociacion: payload.asociacion, comuna_id, comuna_nombre: comuna.nombre },
        actor_id: req.usuario.id,
        actor_tipo: 'administrador',
        descripcion: `Comuna habitual guardada: ${payload.club_nombre} (${payload.asociacion}) → ${comuna.nombre}`,
        ip_address: req.ip
    });

    res.json(data);
});

// ─── GET /rodeos-mismo-club — otros rodeos del mismo club+asociación sin comuna ──
// Usado para el prompt "Existen X rodeos sin comuna de este mismo club" —
// SOLO informa, no aplica nada. Comparación EXACTA normalizada (no ILIKE,
// no fuzzy) para no agrupar clubes distintos por coincidencia parcial.
router.get('/rodeos-mismo-club', async (req, res) => {
    const { club, asociacion, excluir } = req.query;
    if (!club || !asociacion) return res.status(400).json({ error: 'club y asociacion son requeridos' });

    const clubNorm = normalizarClub(club);
    const asocNorm = normalizarAsociacionClub(asociacion);

    const { data, error } = await supabase
        .from('rodeos')
        .select('id, club, asociacion, fecha')
        .eq('estado', 'activo')
        .is('comuna_id', null);
    if (error) return res.status(500).json({ error: error.message });

    const coincidencias = (data || []).filter(r =>
        r.id !== excluir &&
        normalizarClub(r.club) === clubNorm &&
        normalizarAsociacionClub(r.asociacion) === asocNorm
    );

    res.json({ rodeos: coincidencias });
});

// ─── POST /aplicar-comuna-lote — aplicar una comuna a rodeos EXPLÍCITAMENTE elegidos ──
// Body: { comuna_id, rodeo_ids: [...] }. Requiere que el admin haya
// confirmado la lista exacta (ver GET /rodeos-mismo-club) — nunca aplica
// "todos los que coincidan" automáticamente. Solo actualiza rodeos activos
// cuya comuna_id sea NULL (no sobrescribe una comuna ya cargada por lote).
router.post('/aplicar-comuna-lote', async (req, res) => {
    const { comuna_id, rodeo_ids } = req.body;
    if (!comuna_id || !Array.isArray(rodeo_ids) || rodeo_ids.length === 0) {
        return res.status(400).json({ error: 'comuna_id y rodeo_ids (array no vacío) son requeridos' });
    }

    const { data: comuna } = await supabase.from('comunas_chile').select('id, nombre').eq('id', comuna_id).single();
    if (!comuna) return res.status(400).json({ error: 'Comuna no encontrada' });

    const { data: actualizados, error } = await supabase
        .from('rodeos')
        .update({ comuna_id, updated_at: new Date().toISOString() })
        .in('id', rodeo_ids)
        .eq('estado', 'activo')
        .is('comuna_id', null)
        .select('id, club, fecha');

    if (error) return res.status(500).json({ error: error.message });

    await auditoria.registrar({
        tabla: 'rodeos',
        registro_id: null,
        accion: 'editar',
        datos_nuevos: { comuna_id, comuna_nombre: comuna.nombre, rodeos_afectados: (actualizados || []).map(r => r.id) },
        actor_id: req.usuario.id,
        actor_tipo: 'administrador',
        descripcion: `Comuna "${comuna.nombre}" aplicada en lote a ${(actualizados || []).length} rodeo(s) (confirmado manualmente)`,
        ip_address: req.ip
    });

    res.json({ mensaje: `${(actualizados || []).length} rodeo(s) actualizado(s)`, actualizados: actualizados || [] });
});

// ─── POST /dry-run — motor de propuesta en modo SIMULACIÓN ────────────────
// Body: { rodeo_ids: [uuid, ...] }
// Respuesta: { modo:'DRY_RUN', temporada, resumen, resultados, preview_token, ... }
//
// SOLO LECTURA: no llama a POST /admin/asignaciones, no hace INSERT/UPDATE/
// DELETE sobre asignaciones/rodeos/usuarios_pagados/disponibilidad. No
// guarda ningún log ni resultado — cada llamada recalcula todo desde cero.
//
// preview_token: firma de integridad (HMAC, ver services/previewIntegridad.js)
// sobre el snapshot INMUTABLE de este resultado (temporada + por rodeo:
// estado + jurado_id_propuesto original). Mientras el administrador edita la
// propuesta en memoria del navegador ANTES de guardar (sin nada persistido
// todavía), este token viaja de ida y vuelta en cada llamada a /preview/* y
// a /propuestas — el backend lo verifica siempre antes de confiar en nada
// del "jurado originalmente propuesto por el motor" que declare el cliente.
router.post('/dry-run', async (req, res) => {
    const { rodeo_ids, motor } = req.body;

    if (!Array.isArray(rodeo_ids) || rodeo_ids.length === 0) {
        return res.status(400).json({ error: 'rodeo_ids debe ser un array con al menos un id' });
    }
    if (rodeo_ids.length > 200) {
        return res.status(400).json({ error: 'Máximo 200 rodeos por corrida de simulación' });
    }
    // Fase 2B — `motor` es OPCIONAL y por defecto usa el motor LOCAL (greedy,
    // idéntico a como funcionaba antes de Fase 2A/2B — sección 3 del pedido:
    // "no activar el motor global como comportamiento por defecto"). Solo
    // 'local' (default) o 'global' son válidos — cualquier otro valor es un
    // error explícito del cliente, nunca se interpreta silenciosamente.
    if (motor !== undefined && motor !== 'local' && motor !== 'global') {
        return res.status(400).json({ error: "motor inválido: use 'local' o 'global' (por defecto: 'local')" });
    }
    const usarMotorGlobal = motor === 'global';

    // Etapa 3 — resolver la configuración de designación UNA SOLA VEZ, ANTES
    // de tocar el motor. Una simulación NUEVA usa exclusivamente la versión
    // ACTIVA — si no hay exactamente una, o resultó inválida, no se ejecuta
    // el motor (sección 7/8 del pedido): nunca construirConfiguracionDefaultV1()
    // como respaldo productivo.
    let cargaConfig;
    try {
        cargaConfig = await cargarConfiguracionDesignacionActiva();
    } catch (err) {
        // Incidente 2026-11-25: el detalle técnico queda solo en el log del
        // servidor (redactado); el navegador recibe un mensaje funcional + referencia.
        const { cuerpo } = construirRespuestaErrorInterno('[DRY-RUN] Error cargando configuración de designación:', 'No se pudo cargar la configuración de designación', err);
        return res.status(500).json(cuerpo);
    }
    if (cargaConfig.error) return responderConfiguracionNoResuelta(res, cargaConfig);
    const { configuracion, meta: configuracionMeta } = cargaConfig;

    // Fase 2C — momento en que el motor empieza a leer los datos reales
    // (disponibilidad/asignaciones) para ESTA corrida: "fecha de corte de la
    // nota técnica" del pedido, distinta de created_at de la propuesta (que
    // puede ser minutos/horas después, tras revisión del administrador).
    const fechaCorteTecnica = new Date().toISOString();

    try {
        const resultado = usarMotorGlobal
            ? await generarSimulacionGlobal(rodeo_ids, 5, configuracion)
            : await generarSimulacion(rodeo_ids, 5, configuracion);

        // Incidente 2026-11-25: ERROR_TECNICO del motor global responde 200
        // con el mensaje de JavaScript dentro de `motivo` (la pantalla lo
        // muestra). El detalle va al log; el navegador recibe un texto
        // funcional + referencia. El estado ERROR_TECNICO no cambia.
        if (resultado.optimizacion_global?.estado_busqueda === 'ERROR_TECNICO') {
            const { referencia } = construirRespuestaErrorInterno('[DRY-RUN] Error técnico del motor global:', 'No se pudo completar el proceso de optimización global', resultado.optimizacion_global.motivo);
            resultado.optimizacion_global.motivo = `No se pudo completar el proceso de optimización global por un error interno; revise el resultado antes de continuar. Si el problema persiste, informe la referencia ${referencia}.`;
            resultado.optimizacion_global.referencia_error = referencia;
        }

        // Enriquecer cada resultado con tipo de rodeo/clasificación/comuna —
        // mismo join que ya usa GET /propuestas/:id — para que la tarjeta de
        // PREVIEW (editable antes de guardar) tenga exactamente los mismos
        // datos que la tarjeta de un borrador ya guardado (sección 2/16).
        const { data: rodeosDetalle } = await supabase
            .from('rodeos')
            .select('id, tipo_rodeo_nombre, tipos_rodeo(clasificaciones_designacion(codigo, nombre)), comunas_chile(nombre)')
            .in('id', rodeo_ids);
        const detallePorId = new Map((rodeosDetalle || []).map(r => [r.id, r]));
        resultado.resultados.forEach(res2 => {
            if (!res2.rodeo) return;
            const d = detallePorId.get(res2.rodeo_id);
            res2.rodeo.tipo_rodeo_nombre = d?.tipo_rodeo_nombre || null;
            res2.rodeo.clasificacion_nombre = d?.tipos_rodeo?.clasificaciones_designacion?.nombre || null;
            res2.rodeo.comuna_nombre = d?.comunas_chile?.nombre || null;
        });

        const { data: temporadaActiva } = await supabase.from('temporadas').select('id').eq('activa', true).maybeSingle();
        // Fase 2C — resumen de cobertura del motor global, firmado junto al
        // resto (solo lo ya expuesto en `resultado` — nunca un dato nuevo).
        // null para el motor local, que no tiene búsqueda que reportar.
        const coberturaResumen = usarMotorGlobal ? {
            estado_busqueda: resultado.optimizacion_global?.estado_busqueda ?? null,
            total_cupos: resultado.optimizacion_global?.total_cupos ?? null,
            cobertura_obtenida: resultado.optimizacion_global?.cobertura_obtenida ?? null,
            cupos_pendientes: resultado.optimizacion_global?.cupos_pendientes ?? null,
            cobertura_completa: resultado.cobertura_completa ?? false
        } : null;
        const preview_token = firmarPreview({
            temporada_id: temporadaActiva?.id || null,
            configuracion_version_id: configuracionMeta.id,
            motor: usarMotorGlobal ? 'global' : 'local',
            fecha_corte_tecnica: fechaCorteTecnica,
            cobertura_resumen: coberturaResumen,
            rodeos: resultado.resultados.map(r => ({
                rodeo_id: r.rodeo_id,
                estado: r.estado,
                jurado_id_propuesto: r.estado === 'PROPUESTO' ? r.jurado_propuesto.jurado_id : null
            }))
        });
        // Metadata NO sensible de la configuración usada — se conserva
        // configuracionMeta tal cual (id/numero_version/schema_version/etc.)
        // y se AGREGAN los campos del resumen (Etapa 4, sección 43/44: lo
        // mínimo para que la UI arme checks/explicaciones dinámicos, nunca
        // hardcodeados) — nunca se quita nada de lo que ya devolvía Etapa 3.
        res.json({ ...resultado, preview_token, fecha_corte_tecnica: fechaCorteTecnica, configuracion: { ...configuracionMeta, ...construirResumenParaUI(configuracion, configuracionMeta) } });
    } catch (err) {
        // Incidente 2026-11-25: antes se devolvía err.message completo (p.ej.
        // "...: TypeError: fetch failed"). Ahora solo va al log, redactado.
        const { cuerpo } = construirRespuestaErrorInterno('[DRY-RUN] Error generando simulación:', 'No se pudo generar la simulación', err);
        res.status(500).json(cuerpo);
    }
});

// ═════════════════════════════════════════════════════════════════════════
// Etapa 4 — PROPUESTA BORRADOR persistente. NO crea asignaciones reales, NO
// publica, NO es visible para ningún jurado. Reutiliza generarSimulacion()/
// ejecutarSimulacion() para todo lo que es "reglas del motor" — este bloque
// solo agrega la capa de persistencia + selección/aceptación administrativa.
// ═════════════════════════════════════════════════════════════════════════

// ─── POST /propuestas — persiste el estado temporal editado como BORRADOR ──
// Body: { preview_token, estado_temporal }. YA NO vuelve a correr el motor y
// pisar lo que el administrador editó durante el preview — revalida cada
// fila contra datos frescos y, si nada cambió desde el dry-run, persiste
// EXACTAMENTE lo editado. Si algo cambió (nueva asignación, disponibilidad,
// conflicto nuevo), NO reemplaza en silencio: no guarda nada y devuelve qué
// filas requieren revisión (todo o nada — el administrador decide, sección
// 11-12 del pedido). El cliente expresa elecciones; el servidor construye
// el registro definitivo (`construirDetalleDesdeResultado` sobre datos
// frescos, nunca lo que mandó el navegador).
router.post('/propuestas', async (req, res) => {
    const { preview_token, estado_temporal } = req.body;

    const validacion = validarEstadoTemporal(preview_token, estado_temporal);
    if (validacion.error) return res.status(400).json({ error: validacion.error });
    const { snapshot, tokenPorRodeo } = validacion;
    const idsUnicos = [...tokenPorRodeo.keys()];

    // Etapa 3 — la ÚNICA fuente de configuracion_version_id es el
    // preview_token YA VERIFICADO (snapshot) — NUNCA req.body (sección 18/19
    // del pedido: el cliente ni siquiera puede enviarlo, la desestructuración
    // de arriba solo lee preview_token/estado_temporal). Se carga por ID
    // (nunca "la activa del momento" — sección 20/22: un guardado revalida
    // con la MISMA versión con la que se generó el preview, aunque mientras
    // tanto se haya activado otra).
    let cargaConfig;
    try {
        cargaConfig = await cargarConfiguracionDesignacionPorId(snapshot.configuracion_version_id);
    } catch (err) {
        return res.status(500).json({ error: 'No se pudo cargar la configuración de designación: ' + err.message });
    }
    if (cargaConfig.error) return responderConfiguracionNoResuelta(res, cargaConfig);
    const { configuracion } = cargaConfig;

    // Advertencia (no bloqueante) de rodeos ya presentes en otra propuesta BORRADOR
    let rodeosYaEnOtraPropuesta = [];
    {
        const { data: yaEnOtra, error: errYa } = await supabase
            .from('propuestas_designacion_detalle')
            .select('rodeo_id, propuestas_designacion!inner(estado)')
            .in('rodeo_id', idsUnicos)
            .eq('propuestas_designacion.estado', 'BORRADOR');
        if (errYa) return res.status(500).json({ error: errYa.message });
        rodeosYaEnOtraPropuesta = [...new Set((yaEnOtra || []).map(r => r.rodeo_id))];
    }

    // Revalidación EN VIVO — UNA carga batched del motor (cargarDatosMotor,
    // sin N+1) + UNA consulta de datos reales de rodeos. `resultadoFresco`
    // (topN por defecto) es solo para mostrar estado/explicación/"por qué
    // ganó" — la validez de un jurado puntual se decide con
    // evaluarCandidatoDirecto() más abajo, nunca buscándolo en esta lista
    // (sección 7/9 de la revisión final: la integridad del guardado no
    // depende de ningún límite artificial).
    let contexto, resultadoFresco, rodeosPorId;
    try {
        contexto = await cargarDatosMotor(idsUnicos);
        resultadoFresco = ejecutarSimulacion(contexto, 5, configuracion); // Etapa 3: configuración explícita, nunca el default
        rodeosPorId = await cargarRodeosRealesPorId(idsUnicos);
    } catch (err) {
        return res.status(500).json({ error: 'No se pudo revalidar la propuesta: ' + err.message });
    }
    const frescoPorRodeo = new Map(resultadoFresco.resultados.map(r => [r.rodeo_id, r]));
    const estadoTemporalPorRodeo = new Map(estado_temporal.map(f => [f.rodeo_id, f]));

    // Filas enriquecidas de TODO el conjunto, para detectarConflictoInterno —
    // construidas UNA sola vez y reutilizadas por cada fila con selección.
    const todasFilasEnriquecidas = enriquecerFilasParaConflicto(
        idsUnicos.map(id => {
            const f = estadoTemporalPorRodeo.get(id);
            return {
                detalle_id: id, estado_revision: f.estado_revision, jurado_id_seleccionado: f.jurado_id_seleccionado,
                jurado_id_propuesto: tokenPorRodeo.get(id)?.jurado_id_propuesto ?? null, rodeo_id: id
            };
        }),
        rodeosPorId
    );

    const cambiosDetectados = [];
    const filasParaPersistir = [];
    // Orden de presentación estable: posición de cada rodeo en el orden
    // FIRMADO del preview_token (el mismo en que se mostró la vista previa).
    const ordenPorRodeo = new Map(idsUnicos.map((id, i) => [id, i]));
    const conOrden = (fila) => ({
        ...fila,
        metricas_json: { ...(fila.metricas_json || {}), orden_presentacion: ordenPorRodeo.get(fila.rodeo_id) }
    });

    for (const rodeoId of idsUnicos) {
        const fresco = frescoPorRodeo.get(rodeoId);
        const original = tokenPorRodeo.get(rodeoId);
        const temporal = estadoTemporalPorRodeo.get(rodeoId);

        if (!fresco) {
            cambiosDetectados.push({ rodeo_id: rodeoId, motivo: 'El rodeo ya no se pudo revalidar (puede haber sido eliminado o desactivado).' });
            continue;
        }

        // Un rodeo que AHORA es NO_EVALUABLE (cambió un dato estructural —
        // comuna/clasificación) es un cambio real que sí requiere revisión,
        // sin importar si había o no una selección administrativa.
        if (fresco.estado === 'NO_EVALUABLE' && original.estado !== 'NO_EVALUABLE') {
            cambiosDetectados.push({ rodeo_id: rodeoId, motivo: 'El rodeo ya no es evaluable — cambió un dato estructural (comuna/clasificación) desde que se generó la propuesta.' });
            continue;
        }

        if (temporal.estado_revision === 'SIN_JURADO_ACTUAL') {
            // El jurado fue movido a otra fila durante el preview — se
            // conserva tal cual (histórico intacto, sin jurado vigente aquí).
            // jurado_id_propuesto SIEMPRE sale del snapshot firmado
            // (`original`), NUNCA de `fresco` — el histórico no cambia por revalidar.
            filasParaPersistir.push({
                rodeo_id: rodeoId, jurado_id_propuesto: original.jurado_id_propuesto, jurado_id_seleccionado: null,
                estado_revision: 'SIN_JURADO_ACTUAL', origen_seleccion: null, explicacion_json: {}, metricas_json: {}
            });
            continue;
        }

        // Jurado EFECTIVO que se persistiría en esta fila según lo editado
        // en el preview — misma fuente única de verdad que el resto del
        // sistema (obtenerJuradoEfectivo), alimentada con el jurado_id_
        // propuesto INMUTABLE del snapshot (nunca el de `fresco`).
        const juradoEfectivo = obtenerJuradoEfectivo({
            estado_revision: temporal.estado_revision, jurado_id_seleccionado: temporal.jurado_id_seleccionado,
            jurado_id_propuesto: original.jurado_id_propuesto
        });

        if (!juradoEfectivo) {
            // SIN_PROPUESTA / NO_EVALUABLE — nunca hubo una decisión
            // administrativa que proteger; se persiste tal cual el motor lo
            // ve AHORA (no hay riesgo de pisar ninguna elección).
            filasParaPersistir.push(construirDetalleDesdeResultado(fresco));
            continue;
        }

        // Hay un jurado efectivo (aceptado explícitamente, modificado, o
        // simplemente la propuesta del motor sin tocar todavía) — la
        // pregunta de la revalidación es "¿este jurado específico SIGUE
        // SIENDO VÁLIDO para este rodeo?", NUNCA "¿el motor lo elegiría de
        // nuevo como ganador?" — un cambio de ranking/equidad por sí solo
        // NO invalida una selección que sigue cumpliendo todas las reglas
        // duras (sección 1 de la revisión).
        // Evaluación DIRECTA de ESTE jurado puntual — nunca "¿aparece entre
        // los primeros N?" (sección 7/8 de la revisión final). Si no se
        // encuentra (inactivo/eliminado) o el rodeo/tipo ya no es evaluable,
        // evaluarCandidatoDirecto() lo indica explícitamente.
        const resultadoEval = evaluarCandidatoDirecto(contexto, rodeoId, juradoEfectivo, configuracion); // Etapa 3: versión del snapshot, nunca el default
        if (resultadoEval.error) {
            cambiosDetectados.push({ rodeo_id: rodeoId, club: fresco.rodeo?.club, fecha: fresco.rodeo?.fecha, motivo: 'El jurado ya no se pudo evaluar para este rodeo (puede haber dejado de existir o estar activo).' });
            continue;
        }
        const evaluacion = resultadoEval.evaluacion;

        const rodeoInfo = rodeosPorId.get(rodeoId);
        const conflictosFrescos = rodeoInfo ? detectarConflictoInterno(
            { id: rodeoId, club: rodeoInfo.club, fecha: rodeoInfo.fecha, asociacion: rodeoInfo.asociacion, bloque: calcularBloqueRodeo(rodeoInfo.fecha, rodeoInfo.duracion_dias || 1) },
            juradoEfectivo,
            todasFilasEnriquecidas.filter(f => f.rodeo.id !== rodeoId)
        ) : [];
        const advertenciasFrescas = [
            ...evaluacion.causas.map(c => ({ tipo: c, origen: 'REGLA_MOTOR', distancia_km: evaluacion.distanciaKm, categoria: evaluacion.jurado.categoria, asociacion: evaluacion.jurado.asociacion })),
            ...conflictosFrescos.map(c => ({ ...c, origen: 'CONFLICTO_INTERNO_PROPUESTA' }))
        ];

        // Solo una advertencia NUEVA bloquea el guardado — ver
        // evaluarCambiosParaGuardar() (sección 4 de la revisión).
        const cambios = evaluarCambiosParaGuardar(advertenciasFrescas, temporal.metricas_json?.advertencias_aceptadas);
        if (cambios.requiereRevision) {
            cambiosDetectados.push({
                rodeo_id: rodeoId, club: fresco.rodeo?.club, fecha: fresco.rodeo?.fecha, jurado_id: juradoEfectivo,
                motivo: `Surgió una advertencia nueva que no estaba presente cuando se revisó esta selección: ${cambios.advertenciasNuevas.map(a => a.tipo).join(', ')}.`
            });
            continue;
        }

        // Sin cambios que revisar. CORRECCIÓN (estados falsos): guardar el
        // borrador NO es una aprobación administrativa. Una fila que el
        // administrador no confirmó ni modificó en la vista previa queda
        // PENDIENTE (con sus advertencias como advertencias DEL MOTOR); solo
        // una acción expresa del preview (ACEPTADO/MODIFICADO con
        // jurado_id_seleccionado) se clasifica con decidirEstadoSeleccion().
        const decision = decidirEstadoAlGuardar(temporal, juradoEfectivo, original.jurado_id_propuesto, advertenciasFrescas);
        filasParaPersistir.push({
            rodeo_id: rodeoId,
            jurado_id_propuesto: original.jurado_id_propuesto, // SIEMPRE el histórico firmado, nunca el ganador fresco
            jurado_id_seleccionado: decision.jurado_id_seleccionado,
            estado_revision: decision.estado_revision, origen_seleccion: decision.origen_seleccion,
            explicacion_json: construirExplicacionHistorica(fresco, original.jurado_id_propuesto),
            metricas_json: {
                candidatos_evaluados: fresco.candidatos_evaluados, candidatos_potenciales_bd: fresco.candidatos_potenciales_bd, descartes: fresco.descartes,
                ...(advertenciasFrescas.length > 0 ? { advertencias_aceptadas: advertenciasFrescas } : {}),
                ...(decision.decision_administrativa ? {
                    revision_administrativa: marcaRevisionAdministrativa(
                        decision.estado_revision === 'ACEPTADO' ? 'CONFIRMAR' : 'MODIFICAR', req.usuario.id, { en_vista_previa: true }
                    )
                } : {})
            }
        });
    }

    if (cambiosDetectados.length > 0) {
        return res.status(409).json({
            requiereRevision: true,
            cambios: cambiosDetectados,
            mensaje: 'Algunas selecciones cambiaron desde que se generó esta propuesta y requieren revisión antes de guardar. No se guardó nada.'
        });
    }

    const { data: propuesta, error: errProp } = await supabase
        .from('propuestas_designacion')
        // configuracion_version_id/motor_usado/fecha_corte_tecnica/
        // resultado_cobertura_json salen EXCLUSIVAMENTE del snapshot firmado
        // (nunca de req.body — sección 18/19 del pedido de Etapa 3, extendida
        // en Fase 2C a estos campos nuevos).
        .insert({
            temporada_id: snapshot.temporada_id, configuracion_version_id: snapshot.configuracion_version_id,
            estado: 'BORRADOR', creado_por: req.usuario.id,
            motor_usado: snapshot.motor === 'global' ? 'global' : 'local',
            fecha_corte_tecnica: snapshot.fecha_corte_tecnica || null,
            resultado_cobertura_json: snapshot.cobertura_resumen || null
        })
        .select()
        .single();
    if (errProp) return res.status(500).json({ error: errProp.message });

    const filas = filasParaPersistir.map(f => ({ propuesta_id: propuesta.id, ...conOrden(f) }));
    const { data: detalles, error: errDet } = await supabase
        .from('propuestas_designacion_detalle')
        .insert(filas)
        .select();
    if (errDet) return res.status(500).json({ error: errDet.message });

    // Evidencia individual de cada decisión administrativa REAL tomada en la
    // vista previa (Confirmar/Modificar antes de guardar) — nunca para filas
    // que solo traen la sugerencia del motor. Alimenta el Historial Unificado.
    for (const d of (detalles || [])) {
        const rev = d.metricas_json?.revision_administrativa;
        if (!rev?.en_vista_previa) continue;
        await auditoria.registrar({
            tabla: 'propuestas_designacion_detalle',
            registro_id: d.id,
            accion: 'editar',
            datos_anteriores: { jurado_id_propuesto: d.jurado_id_propuesto, estado_revision: 'PENDIENTE' },
            datos_nuevos: { jurado_id_seleccionado: d.jurado_id_seleccionado, estado_revision: d.estado_revision, origen_seleccion: d.origen_seleccion, en_vista_previa: true },
            actor_id: req.usuario.id,
            actor_tipo: 'administrador',
            descripcion: `Decisión tomada en la vista previa y guardada con el borrador: ${d.estado_revision === 'ACEPTADO' ? 'jurado propuesto confirmado' : 'jurado modificado'}`,
            ip_address: req.ip
        });
    }

    await auditoria.registrar({
        tabla: 'propuestas_designacion',
        registro_id: propuesta.id,
        accion: 'crear',
        datos_nuevos: { rodeos: idsUnicos.length, resumen: resumenPropuesta(detalles) },
        actor_id: req.usuario.id,
        actor_tipo: 'administrador',
        descripcion: `Propuesta borrador creada con ${idsUnicos.length} rodeo(s), conservando las ediciones hechas durante el preview`,
        ip_address: req.ip
    });

    res.status(201).json({
        propuesta: { id: propuesta.id, estado: propuesta.estado, created_at: propuesta.created_at, resumen: resumenPropuesta(detalles) },
        rodeos_ya_en_otra_propuesta: rodeosYaEnOtraPropuesta
    });
});

// ─── GET /propuestas — listado de propuestas guardadas ────────────────────
router.get('/propuestas', async (req, res) => {
    const { data: propuestas, error } = await supabase
        .from('propuestas_designacion')
        .select('id, temporada_id, estado, creado_por, created_at, updated_at, temporadas(nombre)')
        .order('created_at', { ascending: false });
    if (error) return res.status(500).json({ error: error.message });
    if (!propuestas || propuestas.length === 0) return res.json({ propuestas: [] });

    const ids = propuestas.map(p => p.id);
    // Hotfix 2026-12-02: detalles de TODAS las propuestas (crece ~30 filas por
    // propuesta) por lotes y paginados — sin paginar, al superar 1000 filas la
    // API cortaba en silencio y los resúmenes quedaban incompletos.
    const porPropuesta = {};
    let aplicacionPorPropuesta;
    try {
        const detalles = await seleccionarPorLotes({
            construirConsulta: (opc) => supabase.from('propuestas_designacion_detalle')
                .select('id, propuesta_id, rodeo_id, jurado_id_seleccionado, estado_revision', opc),
            columna: 'propuesta_id', ids, ordenarPor: 'id'
        });
        for (const d of detalles) {
            if (!porPropuesta[d.propuesta_id]) porPropuesta[d.propuesta_id] = [];
            porPropuesta[d.propuesta_id].push(d);
        }
        // Mismo cálculo batch que usa GET /propuestas/:id y DELETE /propuestas/:id
        // (calcularAplicacionReal) — así "Eliminar" en el listado usa EXACTAMENTE
        // el mismo criterio de procedencia real (vía auditoría), sin duplicar
        // lógica ni generar una consulta por fila (N+1).
        aplicacionPorPropuesta = await calcularAplicacionReal(porPropuesta);
    } catch (e) {
        return res.status(500).json({ error: 'No se pudo cargar el listado de propuestas: ' + e.message });
    }

    res.json({
        propuestas: propuestas.map(p => ({
            id: p.id,
            temporada: p.temporadas?.nombre || null,
            estado: p.estado,
            created_at: p.created_at,
            updated_at: p.updated_at,
            resumen: resumenPropuesta(porPropuesta[p.id] || []),
            bloqueada_para_eliminar: aplicacionPorPropuesta.get(p.id)?.algunaAplicada || false
        }))
    });
});

// ─── Detecta asignaciones REALMENTE generadas por una propuesta ──────────
// FUENTE ÚNICA DE VERDAD para "¿esta propuesta fue aplicada a Rodeos?" —
// usada por GET /propuestas (listado), GET /propuestas/:id (indicador
// "Aplicada a Rodeos") y DELETE /propuestas/:id (protección contra eliminar
// una propuesta que ya generó designaciones reales, total o parcialmente).
//
// FUENTE ESTRUCTURAL (migración 055), YA NO auditoría: `asignaciones.
// propuesta_detalle_id` referencia directamente propuestas_designacion_
// detalle(id) y se escribe en la MISMA sentencia INSERT que crea la
// asignación (POST /propuestas/:id/aplicar) — no hay una segunda escritura
// de la que depender. La designación manual (asignaciones.js POST /, sin
// cambios) nunca setea esa columna, así que una coincidencia de rodeo — o
// incluso de rodeo+jurado — nunca puede confundirse con una aplicación real:
// solo cuenta si la FILA MISMA trae el id exacto del detalle que la originó.
// La auditoría se sigue registrando (trazabilidad/histórico), pero dejó de
// ser la fuente de la que depende esta protección — si auditoría fallara,
// `propuesta_detalle_id` ya quedó persistido junto con la asignación.
//
// "Fue aplicada" es un hecho HISTÓRICO: NO se filtra por `estado` de la
// asignación. Una asignación anulada/reemplazada por el flujo real de
// Rodeos sigue conservando su propuesta_detalle_id — la propuesta que la
// originó ya tuvo efectos reales y sigue protegida contra eliminación.
//
// Una sola consulta acotada (nunca N+1, sirve para 1 o N propuestas a la vez).
//
// @param detallesPorPropuesta { [propuesta_id]: [{ id, rodeo_id, jurado_id_seleccionado, estado_revision }] }
// @returns Map(propuesta_id -> { aplicables, conAsignacion, todasAplicadas, algunaAplicada })
async function calcularAplicacionReal(detallesPorPropuesta) {
    const resultado = new Map();
    const aplicablesPorPropuesta = {};
    const detalleIdsGlobalSet = new Set();

    for (const [propuestaId, detalles] of Object.entries(detallesPorPropuesta)) {
        const aplicables = (detalles || []).filter(d => ['ACEPTADO', 'MODIFICADO'].includes(d.estado_revision) && d.jurado_id_seleccionado);
        aplicablesPorPropuesta[propuestaId] = aplicables;
        aplicables.forEach(d => { if (d.id) detalleIdsGlobalSet.add(d.id); });
    }

    const vacio = () => ({ aplicables: 0, conAsignacion: 0, todasAplicadas: false, algunaAplicada: false });
    if (detalleIdsGlobalSet.size === 0) {
        Object.keys(detallesPorPropuesta).forEach(id => resultado.set(id, vacio()));
        return resultado;
    }

    // Hotfix 2026-12-02: por lotes y con el error PROPAGADO. Antes un solo
    // `.in()` con los detalles de TODAS las propuestas (crece cada semana;
    // ya ~140 IDs) cuyo error se ignoraba → todas las propuestas parecían
    // "no aplicadas" (y "Eliminar" quedaba habilitado). Los llamadores
    // responden 500 con el motivo.
    let asigConDetalle;
    try {
        asigConDetalle = await seleccionarPorLotes({
            construirConsulta: (opc) => supabase.from('asignaciones').select('propuesta_detalle_id', opc),
            columna: 'propuesta_detalle_id', ids: [...detalleIdsGlobalSet], ordenarPor: 'id'
        });
    } catch (e) {
        throw new Error('No se pudo verificar la aplicación a Rodeos: ' + e.message);
    }

    const detalleIdsConAsignacion = new Set(asigConDetalle.map(a => a.propuesta_detalle_id));

    for (const [propuestaId, aplicables] of Object.entries(aplicablesPorPropuesta)) {
        const detalleIdsAplicables = [...new Set(aplicables.filter(d => d.id).map(d => d.id))];
        if (detalleIdsAplicables.length === 0) { resultado.set(propuestaId, vacio()); continue; }

        const conAsignacion = detalleIdsAplicables.filter(id => detalleIdsConAsignacion.has(id)).length;

        resultado.set(propuestaId, {
            aplicables: detalleIdsAplicables.length,
            conAsignacion,
            todasAplicadas: conAsignacion === detalleIdsAplicables.length,
            algunaAplicada: conAsignacion > 0
        });
    }

    return resultado;
}

// Envoltorio para una sola propuesta (GET /propuestas/:id, DELETE /propuestas/:id).
async function detectarAplicacionReal(propuestaId, detalles) {
    const mapa = await calcularAplicacionReal({ [propuestaId]: detalles || [] });
    return mapa.get(propuestaId);
}

// Contadores de revisión basados en EVIDENCIA (no en estado_revision solo):
// `confirmados` = confirmaciones individuales comprobadas;
// `clasificacion_automatica` = ACEPTADO/MODIFICADO puestos al guardar sin
// decisión registrada (regla anterior al 11/11/2026). Los demás campos de
// resumenPropuesta se conservan tal cual.
function resumenConEvidencia(resumen, detalleFinal) {
    const c = contarDecisiones(detalleFinal.map(d => d.decision_evidencia));
    return {
        ...resumen,
        confirmados: c[DECISION.CONFIRMACION_COMPROBADA],
        modificados_comprobados: c[DECISION.MODIFICACION_COMPROBADA],
        modificados_sin_registro: c[DECISION.MODIFICACION_SIN_REGISTRO],
        clasificacion_automatica: c[DECISION.CLASIFICACION_AUTOMATICA],
        filas_aplicadas: detalleFinal.filter(d => d.aplicacion_real?.aplicada).length,
    };
}

// ─── GET /propuestas/:id — detalle completo de una propuesta ──────────────
router.get('/propuestas/:id', async (req, res) => {
    // Etapa 4, sección 41: embed liviano (misma FK que ya usa Etapa 3 en
    // GET .../candidatos) — solo para mostrar el indicador "Configuración: vN"
    // en la pantalla del borrador. Nunca se usa para decidir reglas acá —
    // eso lo sigue haciendo exclusivamente el endpoint de candidatos/seleccionar.
    const { data: propuesta, error } = await supabase
        .from('propuestas_designacion')
        .select('id, temporada_id, estado, creado_por, created_at, updated_at, confirmado_en, configuracion_version_id, motor_usado, fecha_corte_tecnica, resultado_cobertura_json, temporadas(nombre), configuracion_designacion_versiones(numero_version)')
        .eq('id', req.params.id)
        .single();
    if (error || !propuesta) return res.status(404).json({ error: 'Propuesta no encontrada' });

    // Etapa 4, sección 43/44: además del número de versión, un resumen
    // liviano (distancia/reglas/orden de criterios) — solo para que la UI
    // muestre checks/etiquetas dinámicos de ESTA propuesta (su propia
    // versión histórica, nunca la activa). Si por algún motivo no se puede
    // resolver, la vista sigue funcionando — solo se omiten esos textos
    // dinámicos (fallback genérico en el frontend), nunca bloquea la lectura
    // del borrador.
    let configuracionResumen = null;
    if (propuesta.configuracion_version_id) {
        const cargaConfigVista = await cargarConfiguracionDesignacionPorId(propuesta.configuracion_version_id);
        if (!cargaConfigVista.error) {
            configuracionResumen = construirResumenParaUI(cargaConfigVista.configuracion, cargaConfigVista.meta);
        }
    }

    const { data: detalles, error: errD } = await supabase
        .from('propuestas_designacion_detalle')
        .select(`
            id, rodeo_id, jurado_id_propuesto, jurado_id_seleccionado, estado_revision, origen_seleccion,
            explicacion_json, metricas_json, created_at, updated_at,
            rodeos(
                club, fecha, asociacion, tipo_rodeo_nombre,
                tipos_rodeo(clasificacion_designacion_id, clasificaciones_designacion(codigo, nombre)),
                comunas_chile(nombre)
            )
        `)
        .eq('propuesta_id', req.params.id)
        .order('id'); // solo para una respuesta determinista; el orden visible lo decide ordenarDetallePorPresentacion
    if (errD) return res.status(500).json({ error: errD.message });
    const detallesOrdenados = ordenarDetallePorPresentacion(detalles || []);

    // Evidencia real de historial por fila (movimientos en bitácora) — una
    // sola consulta para todas las filas. "Ver historial" solo se ofrece
    // cuando existe evidencia, nunca por el solo valor de estado_revision.
    // Además: evidencia de DECISIÓN INDIVIDUAL (evidenciaDecisionPropuesta.js)
    // y aplicación real por fila — un ACEPTADO/MODIFICADO sin evidencia no se
    // muestra como confirmado por el administrador.
    const movimientosPorDetalle = new Map();
    let evidenciaDe = () => ({ bitacora: [], auditoria: [], asignaciones: [] });
    if (detallesOrdenados.length > 0) {
        const idsDetalle = detallesOrdenados.map(d => d.id);
        const [{ data: movs }, { data: auds }, { data: asigs }] = await Promise.all([
            supabase.from('bitacora_designaciones').select('propuesta_detalle_id, tipo_movimiento').in('propuesta_detalle_id', idsDetalle),
            supabase.from('auditoria').select('tabla, registro_id, accion, datos_nuevos').eq('tabla', 'propuestas_designacion_detalle').in('registro_id', idsDetalle),
            supabase.from('asignaciones').select('id, propuesta_detalle_id, estado, estado_designacion, publicado, usuario_pagado_id, categoria_aplicada').in('propuesta_detalle_id', idsDetalle),
        ]);
        (movs || []).forEach(m => movimientosPorDetalle.set(m.propuesta_detalle_id, (movimientosPorDetalle.get(m.propuesta_detalle_id) || 0) + 1));
        evidenciaDe = indexarEvidencia({ bitacora: movs || [], auditoria: auds || [], asignaciones: asigs || [] });
    }

    // Nombres + datos básicos de jurados en una sola consulta adicional (evita
    // el problema de relaciones ambiguas de PostgREST al tener dos FKs
    // distintas hacia la misma tabla usuarios_pagados desde la misma fila).
    const juradoIds = [...new Set((detalles || []).flatMap(d => [d.jurado_id_propuesto, d.jurado_id_seleccionado]).filter(Boolean))];
    const juradoPorId = {};
    if (juradoIds.length > 0) {
        const { data: jurados, error: errJurados } = await supabase.from('usuarios_pagados').select('id, nombre_completo, categoria, asociacion, comuna').in('id', juradoIds);
        if (errJurados) return res.status(500).json({ error: 'No se pudieron cargar los jurados de la propuesta: ' + errJurados.message });
        (jurados || []).forEach(j => { juradoPorId[j.id] = j; });
    }
    // Categoría junto al nombre (solo presentación): registro histórico
    // (designación aplicada → snapshot del motor) y, si no existe, la actual
    // rotulada como tal — services/categoriaJurado.js.
    const fuentesCategoria = { categorias: new Map(Object.values(juradoPorId).map(j => [String(j.id), j.categoria || null])) };
    const categoriaDe = (juradoId, d, asigsFila) => categoriaJurado(fuentesCategoria, juradoId, {
        detalle: d, asignacion: (asigsFila || []).find(a => String(a.usuario_pagado_id) === String(juradoId)) || null,
    });

    const detalleFinal = detallesOrdenados.map((d, indice) => {
        const rodeoRaw = d.rodeos || null;
        const rodeo = rodeoRaw ? {
            club: rodeoRaw.club, fecha: rodeoRaw.fecha, asociacion: rodeoRaw.asociacion,
            tipo_rodeo_nombre: rodeoRaw.tipo_rodeo_nombre,
            clasificacion_nombre: rodeoRaw.tipos_rodeo?.clasificaciones_designacion?.nombre || null,
            clasificacion_codigo: rodeoRaw.tipos_rodeo?.clasificaciones_designacion?.codigo || null,
            comuna_nombre: rodeoRaw.comunas_chile?.nombre || null
        } : null;

        // Jurado EFECTIVO de la fila — SIEMPRE vía obtenerJuradoEfectivo(),
        // fuente única de verdad (nunca un fallback ad-hoc repetido acá): una
        // fila SIN_JURADO_ACTUAL da null aunque jurado_id_propuesto (histórico)
        // siga apuntando a alguien.
        const juradoEfectivoId = obtenerJuradoEfectivo(d);
        const infoJurado = juradoEfectivoId ? juradoPorId[juradoEfectivoId] : null;
        // Métricas del motor (distancia/preferente/designaciones) solo son
        // válidas para mostrar cuando el jurado efectivo sigue siendo
        // exactamente el que el motor propuso originalmente — si el
        // administrador modificó por otro candidato, esas métricas no le
        // pertenecen y se omiten (no se inventan ni se recalculan aquí).
        const esElPropuestoPorElMotor = juradoEfectivoId && juradoEfectivoId === d.jurado_id_propuesto &&
            (!d.jurado_id_seleccionado || d.jurado_id_seleccionado === d.jurado_id_propuesto);
        const metricasMotor = esElPropuestoPorElMotor ? (d.explicacion_json?.jurado_propuesto || null) : null;
        const evidenciaFila = evidenciaDe(d.id);
        const decision = clasificarDecisionFila(d, evidenciaFila);

        return {
            id: d.id, rodeo_id: d.rodeo_id,
            rodeo,
            jurado_id_propuesto: d.jurado_id_propuesto,
            nombre_propuesto: d.jurado_id_propuesto ? (juradoPorId[d.jurado_id_propuesto]?.nombre_completo || null) : null,
            // El propuesto por el motor: su categoría del snapshot del motor.
            categoria_propuesto: d.jurado_id_propuesto ? categoriaDe(d.jurado_id_propuesto, d, []) : null,
            jurado_id_seleccionado: d.jurado_id_seleccionado,
            nombre_seleccionado: d.jurado_id_seleccionado ? (juradoPorId[d.jurado_id_seleccionado]?.nombre_completo || null) : null,
            categoria_seleccionado: d.jurado_id_seleccionado ? categoriaDe(d.jurado_id_seleccionado, d, evidenciaFila.asignaciones) : null,
            categoria_efectivo: juradoEfectivoId ? categoriaDe(juradoEfectivoId, d, evidenciaFila.asignaciones) : null,
            jurado_efectivo: juradoEfectivoId ? {
                id: juradoEfectivoId,
                nombre: infoJurado?.nombre_completo || null,
                categoria: infoJurado?.categoria || null,
                asociacion: infoJurado?.asociacion || null,
                comuna: infoJurado?.comuna || null,
                distancia_km: metricasMotor?.distancia_km ?? null,
                categoria_preferente: metricasMotor?.categoria_preferente ?? null,
                designaciones_temporada_antes: metricasMotor?.designaciones_temporada_antes ?? null,
                // Mejora "Equidad de Traslados" — snapshot tal cual quedó al
                // guardar/aceptar esta fila (mismo criterio que los campos de
                // arriba: solo válidos mientras el jurado efectivo siga
                // siendo el propuesto originalmente por el motor). null para
                // toda propuesta generada con V1/schema_version=1 o con
                // equidad de traslados desactivada — nunca se inventa un
                // valor.
                distancia_clasificacion: metricasMotor?.distancia_clasificacion ?? null,
                traslados_temporada: metricasMotor?.traslados_temporada ?? null,
                equidad_traslados_explicacion: metricasMotor?.equidad_traslados_explicacion ?? null,
                // Mejora "Métricas de Rendimiento" — SOLO INFORMATIVO, mismo
                // snapshot; null si la corrida no llegó a calcularlo (ej.
                // ningún rodeo resultó PROPUESTO) o para filas muy antiguas
                // guardadas antes de esta mejora.
                rendimiento_temporada: metricasMotor?.rendimiento_temporada ?? null,
                // Mejora "Equidad Visible de Designaciones" — mismo snapshot
                // guardado en explicacion_json.jurado_propuesto al aceptar/
                // guardar esta fila; null para filas guardadas antes de esta
                // mejora (nunca se recalcula ni se inventa acá).
                equidad_designaciones: metricasMotor?.equidad_designaciones ?? null,
                historial_reciente: metricasMotor?.historial_reciente ?? null,
                // Mejora "Zonas Extremas" — narrativa "¿por qué ganó?" cuando
                // aplicó (mismo snapshot guardado en explicacion_json.
                // jurado_propuesto). El indicador de FILA ("¿este rodeo es
                // zona extrema?") vive aparte, en explicacion_json.zona_
                // extrema (ya expuesto tal cual más abajo, sección "zona
                // extrema NO depende de quién termine seleccionado").
                zona_extrema_explicacion: metricasMotor?.zona_extrema_explicacion ?? null
            } : null,
            estado_revision: d.estado_revision,
            origen_seleccion: d.origen_seleccion,
            explicacion_json: d.explicacion_json,
            metricas_json: d.metricas_json,
            // Posición estable "Rodeo N de M" (no cambia al editar la fila).
            posicion: indice + 1,
            revision_administrativa: d.metricas_json?.revision_administrativa || null,
            historial_evidencia: {
                movimientos_bitacora: movimientosPorDetalle.get(d.id) || 0,
                jurado_cambiado: !!(d.jurado_id_seleccionado && d.jurado_id_propuesto && d.jurado_id_seleccionado !== d.jurado_id_propuesto)
            },
            // Decisión individual según EVIDENCIA + aplicación real (activas,
            // publicadas, anuladas). La pantalla usa esto, no estado_revision.
            decision_evidencia: { decision: decision.decision, etiqueta: decision.etiqueta, comprobada: decision.comprobada, fuentes: decision.fuentes },
            aplicacion_real: decision.aplicacion,
            created_at: d.created_at, updated_at: d.updated_at
        };
    });

    // Indicador "Aplicada a Rodeos" — CALCULADO, no persistido: no existe
    // (ni se agrega) un estado nuevo en la CHECK de `propuestas_designacion`.
    // Misma fuente de verdad que usa DELETE /propuestas/:id para bloquear la
    // eliminación de una propuesta ya aplicada (ver detectarAplicacionReal).
    let infoAplicacion;
    try {
        infoAplicacion = await detectarAplicacionReal(propuesta.id, detalles || []);
    } catch (e) {
        return res.status(500).json({ error: e.message });
    }

    res.json({
        propuesta: {
            id: propuesta.id, temporada: propuesta.temporadas?.nombre || null, estado: propuesta.estado,
            created_at: propuesta.created_at, updated_at: propuesta.updated_at, confirmado_en: propuesta.confirmado_en,
            // Etapa 4, sección 41/43/44: solo para el indicador "Configuración:
            // vN" y checks/etiquetas dinámicos — nunca se usa acá para decidir reglas.
            configuracion_numero_version: propuesta.configuracion_designacion_versiones?.numero_version ?? null,
            configuracion: configuracionResumen,
            // Fase 2C, sección 2 — metadata V1 del motor (nunca recalculada:
            // lo que se firmó y persistió al guardar esta propuesta).
            motor_usado: propuesta.motor_usado || 'local',
            fecha_corte_tecnica: propuesta.fecha_corte_tecnica || null,
            resultado_cobertura: propuesta.resultado_cobertura_json || null,
            aplicada: infoAplicacion.todasAplicadas,
            // Usado por el frontend para ocultar/deshabilitar "Eliminar borrador"
            // sin consultas adicionales: true si hay AL MENOS 1 designación real
            // creada desde esta propuesta (total o parcial) — mismo criterio
            // exacto que aplica el backend en DELETE /propuestas/:id.
            bloqueada_para_eliminar: infoAplicacion.algunaAplicada
        },
        resumen: resumenConEvidencia(resumenPropuesta(detalles || []), detalleFinal),
        detalle: detalleFinal
    });
});

// ─── GET /propuestas/:id/exportar/excel — Fase 2C, sección 5 ─────────────
// Resumen general + detalle completo de todos los rodeos (jurados
// propuestos/seleccionados, cambios administrativos y motivos, advertencias
// y cupos pendientes). Identifica claramente si la propuesta es borrador,
// modificada o ya aplicada (columna "Designación real creada" por fila +
// el estado en la hoja Resumen). Solo lectura — nunca modifica nada.
router.get('/propuestas/:id/exportar/excel', async (req, res) => {
    try {
        const ok = await exportarPropuestaExcel(req.params.id, res);
        if (ok === null) return res.status(404).json({ error: 'La propuesta no existe.' });
    } catch (err) {
        console.error('[EXPORTAR EXCEL] Error:', err.message);
        if (!res.headersSent) res.status(500).json({ error: 'No se pudo generar el Excel: ' + err.message });
    }
});

// ─── GET /propuestas/:id/exportar/pdf — Fase 2C, sección 5 ───────────────
// Resumen ejecutivo de cobertura + distribución de jurados por rodeo +
// advertencias relevantes + comparación V1/actual cuando hubo modificaciones.
router.get('/propuestas/:id/exportar/pdf', async (req, res) => {
    try {
        const ok = await exportarPropuestaPDF(req.params.id, res);
        if (ok === null) return res.status(404).json({ error: 'La propuesta no existe.' });
    } catch (err) {
        console.error('[EXPORTAR PDF] Error:', err.message);
        if (!res.headersSent) res.status(500).json({ error: 'No se pudo generar el PDF: ' + err.message });
    }
});

// ─── DELETE /propuestas/:id — elimina un borrador y su detalle ────────────
// Eliminación FÍSICA real (nunca "anulado"/estado): la propuesta y sus filas
// de propuestas_designacion_detalle desaparecen de la base de datos. Solo
// permitido si estado === 'BORRADOR' — validado en backend, nunca solo en
// frontend (aunque alguien invoque el endpoint directamente, una propuesta
// CONFIRMADA/DESCARTADA no puede eliminarse por esta vía).
//
// Atomicidad: UN solo DELETE sobre propuestas_designacion — el CASCADE de la
// FK propuesta_id en propuestas_designacion_detalle (migración 047) elimina
// sus filas de detalle dentro de la MISMA sentencia a nivel de Postgres, sin
// necesidad de un segundo DELETE explícito ni de coordinar una transacción
// manual. Ninguna otra tabla se ve afectada: todas las demás FKs de ambas
// tablas (rodeo_id, jurado_id_propuesto/seleccionado, temporada_id,
// configuracion_version_id, creado_por) apuntan HACIA AFUERA — eliminar la
// propuesta nunca puede cascadear hacia rodeos/jurados/temporada/configuración.
//
// Idempotencia: el propio DELETE lleva `.eq('estado', 'BORRADOR')` además de
// `.eq('id', ...)` — un segundo intento (doble clic, o una propuesta que
// cambió de estado entre el SELECT y el DELETE) no borra nada (0 filas
// afectadas) y responde 404 "ya fue eliminada", nunca toca otra propuesta.
//
// Protección contra eliminar una propuesta ya aplicada (total o parcial):
// aunque siga en estado BORRADOR (aplicar NO cambia ese estado — ver POST
// /propuestas/:id/aplicar), si ya generó AL MENOS 1 designación real en
// `asignaciones`, NO puede eliminarse — se perdería la propuesta que explica
// el origen de esa designación, aunque la designación en sí quede intacta.
// Usa detectarAplicacionReal() -> calcularAplicacionReal(), la MISMA función
// que usa GET /propuestas (listado) y GET /propuestas/:id — nunca se
// reimplementa el criterio. Fuente ESTRUCTURAL (asignaciones.propuesta_
// detalle_id, migración 055), nunca la auditoría: esta es la SEGUNDA barrera
// (backend); la PRIMERA es la propia FK a nivel de Postgres (sin ON DELETE
// -> RESTRICT por defecto), que impediría igualmente perder la relación
// aunque este chequeo tuviera un bug.
router.delete('/propuestas/:id', async (req, res) => {
    const { data: propuesta, error: errGet } = await supabase
        .from('propuestas_designacion')
        .select('id, estado, temporada_id, temporadas(nombre)')
        .eq('id', req.params.id)
        .maybeSingle();

    if (errGet) return res.status(500).json({ error: errGet.message });
    if (!propuesta) return res.status(404).json({ error: 'La propuesta no existe o ya fue eliminada.' });

    if (propuesta.estado !== 'BORRADOR') {
        return res.status(409).json({ error: 'Solo las propuestas en estado borrador pueden eliminarse.' });
    }

    // Resumen del detalle ANTES de borrar — para la auditoría (datos_anteriores)
    // y también la fuente para verificar si ya fue aplicada a Rodeos.
    // Hotfix 2026-12-02: un error en estas lecturas ya NO se interpreta como
    // "sin detalle / no aplicada" (habilitaba el borrado) — se informa y no
    // se elimina nada.
    const { data: detallesPrevios, error: errPrevios } = await supabase
        .from('propuestas_designacion_detalle')
        .select('id, rodeo_id, jurado_id_seleccionado, estado_revision')
        .eq('propuesta_id', req.params.id);
    if (errPrevios) return res.status(500).json({ error: 'No se pudo verificar el detalle de la propuesta: ' + errPrevios.message });
    const resumenPrevio = resumenPropuesta(detallesPrevios || []);

    let infoAplicacion;
    try {
        infoAplicacion = await detectarAplicacionReal(req.params.id, detallesPrevios || []);
    } catch (e) {
        return res.status(500).json({ error: e.message });
    }
    if (infoAplicacion.algunaAplicada) {
        return res.status(409).json({ error: 'Esta propuesta ya fue aplicada total o parcialmente a Rodeos y no puede eliminarse como borrador.' });
    }

    const { data: eliminadas, error: errDel } = await supabase
        .from('propuestas_designacion')
        .delete()
        .eq('id', req.params.id)
        .eq('estado', 'BORRADOR')
        .select('id');

    if (errDel) return res.status(500).json({ error: errDel.message });
    if (!eliminadas || eliminadas.length === 0) {
        // Ya fue eliminada o cambió de estado entre el SELECT y el DELETE —
        // mismo mensaje que "no existe", nunca un error confuso.
        return res.status(404).json({ error: 'La propuesta no existe o ya fue eliminada.' });
    }

    await auditoria.registrar({
        tabla: 'propuestas_designacion',
        registro_id: req.params.id,
        accion: 'eliminar_fisico',
        datos_anteriores: {
            temporada_id: propuesta.temporada_id,
            temporada: propuesta.temporadas?.nombre || null,
            cantidad_detalles: (detallesPrevios || []).length,
            resumen: resumenPrevio
        },
        actor_id: req.usuario.id,
        actor_tipo: 'administrador',
        descripcion: `Propuesta borrador eliminada (temporada ${propuesta.temporadas?.nombre || '—'}, ${(detallesPrevios || []).length} rodeo(s) en el detalle)`,
        ip_address: req.ip
    });

    res.json({ mensaje: 'Borrador eliminado correctamente.' });
});

// ─── POST /propuestas/:id/aplicar — Aplicar propuesta a Rodeos ────────────
// Convierte las filas ACEPTADO/MODIFICADO de un borrador en asignaciones
// REALES administrativas (misma tabla `asignaciones` que usa la designación
// manual, POST /api/admin/asignaciones), pero SIN publicar: nacen con
// publicado=false (igual que cualquier asignación nueva desde la migración
// 043), así que el jurado NO las ve hasta que el administrador use el flujo
// YA EXISTENTE "Publicar designaciones" (POST /:id/publicar-designaciones en
// rodeos.js) — esta acción NUNCA publica nada, nunca las dos cosas juntas.
//
// Qué se aplica: SOLO estado_revision IN ('ACEPTADO', 'MODIFICADO') — la
// única decisión final del administrador (ver comentario de la migración
// 047). PENDIENTE, SIN_PROPUESTA, NO_EVALUABLE y SIN_JURADO_ACTUAL se dejan
// intactos, sin generar asignación — el administrador debe resolverlos
// manualmente, nunca se inventa un candidato para ellos.
//
// NO se recalcula nada: el jurado aplicado es exactamente jurado_id_
// seleccionado ya guardado en el borrador — nunca se vuelve a correr el
// motor ni se elige otro candidato.
//
// Revalidación de conflictos duros contra el estado ACTUAL de la base (mismas
// reglas que la designación manual — replicadas aquí porque en asignaciones.js
// viven inline en el router, sin función exportada ni test propio; no se
// refactoriza ese archivo, sin cobertura automatizada, para esta tarea):
//   - el rodeo sigue existiendo y activo
//   - el jurado sigue existiendo y activo
//   - el rodeo NO tiene ya una asignación activa de un jurado — cubre tanto
//     "alguien lo designó manualmente mientras tanto" como "esta misma
//     propuesta ya fue aplicada antes": no existe un flag aparte de
//     "propuesta aplicada", esta misma verificación ES la protección de
//     idempotencia (doble clic no duplica nada).
//   - el jurado tiene disponibilidad declarada para todas las fechas del rodeo
//   - el jurado no queda con dos rodeos de fechas cruzadas — incluyendo otras
//     filas de esta misma aplicación, no solo asignaciones ya existentes
// Ningún conflicto sobrescribe nada — se reporta y se sigue con el resto
// (mismo patrón parcial/no-transaccional que ya usa POST /api/admin/asignaciones,
// nunca todo-o-nada).
router.post('/propuestas/:id/aplicar', async (req, res) => {
    const { data: propuesta } = await supabase
        .from('propuestas_designacion')
        .select('id, estado, temporada_id, aplicacion_en_curso_desde, configuracion_version_id')
        .eq('id', req.params.id)
        .maybeSingle();
    if (!propuesta) return res.status(404).json({ error: 'La propuesta no existe.' });
    if (propuesta.estado !== 'BORRADOR') {
        return res.status(409).json({ error: 'Solo las propuestas en estado borrador pueden aplicarse a Rodeos.' });
    }

    // Fase 2C, sección 6 — mutex de aplicación: "evitar aplicaciones
    // simultáneas incompatibles mediante controles transaccionales
    // apropiados". El UPDATE condicional (.is('aplicacion_en_curso_desde',
    // null)) solo tiene éxito si NINGÚN otro proceso tiene esta MISMA
    // propuesta "en curso" en este momento — una segunda petición
    // simultánea no encuentra la fila a actualizar y recibe 409 explícito,
    // en vez de ambas corriendo el loop de abajo a la vez. Se libera SIEMPRE
    // (éxito o error) en el `finally`. Riesgo residual documentado (igual
    // criterio que 084, Decisión 13, aceptó para su propio advisory lock):
    // una caída del proceso a mitad de camino podría dejarlo "pegado" —
    // requeriría intervención directa en la base, no verificado con
    // conexiones concurrentes reales.
    const { data: reclamo, error: errReclamo } = await supabase
        .from('propuestas_designacion')
        .update({ aplicacion_en_curso_desde: new Date().toISOString() })
        .eq('id', req.params.id)
        .eq('estado', 'BORRADOR')
        .is('aplicacion_en_curso_desde', null)
        .select('id')
        .maybeSingle();
    if (errReclamo) return res.status(500).json({ error: errReclamo.message });
    if (!reclamo) {
        return res.status(409).json({
            error: 'Esta propuesta ya está siendo aplicada por otro proceso en este momento. Intente nuevamente en un momento.',
            code: 'APLICACION_EN_CURSO'
        });
    }

    try {
        // Fase 2B/2C — se leen TODAS las filas de la propuesta (no solo
        // ACEPTADO/MODIFICADO) para poder verificar, antes de aplicar nada,
        // que los cupos estén completos. `jurado_id_propuesto` se agrega a
        // la consulta únicamente para que obtenerJuradoEfectivo() pueda
        // evaluar también las filas PENDIENTE (sugerencia del motor todavía
        // no revisada por el administrador) — esas SÍ tienen jurado
        // efectivo y no cuentan como cupo faltante, a diferencia de
        // SIN_PROPUESTA/NO_EVALUABLE/SIN_JURADO_ACTUAL.
        const { data: detalles, error: errDet } = await supabase
            .from('propuestas_designacion_detalle')
            .select('id, rodeo_id, jurado_id_seleccionado, jurado_id_propuesto, estado_revision, metricas_json')
            .eq('propuesta_id', req.params.id);
        if (errDet) return res.status(500).json({ error: errDet.message });

        // Cupos incompletos: cualquier fila sin jurado EFECTIVO (misma fuente
        // única de verdad que usa el resto del sistema — obtenerJuradoEfectivo)
        // representa un rodeo sin jurado asignado en esta propuesta. Esto cubre
        // tanto "el motor local/global no encontró a nadie" (SIN_PROPUESTA),
        // "no se pudo evaluar" (NO_EVALUABLE) y "el jurado histórico se movió a
        // otra fila" (SIN_JURADO_ACTUAL) — equivalente, sin necesidad de guardar
        // un campo nuevo, a "el optimizador global quedó inconcluso": cuando el
        // motor global no alcanza COBERTURA_COMPLETA (LIMITE_ALCANZADO,
        // INFACTIBLE_DEMOSTRADO o ERROR_TECNICO — ver motorPropuestaDesignacion
        // Global.js) jamás fuerza un ganador artificial: el resultado persistido
        // SIEMPRE conserva sus filas SIN_PROPUESTA originales en ese caso, así
        // que "0 filas sin jurado efectivo" y "el optimizador concluyó con
        // cobertura completa" son estructuralmente equivalentes — no hace falta
        // una segunda señal para detectarlo. Una propuesta así NO puede
        // aplicarse como definitiva hasta que se complete manualmente.
        const incompletos = (detalles || []).filter(d => !obtenerJuradoEfectivo(d));
        if (incompletos.length > 0) {
            return res.status(409).json({
                error: 'Esta propuesta tiene rodeos sin jurado asignado (cupos incompletos) y no puede aplicarse como propuesta definitiva.',
                rodeos_sin_cupo: incompletos.map(d => d.rodeo_id)
            });
        }

        // Fase 2C, sección 6 — "no aplicar parcialidades silenciosamente":
        // TODA fila con jurado efectivo se aplica (ACEPTADO/MODIFICADO
        // explícitos, y también PENDIENTE — la sugerencia del motor que el
        // administrador no tocó, que YA pasó el chequeo de cupos completos
        // de arriba). Antes de esta fase, una fila PENDIENTE pasaba el
        // chequeo de "cupos completos" pero LUEGO se excluía en silencio de
        // `aplicables` — la respuesta mostraba "N aplicadas, 0 conflictos"
        // sin mencionar que esa fila jamás se aplicó. Ahora toda fila con
        // jurado efectivo queda en `aplicables`, y la respuesta (más abajo,
        // campo `revisado_por_admin` de cada aplicada) deja explícito cuáles
        // se aplicaron por decisión explícita del administrador y cuáles por
        // ser la sugerencia del motor sin revisar — nunca silenciosamente.
        const aplicables = (detalles || [])
            .map(d => ({ ...d, jurado_efectivo: obtenerJuradoEfectivo(d) }))
            .filter(d => d.jurado_efectivo);
        if (aplicables.length === 0) {
            return res.json({
                mensaje: 'No hay rodeos con jurado asignado para aplicar.',
                aplicadas: [], conflictos: [], resumen: { aplicadas: 0, conflictos: 0 }
            });
        }

        // Fase 2C (revisión correctiva, sección 1) — "aplicación completa o
        // ninguna": las filas que YA tienen una asignación real vinculada
        // (de una corrida anterior) se excluyen del lote — no son un
        // conflicto, son un hecho ya consumado — y el resto se aplica en UN
        // solo lote atómico, nunca fila por fila.
        const detalleIds = aplicables.map(d => d.id);
        // Hotfix 2026-12-02: un error aquí ya NO se interpreta como "ninguna
        // aplicada" — se informa y no se aplica nada.
        const { data: yaAplicadasRows, error: errYaAplicadas } = await supabase
            .from('asignaciones').select('propuesta_detalle_id').in('propuesta_detalle_id', detalleIds);
        if (errYaAplicadas) return res.status(500).json({ error: 'No se pudo verificar qué filas ya fueron aplicadas: ' + errYaAplicadas.message });
        const detalleIdsYaAplicados = new Set((yaAplicadasRows || []).map(a => a.propuesta_detalle_id));
        const pendientesDeAplicar = aplicables.filter(d => !detalleIdsYaAplicados.has(d.id));

        if (pendientesDeAplicar.length === 0) {
            return res.json({
                mensaje: `Esta propuesta ya estaba aplicada por completo (${detalleIdsYaAplicados.size} designación(es) ya creada(s)).`,
                aplicadas: [], conflictos: [], ya_aplicadas: detalleIdsYaAplicados.size,
                resumen: { aplicadas: 0, conflictos: 0 }
            });
        }

        const rodeoIds = [...new Set(pendientesDeAplicar.map(d => d.rodeo_id))];
        const juradoIds = [...new Set(pendientesDeAplicar.map(d => d.jurado_efectivo))];

        const { data: rodeos, error: errRodeos } = await supabase
            .from('rodeos').select('id, club, fecha, duracion_dias, estado').in('id', rodeoIds);
        if (errRodeos) return res.status(500).json({ error: 'No se pudieron cargar los rodeos: ' + errRodeos.message });
        const { data: jurados, error: errJurados } = await supabase
            .from('usuarios_pagados').select('id, nombre_completo, categoria, tipo_persona, activo').in('id', juradoIds);
        if (errJurados) return res.status(500).json({ error: 'No se pudieron cargar los jurados: ' + errJurados.message });
        const { data: asigExistentes, error: errAsigExistentes } = await supabase
            .from('asignaciones').select('id, rodeo_id').in('rodeo_id', rodeoIds).eq('tipo_persona', 'jurado').neq('estado', 'anulado');
        if (errAsigExistentes) return res.status(500).json({ error: 'No se pudo verificar designaciones existentes: ' + errAsigExistentes.message });

        // CORRECCIÓN (error de disponibilidad al aplicar propuestas) — causa
        // raíz confirmada: esta consulta pedía TODA la disponibilidad
        // histórica de cada jurado (sin filtro de fecha), y PostgREST
        // trunca silenciosamente cualquier respuesta a su límite de filas
        // (1.000 por defecto en este proyecto) — con 28 jurados y ~45
        // registros históricos cada uno (~1.256 filas), la respuesta se
        // recortaba antes de llegar a las fechas reales del lote (14/15-11-
        // 2026), y el jurado aparecía erróneamente "sin disponibilidad
        // declarada" aunque sí la tuviera. Mismo patrón YA usado por
        // cargarDatosMotor() (motorPropuestaDesignacion.js, paso 6): acotar
        // la consulta a la UNIÓN de fechas que los rodeos de ESTE lote
        // realmente necesitan — nunca el historial completo — reduce el
        // resultado a, como mucho, jurados × fechas del lote (cientos, no
        // miles). `rangoFechas` está declarada más abajo en este mismo
        // bloque (function declaration, con hoisting dentro de esta misma
        // función) — se usa acá arriba de forma segura.
        const fechasLoteAplicar = [...new Set(
            (rodeos || []).flatMap(r => rangoFechas(r.fecha, r.duracion_dias))
        )];
        let dispRows = [];
        if (fechasLoteAplicar.length > 0 && juradoIds.length > 0) {
            const PAGINA = 900; // mismo tamaño de página que el resto del proyecto (cargarDatosMotor, /diagnostico) — defensa en profundidad ante un lote legítimamente grande, nunca se confía solo en el filtro de fechas de arriba.
            let offset = 0;
            while (true) {
                const { data: pagina, error: errDisp } = await supabase
                    .from('disponibilidad_usuarios').select('usuario_pagado_id, fecha')
                    .in('usuario_pagado_id', juradoIds).in('fecha', fechasLoteAplicar)
                    .range(offset, offset + PAGINA - 1);
                if (errDisp) return res.status(500).json({ error: 'No se pudo verificar la disponibilidad de los jurados: ' + errDisp.message });
                const filas = pagina || [];
                dispRows = dispRows.concat(filas);
                if (filas.length < PAGINA) break;
                offset += PAGINA;
            }
        }

        // `otrasAsig` (detección de cruce de fechas) tiene el MISMO riesgo
        // de truncamiento silencioso — a diferencia de disponibilidad, acá
        // NO se acota por fecha (un cruce real puede involucrar cualquier
        // asignación vigente del jurado, no solo las fechas de este lote) —
        // se pagina en su lugar, mismo patrón que arriba, para que un
        // jurado con muchas asignaciones nunca pierda filas silenciosamente.
        let otrasAsig = [];
        if (juradoIds.length > 0) {
            const PAGINA_ASIG = 900;
            let offset = 0;
            while (true) {
                const { data: pagina, error: errOtrasAsig } = await supabase
                    .from('asignaciones').select('id, usuario_pagado_id, rodeo_id, rodeos!inner(fecha, duracion_dias, club)')
                    .in('usuario_pagado_id', juradoIds).neq('estado', 'anulado')
                    .range(offset, offset + PAGINA_ASIG - 1);
                if (errOtrasAsig) return res.status(500).json({ error: 'No se pudo verificar otras asignaciones de los jurados: ' + errOtrasAsig.message });
                const filas = pagina || [];
                otrasAsig = otrasAsig.concat(filas);
                if (filas.length < PAGINA_ASIG) break;
                offset += PAGINA_ASIG;
            }
        }

        let tarifas;
        try {
            tarifas = await obtenerTarifas();
        } catch (err) {
            return res.status(500).json({ error: 'No se pudieron obtener las tarifas vigentes: ' + err.message });
        }

        const rodeoPorId = new Map((rodeos || []).map(r => [r.id, r]));
        const juradoPorId = new Map((jurados || []).map(j => [j.id, j]));
        const rodeoYaDesignado = new Set((asigExistentes || []).map(a => a.rodeo_id));
        const dispPorJurado = new Map();
        (dispRows || []).forEach(d => {
            if (!dispPorJurado.has(d.usuario_pagado_id)) dispPorJurado.set(d.usuario_pagado_id, new Set());
            dispPorJurado.get(d.usuario_pagado_id).add(d.fecha);
        });
        // Ocupación por jurado (para detectar cruce de fechas) — arranca con las
        // asignaciones YA existentes en otros rodeos, y se va completando con
        // cada fila que esta misma aplicación va insertando con éxito, para
        // detectar cruces ENTRE filas de esta misma propuesta también. Esto
        // sigue siendo solo un AVISO RÁPIDO en JavaScript, no la garantía —
        // la garantía real contra una carrera genuina es el advisory lock por
        // jurado dentro de aplicar_detalle_propuesta_designacion (086, igual
        // criterio que 084).
        const ocupacionPorJurado = new Map();
        (otrasAsig || []).forEach(a => {
            const rf = a.rodeos?.fecha;
            if (!rf) return;
            if (!ocupacionPorJurado.has(a.usuario_pagado_id)) ocupacionPorJurado.set(a.usuario_pagado_id, []);
            ocupacionPorJurado.get(a.usuario_pagado_id).push({ rodeo_id: a.rodeo_id, fecha: rf, duracion_dias: a.rodeos?.duracion_dias || 1 });
        });

        function rangoFechas(fecha, duracion) {
            const dias = duracion || 1;
            const fechas = [];
            const base = new Date(fecha + 'T00:00:00Z');
            for (let i = 0; i < dias; i++) {
                const d = new Date(base);
                d.setUTCDate(base.getUTCDate() + i);
                fechas.push(d.toISOString().slice(0, 10));
            }
            return fechas;
        }
        function seSuperponen(fechaA, diasA, fechaB, diasB) {
            const finA = rangoFechas(fechaA, diasA).slice(-1)[0];
            const finB = rangoFechas(fechaB, diasB).slice(-1)[0];
            return finA >= fechaB && fechaA <= finB;
        }

        // Fase 2C (revisión correctiva) — mapea el código de error de
        // aplicar_propuesta_designacion_completa (086) a un mensaje claro,
        // intentando identificar la fila exacta que detuvo TODA la
        // aplicación (el UUID que la RPC adjunta después de ':'). Mismo
        // criterio .includes() que ya usa POST /api/admin/asignaciones/:id/
        // reemplazar para los errores de la RPC de 084.
        function mensajePorErrorRpc(mensajeError) {
            const msg = mensajeError || '';
            const idExtraido = (msg.match(/:\s*([0-9a-f-]{36})/) || [])[1] || null;
            const rodeoRef = idExtraido ? rodeoPorId.get(idExtraido) : null;
            const detalleRef = idExtraido ? pendientesDeAplicar.find(d => d.id === idExtraido) : null;
            const ref = rodeoRef ? ` (${rodeoRef.club} — ${rodeoRef.fecha})` : (detalleRef ? ` (rodeo ${rodeoPorId.get(detalleRef.rodeo_id)?.club || detalleRef.rodeo_id})` : '');
            if (msg.includes('COBERTURA_INCOMPLETA')) return 'Esta propuesta tiene rodeos sin jurado asignado y no puede aplicarse como propuesta definitiva.';
            if (msg.includes('LOTE_INCOMPLETO')) return 'El conjunto de rodeos a aplicar cambió entre la revisión y el envío — vuelva a intentarlo.';
            if (msg.includes('RODEO_INVALIDO')) return 'Un rodeo ya no existe o fue anulado' + ref + '.';
            if (msg.includes('JURADO_INVALIDO')) return 'Un jurado ya no existe o está inactivo' + ref + '.';
            if (msg.includes('RODEO_YA_DESIGNADO')) return 'Un rodeo ya tiene un jurado designado' + ref + '.';
            if (msg.includes('SIN_DISPONIBILIDAD_DECLARADA')) return 'Un jurado ya no tiene disponibilidad declarada para esas fechas' + ref + '.';
            if (msg.includes('CRUCE_DISPONIBILIDAD')) return 'Un jurado ya está asignado a otro rodeo en fechas que se cruzan' + ref + '.';
            if (msg.includes('DETALLE_NO_ENCONTRADO')) return 'Un detalle de esta propuesta ya no existe.';
            if (msg.includes('PROPUESTA_NO_ENCONTRADA')) return 'La propuesta ya no existe.';
            if (msg.includes('PROPUESTA_NO_ES_BORRADOR')) return 'La propuesta dejó de estar en estado borrador.';
            return 'No se pudo aplicar la propuesta: ' + msg;
        }

        // Corrección final de seguridad, sección 4 — hasta aquí, revalidar
        // "al aplicar" solo verificaba rodeo/jurado vigentes, cobertura,
        // disponibilidad declarada y cruce de fechas: NUNCA las restricciones
        // obligatorias reales del motor (MISMA_ASOCIACION, categoría/matriz,
        // MISMO_FINDE contra designaciones reales actuales,
        // ASOCIACION_REPETIDA_INTERVALO si está configurada como
        // obligatoria). Un borrador generado hace tiempo podía aplicarse como
        // definitivo aunque, con los datos de HOY, esa selección ya violara
        // una restricción obligatoria real (p. ej. una designación real nueva
        // creó un conflicto de MISMO_FINDE, o el jurado cambió de asociación).
        // Se reutiliza el ÚNICO mecanismo de elegibilidad (evaluarElegibilidadJurado
        // — nunca una regla nueva) con la configuración PROPIA de esta
        // propuesta (nunca la activa del momento, igual criterio que el resto
        // de este archivo) — NUNCA sustituye al jurado seleccionado ni
        // recalcula candidatos: solo bloquea la fila si la selección YA
        // GUARDADA deja de ser válida. Las causas RELAJABLES no bloquean
        // aquí: una fila ACEPTADO/MODIFICADO con advertencias ya las confirmó
        // (con motivo) al momento de seleccionarse (Corrección final de
        // seguridad, sección 1) — revalidarlas de nuevo sería un bloqueo
        // redundante, no una protección adicional.
        let configuracionAplicar = null, contextoElegibilidadAplicar = null;
        try {
            const cargaConfigAplicar = await cargarConfiguracionDesignacionPorId(propuesta.configuracion_version_id);
            if (cargaConfigAplicar.error) {
                return res.status(500).json({
                    error: 'CONFIGURACION_PROPUESTA_NO_RESUELTA',
                    detalle: 'Esta propuesta no tiene una configuración de designación resoluble — no se puede revalidar antes de aplicar.'
                });
            }
            configuracionAplicar = cargaConfigAplicar.configuracion;
            contextoElegibilidadAplicar = await cargarDatosMotor(rodeoIds);
        } catch (err) {
            return res.status(500).json({ error: 'No se pudo revalidar la elegibilidad de las designaciones antes de aplicar: ' + err.message });
        }

        // Fase 2C (revisión correctiva, sección 1) — pre-chequeo rápido en
        // JavaScript (mismo criterio de siempre: buenos mensajes, nunca la
        // única defensa) ANTES de intentar el lote: si CUALQUIER fila
        // pendiente tiene un problema evidente, no se llama a la RPC en
        // absoluto — se listan TODOS los problemas encontrados y NO SE
        // APLICA NADA, en vez de aplicar una parte y reportar el resto como
        // "conflictos" (eso era precisamente la aplicación parcial que esta
        // revisión corrige).
        const conflictosPrevios = [];
        const calculosPorDetalle = new Map();
        for (const d of pendientesDeAplicar) {
            const rodeo = rodeoPorId.get(d.rodeo_id);
            const jurado = juradoPorId.get(d.jurado_efectivo);

            if (!rodeo || rodeo.estado !== 'activo') {
                conflictosPrevios.push({ rodeo_id: d.rodeo_id, club: rodeo?.club || null, fecha: rodeo?.fecha || null, jurado: jurado?.nombre_completo || null, motivo: 'El rodeo ya no existe o fue anulado.' });
                continue;
            }
            if (!jurado || !jurado.activo || jurado.tipo_persona !== 'jurado') {
                conflictosPrevios.push({ rodeo_id: d.rodeo_id, club: rodeo.club, fecha: rodeo.fecha, jurado: jurado?.nombre_completo || null, motivo: 'El jurado ya no existe o está inactivo.' });
                continue;
            }
            if (rodeoYaDesignado.has(d.rodeo_id)) {
                conflictosPrevios.push({ rodeo_id: d.rodeo_id, club: rodeo.club, fecha: rodeo.fecha, jurado: jurado.nombre_completo, motivo: 'Este rodeo ya tiene un jurado designado.' });
                continue;
            }

            const fechasRodeo = rangoFechas(rodeo.fecha, rodeo.duracion_dias);
            const dispSet = dispPorJurado.get(d.jurado_efectivo) || new Set();
            const faltaDisp = !fechasRodeo.every(f => dispSet.has(f));
            if (faltaDisp) {
                conflictosPrevios.push({ rodeo_id: d.rodeo_id, club: rodeo.club, fecha: rodeo.fecha, jurado: jurado.nombre_completo, motivo: 'El jurado ya no tiene disponibilidad declarada para estas fechas.' });
                continue;
            }

            const ocupado = ocupacionPorJurado.get(d.jurado_efectivo) || [];
            const hayCruce = ocupado.some(o => o.rodeo_id !== d.rodeo_id && seSuperponen(rodeo.fecha, rodeo.duracion_dias, o.fecha, o.duracion_dias));
            if (hayCruce) {
                conflictosPrevios.push({ rodeo_id: d.rodeo_id, club: rodeo.club, fecha: rodeo.fecha, jurado: jurado.nombre_completo, motivo: 'El jurado ya está asignado a otro rodeo en fechas que se cruzan.' });
                continue;
            }

            // Corrección final de seguridad, sección 4 — restricción
            // obligatoria real re-evaluada con datos de HOY: si esta
            // selección guardada deja de ser válida (p. ej. una designación
            // real nueva creó MISMO_FINDE, o cambió la asociación del
            // jurado), la fila queda pendiente de corrección administrativa
            // — nunca se aplica silenciosamente, y por la regla de
            // aplicación atómica, bloquea TODO el lote (no solo esta fila).
            const elegibilidadAplicar = evaluarElegibilidadJurado(contextoElegibilidadAplicar, d.rodeo_id, d.jurado_efectivo, configuracionAplicar);
            if (elegibilidadAplicar.estado === ESTADOS_ELEGIBILIDAD.NO_HABILITADO) {
                conflictosPrevios.push({
                    rodeo_id: d.rodeo_id, club: rodeo.club, fecha: rodeo.fecha, jurado: jurado.nombre_completo,
                    motivo: 'Esta selección ya no cumple una restricción obligatoria' + (elegibilidadAplicar.causas_obligatorias.length ? ' (' + elegibilidadAplicar.causas_obligatorias.join(', ') + ')' : '') + ' — requiere corrección administrativa antes de aplicarse.',
                    causas: elegibilidadAplicar.causas_obligatorias
                });
                continue;
            }

            let calculo;
            try {
                calculo = calcularPagoBase('jurado', jurado.categoria, rodeo.duracion_dias, tarifas);
            } catch (calcErr) {
                conflictosPrevios.push({ rodeo_id: d.rodeo_id, club: rodeo.club, fecha: rodeo.fecha, jurado: jurado.nombre_completo, motivo: 'No se pudo calcular el pago (tarifa no configurada).' });
                continue;
            }

            // Marca esta fila como ocupada para las siguientes del mismo
            // pre-chequeo (cruce de fechas ENTRE filas de esta misma aplicación).
            if (!ocupacionPorJurado.has(d.jurado_efectivo)) ocupacionPorJurado.set(d.jurado_efectivo, []);
            ocupacionPorJurado.get(d.jurado_efectivo).push({ rodeo_id: d.rodeo_id, fecha: rodeo.fecha, duracion_dias: rodeo.duracion_dias });
            rodeoYaDesignado.add(d.rodeo_id);
            calculosPorDetalle.set(d.id, calculo);
        }

        if (conflictosPrevios.length > 0) {
            return res.status(409).json({
                error: 'Se encontraron conflictos al revalidar — no se aplicó ninguna designación. Corrija lo siguiente e intente de nuevo.',
                aplicadas: [], conflictos: conflictosPrevios,
                resumen: { aplicadas: 0, conflictos: conflictosPrevios.length }
            });
        }

        // Fase 2C (revisión correctiva) — TODO el lote pendiente se envía a
        // UNA sola llamada RPC (aplicar_propuesta_designacion_completa, 086),
        // que lo procesa dentro de UNA transacción: todo o nada, nunca una
        // RPC por fila. Orden ascendente por (usuario_pagado_id, rodeo_id) —
        // el MISMO orden en que la función adquiere sus locks — para que dos
        // lotes concurrentes que compitan por los mismos jurados/rodeos
        // (de propuestas distintas, o un lote compitiendo con un reemplazo
        // de Fase 1B) siempre lo hagan en la misma secuencia relativa.
        const aplicacionesOrdenadas = pendientesDeAplicar
            .map(d => ({ d, calculo: calculosPorDetalle.get(d.id) }))
            .sort((a, b) => (a.d.jurado_efectivo + a.d.rodeo_id).localeCompare(b.d.jurado_efectivo + b.d.rodeo_id))
            .map(({ d, calculo }) => ({
                detalle_id: d.id, usuario_pagado_id: d.jurado_efectivo,
                categoria_aplicada: calculo.categoria_aplicada, valor_diario_aplicado: calculo.valor_diario_aplicado,
                pago_base_calculado: calculo.pago_base_calculado, duracion_dias_aplicada: rodeoPorId.get(d.rodeo_id).duracion_dias
            }));

        const { data: rpcData, error: errRpc } = await supabase.rpc('aplicar_propuesta_designacion_completa', {
            p_propuesta_id: req.params.id,
            p_actor_id: req.usuario.id,
            p_aplicaciones: aplicacionesOrdenadas
        });

        if (errRpc) {
            return res.status(409).json({
                error: mensajePorErrorRpc(errRpc.message),
                aplicadas: [], conflictos: [],
                resumen: { aplicadas: 0, conflictos: 0 }
            });
        }

        // Fase 2C, sección 6 — transparencia: toda fila PENDIENTE aplicada
        // (sin revisión explícita del administrador) queda marcada, nunca
        // indistinguible de una ACEPTADO/MODIFICADO.
        //
        // 2026-11-11 — "revisado por administrador" se decide por EVIDENCIA
        // (evidenciaDecisionPropuesta.js), nunca por estado_revision solo: un
        // ACEPTADO/MODIFICADO puesto automáticamente al guardar no es una
        // confirmación. Solo LECTURAS, después de la RPC (que no cambia): si
        // fallan, la aplicación ya consumada no se bloquea — se registra
        // 'NO_VERIFICADA' en vez de afirmar algo sin respaldo.
        const detallePorId = new Map(pendientesDeAplicar.map(d => [d.id, d]));
        const evidenciaDe = await cargarEvidenciaDecisionFilas((rpcData.aplicadas || []).map(a => a.detalle_id));
        const aplicadas = (rpcData.aplicadas || []).map(a => {
            const d = detallePorId.get(a.detalle_id);
            const rodeo = rodeoPorId.get(a.rodeo_id);
            const jurado = juradoPorId.get(a.usuario_pagado_id);
            const decision = evidenciaDe ? clasificarDecisionFila(d, evidenciaDe(a.detalle_id)).decision : 'NO_VERIFICADA';
            return {
                rodeo_id: a.rodeo_id, club: rodeo?.club, fecha: rodeo?.fecha, jurado: jurado?.nombre_completo,
                asignacion_id: a.asignacion_id,
                revisado_por_admin: decision === 'NO_VERIFICADA' ? null : (decision === DECISION.CONFIRMACION_COMPROBADA || decision === DECISION.MODIFICACION_COMPROBADA),
                decision_individual: decision,
                estado_revision_borrador: d.estado_revision,
                detalle_id: a.detalle_id, usuario_pagado_id: a.usuario_pagado_id
            };
        });

        for (const a of aplicadas) {
            await auditoria.registrar({
                tabla: 'asignaciones',
                registro_id: a.asignacion_id,
                accion: 'crear',
                datos_nuevos: {
                    rodeo_id: a.rodeo_id, usuario_pagado_id: a.usuario_pagado_id, tipo_persona: 'jurado', origen: 'propuesta_designacion',
                    evento: 'APLICACION_COLECTIVA', propuesta_id: propuesta.id, detalle_id: a.detalle_id,
                    revisado_por_admin: a.revisado_por_admin, decision_individual: a.decision_individual, estado_revision_borrador: a.estado_revision_borrador
                },
                actor_id: req.usuario.id,
                actor_tipo: 'administrador',
                descripcion: `Asignación creada por aplicación colectiva de la propuesta: ${a.jurado} a rodeo ${a.club} - ${a.fecha} (${DESCRIPCION_DECISION_APLICADA[a.decision_individual] || 'sin confirmación individual registrada'})`,
                ip_address: req.ip
            });
        }

        await auditoria.registrar({
            tabla: 'propuestas_designacion',
            registro_id: propuesta.id,
            accion: 'aplicar',
            datos_nuevos: { aplicadas: aplicadas.length, ya_aplicadas_antes: detalleIdsYaAplicados.size },
            actor_id: req.usuario.id,
            actor_tipo: 'administrador',
            descripcion: `Propuesta aplicada a Rodeos: ${aplicadas.length} designación(es) nueva(s), pendiente(s) de publicación (lote atómico — todo o nada)`,
            ip_address: req.ip
        });

        res.json({
            mensaje: `${aplicadas.length} designación(es) creada(s), pendiente(s) de publicación.`,
            aplicadas, conflictos: [],
            resumen: { aplicadas: aplicadas.length, conflictos: 0 }
        });
    } finally {
        // Fase 2C — libera el mutex SIEMPRE (éxito o error), para que una
        // siguiente aplicación (p.ej. un reintento tras corregir conflictos)
        // nunca quede bloqueada por esta petición ya terminada.
        await supabase.from('propuestas_designacion').update({ aplicacion_en_curso_desde: null }).eq('id', req.params.id);
    }
});

// ─── Enriquece filas crudas con bloque de fechas real (helper compartido) ─
// Misma forma para el camino PERSISTIDO (filas de propuestas_designacion_
// detalle) y para el camino PREVIEW (filas construidas a partir del
// estado_temporal del cliente + un preview_token verificado) — así
// detectarConflictoInterno()/resolverFilaALiberar() nunca se reimplementan
// ni se bifurcan por modo.
// @param filasRaw [{ detalle_id, estado_revision, jurado_id_seleccionado, jurado_id_propuesto, rodeo_id }]
// @param rodeosPorId Map(rodeo_id -> { club, fecha, asociacion, tipo_rodeo_nombre, duracion_dias })
function enriquecerFilasParaConflicto(filasRaw, rodeosPorId) {
    return (filasRaw || [])
        .map(f => {
            const r = rodeosPorId.get(f.rodeo_id);
            if (!r || !r.fecha) return null;
            return {
                detalle_id: f.detalle_id, estado_revision: f.estado_revision,
                jurado_id_seleccionado: f.jurado_id_seleccionado, jurado_id_propuesto: f.jurado_id_propuesto,
                rodeo: {
                    id: f.rodeo_id, club: r.club, fecha: r.fecha, asociacion: r.asociacion,
                    tipo_rodeo_nombre: r.tipo_rodeo_nombre, bloque: calcularBloqueRodeo(r.fecha, r.duracion_dias || 1)
                }
            };
        })
        .filter(f => f && obtenerJuradoEfectivo(f)); // fuente única de verdad, sin lógica ad-hoc aquí
}

// ─── Datos reales de un conjunto de rodeos, indexados por id (helper) ─────
// Usado por el camino PREVIEW para construir `rodeosPorId` — SIEMPRE se
// vuelve a consultar la BD real; el cliente nunca puede declarar club/
// fecha/asociación de un rodeo, solo qué jurado le asignó.
async function cargarRodeosRealesPorId(rodeoIds) {
    const idsUnicos = [...new Set(rodeoIds)];
    if (idsUnicos.length === 0) return new Map();
    const { data, error } = await supabase
        .from('rodeos')
        .select('id, club, fecha, asociacion, tipo_rodeo_nombre, duracion_dias')
        .in('id', idsUnicos);
    if (error) throw new Error(error.message);
    const mapa = new Map();
    (data || []).forEach(r => mapa.set(r.id, r));
    return mapa;
}

// ─── Valida integridad + coherencia del estado_temporal recibido (PREVIEW) ─
// 1) el preview_token debe tener firma válida (ver services/previewIntegridad);
// 2) estado_temporal debe traer EXACTAMENTE el mismo conjunto de rodeo_ids
//    que el snapshot original — sin duplicados, sin faltantes, sin rodeos
//    ajenos inventados (sección 5 del pedido: "no confiar en otras_filas
//    parcial");
// 3) cada fila debe tener una forma mínima válida.
// El cliente NUNCA puede declarar jurado_id_propuesto — siempre sale del
// snapshot firmado (sección 7).
// @returns { error } | { snapshot, tokenPorRodeo }
function validarEstadoTemporal(previewToken, estadoTemporal) {
    const snapshot = verificarPreviewToken(previewToken);
    if (!snapshot) return { error: 'preview_token inválido, alterado o ausente. Vuelva a ejecutar la simulación.' };
    if (!Array.isArray(estadoTemporal) || estadoTemporal.length === 0) {
        return { error: 'estado_temporal debe ser un array con al menos una fila' };
    }

    const tokenPorRodeo = mapaPorRodeo(snapshot);
    const idsToken = new Set(tokenPorRodeo.keys());
    const idsRecibidos = estadoTemporal.map(f => f?.rodeo_id);
    const idsRecibidosSet = new Set(idsRecibidos);

    if (idsRecibidos.length !== idsRecibidosSet.size) {
        return { error: 'estado_temporal contiene rodeos duplicados' };
    }
    if (idsRecibidosSet.size !== idsToken.size || [...idsRecibidosSet].some(id => !idsToken.has(id))) {
        return { error: 'estado_temporal no coincide con los rodeos de esta simulación (incompleto o con rodeos ajenos)' };
    }
    for (const fila of estadoTemporal) {
        if (!ESTADOS_REVISION.includes(fila.estado_revision)) {
            return { error: `estado_revision inválido en rodeo ${fila.rodeo_id}` };
        }
        if (fila.jurado_id_seleccionado != null && typeof fila.jurado_id_seleccionado !== 'string') {
            return { error: `jurado_id_seleccionado inválido en rodeo ${fila.rodeo_id}` };
        }
    }
    return { snapshot, tokenPorRodeo };
}

// ─── Reconstruye explicacion_json para un jurado HISTÓRICO al revalidar ───
// Al guardar, jurado_id_propuesto siempre es el del snapshot firmado
// (`juradoIdOriginal`), pero `fresco.jurado_propuesto` (el ganador de ESTA
// corrida) puede ser otra persona si el ranking/equidad cambió — eso NO
// invalida al jurado original (sección 1 de la revisión), pero significa
// que no podemos usar `fresco.jurado_propuesto` tal cual para describirlo
// sin mezclar datos de dos personas distintas.
//   - Si el ganador actual sigue siendo el mismo: se usa tal cual (incluye
//     `checks` detallados, que el motor solo calcula para el ganador).
//   - Si cambió: se reconstruye desde `top_candidatos` (fresco, específico
//     de ese jurado) — sin `checks` detallados, pero estar en
//     top_candidatos ya implica que pasó todas las reglas duras al evaluarlo.
function construirExplicacionHistorica(fresco, juradoIdOriginal) {
    if (!juradoIdOriginal) return {};
    if (fresco.estado === 'PROPUESTO' && fresco.jurado_propuesto?.jurado_id === juradoIdOriginal) {
        return { jurado_propuesto: fresco.jurado_propuesto, top_candidatos: fresco.top_candidatos || [] };
    }
    const c = (fresco.top_candidatos || []).find(x => x.jurado_id === juradoIdOriginal);
    if (!c) return {};
    return {
        jurado_propuesto: {
            jurado_id: c.jurado_id, nombre: c.nombre, categoria: c.categoria, categoria_preferente: c.categoria_preferente,
            comuna_canonica: c.comuna_nombre, distancia_km: c.distancia_km,
            designaciones_temporada_antes: c.designaciones_antes, designaciones_temporada_despues: c.designaciones_antes + 1,
            // Mejora "Equidad Visible de Designaciones" — c.equidad_designaciones
            // ya viene calculado (puro, sin consulta) por ejecutarSimulacion()
            // para TODO top_candidatos, incluyendo a alguien que ya no es el
            // ganador actual. historial_reciente NO aplica acá (solo se
            // calcula para ganadores reales, nunca para un ex-candidato).
            equidad_designaciones: c.equidad_designaciones ?? null
        },
        top_candidatos: fresco.top_candidatos || []
    };
}

// ─── Otras filas "efectivas" de una propuesta YA GUARDADA (persistida) ────
// Trae las demás filas de la MISMA propuesta que tienen un jurado efectivo
// (seleccionado o, si no, propuesto por el motor — sección 7), ya
// enriquecidas. Para el camino PREVIEW (sin propuesta_id todavía) ver los
// endpoints /preview/* más abajo, que arman el mismo tipo de fila a partir
// del estado_temporal + preview_token en vez de una consulta a esta tabla.
async function cargarOtrasFilasEfectivas(propuestaId, detalleIdExcluir) {
    const { data: otras, error } = await supabase
        .from('propuestas_designacion_detalle')
        .select('id, estado_revision, jurado_id_seleccionado, jurado_id_propuesto, rodeo_id, rodeos(id, club, fecha, asociacion, duracion_dias, tipo_rodeo_nombre)')
        .eq('propuesta_id', propuestaId)
        .in('estado_revision', ['ACEPTADO', 'MODIFICADO', 'PENDIENTE'])
        .neq('id', detalleIdExcluir);
    if (error) throw new Error(error.message);
    const rodeosPorId = new Map();
    (otras || []).forEach(f => { if (f.rodeos) rodeosPorId.set(f.rodeo_id, f.rodeos); });
    const filasRaw = (otras || []).map(f => ({
        detalle_id: f.id, estado_revision: f.estado_revision,
        jurado_id_seleccionado: f.jurado_id_seleccionado, jurado_id_propuesto: f.jurado_id_propuesto, rodeo_id: f.rodeo_id
    }));
    return enriquecerFilasParaConflicto(filasRaw, rodeosPorId);
}

// ─── Ajusta equidad_designaciones con las designaciones TEMPORALES ya ─────
// existentes en OTRAS filas de este mismo preview/propuesta (corrección de
// la mejora "Equidad Visible de Designaciones", secciones 10/11 del pedido
// de corrección: el modal de un rodeo NO puede mostrar promedios que
// ignoren lo que el administrador ya seleccionó/aceptó en las demás filas
// de la MISMA edición — "BD, no solo BD").
//
// `equidad_designaciones` que trae cada candidato desde ejecutarSimulacion()
// es correcto pero SOLO-BD (single-rodeo: no hay "filas anteriores" dentro
// de una llamada de un solo rodeo). Acá se recalcula, EN MEMORIA, con la
// MISMA función pura del motor (construirEquidadDesignacionesAgregada) y el
// MISMO builder de estado (construirEstadoDesdeBD) que ya usa el motor —
// "no crear un contador paralelo" (sección 11): se reconstruye el mapa
// BD desde `contexto.asignacionesTemporada` (ya cargado, sin query nueva) y
// se le suma 1 por cada fila de `otrasFilas` con jurado efectivo (ya
// calculado por cada endpoint para detectarConflictoInterno, tampoco es
// una consulta nueva — sección 12: 0 queries adicionales).
function ajustarEquidadConTemporales(candidatos, contexto, otrasFilas) {
    const virtualPorJurado = new Map();
    for (const f of (otrasFilas || [])) {
        const jid = obtenerJuradoEfectivo(f);
        if (jid) virtualPorJurado.set(jid, (virtualPorJurado.get(jid) || 0) + 1);
    }
    if (virtualPorJurado.size === 0) return candidatos; // nada que ajustar — evita trabajo/objetos nuevos innecesarios

    const { designacionesPorJurado } = construirEstadoDesdeBD(contexto.asignacionesTemporada);
    for (const [juradoId, incremento] of virtualPorJurado.entries()) {
        if (!designacionesPorJurado.has(juradoId)) designacionesPorJurado.set(juradoId, new Set());
        const set = designacionesPorJurado.get(juradoId);
        // Los ids sintéticos solo importan para el TAMAÑO del Set — nunca se
        // comparan con un rodeo_id real en ningún otro lugar.
        for (let i = 0; i < incremento; i++) set.add(`__virtual_${juradoId}_${i}`);
    }
    const agregadaAjustada = construirEquidadDesignacionesAgregada(contexto.jurados, designacionesPorJuradoAConteos(designacionesPorJurado));

    return candidatos.map(c => {
        if (!c.equidad_designaciones) return c;
        const virtual = virtualPorJurado.get(c.jurado_id) || 0;
        return {
            ...c,
            equidad_designaciones: construirEquidadDesignacionesCandidato(
                agregadaAjustada, c.equidad_designaciones.categoria, c.equidad_designaciones.designaciones_jurado + virtual
            )
        };
    });
}

// ─── Enriquece candidatos_validos/descartados con historial_reciente ──────
// (mejora "Equidad Visible de Designaciones", sección 37). `equidad_
// designaciones` YA viene calculado dentro de ejecutarSimulacion() (puro,
// sin consulta) en cada candidato — esto SOLO agrega historial_reciente,
// la única pieza que necesita ir a la BD, con UNA sola consulta batch para
// TODOS los candidatos mostrados (sección 31/33: nunca una consulta por
// candidato, sean válidos o con advertencias). Compartida por ambos
// endpoints de candidatos (persistido y preview) para no duplicar la lógica.
async function enriquecerConHistorialReciente(validos, descartados) {
    const juradoIds = [...validos, ...descartados].map(c => c.jurado_id);
    const historialPorJurado = await cargarHistorialRecienteBatch(juradoIds);
    // Auditoría de elegibilidad (Etapa B) — mismo estado de 3 niveles
    // (DISPONIBLE_Y_HABILITADO/CON_ADVERTENCIAS/NO_HABILITADO) que ahora usa
    // también Rodeos → "Designar jurado", clasificado a partir del mismo
    // array `causas` que el motor ya calculó (nunca una reevaluación nueva).
    // Corrección final de seguridad, sección 1: también se agrega el split
    // causas_obligatorias/causas_relajables (mismo separarCausas() que usa
    // evaluarElegibilidadJurado) para que el frontend pueda distinguir y
    // eliminar "Seleccionar igualmente" cuando corresponde, sin reimplementar
    // el filtro.
    const conHistorial = (c) => ({
        ...c, historial_reciente: historialPorJurado.get(c.jurado_id) || [],
        estado_elegibilidad: c.causas ? clasificarCausas(c.causas) : ESTADOS_ELEGIBILIDAD.DISPONIBLE_Y_HABILITADO,
        ...separarCausas(c.causas)
    });
    return { validos: validos.map(conHistorial), descartados: descartados.map(conHistorial) };
}

// ─── GET /propuestas/:propuestaId/detalle/:detalleId/candidatos ───────────
// Candidatos para "Designar jurado"/"Modificar" (mismo panel — sección 13 de
// la mejora) — reutiliza cargarDatosMotor() + ejecutarSimulacion() (con topN
// alto para no limitarse a 5) sobre EL MISMO rodeo. NO reimplementa ninguna
// regla. candidatos_validos = cumplen todas las reglas del motor (ordenados
// igual que el dry-run); descartados = todos los demás jurados evaluados,
// con sus causas — para la excepción manual (sección 12) sin necesitar una
// lista aparte de "los 61". Cada candidato trae además `uso_en_otra_fila`
// (sección 6): si ese jurado ya está efectivo en otro rodeo de esta MISMA
// propuesta, reutilizando detectarConflictoInterno() — sin reimplementar
// nada de reglas de fecha/asociación en el frontend.
// ─── GET /propuestas/:propuestaId/detalle/:detalleId/historial ───────────
// Fase 2C, sección 4 — comparación V1 (jurado_id_propuesto, inmutable) vs.
// ACTUAL (obtenerJuradoEfectivo) + el historial completo de modificaciones
// manuales de ESTA fila, leído de bitacora_designaciones (083) — nunca
// recalculado ni duplicado en otra tabla. Cuando no hubo ninguna
// modificación, `historial` viene vacío y `modificado:false` lo indica
// explícitamente (sección 4 del pedido: "cuando no se haya modificado un
// jurado, indicarlo claramente").
router.get('/propuestas/:propuestaId/detalle/:detalleId/historial', async (req, res) => {
    const { data: detalle, error } = await supabase
        .from('propuestas_designacion_detalle')
        .select('id, rodeo_id, jurado_id_propuesto, jurado_id_seleccionado, estado_revision, explicacion_json')
        .eq('id', req.params.detalleId)
        .eq('propuesta_id', req.params.propuestaId)
        .single();
    if (error || !detalle) return res.status(404).json({ error: 'Detalle no encontrado' });

    const { data: movimientos, error: errBit } = await supabase
        .from('bitacora_designaciones')
        .select('id, usuario_pagado_id_anterior, nombre_anterior_snapshot, usuario_pagado_id_nuevo, nombre_nuevo_snapshot, tipo_movimiento, motivo_detalle, actor_id, fecha_efectiva, created_at, catalogo_motivos_designacion(etiqueta)')
        .eq('propuesta_detalle_id', req.params.detalleId)
        .order('created_at', { ascending: true });
    if (errBit) return res.status(500).json({ error: errBit.message });

    const idsJurados = [...new Set([detalle.jurado_id_propuesto, detalle.jurado_id_seleccionado,
        ...(movimientos || []).flatMap(m => [m.usuario_pagado_id_anterior, m.usuario_pagado_id_nuevo])].filter(Boolean))];
    const { data: jurados } = idsJurados.length > 0
        ? await supabase.from('usuarios_pagados').select('id, nombre_completo, categoria').in('id', idsJurados)
        : { data: [] };
    const nombresPorId = new Map((jurados || []).map(j => [j.id, j.nombre_completo]));

    const comparacion = construirComparacionVersiones(detalle, movimientos, nombresPorId);
    // Categoría junto a cada nombre (solo presentación; campo paralelo para no
    // alterar la forma existente de la respuesta). Sin registro histórico de la
    // categoría en la bitácora: snapshot del motor para el propuesto, actual
    // (rotulada) para el resto.
    const fuentesCategoria = { categorias: new Map((jurados || []).map(j => [String(j.id), j.categoria || null])) };
    const cat = id => (id ? categoriaJurado(fuentesCategoria, id, { detalle }) : null);
    comparacion.categorias = {
        v1: cat(comparacion.v1.jurado_id),
        actual: cat(comparacion.actual.jurado_id),
        historial: comparacion.historial.map(m => ({ anterior: cat(m.jurado_anterior.id), nuevo: cat(m.jurado_nuevo.id) })),
    };
    res.json(comparacion);
});

router.get('/propuestas/:propuestaId/detalle/:detalleId/candidatos', async (req, res) => {
    // Etapa 3, sección 16: el embed reutiliza la FK propuesta_id →
    // propuestas_designacion(id) ya existente — evita una consulta extra.
    const { data: detalle, error } = await supabase
        .from('propuestas_designacion_detalle')
        .select('id, rodeo_id, estado_revision, propuestas_designacion(configuracion_version_id)')
        .eq('id', req.params.detalleId)
        .eq('propuesta_id', req.params.propuestaId)
        .single();
    if (error || !detalle) return res.status(404).json({ error: 'Detalle no encontrado' });
    if (detalle.estado_revision === 'NO_EVALUABLE') {
        return res.status(400).json({ error: 'Este rodeo no es evaluable (faltan datos estructurales de comuna/clasificación)' });
    }

    // Un borrador persistido SIEMPRE usa SU PROPIA configuracion_version_id
    // — nunca la activa en este momento (sección 17/25).
    const configuracionVersionId = detalle.propuestas_designacion?.configuracion_version_id;
    if (!configuracionVersionId) {
        return res.status(500).json({
            error: 'CONFIGURACION_PROPUESTA_NO_RESUELTA',
            detalle: 'Esta propuesta no tiene una configuración de designación asociada.'
        });
    }
    const cargaConfig = await cargarConfiguracionDesignacionPorId(configuracionVersionId);
    if (cargaConfig.error) return responderConfiguracionNoResuelta(res, cargaConfig);
    const { configuracion, meta } = cargaConfig;

    let resultado, rodeoEnriquecido, contextoMotor;
    try {
        contextoMotor = await cargarDatosMotor([detalle.rodeo_id]);
        const simulacion = ejecutarSimulacion(contextoMotor, TOP_N_TODOS_LOS_CANDIDATOS, configuracion);
        resultado = simulacion.resultados[0];
        rodeoEnriquecido = contextoMotor.rodeosPorId.get(detalle.rodeo_id) || null;
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
    if (!resultado) return res.status(404).json({ error: 'No se pudo evaluar el rodeo' });

    let otrasFilas = [];
    try {
        otrasFilas = await cargarOtrasFilasEfectivas(req.params.propuestaId, req.params.detalleId);
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
    const rodeoDestino = rodeoEnriquecido ? { id: detalle.rodeo_id, club: rodeoEnriquecido.club, fecha: rodeoEnriquecido.fecha, asociacion: rodeoEnriquecido.asociacion, bloque: rodeoEnriquecido.bloque } : null;
    const conUso = (c) => ({ ...c, uso_en_otra_fila: rodeoDestino ? detectarConflictoInterno(rodeoDestino, c.jurado_id, otrasFilas) : [] });

    // Corrección secciones 10/11: equidad_designaciones de cada candidato se
    // ajusta con las designaciones ya efectivas en las DEMÁS filas de esta
    // MISMA propuesta (mismo contexto que el motor ya reconstruyó — "no
    // crear un contador paralelo").
    const validosAjustados = ajustarEquidadConTemporales((resultado.top_candidatos || []).map(conUso), contextoMotor, otrasFilas);
    const descartadosAjustados = ajustarEquidadConTemporales((resultado.descartados || []).map(conUso), contextoMotor, otrasFilas);

    let candidatosConUso;
    try {
        candidatosConUso = await enriquecerConHistorialReciente(validosAjustados, descartadosAjustados);
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }

    res.json({
        estado: resultado.estado,
        candidatos_validos: candidatosConUso.validos,
        descartados: candidatosConUso.descartados,
        candidatos_evaluados: resultado.candidatos_evaluados || 0,
        // Mejora "Zonas Extremas" — sección 27/28 del pedido de UI: el modal
        // "Modificar jurado" necesita saber si ESTE rodeo es zona extrema
        // para mostrar la cabecera especial y el copy específico de A.
        zona_extrema: resultado.zona_extrema || null,
        // Etapa 4, sección 43/44: checks/explicaciones dinámicos en vez de
        // hardcodeados a V1 — la propia versión de ESTE borrador, nunca la activa.
        configuracion: construirResumenParaUI(configuracion, meta)
    });
});

// ═════════════════════════════════════════════════════════════════════════
// PREVIEW — edición ANTES de guardar el borrador (mejora post-Etapa 4).
// Ambos endpoints son STATELESS: no dependen de propuesta_id/detalle_id
// persistidos, reciben en cada llamada el preview_token (firmado en
// /dry-run) + el estado_temporal COMPLETO que el administrador está
// revisando en memoria del navegador. CERO escrituras en BD — reutilizan
// exactamente las mismas funciones que el camino persistido.
// ═════════════════════════════════════════════════════════════════════════

// ─── POST /preview/candidatos — candidatos ANTES de guardar el borrador ──
// Misma forma que GET .../candidatos pero stateless. Body:
// { rodeo_id, preview_token, estado_temporal }.
router.post('/preview/candidatos', async (req, res) => {
    const { rodeo_id, preview_token, estado_temporal } = req.body;
    if (!rodeo_id) return res.status(400).json({ error: 'rodeo_id requerido' });

    const validacion = validarEstadoTemporal(preview_token, estado_temporal);
    if (validacion.error) return res.status(400).json({ error: validacion.error });
    const { snapshot, tokenPorRodeo } = validacion;
    if (!tokenPorRodeo.has(rodeo_id)) return res.status(400).json({ error: 'rodeo_id no pertenece a este preview' });
    if (tokenPorRodeo.get(rodeo_id).estado === 'NO_EVALUABLE') {
        return res.status(400).json({ error: 'Este rodeo no es evaluable (faltan datos estructurales de comuna/clasificación)' });
    }

    // Etapa 3, sección 14: candidatos de un preview SIEMPRE se calculan con
    // la configuración firmada en el token, nunca con la activa "de paso".
    const cargaConfig = await cargarConfiguracionDesignacionPorId(snapshot.configuracion_version_id);
    if (cargaConfig.error) return responderConfiguracionNoResuelta(res, cargaConfig);
    const { configuracion, meta } = cargaConfig;

    let resultado, rodeoEnriquecido, contextoMotor;
    try {
        contextoMotor = await cargarDatosMotor([rodeo_id]);
        const simulacion = ejecutarSimulacion(contextoMotor, TOP_N_TODOS_LOS_CANDIDATOS, configuracion);
        resultado = simulacion.resultados[0];
        rodeoEnriquecido = contextoMotor.rodeosPorId.get(rodeo_id) || null;
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }
    if (!resultado) return res.status(404).json({ error: 'No se pudo evaluar el rodeo' });

    let otrasFilas = [];
    try {
        const otras = estado_temporal.filter(f => f.rodeo_id !== rodeo_id);
        const rodeosPorId = await cargarRodeosRealesPorId(otras.map(f => f.rodeo_id));
        const filasRaw = otras.map(f => ({
            detalle_id: f.rodeo_id, estado_revision: f.estado_revision, jurado_id_seleccionado: f.jurado_id_seleccionado,
            jurado_id_propuesto: tokenPorRodeo.get(f.rodeo_id)?.jurado_id_propuesto ?? null, rodeo_id: f.rodeo_id
        }));
        otrasFilas = enriquecerFilasParaConflicto(filasRaw, rodeosPorId);
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }

    const rodeoDestino = rodeoEnriquecido ? { id: rodeo_id, club: rodeoEnriquecido.club, fecha: rodeoEnriquecido.fecha, asociacion: rodeoEnriquecido.asociacion, bloque: rodeoEnriquecido.bloque } : null;
    const conUso = (c) => ({ ...c, uso_en_otra_fila: rodeoDestino ? detectarConflictoInterno(rodeoDestino, c.jurado_id, otrasFilas) : [] });

    // Corrección secciones 10/11: candidatos de un preview reflejan BD +
    // designaciones temporales YA existentes en OTRAS filas de este mismo
    // preview (estado_temporal) — no solo BD. Mismo helper que la ruta
    // persistida, mismo `otrasFilas` ya construido arriba (sin query nueva).
    const validosAjustados = ajustarEquidadConTemporales((resultado.top_candidatos || []).map(conUso), contextoMotor, otrasFilas);
    const descartadosAjustados = ajustarEquidadConTemporales((resultado.descartados || []).map(conUso), contextoMotor, otrasFilas);

    let candidatosConUso;
    try {
        candidatosConUso = await enriquecerConHistorialReciente(validosAjustados, descartadosAjustados);
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }

    res.json({
        estado: resultado.estado,
        candidatos_validos: candidatosConUso.validos,
        descartados: candidatosConUso.descartados,
        candidatos_evaluados: resultado.candidatos_evaluados || 0,
        // Mejora "Zonas Extremas" — sección 27/28 del pedido de UI: el modal
        // "Modificar jurado" necesita saber si ESTE rodeo es zona extrema
        // para mostrar la cabecera especial y el copy específico de A.
        zona_extrema: resultado.zona_extrema || null,
        configuracion: construirResumenParaUI(configuracion, meta)
    });
});

// ─── Evalúa (sin persistir) qué pasaría si se selecciona `juradoId` para ──
// `rodeoId` — evaluación DIRECTA del jurado específico (evaluarCandidatoDirecto,
// nunca busca en una lista/topN — sección 7/8 de la revisión final) +
// conflictos/uso con `otrasFilasEnriquecidas` (ya construidas por quien
// llama, sea desde BD persistida o desde estado_temporal de un preview). Es
// la ÚNICA lógica de evaluación — compartida por procesarSeleccion
// (persistido), POST /preview/seleccionar (stateless) y la revalidación de
// POST /propuestas al guardar. Nunca se duplica en ningún otro lugar.
// `configuracion` es OBLIGATORIA (sin default) — Etapa 3, sección 10: nunca
// depender del default en producción. Cada llamador resuelve SU PROPIA fuente
// correcta antes de invocar (procesarSeleccion → la de la propuesta guardada;
// POST /preview/seleccionar → la firmada en el preview_token) — nunca la
// activa "de paso", para no romper la atadura permanente preview/borrador ↔
// versión con la que se generaron.
// Corrección final de seguridad, sección 1 — cierre de la brecha de
// selección: antes, esta función mezclaba TODAS las causas del motor
// (obligatorias Y relajables) en un único array `advertencias`, así que
// `confirmar_advertencias=true` bastaba para pasar por encima de una
// restricción obligatoria real (MISMA_ASOCIACION, CATEGORIA_INCOMPATIBLE,
// MISMO_FINDE, DISPONIBILIDAD, ASOCIACION_REPETIDA_INTERVALO) — exactamente
// lo que POST /admin/asignaciones ya bloquea sin excepción desde la Etapa A.
// Ahora reutiliza evaluarElegibilidadJurado() (el mismo mecanismo único, sin
// reimplementar la clasificación) y separa `causasObligatorias` — que el
// llamador debe bloquear SIEMPRE, nunca confirmable — de `advertencias`
// (causas relajables del motor + conflictos internos del lote, lógica de
// "mover jurado" preexistente, sin cambios).
// @returns { error } | { jurado, causasObligatorias, advertencias, rodeoEnriquecido }
async function evaluarSeleccion(rodeoId, juradoId, otrasFilasEnriquecidas, configuracion) {
    if (!juradoId) return { error: 'jurado_id requerido' };
    if (!configuracion) throw new Error('evaluarSeleccion: configuracion es obligatoria (Etapa 3) — el llamador debe resolverla antes de invocar');

    let elegibilidad, rodeoEnriquecido;
    try {
        const contexto = await cargarDatosMotor([rodeoId]);
        rodeoEnriquecido = contexto.rodeosPorId.get(rodeoId) || null;
        elegibilidad = evaluarElegibilidadJurado(contexto, rodeoId, juradoId, configuracion);
        if (elegibilidad.error === 'JURADO_INACTIVO_O_INEXISTENTE') return { error: 'Jurado inválido o inactivo' };
        if (elegibilidad.error) return { error: 'No se pudo evaluar el rodeo para este jurado (' + elegibilidad.error + ')' };
    } catch (err) {
        return { error: err.message };
    }

    let conflictos = [];
    if (rodeoEnriquecido) {
        conflictos = detectarConflictoInterno(
            { id: rodeoId, club: rodeoEnriquecido.club, fecha: rodeoEnriquecido.fecha, asociacion: rodeoEnriquecido.asociacion, bloque: rodeoEnriquecido.bloque },
            juradoId, otrasFilasEnriquecidas
        );
    }

    // Las causas OBLIGATORIAS nunca entran a `advertencias` — jamás pueden
    // confirmarse. Los campos extra de las relajables (distancia_km/
    // categoria/asociacion) siguen alimentando fingerprintAdvertencia() al
    // guardar — ver propuestaDesignacion.js — exactamente igual que antes.
    const causasObligatorias = elegibilidad.causas_obligatorias.map(c => ({ tipo: c, origen: 'REGLA_MOTOR' }));
    const advertencias = [
        ...elegibilidad.causas_relajables.map(c => ({
            tipo: c, origen: 'REGLA_MOTOR', distancia_km: elegibilidad.distancia_km,
            categoria: elegibilidad.jurado?.categoria, asociacion: elegibilidad.jurado?.asociacion
        })),
        ...conflictos.map(c => ({ ...c, origen: 'CONFLICTO_INTERNO_PROPUESTA' }))
    ];
    const jurado = { id: juradoId, nombre_completo: elegibilidad.jurado?.nombre_completo || null };
    return { jurado, causasObligatorias, advertencias, rodeoEnriquecido };
}

// ─── Lógica compartida por ACEPTAR, SELECCIONAR y DESIGNAR JURADO ─────────
// (mismo endpoint/función para las tres — sección 13 de la mejora: "Designar
// jurado" y "Modificar" son el mismo mecanismo, solo cambia la etiqueta
// visual según si la fila ya tenía jurado o no).
// Reevalúa al candidato con datos EN VIVO (evaluarSeleccion) y detecta
// conflictos/uso con otras filas de la MISMA propuesta (incluye PENDIENTE,
// sección 7). Si hay advertencias y no vienen confirmadas, no guarda nada y
// responde 409 para que el frontend pida confirmación explícita — nunca se
// aplica una excepción en silencio. Si el jurado ya estaba SELECCIONADO en
// otra fila, al confirmar se lo "mueve": esa fila anterior se libera primero
// (ver resolverFilaALiberar) y solo entonces se escribe la fila nueva.
async function procesarSeleccion(req, res, juradoId, confirmarAdvertencias, motivoCatalogoId, motivoDetalle) {
    const { propuestaId, detalleId } = req.params;

    const { data: propuesta } = await supabase.from('propuestas_designacion').select('id, estado, configuracion_version_id').eq('id', propuestaId).single();
    if (!propuesta) return res.status(404).json({ error: 'Propuesta no encontrada' });
    if (propuesta.estado !== 'BORRADOR') return res.status(400).json({ error: 'Solo se puede modificar una propuesta en estado BORRADOR' });

    // Etapa 3, sección 25: una propuesta persistida SIEMPRE resuelve su
    // configuración con su PROPIA configuracion_version_id — nunca la activa
    // en este momento. NULL es un caso controlado y distinto de "no existe"
    // o "inválida" (CONFIGURACION_PROPUESTA_NO_RESUELTA), nunca se asume V1.
    if (!propuesta.configuracion_version_id) {
        return res.status(500).json({
            error: 'CONFIGURACION_PROPUESTA_NO_RESUELTA',
            detalle: 'Esta propuesta no tiene una configuración de designación asociada.'
        });
    }
    const cargaConfig = await cargarConfiguracionDesignacionPorId(propuesta.configuracion_version_id);
    if (cargaConfig.error) return responderConfiguracionNoResuelta(res, cargaConfig);
    const { configuracion } = cargaConfig;

    const { data: detalle } = await supabase.from('propuestas_designacion_detalle').select('*').eq('id', detalleId).eq('propuesta_id', propuestaId).single();
    if (!detalle) return res.status(404).json({ error: 'Detalle no encontrado' });
    if (detalle.estado_revision === 'NO_EVALUABLE') {
        return res.status(400).json({ error: 'Este rodeo no es evaluable — no se puede seleccionar un jurado' });
    }
    try {
        const asigsFila = await asignacionesDeFilas([detalleId]);
        if (asigsFila.length > 0) return responderFilaYaAplicada(res, asigsFila);
    } catch (err) {
        return res.status(500).json({ error: 'No se pudo verificar si la fila ya fue aplicada: ' + err.message });
    }

    let otrasFilasEnriquecidas = [];
    try {
        otrasFilasEnriquecidas = await cargarOtrasFilasEfectivas(propuestaId, detalleId);
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }

    const evaluacion = await evaluarSeleccion(detalle.rodeo_id, juradoId, otrasFilasEnriquecidas, configuracion);
    if (evaluacion.error) return res.status(400).json({ error: evaluacion.error });
    const { jurado, causasObligatorias, advertencias, rodeoEnriquecido } = evaluacion;

    // Corrección final de seguridad, sección 1: una causa obligatoria NUNCA
    // es confirmable — ninguna cantidad de confirmar_advertencias la pasa
    // por alto. Se corta ANTES del gate de advertencias, incondicionalmente.
    if (causasObligatorias.length > 0) {
        return res.status(409).json({
            bloqueadoPorRestriccionObligatoria: true,
            causas: causasObligatorias,
            jurado: { id: jurado.id, nombre: jurado.nombre_completo }
        });
    }

    if (advertencias.length > 0 && !confirmarAdvertencias) {
        return res.status(409).json({
            requiereConfirmacion: true,
            advertencias,
            jurado: { id: jurado.id, nombre: jurado.nombre_completo }
        });
    }

    // "Mover jurado" (secciones 8-10 de la mejora): si este jurado ya estaba
    // efectivamente SELECCIONADO (aceptado o modificado, no solo propuesto
    // por el motor) en otra fila de esta misma propuesta, se libera esa fila
    // PRIMERO y recién después se escribe la fila nueva — así, ante una falla
    // a mitad de camino, el peor caso es "nadie seleccionado" y nunca "el
    // mismo jurado seleccionado en dos rodeos a la vez" (sección 10). NUNCA
    // se toca jurado_id_propuesto de la fila anterior (sección 15 — registro
    // histórico de lo que el motor propuso, se conserva siempre).
    const filaALiberar = resolverFilaALiberar(otrasFilasEnriquecidas, juradoId);
    if (filaALiberar) {
        // La fila de origen tampoco puede tocarse si ya fue aplicada.
        try {
            const asigsOrigen = await asignacionesDeFilas([filaALiberar.detalle_id]);
            if (asigsOrigen.length > 0) {
                return res.status(409).json({
                    code: 'FILA_YA_APLICADA',
                    error: `${jurado.nombre_completo} ya está designado en otro rodeo de esta propuesta que fue aplicado a Rodeos; no se puede mover desde el borrador.`,
                    asignaciones: asigsOrigen.length
                });
            }
        } catch (err) {
            return res.status(500).json({ error: 'No se pudo verificar si la fila de origen ya fue aplicada: ' + err.message });
        }
        const { data: detalleAnterior, error: errDetalleAnterior } = await supabase
            .from('propuestas_designacion_detalle')
            .select('jurado_id_seleccionado, estado_revision, metricas_json')
            .eq('id', filaALiberar.detalle_id)
            .single();
        // P1 (2026-12-08): antes, un error aquí sobrescribía metricas_json de la
        // fila con {} (pérdida de evidencia). No se escribe sin haberla leído.
        if (errDetalleAnterior) { console.error('[propuesta] leer fila a liberar:', errDetalleAnterior.message); return res.status(500).json({ error: 'No se pudo leer la fila de origen de la propuesta. No se realizó ningún cambio; intente nuevamente.' }); }
        const metricasAnteriorLimpias = { ...(detalleAnterior?.metricas_json || {}) };
        delete metricasAnteriorLimpias.advertencias_aceptadas;
        delete metricasAnteriorLimpias.revision_administrativa; // ya no hay una aprobación vigente en esa fila

        const { error: errLiberar } = await supabase
            .from('propuestas_designacion_detalle')
            .update({
                jurado_id_seleccionado: null, estado_revision: filaALiberar.nuevo_estado,
                origen_seleccion: null, metricas_json: metricasAnteriorLimpias, updated_at: new Date().toISOString()
            })
            .eq('id', filaALiberar.detalle_id);
        if (errLiberar) return res.status(500).json({ error: 'No se pudo liberar la fila anterior del jurado: ' + errLiberar.message });

        await auditoria.registrar({
            tabla: 'propuestas_designacion_detalle',
            registro_id: filaALiberar.detalle_id,
            accion: 'editar',
            datos_anteriores: { jurado_id_seleccionado: detalleAnterior?.jurado_id_seleccionado, estado_revision: detalleAnterior?.estado_revision },
            datos_nuevos: { jurado_id_seleccionado: null, estado_revision: filaALiberar.nuevo_estado },
            actor_id: req.usuario.id,
            actor_tipo: 'administrador',
            descripcion: `${jurado.nombre_completo} fue retirado/movido por el Administrador — pasó a ${rodeoEnriquecido?.club || 'otro rodeo'} (${rodeoEnriquecido?.fecha || ''}) de esta misma propuesta. Estado resultante: ${filaALiberar.nuevo_estado}.`,
            ip_address: req.ip
        });
    }

    const { estado_revision, origen_seleccion } = decidirEstadoSeleccion(juradoId, detalle.jurado_id_propuesto, advertencias);

    const metricas_json = { ...(detalle.metricas_json || {}) };
    if (advertencias.length > 0) metricas_json.advertencias_aceptadas = advertencias;
    else delete metricas_json.advertencias_aceptadas;
    // Quién y cuándo aprobó/modificó (check verde persistente). La
    // evidencia oficial sigue siendo auditoria/bitácora más abajo.
    metricas_json.revision_administrativa = marcaRevisionAdministrativa(
        estado_revision === 'ACEPTADO' ? 'CONFIRMAR' : 'MODIFICAR', req.usuario.id,
        advertencias.length > 0 ? { advertencias_confirmadas: advertencias.map(a => a.tipo) } : {}
    );

    // Fase 2C, sección 3 — "Solicitar motivo obligatorio antes de aplicar el
    // cambio": la señal real de "esto es una modificación" es que el jurado
    // FINAL sea distinto al que el motor propuso (juradoId !== jurado_id_
    // propuesto) — nunca origen_seleccion por sí solo. decidirEstadoSeleccion
    // puede devolver MANUAL_CON_ADVERTENCIA incluso cuando el administrador
    // está aceptando LITERALMENTE al mismo jurado que el motor propuso (si
    // ese jurado tiene advertencias vigentes al revalidar) — ese caso NO es
    // un cambio de identidad que justificar, es solo una confirmación con
    // advertencias (flujo ya existente, sin motivo). Completar manualmente
    // una fila SIN_PROPUESTA (jurado_id_propuesto NULL) también cuenta como
    // modificación — cualquier jurado_id es "distinto" de NULL.
    const esModificacionManual = juradoId !== detalle.jurado_id_propuesto;
    if (esModificacionManual && !motivoCatalogoId) {
        return res.status(409).json({
            requiereMotivo: true,
            mensaje: 'Esta es una modificación manual del jurado propuesto por el motor — indique un motivo del catálogo antes de guardarla.'
        });
    }

    let actualizado;
    if (esModificacionManual) {
        // Fase 2C — única vía que conecta esta modificación manual con
        // bitacora_designaciones, de forma atómica (086) — nunca un UPDATE
        // directo para este caso.
        const { data: rpcData, error: errRpc } = await supabase.rpc('modificar_jurado_propuesta_borrador', {
            p_detalle_id: detalleId,
            p_jurado_id_nuevo: juradoId,
            p_estado_revision_nuevo: estado_revision,
            p_origen_seleccion_nuevo: origen_seleccion,
            p_motivo_catalogo_id: motivoCatalogoId,
            p_actor_id: req.usuario.id,
            p_motivo_detalle: motivoDetalle || null,
            p_metricas_json_nuevo: metricas_json
        });
        if (errRpc) {
            const msg = errRpc.message || '';
            if (msg.includes('MOTIVO_INVALIDO')) return res.status(400).json({ error: 'El motivo indicado no existe o está inactivo' });
            if (msg.includes('JURADO_NUEVO_INVALIDO')) return res.status(400).json({ error: 'El jurado nuevo no existe, está inactivo, o no es jurado' });
            if (msg.includes('PROPUESTA_NO_ES_BORRADOR')) return res.status(400).json({ error: 'Solo se puede modificar una propuesta en estado BORRADOR' });
            return res.status(500).json({ error: msg });
        }
        actualizado = rpcData.detalle;

        await auditoria.registrar({
            tabla: 'propuestas_designacion_detalle',
            registro_id: detalleId,
            accion: 'editar',
            datos_anteriores: { jurado_id_seleccionado: detalle.jurado_id_seleccionado, estado_revision: detalle.estado_revision },
            datos_nuevos: { jurado_id_seleccionado: juradoId, estado_revision, origen_seleccion },
            actor_id: req.usuario.id,
            actor_tipo: 'administrador',
            descripcion: `Modificación manual en propuesta: ${jurado.nombre_completo} → ${estado_revision} (bitácora ${rpcData.bitacora_id})${advertencias.length ? ', con advertencias confirmadas' : ''}`,
            ip_address: req.ip
        });
    } else {
        const { data: upd, error: errUpd } = await supabase
            .from('propuestas_designacion_detalle')
            .update({ jurado_id_seleccionado: juradoId, estado_revision, origen_seleccion, metricas_json, updated_at: new Date().toISOString() })
            .eq('id', detalleId)
            .select()
            .single();
        if (errUpd) return res.status(500).json({ error: errUpd.message });
        actualizado = upd;

        await auditoria.registrar({
            tabla: 'propuestas_designacion_detalle',
            registro_id: detalleId,
            accion: 'editar',
            datos_anteriores: { jurado_id_seleccionado: detalle.jurado_id_seleccionado, estado_revision: detalle.estado_revision },
            datos_nuevos: { jurado_id_seleccionado: juradoId, estado_revision, origen_seleccion, advertencias_confirmadas: advertencias.map(a => a.tipo) },
            actor_id: req.usuario.id,
            actor_tipo: 'administrador',
            descripcion: `Jurado propuesto confirmado por el administrador: ${jurado.nombre_completo}${advertencias.length ? ' (con advertencias confirmadas: ' + advertencias.map(a => a.tipo).join(', ') + ')' : ''}`,
            ip_address: req.ip
        });
    }

    res.json({ detalle: actualizado, advertencias, jurado_movido_desde: filaALiberar ? filaALiberar.detalle_id : null });
}

// ─── POST /preview/seleccionar — elegir/mover jurado ANTES de guardar ─────
// Stateless — mismo mecanismo que procesarSeleccion pero SIN persistir.
// Body: { rodeo_id, jurado_id, preview_token, estado_temporal, confirmar_advertencias }.
// Devuelve el CAMBIO AUTORIZADO por el backend (destino +, si corresponde,
// la fila de origen que debe liberarse) para que el frontend lo aplique tal
// cual a su array temporal — nunca decide el estado por su cuenta.
router.post('/preview/seleccionar', async (req, res) => {
    const { rodeo_id, jurado_id, preview_token, estado_temporal, confirmar_advertencias } = req.body;
    if (!rodeo_id) return res.status(400).json({ error: 'rodeo_id requerido' });

    const validacion = validarEstadoTemporal(preview_token, estado_temporal);
    if (validacion.error) return res.status(400).json({ error: validacion.error });
    const { snapshot, tokenPorRodeo } = validacion;
    if (!tokenPorRodeo.has(rodeo_id)) return res.status(400).json({ error: 'rodeo_id no pertenece a este preview' });
    const infoRodeoToken = tokenPorRodeo.get(rodeo_id);
    if (infoRodeoToken.estado === 'NO_EVALUABLE') {
        return res.status(400).json({ error: 'Este rodeo no es evaluable — no se puede seleccionar un jurado' });
    }

    // Etapa 3, sección 15: el preview es STATELESS pero sigue atado PARA
    // SIEMPRE a la configuración firmada en su propio token — nunca a la
    // activa en este momento, aunque otro administrador haya activado otra
    // versión mientras este preview seguía abierto en el navegador.
    const cargaConfig = await cargarConfiguracionDesignacionPorId(snapshot.configuracion_version_id);
    if (cargaConfig.error) return responderConfiguracionNoResuelta(res, cargaConfig);
    const { configuracion } = cargaConfig;

    let otrasFilasEnriquecidas = [];
    try {
        const otras = estado_temporal.filter(f => f.rodeo_id !== rodeo_id);
        const rodeosPorId = await cargarRodeosRealesPorId(otras.map(f => f.rodeo_id));
        const filasRaw = otras.map(f => ({
            detalle_id: f.rodeo_id, estado_revision: f.estado_revision, jurado_id_seleccionado: f.jurado_id_seleccionado,
            jurado_id_propuesto: tokenPorRodeo.get(f.rodeo_id)?.jurado_id_propuesto ?? null, rodeo_id: f.rodeo_id
        }));
        otrasFilasEnriquecidas = enriquecerFilasParaConflicto(filasRaw, rodeosPorId);
    } catch (err) {
        return res.status(500).json({ error: err.message });
    }

    const evaluacion = await evaluarSeleccion(rodeo_id, jurado_id, otrasFilasEnriquecidas, configuracion);
    if (evaluacion.error) return res.status(400).json({ error: evaluacion.error });
    const { jurado, causasObligatorias, advertencias } = evaluacion;

    // Corrección final de seguridad, sección 1: mismo control incondicional
    // que la ruta persistida — el preview stateless NUNCA debe poder
    // "autorizar" un destino con una causa obligatoria, confirmada o no.
    if (causasObligatorias.length > 0) {
        return res.status(409).json({
            bloqueadoPorRestriccionObligatoria: true,
            causas: causasObligatorias,
            jurado: { id: jurado.id, nombre: jurado.nombre_completo }
        });
    }

    if (advertencias.length > 0 && confirmar_advertencias !== true) {
        return res.status(409).json({
            requiereConfirmacion: true, advertencias, jurado: { id: jurado.id, nombre: jurado.nombre_completo }
        });
    }

    // "Mover" en memoria (secciones 8-10): si el jurado ya era efectivo en
    // otra fila del estado_temporal, el backend indica cómo debe quedar esa
    // fila de origen — el frontend la aplica tal cual, nunca la inventa.
    const filaALiberar = resolverFilaALiberar(otrasFilasEnriquecidas, jurado_id);
    const { estado_revision, origen_seleccion } = decidirEstadoSeleccion(jurado_id, infoRodeoToken.jurado_id_propuesto, advertencias);

    res.json({
        destino: {
            rodeo_id, jurado_id_seleccionado: jurado_id, estado_revision, origen_seleccion,
            advertencias_aceptadas: advertencias.length > 0 ? advertencias : null
        },
        origen_liberado: filaALiberar ? { rodeo_id: filaALiberar.detalle_id, estado_revision: filaALiberar.nuevo_estado } : null,
        advertencias
    });
});

// ─── POST /propuestas/:propuestaId/detalle/:detalleId/aceptar ─────────────
// "El Administrador está conforme con la sugerencia del motor." NO crea
// asignación — solo copia jurado_id_propuesto → jurado_id_seleccionado.
router.post('/propuestas/:propuestaId/detalle/:detalleId/aceptar', async (req, res) => {
    const { data: detalle } = await supabase
        .from('propuestas_designacion_detalle')
        .select('jurado_id_propuesto')
        .eq('id', req.params.detalleId)
        .eq('propuesta_id', req.params.propuestaId)
        .single();
    if (!detalle) return res.status(404).json({ error: 'Detalle no encontrado' });
    if (!detalle.jurado_id_propuesto) {
        return res.status(400).json({ error: 'Este rodeo no tiene un jurado propuesto por el motor para aceptar. Use "Modificar" para seleccionar uno manualmente.' });
    }
    // "Aceptar" siempre resulta en origen_seleccion:'MOTOR' (el jurado
    // coincide con jurado_id_propuesto) — nunca exige motivo, pero se
    // reenvían igual por si el cliente los manda sin necesidad (se ignoran).
    await procesarSeleccion(req, res, detalle.jurado_id_propuesto, req.body?.confirmar_advertencias === true, req.body?.motivo_catalogo_id || null, req.body?.motivo_detalle || null);
});

// ─── POST /propuestas/:propuestaId/detalle/:detalleId/seleccionar ─────────
// "Modificar": el administrador elige un candidato (válido o, con doble
// confirmación explícita, con advertencias). Body: { jurado_id,
// confirmar_advertencias, motivo_catalogo_id, motivo_detalle }.
// Fase 2C, sección 3 — motivo_catalogo_id es obligatorio en la práctica
// cuando el jurado elegido es distinto al propuesto por el motor (o
// completa una fila sin propuesta): si falta, procesarSeleccion responde
// 409 { requiereMotivo:true } sin guardar nada, igual patrón que el 409 de
// advertencias ya existente.
router.post('/propuestas/:propuestaId/detalle/:detalleId/seleccionar', async (req, res) => {
    const { jurado_id, confirmar_advertencias, motivo_catalogo_id, motivo_detalle } = req.body;
    await procesarSeleccion(req, res, jurado_id, confirmar_advertencias === true, motivo_catalogo_id || null, motivo_detalle || null);
});

// ─── POST /propuestas/:propuestaId/detalle/:detalleId/revertir ────────────
// Deshace una aceptación o modificación mientras la propuesta siga BORRADOR
// — vuelve a PENDIENTE (si el motor había propuesto a alguien) o a
// SIN_PROPUESTA (si la fila nunca tuvo propuesta del motor).
router.post('/propuestas/:propuestaId/detalle/:detalleId/revertir', async (req, res) => {
    const { data: propuesta } = await supabase.from('propuestas_designacion').select('estado').eq('id', req.params.propuestaId).single();
    if (!propuesta) return res.status(404).json({ error: 'Propuesta no encontrada' });
    if (propuesta.estado !== 'BORRADOR') return res.status(400).json({ error: 'Solo se puede modificar una propuesta en estado BORRADOR' });

    const { data: detalle } = await supabase
        .from('propuestas_designacion_detalle')
        .select('*')
        .eq('id', req.params.detalleId)
        .eq('propuesta_id', req.params.propuestaId)
        .single();
    if (!detalle) return res.status(404).json({ error: 'Detalle no encontrado' });
    if (!['ACEPTADO', 'MODIFICADO'].includes(detalle.estado_revision)) {
        return res.status(400).json({ error: 'Solo se puede revertir una fila ACEPTADA o MODIFICADA' });
    }
    try {
        const asigsFila = await asignacionesDeFilas([detalle.id]);
        if (asigsFila.length > 0) return responderFilaYaAplicada(res, asigsFila);
    } catch (err) {
        return res.status(500).json({ error: 'No se pudo verificar si la fila ya fue aplicada: ' + err.message });
    }

    const nuevoEstado = detalle.jurado_id_propuesto ? 'PENDIENTE' : 'SIN_PROPUESTA';
    const metricas_json = { ...(detalle.metricas_json || {}) };
    delete metricas_json.advertencias_aceptadas;
    // La aprobación deja de estar vigente; su registro histórico permanece
    // intacto en auditoria/bitácora (revertir nunca borra historial).
    delete metricas_json.revision_administrativa;

    const { data: actualizado, error } = await supabase
        .from('propuestas_designacion_detalle')
        .update({ jurado_id_seleccionado: null, estado_revision: nuevoEstado, origen_seleccion: null, metricas_json, updated_at: new Date().toISOString() })
        .eq('id', req.params.detalleId)
        .select()
        .single();
    if (error) return res.status(500).json({ error: error.message });

    await auditoria.registrar({
        tabla: 'propuestas_designacion_detalle',
        registro_id: req.params.detalleId,
        accion: 'editar',
        datos_anteriores: { jurado_id_seleccionado: detalle.jurado_id_seleccionado, estado_revision: detalle.estado_revision },
        datos_nuevos: { jurado_id_seleccionado: null, estado_revision: nuevoEstado },
        actor_id: req.usuario.id,
        actor_tipo: 'administrador',
        descripcion: `Selección revertida en propuesta (vuelve a ${nuevoEstado})`,
        ip_address: req.ip
    });

    res.json({ detalle: actualizado });
});

module.exports = router;

const express   = require('express');
const router    = express.Router();
const supabase  = require('../../config/supabase');
const auditoria = require('../../services/auditoria');
const { exportarHistorialHojaVida } = require('../../services/exportacion');
const { soloRolEvaluacion } = require('../../middleware/auth');
const { calcularSituacionesPorRodeo, acumularResumenSituaciones } = require('../../services/situacionesEvaluacion');
const { seleccionarPorLotes, seleccionarPaginado } = require('../../services/consultaPorLotes');

// Fase 2 — Observaciones Administrativas: solo administrador pleno
// (rol_evaluacion null) y Jefe Área Deportiva (rol_evaluacion='jefe_area',
// el "Jefe Deportivo" del requerimiento) pueden agregarlas — mismo
// criterio que usuarios.js para estado/categoría/condiciones bloqueantes.
// Los jurados nunca llegan a este router: está montado bajo soloAdmin
// (admin/index.js) y un token de usuario_pagado no lo supera.
const soloAdminOJefeDeportivo = soloRolEvaluacion('jefe_area');

const PAGINA_HV = 900; // paginación defensiva para no depender del tope implícito de Supabase/PostgREST

// calcularSituacionesPorRodeo / acumularResumenSituaciones viven ahora en
// services/situacionesEvaluacion.js (misma lógica exacta, sin cambios) para
// que el Portal del Jurado reutilice el mismo cálculo — ver esa fuente para
// el detalle de criterio (1 caso = 1 situación, anulado=false, etc.).

// ─── Integridad de información (Release 2, 2026-12-02) ─────────────────────
// Antes, la "Comparación vs pares" consultaba las notas de TODAS las
// asignaciones de los pares en un solo `.in()` (~420 IDs → cabeceras > 16 KB
// en Node → error ignorado): la sección salía vacía para todos los jurados.
// Además, notas, evaluaciones, frecuencia comparada, historial y
// observaciones ignoraban su `error` y se mostraban vacías como si no
// existieran datos. Ahora todas las consultas van por lotes/paginadas y
// cualquier error se informa (HTTP 500 con el motivo): la pantalla nunca
// muestra una sección incompleta como si estuviera completa.
async function conPrefijo(prefijo, promesa) {
    try { return await promesa; } catch (e) { throw new Error(prefijo + ': ' + e.message); }
}
function verificar(prefijo, { data, error }) {
    if (error) throw new Error(prefijo + ': ' + (error.message || String(error)));
    return data;
}
// Mismo redondeo (Math.round) y decimales que antes, sin el ruido de punto
// flotante que hacía depender el resultado del orden de suma (ver incidente
// 2026-12-02, round1/round2 de Evaluación de Desempeño y Matriz).
function redondear(n, decimales) {
    const f = 10 ** decimales;
    return Math.round(Number((n * f).toPrecision(12))) / f;
}

// ─── GET /api/admin/hojavida/:id ────────────────────────────────────────────
router.get('/:id', async (req, res) => {
    try {
        await construirHojaVida(req, res);
    } catch (e) {
        console.error('[hojavida]', e.message);
        if (!res.headersSent) {
            res.status(500).json({ error: `No se pudo cargar la Hoja de Vida: ${e.message}. No se muestran datos incompletos; intente nuevamente.` });
        }
    }
});

async function construirHojaVida(req, res) {
    const uid = req.params.id;

    // 1. Perfil
    const { data: perfil, error: errPerfil } = await supabase
        .from('usuarios_pagados')
        .select('id, codigo_interno, nombre_completo, rut, tipo_persona, categoria, email, telefono, ciudad, comuna, asociacion, activo, estado_usuario, suspension_desde, suspension_hasta, suspension_motivo, no_certificado, no_certificado_motivo, no_certificado_desde, en_retiro, en_retiro_motivo, en_retiro_desde, created_at')
        .eq('id', uid)
        .single();

    if (errPerfil || !perfil) return res.status(404).json({ error: 'Usuario no encontrado' });

    // 2. Asignaciones — sin inline join a notas_rodeo para evitar fallo por cache de schema.
    // Paginada con .range() para no depender del tope implícito de filas de Supabase/PostgREST.
    let todasAsigs = [];
    {
        let offset = 0;
        while (true) {
            const { data: pagina, error: errAsigs } = await supabase
                .from('asignaciones')
                .select(`
                    id, estado, estado_designacion, categoria_aplicada,
                    valor_diario_aplicado, duracion_dias_aplicada, pago_base_calculado,
                    comentario_admin,
                    rodeos(id, club, asociacion, fecha, tipo_rodeo_nombre, duracion_dias)
                `)
                .eq('usuario_pagado_id', uid)
                .order('created_at', { ascending: false })
                .range(offset, offset + PAGINA_HV - 1);

            if (errAsigs) {
                console.error('[hojavida] error asignaciones:', errAsigs.message);
                return res.status(500).json({ error: 'Error al obtener historial: ' + errAsigs.message });
            }
            const filas = pagina || [];
            todasAsigs = todasAsigs.concat(filas);
            if (filas.length < PAGINA_HV) break;
            offset += PAGINA_HV;
        }
    }

    // 3. Notas — consulta separada (por lotes; notas_rodeo.asignacion_id es UNIQUE).
    let notasMap = {};
    if (todasAsigs.length > 0) {
        const ids = todasAsigs.map(a => a.id);
        const notas = await conPrefijo('notas_rodeo', seleccionarPorLotes({
            construirConsulta: (opc) => supabase.from('notas_rodeo')
                .select('asignacion_id, nota, comentario, evaluado_en, updated_by', opc),
            columna: 'asignacion_id', ids, ordenarPor: 'id'
        }));
        notas.forEach(n => { notasMap[n.asignacion_id] = n; });
    }

    // 3.5 Evaluaciones — link por rodeo_id para botón "Ver evaluación" en hoja de vida.
    // resultados_alterados se reutiliza aquí mismo (misma fila, sin query nueva) como
    // fuente de verdad de "Altera resultado": mismo dato/tabla que usa Análisis de Caso
    // (evaluaciones.resultados_alterados, boolean NOT NULL DEFAULT false — ver
    // database/migrations/024_reporte_deportivo.sql). evaluaciones.rodeo_id es UNIQUE
    // (migración 019), por lo que existe a lo más un análisis por rodeo: no hay
    // múltiples registros que consolidar. Si el rodeo no tiene evaluación (o su única
    // evaluación está anulada), evalMap no tendrá entrada para ese rodeo_id — eso se
    // traduce más abajo en null ("—"), nunca en "No" por defecto.
    let evalMap = {};
    if (todasAsigs.length > 0) {
        const rodeoIds = [...new Set(todasAsigs.map(a => a.rodeos?.id).filter(Boolean))];
        if (rodeoIds.length > 0) {
            const evals = await conPrefijo('evaluaciones', seleccionarPorLotes({
                construirConsulta: (opc) => supabase.from('evaluaciones')
                    .select('id, rodeo_id, estado, resultados_alterados', opc)
                    .eq('anulada', false)
                    .eq('es_historica_importacion', false),      // un registro histórico no es una evaluación: no habilita "Ver evaluación" ni "Altera resultado"
                columna: 'rodeo_id', ids: rodeoIds, ordenarPor: 'id'
            }));
            evals.forEach(e => { evalMap[e.rodeo_id] = e; });
        }
    }

    // 3.6 Cantidad de situaciones: casos reales (evaluacion_casos) de la evaluación
    // técnica de cada rodeo del historial de este jurado (un error se informa,
    // nunca se muestra 0).
    let situaciones = { porRodeo: {}, porTipoPorRodeo: {} };
    if (todasAsigs.length > 0) {
        const rodeoIds = [...new Set(todasAsigs.map(a => a.rodeos?.id).filter(Boolean))];
        situaciones = await calcularSituacionesPorRodeo(rodeoIds);
    }

    // Merge notas, evaluaciones y situaciones en historial
    const historial = todasAsigs
        .filter(a => a.estado === 'activo')
        .map(a => ({
            ...a,
            notas_rodeo: notasMap[a.id] || null,
            eval_id:     evalMap[a.rodeos?.id]?.id     || null,
            eval_estado: evalMap[a.rodeos?.id]?.estado || null,
            // true/false = valor real guardado en Análisis de Caso; null = no existe
            // evaluación (o su única evaluación fue anulada) — nunca se infiere "No".
            altera_resultado: evalMap[a.rodeos?.id] ? !!evalMap[a.rodeos.id].resultados_alterados : null,
            situaciones: situaciones.porRodeo[a.rodeos?.id] || 0,
            situaciones_por_tipo: situaciones.porTipoPorRodeo[a.rodeos?.id] || {}
        }));

    // Resumen acumulado de situaciones por tipo, sobre las mismas filas del historial
    // (para que "Total" coincida exactamente con la suma de la columna visible).
    const resumen_situaciones = acumularResumenSituaciones(
        historial, situaciones.porTipoPorRodeo, a => a.rodeos?.id
    );

    // 4. Ficha interna
    // Ficha interna: ausencia REAL (sin fila) → null, como antes; un error
    // técnico ya no se confunde con "sin ficha" (.single() sin fila
    // respondía HTTP 406 y se ignoraba junto con cualquier otro error).
    const ficha = verificar('fichas_internas', await supabase
        .from('fichas_internas')
        .select('*')
        .eq('usuario_pagado_id', uid)
        .maybeSingle());

    // ── Indicadores ──────────────────────────────────────────────────────────
    const noEjecutadas = historial.filter(a => a.estado_designacion !== 'rechazado');
    const conNota      = noEjecutadas.filter(a => a.notas_rodeo?.nota != null);
    const notas        = conNota.map(a => parseFloat(a.notas_rodeo.nota));

    const promedioNota  = notas.length ? redondear(notas.reduce((s, n) => s + n, 0) / notas.length, 2) : null;
    const mejorNota     = notas.length ? Math.max(...notas) : null;
    const peorNota      = notas.length ? Math.min(...notas) : null;

    // Última nota = la del rodeo más reciente con nota registrada
    const ultimaNota = conNota
        .filter(a => a.rodeos?.fecha)
        .sort((a, b) => b.rodeos.fecha.localeCompare(a.rodeos.fecha))[0]?.notas_rodeo?.nota ?? null;

    const fechas = noEjecutadas
        .map(a => a.rodeos?.fecha)
        .filter(Boolean)
        .sort();

    const totalPagos = noEjecutadas.reduce((s, a) => s + (a.pago_base_calculado || 0), 0);

    const indicadores = {
        total_rodeos:      noEjecutadas.length,
        con_nota:          conNota.length,
        promedio_nota:     promedioNota,
        ultima_nota:       ultimaNota !== null ? parseFloat(ultimaNota) : null,
        mejor_nota:        mejorNota,
        peor_nota:         peorNota,
        ultima_asistencia: fechas.length ? fechas[fechas.length - 1] : null,
        total_pagos:       totalPagos
    };

    // ── Evolución de notas (orden cronológico) ────────────────────────────────
    const evolucion_notas = conNota
        .filter(a => a.rodeos?.fecha)
        .map(a => ({
            fecha: a.rodeos.fecha,
            club:  a.rodeos.club || '—',
            nota:  parseFloat(a.notas_rodeo.nota)
        }))
        .sort((a, b) => a.fecha.localeCompare(b.fecha));

    // ── Frecuencia mensual ────────────────────────────────────────────────────
    const frecMap = {};
    noEjecutadas.forEach(a => {
        const f = a.rodeos?.fecha;
        if (!f) return;
        const mes = f.slice(0, 7);
        frecMap[mes] = (frecMap[mes] || 0) + 1;
    });
    const frecuencia_propia = Object.entries(frecMap)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([mes, cantidad]) => ({ mes, cantidad }));

    // ── Distribución / frecuencia comparada ──────────────────────────────────
    // Cuántos rodeos ha hecho este jurado vs pares de su categoría y en general
    let pares_categoria    = [];
    let comparacion_frecuencia = null;
    {
        const todosDelTipo = await conPrefijo('usuarios_pagados (frecuencia comparada)', seleccionarPaginado({
            construirConsulta: (opc) => supabase.from('usuarios_pagados')
                .select('id, nombre_completo, categoria', opc)
                .eq('tipo_persona', perfil.tipo_persona)
                .eq('activo', true),
            ordenarPor: 'id'
        }));

        if (todosDelTipo && todosDelTipo.length > 0) {
            const todosIds = todosDelTipo.map(u => u.id);

            // Todas las asignaciones históricas de esos usuarios: crece con
            // cada temporada (paginada por lote, sin corte en 1000 filas).
            const asigsTodos = await conPrefijo('asignaciones (frecuencia comparada)', seleccionarPorLotes({
                construirConsulta: (opc) => supabase.from('asignaciones')
                    .select('id, usuario_pagado_id, estado_designacion', opc)
                    .eq('estado', 'activo'),
                columna: 'usuario_pagado_id', ids: todosIds, ordenarPor: 'id'
            }));

            const countPorUsuario = {};
            todosIds.forEach(id => { countPorUsuario[id] = 0; });
            (asigsTodos || []).forEach(a => {
                if (a.estado_designacion !== 'rechazado') countPorUsuario[a.usuario_pagado_id]++;
            });

            const todosConCount = todosDelTipo.map(u => ({
                id:           u.id,
                nombre:       u.nombre_completo,
                categoria:    u.categoria,
                total_rodeos: countPorUsuario[u.id] || 0,
                es_actual:    u.id === uid
            }));

            // Promedio general (mismo tipo, todas las categorías)
            const promGeneral = redondear(
                todosConCount.reduce((s, u) => s + u.total_rodeos, 0) / todosConCount.length, 1
            );

            // Categoría específica
            const deLaCategoria = perfil.categoria
                ? todosConCount.filter(u => u.categoria === perfil.categoria)
                : todosConCount;

            const promCat = deLaCategoria.length
                ? redondear(deLaCategoria.reduce((s, u) => s + u.total_rodeos, 0) / deLaCategoria.length, 1)
                : null;

            // Ranking 1 = más rodeos en la categoría
            const ordenados = [...deLaCategoria].sort((a, b) => b.total_rodeos - a.total_rodeos);
            const posicion   = ordenados.findIndex(u => u.es_actual) + 1;

            pares_categoria = ordenados;   // ya ordenado desc

            const propioRodeos = noEjecutadas.length;
            comparacion_frecuencia = {
                rodeos_propios:           propioRodeos,
                promedio_categoria:       promCat,
                promedio_general:         promGeneral,
                total_usuarios_categoria: deLaCategoria.length,
                total_usuarios_general:   todosConCount.length,
                diferencia_vs_categoria:  promCat !== null ? redondear(propioRodeos - promCat, 1) : null,
                diferencia_vs_general:    redondear(propioRodeos - promGeneral, 1),
                ranking_categoria:        posicion > 0 ? posicion : null
            };
        }
    }

    // ── Comparación vs pares (notas) ─────────────────────────────────────────
    let comparacion = null;
    {
        // a) IDs de usuarios del mismo tipo (excluyendo al actual)
        const paresUsuarios = await conPrefijo('usuarios_pagados (pares)', seleccionarPaginado({
            construirConsulta: (opc) => supabase.from('usuarios_pagados')
                .select('id', opc)
                .eq('tipo_persona', perfil.tipo_persona)
                .neq('id', uid),
            ordenarPor: 'id'
        }));

        const pareIds = (paresUsuarios || []).map(u => u.id);

        if (pareIds.length > 0) {
            // b) Asignaciones activas y no rechazadas de esos pares
            const asigsPares = await conPrefijo('asignaciones (pares)', seleccionarPorLotes({
                construirConsulta: (opc) => supabase.from('asignaciones')
                    .select('id, usuario_pagado_id, estado_designacion', opc)
                    .eq('estado', 'activo'),
                columna: 'usuario_pagado_id', ids: pareIds, ordenarPor: 'id'
            }));

            const asigsParesFiltradas = (asigsPares || []).filter(a => a.estado_designacion !== 'rechazado');
            const asigIdsPares = asigsParesFiltradas.map(a => a.id);
            // Mapa asignacion_id → usuario_pagado_id para agrupar
            const asigUserMap = {};
            asigsParesFiltradas.forEach(a => { asigUserMap[a.id] = a.usuario_pagado_id; });

            // c) Notas de esas asignaciones — antes un solo `.in()` de ~420
            // IDs (UND_ERR_HEADERS_OVERFLOW): la sección quedaba vacía.
            const notasPares = await conPrefijo('notas_rodeo (pares)', seleccionarPorLotes({
                construirConsulta: (opc) => supabase.from('notas_rodeo').select('asignacion_id, nota', opc),
                columna: 'asignacion_id', ids: asigIdsPares, ordenarPor: 'id'
            }));

            // Agrupar notas por usuario
            const notasPorUsuario = {};
            notasPares.forEach(n => {
                const userId = asigUserMap[n.asignacion_id];
                if (!userId) return;
                if (!notasPorUsuario[userId]) notasPorUsuario[userId] = [];
                notasPorUsuario[userId].push(parseFloat(n.nota));
            });

            const promediosPares = Object.values(notasPorUsuario)
                .map(ns => ns.reduce((s, n) => s + n, 0) / ns.length);

            const promGeneral = promediosPares.length
                ? redondear(promediosPares.reduce((s, p) => s + p, 0) / promediosPares.length, 2)
                : null;

            // Misma comparación que antes (promedio del par sin redondear vs
            // promedio propio redondeado), sin el ruido de punto flotante que
            // podía excluir a un par con promedio exactamente igual.
            const pctRank = promediosPares.length && promedioNota !== null
                ? redondear((promediosPares.filter(p => Number(p.toPrecision(12)) <= promedioNota).length / promediosPares.length) * 100, 0)
                : null;

            // Promedio general (todas las categorías, mismo tipo)
            comparacion = {
                promedio_general_tipo: promGeneral,
                total_pares:           pareIds.length,
                pares_con_nota:        promediosPares.length,
                percentil:             pctRank
            };
        }
    }

    // Más reciente primero (mismo orden que antes; a igual fecha, por id).
    const masRecientePrimero = (campo) => (a, b) =>
        String(b[campo] || '').localeCompare(String(a[campo] || '')) || String(b.id).localeCompare(String(a.id));
    const historial_cambios = (await conPrefijo('usuario_historial_cambios', seleccionarPaginado({
        construirConsulta: (opc) => supabase.from('usuario_historial_cambios')
            .select('id, tipo_cambio, valor_anterior, valor_nuevo, cambiado_por, cambiado_por_nombre, cambiado_en, observacion, fecha_desde, fecha_hasta, fecha_efectiva', opc)
            .eq('usuario_pagado_id', uid),
        ordenarPor: 'id'
    }))).sort(masRecientePrimero('cambiado_en'));

    const hadm = (historial_cambios || []).map(c => ({
        id:                 c.id,
        fecha:              c.cambiado_en,
        tipo_cambio:        c.tipo_cambio,
        valor_anterior:     c.valor_anterior,
        valor_nuevo:        c.valor_nuevo,
        observacion:        c.observacion,
        fecha_desde:        c.fecha_desde,
        fecha_hasta:        c.fecha_hasta,
        fecha_efectiva:     c.fecha_efectiva,
        cambiado_por:       c.cambiado_por,
        cambiado_por_nombre: c.cambiado_por_nombre
    }));

    // Fase 4 — Historial de Cambios de Categoría: misma fuente (usuario_
    // historial_cambios), filtrada a tipo_cambio='categoria' — nunca una
    // consulta ni una tabla paralela.
    const historial_categoria = hadm.filter(c => c.tipo_cambio === 'categoria');

    // Fase 2 — Observaciones Administrativas: más reciente primero,
    // conservando TODAS (nunca se sobrescriben ni se eliminan).
    const observaciones_administrativas = (await conPrefijo('usuario_observaciones_administrativas', seleccionarPaginado({
        construirConsulta: (opc) => supabase.from('usuario_observaciones_administrativas')
            .select('id, contenido, creado_por, creado_por_nombre, creado_en', opc)
            .eq('usuario_pagado_id', uid),
        ordenarPor: 'id'
    }))).sort(masRecientePrimero('creado_en'));

    res.json({
        perfil,
        historial,
        historial_cambios:        historial_cambios || [],
        historial_administrativo: hadm,
        historial_categoria,
        observaciones_administrativas: observaciones_administrativas || [],
        ficha:               ficha || null,
        indicadores,
        evolucion_notas,
        frecuencia_propia,
        comparacion,
        pares_categoria,
        comparacion_frecuencia,
        resumen_situaciones
    });
}

// ─── POST /api/admin/hojavida/:id/observacion ───────────────────────────────
// Fase 2 — registra una Observación Administrativa. Append-only: no existe
// PATCH/DELETE para esta tabla en ningún router — "evitar eliminaciones o
// modificaciones silenciosas" se cumple por ausencia total de esa vía, no
// por una validación. Fecha/hora/responsable se completan SIEMPRE desde el
// servidor (now(), req.usuario.id/nombre) — nunca desde el body.
router.post('/:id/observacion', soloAdminOJefeDeportivo, async (req, res) => {
    const uid = req.params.id;
    const contenido = (req.body?.contenido || '').trim();
    if (!contenido) return res.status(400).json({ error: 'El contenido de la observación es obligatorio' });

    const { data: u } = await supabase.from('usuarios_pagados').select('id, nombre_completo').eq('id', uid).single();
    if (!u) return res.status(404).json({ error: 'Usuario no encontrado' });

    const { data: creada, error } = await supabase
        .from('usuario_observaciones_administrativas')
        .insert({
            usuario_pagado_id: uid,
            contenido,
            creado_por: req.usuario.id,
            creado_por_nombre: req.usuario.nombre
        })
        .select('id, contenido, creado_por, creado_por_nombre, creado_en')
        .single();

    if (error) return res.status(500).json({ error: error.message });

    await auditoria.registrar({
        tabla: 'usuario_observaciones_administrativas',
        registro_id: creada.id,
        accion: 'crear',
        datos_nuevos: { usuario_pagado_id: uid, contenido },
        actor_id: req.usuario.id,
        actor_tipo: 'administrador',
        descripcion: `Observación administrativa agregada a ${u.nombre_completo}`,
        ip_address: req.ip
    });

    res.json(creada);
});

// ─── PATCH /api/admin/hojavida/:id/ficha ────────────────────────────────────
router.patch('/:id/ficha', async (req, res) => {
    const uid = req.params.id;

    const camposPermitidos = [
        'caracter', 'liderazgo', 'habilidades_blandas', 'puntualidad',
        'responsabilidad_admin', 'trabajo_equipo', 'comunicacion', 'manejo_presion',
        'disponibilidad_viajes', 'disponibilidad_reemplazos',
        'zona_preferente', 'restricciones_geograficas',
        'observaciones_tecnicas', 'observaciones_conductuales',
        'recomendacion', 'comentarios_admin'
    ];

    const payload = {
        usuario_pagado_id: uid,
        updated_at: new Date().toISOString(),
        updated_by: req.usuario.id
    };
    camposPermitidos.forEach(c => { if (req.body[c] !== undefined) payload[c] = req.body[c]; });

    const camposEval = ['caracter','liderazgo','habilidades_blandas','puntualidad',
        'responsabilidad_admin','trabajo_equipo','comunicacion','manejo_presion','recomendacion'];
    if (camposEval.some(c => payload[c] != null && payload[c] !== '')) {
        payload.evaluado_en = new Date().toISOString();
    }

    const { data: existing } = await supabase
        .from('fichas_internas')
        .select('id')
        .eq('usuario_pagado_id', uid)
        .single();

    let result;
    if (existing) {
        result = await supabase
            .from('fichas_internas')
            .update(payload)
            .eq('usuario_pagado_id', uid)
            .select().single();
    } else {
        result = await supabase
            .from('fichas_internas')
            .insert(payload)
            .select().single();
    }

    if (result.error) return res.status(500).json({ error: result.error.message });

    await auditoria.registrar({
        tabla: 'fichas_internas',
        registro_id: result.data.id,
        accion: existing ? 'actualizar' : 'crear',
        datos_nuevos: payload,
        actor_id: req.usuario.id,
        actor_tipo: 'admin',
        descripcion: `Ficha interna ${existing ? 'actualizada' : 'creada'} para usuario ${uid}`,
        ip_address: req.ip
    });

    res.json({ mensaje: 'Ficha guardada', ficha: result.data });
});

// ─── POST /api/admin/hojavida/nota/:asignacion_id ────────────────────────────
router.post('/nota/:asignacion_id', async (req, res) => {
    const asig_id = req.params.asignacion_id;
    const { nota, comentario } = req.body;

    if (nota === undefined || nota === null || nota === '') {
        return res.status(400).json({ error: 'nota requerida' });
    }
    const n = parseFloat(nota);
    if (isNaN(n) || n < 1.0 || n > 7.0) {
        return res.status(400).json({ error: 'La nota debe estar entre 1.0 y 7.0' });
    }

    const { data: asig } = await supabase
        .from('asignaciones')
        .select('id, usuario_pagado_id')
        .eq('id', asig_id)
        .single();

    if (!asig) return res.status(404).json({ error: 'Asignación no encontrada' });

    const { data: existing } = await supabase
        .from('notas_rodeo')
        .select('id')
        .eq('asignacion_id', asig_id)
        .single();

    const payload = {
        asignacion_id: asig_id,
        nota:          n,
        comentario:    comentario?.trim() || null,
        evaluado_en:   new Date().toISOString(),
        updated_at:    new Date().toISOString(),
        updated_by:    req.usuario.id
    };

    let result;
    if (existing) {
        result = await supabase
            .from('notas_rodeo')
            .update(payload)
            .eq('asignacion_id', asig_id)
            .select().single();
    } else {
        result = await supabase
            .from('notas_rodeo')
            .insert(payload)
            .select().single();
    }

    if (result.error) return res.status(500).json({ error: result.error.message });

    await auditoria.registrar({
        tabla: 'notas_rodeo',
        registro_id: result.data.id,
        accion: existing ? 'actualizar' : 'crear',
        datos_nuevos: payload,
        actor_id: req.usuario.id,
        actor_tipo: 'admin',
        descripcion: `Nota ${existing ? 'actualizada' : 'registrada'}: ${n} para asignación ${asig_id}`,
        ip_address: req.ip
    });

    res.json({ mensaje: 'Nota guardada', nota: result.data });
});

// ─── GET /api/admin/hojavida/:id/exportar ───────────────────────────────────
// Exporta a Excel el historial COMPLETO de rodeos del jurado (independiente de
// lo que esté visible en pantalla). Handler autocontenido: re-consulta los
// mismos datos que GET /:id para no modificar ese endpoint ya en uso.
// Integridad (Release 2): calcularSituacionesPorRodeo ahora propaga sus
// errores — sin este envoltorio, una excepción dejaría la descarga colgada
// (Express 4). Nunca se genera un Excel con situaciones en 0 por un error.
router.get('/:id/exportar', async (req, res) => {
    try {
        await exportarHojaVida(req, res);
    } catch (e) {
        console.error('[hojavida/exportar]', e.message);
        if (!res.headersSent) res.status(500).json({ error: `No se pudo generar la exportación de la Hoja de Vida: ${e.message}. No se generó ningún archivo.` });
    }
});

async function exportarHojaVida(req, res) {
    const uid = req.params.id;

    const { data: perfil, error: errPerfil } = await supabase
        .from('usuarios_pagados')
        .select('id, nombre_completo, categoria, asociacion, comuna')
        .eq('id', uid)
        .maybeSingle();

    if (errPerfil) throw new Error('usuarios_pagados: ' + errPerfil.message);
    if (!perfil) return res.status(404).json({ error: 'Usuario no encontrado' });

    let todasAsigs = [];
    {
        let offset = 0;
        while (true) {
            const { data: pagina, error: errAsigs } = await supabase
                .from('asignaciones')
                .select(`
                    id, estado, estado_designacion, rodeo_id,
                    rodeos(club, asociacion, fecha, tipo_rodeo_nombre)
                `)
                .eq('usuario_pagado_id', uid)
                .order('created_at', { ascending: false })
                .range(offset, offset + PAGINA_HV - 1);

            if (errAsigs) throw new Error('asignaciones: ' + errAsigs.message);
            const filas = pagina || [];
            todasAsigs = todasAsigs.concat(filas);
            if (filas.length < PAGINA_HV) break;
            offset += PAGINA_HV;
        }
    }

    const historial = todasAsigs.filter(a => a.estado === 'activo');

    let notasMap = {};
    if (historial.length > 0) {
        const ids = historial.map(a => a.id);
        const notas = await conPrefijo('notas_rodeo', seleccionarPorLotes({
            construirConsulta: (opc) => supabase.from('notas_rodeo').select('id, asignacion_id, nota', opc),
            columna: 'asignacion_id', ids, ordenarPor: 'id'
        }));
        notas.forEach(n => { notasMap[n.asignacion_id] = n.nota; });
    }

    const rodeoIds = [...new Set(historial.map(a => a.rodeo_id).filter(Boolean))];
    const situaciones = await calcularSituacionesPorRodeo(rodeoIds);
    const resumen_situaciones = acumularResumenSituaciones(
        historial, situaciones.porTipoPorRodeo, a => a.rodeo_id
    );

    // "Altera resultado" — misma fuente y mismo criterio que GET /:id (arriba):
    // evaluaciones.resultados_alterados, filtrado por anulada=false. rodeo_id es
    // UNIQUE en evaluaciones, por lo que a lo más hay un análisis por rodeo. Sin
    // entrada en evalMap = sin evaluación (o anulada) = null, nunca "No" por defecto.
    let evalMap = {};
    if (rodeoIds.length > 0) {
        const evals = await conPrefijo('evaluaciones', seleccionarPorLotes({
            construirConsulta: (opc) => supabase.from('evaluaciones')
                .select('id, rodeo_id, resultados_alterados', opc)
                .eq('anulada', false)
                .eq('es_historica_importacion', false),
            columna: 'rodeo_id', ids: rodeoIds, ordenarPor: 'id'
        }));
        evals.forEach(e => { evalMap[e.rodeo_id] = e; });
    }

    // Promedio de nota: MISMA definición que el indicador "Promedio" de Hoja de Vida
    // (GET /:id) — excluye asignaciones rechazadas, promedia solo las que tienen nota.
    const noEjecutadas = historial.filter(a => a.estado_designacion !== 'rechazado');
    const notasValidas = noEjecutadas
        .map(a => notasMap[a.id])
        .filter(n => n != null)
        .map(n => parseFloat(n));
    const promedioNota = notasValidas.length
        ? redondear(notasValidas.reduce((s, n) => s + n, 0) / notasValidas.length, 2)
        : null;

    const filas = historial
        .map(a => ({
            fecha:       a.rodeos?.fecha || null,
            asociacion:  a.rodeos?.asociacion || null,
            club:        a.rodeos?.club || null,
            tipo_rodeo:  a.rodeos?.tipo_rodeo_nombre || null,
            altera_resultado: evalMap[a.rodeo_id] ? !!evalMap[a.rodeo_id].resultados_alterados : null,
            situaciones: situaciones.porRodeo[a.rodeo_id] || 0,
            nota:        notasMap[a.id] ?? null
        }))
        .sort((x, y) => (y.fecha || '').localeCompare(x.fecha || ''));

    const resumen = {
        totalSituaciones: resumen_situaciones.total,
        porTipo:          resumen_situaciones.porTipo,
        promedioNota
    };

    await exportarHistorialHojaVida(perfil, filas, resumen, res);
}

module.exports = router;

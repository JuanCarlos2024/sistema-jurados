const express = require('express');
const router = express.Router();
const supabase = require('../../config/supabase');
const ExcelJS = require('exceljs');
const { soloNoAnalista, soloNoComisionTecnica } = require('../../middleware/auth');
const { obtenerMatrizParticipacion } = require('../../services/matrizParticipacion');
const { seleccionarPaginado, seleccionarPorLotes } = require('../../services/consultaPorLotes');

/**
 * Obtiene el mes y año actual en zona horaria de Chile (America/Santiago).
 * Evita el error de UTC que adelanta el mes cuando son >21hs en Chile.
 */
function fechaChile() {
    const partes = new Intl.DateTimeFormat('es-CL', {
        timeZone: 'America/Santiago',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(new Date());
    const p = {};
    partes.forEach(({ type, value }) => { p[type] = value; });
    return { año: parseInt(p.year), mes: parseInt(p.month) };
}

// GET /api/admin/dashboard?mes=&año=
router.get('/', soloNoAnalista, soloNoComisionTecnica, async (req, res) => {
    const hoy = fechaChile();
    const año = req.query.año ? parseInt(req.query.año) : hoy.año;
    const mes = req.query.mes ? parseInt(req.query.mes) : hoy.mes;
    const inicioMes = `${año}-${String(mes).padStart(2, '0')}-01`;
    const finMes = new Date(año, mes, 0).toISOString().split('T')[0];

    try {
        // ── Contadores globales y alertas (en paralelo) ─────────────────
        const [
            { count: totalJurados },
            { count: totalDelegados },
            { count: bonosPendientes },
            { count: perfilesIncompletos },
            { count: pendientesRevision },
            { count: duplicados }
        ] = await Promise.all([
            supabase.from('usuarios_pagados').select('id', { count: 'exact', head: true })
                .eq('tipo_persona', 'jurado').eq('activo', true),
            supabase.from('usuarios_pagados').select('id', { count: 'exact', head: true })
                .eq('tipo_persona', 'delegado_rentado').eq('activo', true),
            supabase.from('bonos_solicitados').select('id', { count: 'exact', head: true })
                .eq('estado', 'pendiente'),
            supabase.from('usuarios_pagados').select('id', { count: 'exact', head: true })
                .eq('activo', true).eq('perfil_completo', false),
            // Solo los que siguen pendientes de resolución real
            supabase.from('importaciones_pendientes').select('id', { count: 'exact', head: true })
                .eq('estado', 'pendiente').neq('problema', 'duplicado'),
            supabase.from('importaciones_pendientes').select('id', { count: 'exact', head: true })
                .eq('estado', 'pendiente').eq('problema', 'duplicado')
        ]);

        // ── Rodeos del mes (por fecha del rodeo) ────────────────────────
        const { count: rodeosMes } = await supabase
            .from('rodeos')
            .select('id', { count: 'exact', head: true })
            .eq('estado', 'activo')
            .gte('fecha', inicioMes)
            .lte('fecha', finMes);

        // ── Asignaciones del mes (por fecha del rodeo, no created_at) ───
        // Inner join garantiza que solo trae asignaciones cuyo rodeo está en el rango
        // estado_designacion: null = aceptado (compat. migración 002), 'pendiente', 'aceptado', 'rechazado'
        const { data: asigsMes } = await supabase
            .from('asignaciones')
            .select('id, tipo_persona, pago_base_calculado, estado_designacion, rodeos!inner(fecha)')
            .eq('estado', 'activo')
            .gte('rodeos.fecha', inicioMes)
            .lte('rodeos.fecha', finMes);

        const asigs = asigsMes || [];
        const asigJurados    = asigs.filter(a => a.tipo_persona === 'jurado');
        const asigDelegados  = asigs.filter(a => a.tipo_persona === 'delegado_rentado');

        const baseJurados   = asigJurados.reduce((s, a) => s + (a.pago_base_calculado || 0), 0);
        const baseDelegados = asigDelegados.reduce((s, a) => s + (a.pago_base_calculado || 0), 0);

        // ── Contadores de estado de designación por tipo ─────────────────
        // Confirmado = aceptado explícito O null (retrocompat. pre-migración 009)
        // Rechazado  = excluido de ambos conteos
        const esConfirmado = (a) => a.estado_designacion === 'aceptado' || a.estado_designacion === null;
        const esPendiente  = (a) => a.estado_designacion === 'pendiente';

        const juradosPendientes    = asigJurados.filter(esPendiente).length;
        const juradosConfirmados   = asigJurados.filter(esConfirmado).length;
        const delegadosPendientes  = asigDelegados.filter(esPendiente).length;
        const delegadosConfirmados = asigDelegados.filter(esConfirmado).length;

        console.log(`[DASHBOARD] ${año}-${String(mes).padStart(2,'0')} designaciones: jurados_pend=${juradosPendientes} jurados_conf=${juradosConfirmados} deleg_pend=${delegadosPendientes} deleg_conf=${delegadosConfirmados}`);

        // ── Bonos aprobados del mes ─────────────────────────────────────
        let bonosJurados = 0;
        let bonosDelegados = 0;

        if (asigs.length > 0) {
            const asigIds = asigs.map(a => a.id);
            // Mapa tipo_persona por id (para clasificar bonos)
            const tipoMap = {};
            asigs.forEach(a => { tipoMap[a.id] = a.tipo_persona; });

            const { data: bonosMes } = await supabase
                .from('bonos_solicitados')
                .select('asignacion_id, monto_aprobado, monto_solicitado')
                .in('asignacion_id', asigIds)
                .in('estado', ['aprobado', 'modificado']);

            (bonosMes || []).forEach(b => {
                const monto = b.monto_aprobado || b.monto_solicitado || 0;
                if (tipoMap[b.asignacion_id] === 'jurado') bonosJurados += monto;
                else bonosDelegados += monto;
            });
        }

        // ── Retención vigente ───────────────────────────────────────────
        let retencionPct = 0;
        try {
            const { data: ret } = await supabase
                .from('configuracion_retencion')
                .select('porcentaje')
                .limit(1)
                .single();
            retencionPct = ret ? parseFloat(ret.porcentaje) : 0;
        } catch(e) { retencionPct = 0; }

        // ── Cálculos derivados ──────────────────────────────────────────
        const brutoJurados   = baseJurados   + bonosJurados;
        const brutoDelegados = baseDelegados + bonosDelegados;
        const brutoBase      = baseJurados   + baseDelegados;
        const brutoBonos     = bonosJurados  + bonosDelegados;
        const brutoTotal     = brutoJurados  + brutoDelegados;

        const liquidoJurados   = Math.round(brutoJurados   * (1 - retencionPct / 100));
        const liquidoDelegados = Math.round(brutoDelegados * (1 - retencionPct / 100));
        const liquidoTotal     = Math.round(brutoTotal     * (1 - retencionPct / 100));

        // ── Importaciones del mes (con conteo real de pendientes) ───────
        const { data: importacionesMes } = await supabase
            .from('importaciones')
            .select('id, nombre_archivo, insertadas, duplicadas, created_at')
            .gte('created_at', inicioMes + 'T00:00:00')
            .lte('created_at', finMes + 'T23:59:59')
            .order('created_at', { ascending: false })
            .limit(10);

        // Conteo real de pendientes por importacion (no el snapshot)
        let pendientesPorImportacion = {};
        if (importacionesMes && importacionesMes.length > 0) {
            const impIds = importacionesMes.map(i => i.id);
            const { data: realPend } = await supabase
                .from('importaciones_pendientes')
                .select('importacion_id')
                .in('importacion_id', impIds)
                .eq('estado', 'pendiente');
            (realPend || []).forEach(p => {
                pendientesPorImportacion[p.importacion_id] =
                    (pendientesPorImportacion[p.importacion_id] || 0) + 1;
            });
        }

        const ultimasImportaciones = (importacionesMes || []).map(i => ({
            ...i,
            pendientes_reales: pendientesPorImportacion[i.id] || 0
        }));

        // ── Cartillas y videos del mes ──────────────────────────────────
        // Rodeos activos del mes
        const { data: rodeosDelMes } = await supabase
            .from('rodeos')
            .select('id')
            .eq('estado', 'activo')
            .gte('fecha', inicioMes)
            .lte('fecha', finMes);

        const rodeoIdsDelMes = (rodeosDelMes || []).map(r => r.id);
        let cartillasJurado = 0, cartillasDelegado = 0, videosCount = 0;

        if (rodeoIdsDelMes.length > 0) {
            const [
                { data: adjuntosJurado },
                { data: adjuntosDelegado },
                { data: links }
            ] = await Promise.all([
                supabase.from('rodeo_adjuntos').select('rodeo_id')
                    .in('rodeo_id', rodeoIdsDelMes)
                    .in('tipo_adjunto', ['cartilla_jurado', 'cartilla']),
                supabase.from('rodeo_adjuntos').select('rodeo_id')
                    .in('rodeo_id', rodeoIdsDelMes)
                    .eq('tipo_adjunto', 'cartilla_delegado'),
                supabase.from('rodeo_links').select('rodeo_id')
                    .in('rodeo_id', rodeoIdsDelMes)
            ]);
            cartillasJurado  = new Set((adjuntosJurado  || []).map(a => a.rodeo_id)).size;
            cartillasDelegado = new Set((adjuntosDelegado || []).map(a => a.rodeo_id)).size;
            videosCount      = new Set((links            || []).map(a => a.rodeo_id)).size;
        }

        const rodeosTotalesMes = rodeoIdsDelMes.length;

        // ── Bonos pendientes recientes (global) ─────────────────────────
        const { data: ultBonosPend } = await supabase
            .from('bonos_solicitados')
            .select(`
                id, monto_solicitado, distancia_declarada, created_at,
                usuarios_pagados(nombre_completo),
                asignaciones(rodeos(club, fecha))
            `)
            .eq('estado', 'pendiente')
            .order('created_at', { ascending: false })
            .limit(10);

        res.json({
            // Contexto del mes consultado
            periodo: { año, mes, inicioMes, finMes },

            // KPIs globales (independientes del mes)
            totales: {
                jurados: totalJurados,
                delegados_rentados: totalDelegados
            },

            // Actividad del mes
            actividad: {
                rodeos: rodeosMes || 0,
                asignaciones_total: asigs.length,
                asignaciones_jurados: asigJurados.length,
                asignaciones_delegados: asigDelegados.length,
                // Desglose por estado de designación (rechazados excluidos de ambos conteos)
                jurados_pendientes:    juradosPendientes,
                jurados_confirmados:   juradosConfirmados,
                delegados_pendientes:  delegadosPendientes,
                delegados_confirmados: delegadosConfirmados
            },

            // Montos brutos del mes
            brutos: {
                jurados: { base: baseJurados, bonos: bonosJurados, total: brutoJurados },
                delegados: { base: baseDelegados, bonos: bonosDelegados, total: brutoDelegados },
                combinado: { base: brutoBase, bonos: brutoBonos, total: brutoTotal }
            },

            // Montos líquidos del mes
            liquidos: {
                retencion_pct: retencionPct,
                jurados: liquidoJurados,
                delegados: liquidoDelegados,
                total: liquidoTotal
            },

            // Alertas (globales)
            alertas: {
                bonos_pendientes: bonosPendientes,
                perfiles_incompletos: perfilesIncompletos,
                pendientes_revision: pendientesRevision,
                duplicados_detectados: duplicados
            },

            // Cartillas y videos del mes (rodeos con al menos 1 adjunto/link)
            cartillas_videos: {
                rodeos_del_mes:         rodeosTotalesMes,
                con_cartilla_jurado:    cartillasJurado,
                sin_cartilla_jurado:    rodeosTotalesMes - cartillasJurado,
                con_cartilla_delegado:  cartillasDelegado,
                sin_cartilla_delegado:  rodeosTotalesMes - cartillasDelegado,
                con_video:              videosCount,
                sin_video:              rodeosTotalesMes - videosCount
            },

            ultimas_importaciones: ultimasImportaciones,
            bonos_pendientes_recientes: ultBonosPend
        });

    } catch (err) {
        console.error('[DASHBOARD]', err);
        res.status(500).json({ error: 'Error al cargar dashboard: ' + err.message });
    }
});

// ── Release 3: helpers de integridad del dashboard de desempeño ─────────
async function conPrefijoDash(prefijo, promesa) {
    try { return await promesa; } catch (e) { throw new Error(prefijo + ': ' + e.message); }
}
// Mismo Math.round y decimales que antes, sin el ruido de punto flotante que
// hacía depender el resultado del orden de suma (incidente 2026-12-02).
function redondearDash(n, decimales) {
    const f = 10 ** decimales;
    return Math.round(Number((n * f).toPrecision(12))) / f;
}

// GET /api/admin/dashboard/desempeno?año=&mes=&desde=&hasta=&categoria=&tipo=
// Análisis ejecutivo de desempeño y distribución (notas + salidas). No toca la ruta principal.
router.get('/desempeno', async (req, res) => {
    const hoy  = fechaChile();
    const año  = req.query.año  ? parseInt(req.query.año)  : hoy.año;
    const mes  = req.query.mes  ? parseInt(req.query.mes)  : null;  // null = todo el año
    const catFiltro  = req.query.categoria || null;  // A | B | C | DR | null
    const tipoFiltro = req.query.tipo      || null;  // jurado | delegado_rentado | null

    // desde/hasta tienen prioridad sobre año/mes cuando están presentes
    const desdeParam = req.query.desde || null;  // YYYY-MM-DD
    const hastaParam = req.query.hasta || null;  // YYYY-MM-DD

    const inicio = desdeParam || (mes
        ? `${año}-${String(mes).padStart(2,'0')}-01`
        : `${año}-01-01`);
    const fin = hastaParam || (mes
        ? new Date(año, mes, 0).toISOString().split('T')[0]
        : `${año}-12-31`);

    try {
        // Release 3 (2026-12-07) — integridad del dashboard:
        //   · asignaciones del período PAGINADAS (antes sin paginar: corte
        //     silencioso de 1000 filas);
        //   · notas por lotes (antes un `.in()` con todas las asignaciones del
        //     período: con la temporada o el año fallaba por cabeceras > 16 KB y
        //     el error se ignoraba → "0 notas" y promedios vacíos para todos);
        //   · personas: quienes participaron en el período se cargan aunque hoy
        //     estén inactivas (su estado actual no borra su historia). La
        //     dotación activa (sin_salidas) sigue considerando solo activos;
        //   · errores explícitos y redondeo exacto (independiente del orden).
        // ── 1. Asignaciones en el período ────────────────────────────────
        const todasAsigs = await conPrefijoDash('asignaciones', seleccionarPaginado({
            construirConsulta: (opc) => {
                let q = supabase
                    .from('asignaciones')
                    .select('id, usuario_pagado_id, tipo_persona, estado_designacion, categoria_aplicada, rodeos!inner(fecha)', opc)
                    .eq('estado', 'activo')
                    .gte('rodeos.fecha', inicio)
                    .lte('rodeos.fecha', fin);
                if (tipoFiltro) q = q.eq('tipo_persona', tipoFiltro);
                return q;
            },
            ordenarPor: 'id'
        }));
        const asigIds    = todasAsigs.map(a => a.id);

        // ── 2. Personas: dotación activa + participantes del período ─────
        const activos = await conPrefijoDash('usuarios_pagados (activos)', seleccionarPaginado({
            construirConsulta: (opc) => {
                let q = supabase.from('usuarios_pagados').select('id, nombre_completo, categoria, tipo_persona, activo', opc).eq('activo', true);
                if (tipoFiltro) q = q.eq('tipo_persona', tipoFiltro);
                return q;
            },
            ordenarPor: 'id'
        }));
        const usuariosMap = {};
        activos.forEach(u => { usuariosMap[u.id] = u; });

        // Participantes que no están en la dotación listada arriba: personas
        // hoy inactivas o que hoy tienen otra función (cambio de función,
        // migración 100). Sus salidas y notas del período se conservan; no
        // forman parte de la dotación activa (_solo_historico).
        const faltantes = [...new Set(todasAsigs.map(a => a.usuario_pagado_id).filter(id => id && !usuariosMap[id]))];
        if (faltantes.length > 0) {
            const otros = await conPrefijoDash('usuarios_pagados (participantes)', seleccionarPorLotes({
                construirConsulta: (opc) => supabase.from('usuarios_pagados').select('id, nombre_completo, categoria, tipo_persona, activo', opc),
                columna: 'id', ids: faltantes, ordenarPor: 'id'
            }));
            otros.forEach(u => { if (!usuariosMap[u.id]) usuariosMap[u.id] = { ...u, _solo_historico: true }; });
            if (otros.length !== faltantes.length) {
                throw new Error(`usuarios_pagados (participantes): se esperaban ${faltantes.length} personas y se obtuvieron ${otros.length}`);
            }
        }
        // Función y categoría con las que participó en ESA designación. Para
        // quien nunca cambió de función coincide con la vigente (resultado
        // idéntico al anterior); si hoy tiene otra función, la categoría sale
        // de la designación.
        const funcionDe = (a, u) => a.tipo_persona || u.tipo_persona;
        const categoriaDe = (a, u) => {
            const f = funcionDe(a, u);
            if (f === 'delegado_rentado') return 'DR';
            return u.tipo_persona === 'jurado' ? (u.categoria || '?') : (a.categoria_aplicada || '?');
        };

        // ── 3. Notas para esas asignaciones ─────────────────────────────
        const notasMap = {};
        if (asigIds.length > 0) {
            const notas = await conPrefijoDash('notas_rodeo', seleccionarPorLotes({
                construirConsulta: (opc) => supabase.from('notas_rodeo').select('id, asignacion_id, nota', opc),
                columna: 'asignacion_id', ids: asigIds, ordenarPor: 'id'
            }));
            notas.forEach(n => { notasMap[n.asignacion_id] = parseFloat(n.nota); });
        }

        // ── 4. Agregar por usuario ───────────────────────────────────────
        const perUser = {};
        todasAsigs.forEach(a => {
            if (a.estado_designacion === 'rechazado') return;
            const u = usuariosMap[a.usuario_pagado_id];
            if (!u) return;
            const uid = a.usuario_pagado_id;
            const funcion = funcionDe(a, u);
            const clave = uid + '::' + funcion;
            const cat = categoriaDe(a, u);
            if (!perUser[clave]) {
                perUser[clave] = { id: uid, nombre: u.nombre_completo, categoria: cat, tipo: funcion, activo: u.activo !== false, salidas: 0, notas: [], _fechaCat: '' };
            }
            // Ex-jurado: su fila usa la categoría aplicada más reciente del
            // período (mismo criterio que Matriz y Evaluación de Desempeño).
            const fechaAsig = a.rodeos?.fecha || '';
            if (funcion === 'jurado' && u.tipo_persona !== 'jurado' && fechaAsig >= perUser[clave]._fechaCat) {
                perUser[clave].categoria = cat;
                perUser[clave]._fechaCat = fechaAsig;
            }
            perUser[clave].salidas++;
            const nota = notasMap[a.id];
            if (nota != null) perUser[clave].notas.push(nota);
        });

        let stats = Object.values(perUser).map(u => ({
            id: u.id, nombre: u.nombre, categoria: u.categoria, tipo: u.tipo,
            // Estado ACTUAL de la persona (informativo): sus salidas y notas del
            // período cuentan igual aunque hoy esté inactiva.
            activo: u.activo,
            salidas: u.salidas, evaluaciones: u.notas.length,
            promedio_nota: u.notas.length
                ? redondearDash(u.notas.reduce((s, n) => s + n, 0) / u.notas.length, 2)
                : null,
            _notas: u.notas
        }));
        if (catFiltro) stats = stats.filter(u => u.categoria === catFiltro);

        // ── 5. Resumen global ────────────────────────────────────────────
        const todasNotas = stats.flatMap(u => u._notas);
        const resumen = {
            promedio_nota_general: todasNotas.length
                ? redondearDash(todasNotas.reduce((s, n) => s + n, 0) / todasNotas.length, 2)
                : null,
            total_notas:      todasNotas.length,
            total_evaluados:  stats.filter(u => u.evaluaciones > 0).length,
            total_usuarios:   stats.length,
            total_salidas:    stats.reduce((s, u) => s + u.salidas, 0),
            promedio_salidas: stats.length
                ? redondearDash(stats.reduce((s, u) => s + u.salidas, 0) / stats.length, 1)
                : 0
        };

        // ── 6. Por categoría ─────────────────────────────────────────────
        const catMap = {};
        stats.forEach(u => {
            if (!catMap[u.categoria]) catMap[u.categoria] = { salidas: [], notas: [] };
            catMap[u.categoria].salidas.push(u.salidas);
            if (u.promedio_nota !== null) catMap[u.categoria].notas.push(u.promedio_nota);
        });
        const por_categoria = {};
        Object.entries(catMap).forEach(([cat, data]) => {
            const sumS = data.salidas.reduce((s, n) => s + n, 0);
            por_categoria[cat] = {
                usuarios:         data.salidas.length,
                total_salidas:    sumS,
                promedio_salidas: redondearDash(sumS / data.salidas.length, 1),
                promedio_nota:    data.notas.length
                    ? redondearDash(data.notas.reduce((s, n) => s + n, 0) / data.notas.length, 2)
                    : null,
                evaluados: data.notas.length
            };
        });

        // ── 7. Evolución mensual y por fecha de rodeo ────────────────────
        const emptyBucket = () => ({ salidas: 0, _notas: [], A: 0, B: 0, C: 0, DR: 0, _nA: [], _nB: [], _nC: [], _nDR: [] });
        const porMes   = {};
        const porFecha = {};   // agrupa por rodeos.fecha real (YYYY-MM-DD)
        todasAsigs.forEach(a => {
            if (a.estado_designacion === 'rechazado') return;
            const u = usuariosMap[a.usuario_pagado_id];
            if (!u) return;
            const uCat = categoriaDe(a, u);
            if (catFiltro && uCat !== catFiltro) return;
            if (tipoFiltro && funcionDe(a, u) !== tipoFiltro) return;
            const fecha = a.rodeos?.fecha;
            if (!fecha) return;
            const mKey = fecha.slice(0, 7);
            const fKey = fecha;                        // YYYY-MM-DD exacto del rodeo
            if (!porMes[mKey])   porMes[mKey]   = emptyBucket();
            if (!porFecha[fKey]) porFecha[fKey] = emptyBucket();
            [porMes[mKey], porFecha[fKey]].forEach(bucket => {
                bucket.salidas++;
                if (bucket[uCat] !== undefined) bucket[uCat]++;
                const nota = notasMap[a.id];
                if (nota != null) {
                    bucket._notas.push(nota);
                    const nKey = { A: '_nA', B: '_nB', C: '_nC', DR: '_nDR' }[uCat];
                    if (nKey) bucket[nKey].push(nota);
                }
            });
        });
        const avg = arr => arr.length ? redondearDash(arr.reduce((s, n) => s + n, 0) / arr.length, 2) : null;
        const bucketToRow = (key, d) => ({
            periodo: key, salidas: d.salidas,
            promedio_nota: avg(d._notas),
            cat_A: d.A, cat_B: d.B, cat_C: d.C, cat_DR: d.DR,
            nota_A: avg(d._nA), nota_B: avg(d._nB), nota_C: avg(d._nC), nota_DR: avg(d._nDR)
        });
        const evolucion_mensual = Object.entries(porMes)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([m, d]) => bucketToRow(m, d));
        const evolucion_semanal = Object.entries(porFecha)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([f, d]) => bucketToRow(f, d));

        // ── 8. Rankings ──────────────────────────────────────────────────
        const clean = ({ _notas, ...r }) => r;
        const ranking_salidas = [...stats].sort((a, b) => b.salidas - a.salidas).map(clean);
        const ranking_menor   = [...stats].filter(u => u.salidas > 0)
            .sort((a, b) => a.salidas - b.salidas).map(clean);
        const ranking_notas   = [...stats].filter(u => u.evaluaciones >= 2)
            .sort((a, b) => b.promedio_nota - a.promedio_nota).slice(0, 15).map(clean);

        // Usuarios activos con 0 salidas en el período
        // Clave persona+función vigente: quien cambió de función y solo tiene
        // salidas con la función anterior figura "sin salidas" en la actual.
        const usersConSalida = new Set(Object.keys(perUser));
        const sin_salidas = Object.values(usuariosMap)
            .filter(u => {
                if (u._solo_historico || u.activo === false) return false;
                if (usersConSalida.has(u.id + '::' + u.tipo_persona)) return false;
                const cat = u.tipo_persona === 'delegado_rentado' ? 'DR' : (u.categoria || '?');
                if (catFiltro && cat !== catFiltro) return false;
                if (tipoFiltro && u.tipo_persona !== tipoFiltro) return false;
                return true;
            })
            .map(u => ({
                id: u.id,
                nombre: u.nombre_completo,
                categoria: u.tipo_persona === 'delegado_rentado' ? 'DR' : (u.categoria || '?'),
                tipo: u.tipo_persona,
                salidas: 0
            }))
            .sort((a, b) => a.nombre.localeCompare(b.nombre));

        // Cards de distribución
        const maxSal = ranking_salidas.length > 0 ? ranking_salidas[0].salidas : 0;
        const minSal = ranking_menor.length    > 0 ? ranking_menor[ranking_menor.length - 1]?.salidas : 0;
        const promG  = resumen.promedio_salidas || 0;
        resumen.con_cero_salidas = sin_salidas.length;
        resumen.sobre_promedio   = stats.filter(u => u.salidas > promG).length;
        resumen.bajo_promedio    = stats.filter(u => u.salidas > 0 && u.salidas < promG).length;
        resumen.max_salidas      = maxSal;
        resumen.min_salidas_activos = ranking_menor.length > 0 ? ranking_menor[0].salidas : null;

        // ── 9. Alertas de distribución ───────────────────────────────────
        // Decisión 2026-12-07: las alertas de SOBRE/SUBUTILIZACIÓN son
        // operativas (gestionan futuras designaciones): excluyen a las personas
        // hoy inactivas y su umbral se calcula SOLO con personas activas — el
        // mismo grupo de referencia que tenían antes del Release 3 (cuando las
        // inactivas no se cargaban). Los indicadores históricos del período
        // (resumen, por_categoria, rankings, evolución) sí las incluyen.
        const promSalidasActivosPorCat = {};
        {
            const acc = {};
            stats.filter(u => u.activo !== false).forEach(u => { (acc[u.categoria] = acc[u.categoria] || []).push(u.salidas); });
            Object.entries(acc).forEach(([cat, arr]) => { promSalidasActivosPorCat[cat] = redondearDash(arr.reduce((s, n) => s + n, 0) / arr.length, 1); });
        }
        const alertas = [];
        stats.forEach(u => {
            const promCat = u.activo === false ? 0 : (promSalidasActivosPorCat[u.categoria] || 0);
            if (promCat >= 2) {
                const umbralAlto = Math.max(promCat * 1.5, promCat + 2);
                if (u.salidas >= umbralAlto) {
                    alertas.push({ tipo: 'sobreutilizado', nombre: u.nombre, categoria: u.categoria, salidas: u.salidas, promedio_cat: promCat, diferencia: +(u.salidas - promCat).toFixed(1) });
                } else if (u.salidas > 0 && u.salidas <= promCat * 0.5) {
                    alertas.push({ tipo: 'subutilizado', nombre: u.nombre, categoria: u.categoria, salidas: u.salidas, promedio_cat: promCat, diferencia: +(u.salidas - promCat).toFixed(1) });
                }
            }
            if (u.evaluaciones === 0 && u.salidas >= 3) {
                alertas.push({ tipo: 'sin_evaluar', nombre: u.nombre, categoria: u.categoria, salidas: u.salidas });
            } else if (u.evaluaciones >= 2 && u.promedio_nota < 4.5) {
                alertas.push({ tipo: 'nota_baja', nombre: u.nombre, categoria: u.categoria, promedio_nota: u.promedio_nota, evaluaciones: u.evaluaciones });
            }
        });
        const prioridadAlerta = { sobreutilizado: 0, subutilizado: 1, nota_baja: 2, sin_evaluar: 3 };
        alertas.sort((a, b) => (prioridadAlerta[a.tipo] ?? 9) - (prioridadAlerta[b.tipo] ?? 9));

        const metodologia = {
            categoria: 'Agrupación por categoría ACTUAL de la persona (mismo criterio que la Matriz de Participación); una persona que hoy ejerce otra función se agrupa con la categoría aplicada más reciente del período.',
            personas_historicas: 'Los indicadores del período incluyen a las personas hoy inactivas o en receso que tuvieron salidas o notas en él.',
            alertas_operativas: 'Las alertas de sobre/subutilización consideran solo personas activas; su umbral se calcula con el promedio de salidas de las personas activas de cada categoría.',
            dotacion_sin_salidas: '"Sin salidas" lista solo personas activas.'
        };
        res.json({ periodo: { año, mes, inicio, fin }, resumen, por_categoria, evolucion_mensual, evolucion_semanal, ranking_salidas, ranking_menor, sin_salidas, ranking_notas, alertas: alertas.slice(0, 30), metodologia });

    } catch (err) {
        console.error('[DASHBOARD/DESEMPENO]', err.message);
        res.status(500).json({ error: err.message });
    }
});

// GET /api/admin/dashboard/salidas-matriz
// Devuelve lista de personas con sus rodeos detallados en el período, con
// los 3 indicadores (Casos/Comisión/Delegado) y sus benchmarks. Lógica
// centralizada en services/matrizParticipacion.js — el endpoint Excel usa
// exactamente la misma función, para que pantalla y exportación nunca
// diverjan.
router.get('/salidas-matriz', async (req, res) => {
    const hoy = fechaChile();
    const año = req.query.año ? parseInt(req.query.año) : hoy.año;
    const mes = req.query.mes ? parseInt(req.query.mes) : null;

    try {
        const resultado = await obtenerMatrizParticipacion({
            año, mes,
            desde: req.query.desde || null,
            hasta: req.query.hasta || null,
            tipo:  req.query.tipo  || null,
            categoria: req.query.categoria || null,
            search: req.query.search || null,
            order: req.query.order || 'salidas_desc',
            incluirSinSalidas: req.query.incluir_sin_salidas !== '0'
        });
        res.json(resultado);

    } catch (err) {
        console.error('[DASHBOARD/SALIDAS-MATRIZ]', err.message);
        res.status(500).json({ error: err.message });
    }
});

// GET /api/admin/dashboard/salidas-matriz/excel
// Genera archivo .xlsx de la matriz de salidas (formato largo: una fila por
// persona×rodeo). Usa la MISMA lógica que el endpoint JSON (ver
// services/matrizParticipacion.js) — nunca calcula nada por su cuenta, para
// que la pantalla y la exportación jamás diverjan.
router.get('/salidas-matriz/excel', async (req, res) => {
    const hoy = fechaChile();
    const año = req.query.año ? parseInt(req.query.año) : hoy.año;
    const mes = req.query.mes ? parseInt(req.query.mes) : null;

    try {
        const { periodo, personas } = await obtenerMatrizParticipacion({
            año, mes,
            desde: req.query.desde || null,
            hasta: req.query.hasta || null,
            tipo:  req.query.tipo  || null,
            categoria: req.query.categoria || null,
            search: req.query.search || null,
            order: req.query.order || 'salidas_desc',
            incluirSinSalidas: req.query.incluir_sin_salidas !== '0',
            incluirRut: true
        });

        // Generar Excel
        const TIPO_LBL = { jurado: 'Jurado', delegado_rentado: 'Delegado Rentado' };
        const fmtFecha = f => f ? f.slice(8,10)+'/'+f.slice(5,7)+'/'+f.slice(0,4) : '';
        const fmtProm  = (v, conNota, salidas) => v !== null ? `${v} (${conNota}/${salidas})` : 'Sin nota';
        const fmtNota  = v => v !== null && v !== undefined ? v : '—';

        const workbook = new ExcelJS.Workbook();
        workbook.creator = 'Sistema de Jurados';
        const ws = workbook.addWorksheet('Matriz Salidas');

        ws.columns = [
            { header: 'Persona',          key: 'persona',        width: 35 },
            { header: 'RUT',              key: 'rut',            width: 14 },
            { header: 'Tipo persona',     key: 'tipo',           width: 20 },
            { header: 'Categoría',        key: 'categoria',      width: 12 },
            { header: 'Total salidas',    key: 'total_salidas',  width: 14 },
            { header: 'Prom. Casos',      key: 'prom_casos',     width: 18 },
            { header: 'Prom. Comisión',   key: 'prom_comision',  width: 18 },
            { header: 'Prom. Delegado',   key: 'prom_delegado',  width: 18 },
            { header: 'Fecha rodeo',      key: 'fecha',          width: 14 },
            { header: 'Club',             key: 'club',           width: 28 },
            { header: 'Asociación',       key: 'asociacion',     width: 28 },
            { header: 'Tipo rodeo',       key: 'tipo_rodeo',     width: 28 },
            { header: 'Nota Casos',       key: 'nota_casos',     width: 12 },
            { header: 'Nota Comisión',    key: 'nota_comision',  width: 12 },
            { header: 'Nota Delegado',    key: 'nota_delegado',  width: 12 },
            { header: 'Estado salida',    key: 'estado',         width: 16 },
        ];

        // Estilo encabezado
        const headerRow = ws.getRow(1);
        headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1A3C6E' } };
        headerRow.alignment = { vertical: 'middle' };
        headerRow.height = 18;

        // Filas de datos (formato largo: una fila por persona×rodeo)
        personas.forEach(p => {
            const tipo = TIPO_LBL[p.tipo_persona] || p.tipo_persona;
            const promCasos    = fmtProm(p.promedios.casos.promedio,    p.promedios.casos.con_nota,    p.total_salidas);
            const promComision = fmtProm(p.promedios.comision.promedio, p.promedios.comision.con_nota, p.total_salidas);
            const promDelegado = fmtProm(p.promedios.delegado.promedio, p.promedios.delegado.con_nota, p.total_salidas);

            if (p.rodeos.length === 0) {
                const row = ws.addRow({
                    persona: p.nombre, rut: p.rut, tipo, categoria: p.categoria,
                    total_salidas: 0, prom_casos: 'Sin nota', prom_comision: 'Sin nota', prom_delegado: 'Sin nota',
                    fecha: 'Sin salida', club: '—', asociacion: '—', tipo_rodeo: '—',
                    nota_casos: '—', nota_comision: '—', nota_delegado: '—', estado: 'Sin salidas'
                });
                row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF9E7' } };
            } else {
                p.rodeos.forEach(r => {
                    ws.addRow({
                        persona: p.nombre, rut: p.rut, tipo, categoria: p.categoria,
                        total_salidas: p.total_salidas, prom_casos: promCasos, prom_comision: promComision, prom_delegado: promDelegado,
                        fecha: fmtFecha(r.fecha), club: r.club || '—', asociacion: r.asociacion || '—', tipo_rodeo: r.tipo_rodeo || '—',
                        nota_casos: fmtNota(r.nota_casos), nota_comision: fmtNota(r.nota_comision), nota_delegado: fmtNota(r.nota_delegado),
                        estado: 'Activo'
                    });
                });
            }
        });

        // Freeze primera fila y primera columna
        ws.views = [{ state: 'frozen', xSplit: 1, ySplit: 1, activeCell: 'B2' }];

        // Resumen al final
        ws.addRow([]);
        const resRow = ws.addRow([`Período: ${fmtFecha(periodo.inicio)} al ${fmtFecha(periodo.fin)} — Total personas: ${personas.length}`]);
        resRow.getCell(1).font = { italic: true, color: { argb: 'FF666666' } };

        const fechaHoy = new Date().toISOString().slice(0,10).replace(/-/g,'');
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="reporte_salidas_rodeo_${fechaHoy}.xlsx"`);
        await workbook.xlsx.write(res);
        res.end();

    } catch (err) {
        console.error('[DASHBOARD/SALIDAS-MATRIZ/EXCEL]', err.message);
        if (!res.headersSent) res.status(500).json({ error: err.message });
    }
});

// GET /api/admin/dashboard/auditoria?page=&limit=&accion=&tabla=
router.get('/auditoria', async (req, res) => {
    const { page = 1, limit = 50, accion, tabla, actor_id } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);

    let query = supabase
        .from('auditoria')
        .select('*', { count: 'exact' })
        .order('created_at', { ascending: false })
        .range(offset, offset + parseInt(limit) - 1);

    if (accion) query = query.eq('accion', accion);
    if (tabla) query = query.eq('tabla', tabla);
    if (actor_id) query = query.eq('actor_id', actor_id);

    const { data, error, count } = await query;
    if (error) return res.status(500).json({ error: error.message });

    res.json({ data, total: count });
});

module.exports = router;

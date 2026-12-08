/**
 * Rutas de reportes para administradores.
 * Todos los reportes usan valores históricos guardados en asignaciones
 * (pago_base_calculado, valor_diario_aplicado, categoria_aplicada) —
 * no recalculan con tarifas actuales.
 * Solo bonos con estado 'aprobado' o 'modificado' suman al bruto.
 */

const express = require('express');
const router  = express.Router();
const supabase = require('../../config/supabase');
const { obtenerRetencion } = require('../../services/calculo');
const { obtenerResumenJurados } = require('../../services/resumenJurados');
const { cargarDatosExportEvaluaciones, cargarDatosExportJurados } = require('../../services/reportesEvaluacionTecnicaExport');
const { seleccionarPorLotes, seleccionarPaginado } = require('../../services/consultaPorLotes');
// Release 5 (rendimiento): lotes en paralelo (resultado en el mismo orden; mismas garantías).
const CONCURRENCIA_LOTES = 4;

// ─── Helper: construir rango de fechas desde filtros ──────────
function buildRango(año, mes, fechaDesde, fechaHasta) {
    const añoNum = parseInt(año);
    const mesNum = parseInt(mes);

    if (fechaDesde && fechaHasta) {
        return { inicio: fechaDesde, fin: fechaHasta };
    }
    if (!isNaN(añoNum) && !isNaN(mesNum) && mesNum >= 1 && mesNum <= 12) {
        return {
            inicio: `${añoNum}-${String(mesNum).padStart(2, '0')}-01`,
            fin:    new Date(añoNum, mesNum, 0).toISOString().split('T')[0]
        };
    }
    if (!isNaN(añoNum)) {
        return { inicio: `${añoNum}-01-01`, fin: `${añoNum}-12-31` };
    }
    return null; // sin filtro de fecha
}

// ─── Query base de asignaciones con filtros ───────────────────
async function queryAsignaciones(filtros) {
    const { año, mes, fechaDesde, fechaHasta, usuario_pagado_id, categoria, asociacion, club, tipo_rodeo_id, categoria_rodeo_id } = filtros;

    const construirConFiltros = (opc) => {
    let q = supabase
        .from('asignaciones')
        .select(`
            id, tipo_persona, categoria_aplicada, valor_diario_aplicado,
            duracion_dias_aplicada, pago_base_calculado, estado,
            estado_designacion, distancia_km, nombre_importado, created_at,
            usuarios_pagados(id, codigo_interno, nombre_completo, rut, categoria, tipo_persona),
            rodeos!inner(id, club, asociacion, fecha, tipo_rodeo_nombre, duracion_dias, tipo_rodeo_id, categoria_rodeo_nombre)
        `, opc)
        .eq('estado', 'activo');

    const rango = buildRango(año, mes, fechaDesde, fechaHasta);
    if (rango) {
        q = q.gte('rodeos.fecha', rango.inicio).lte('rodeos.fecha', rango.fin);
    }
    if (usuario_pagado_id)  q = q.eq('usuario_pagado_id', usuario_pagado_id);
    if (categoria)          q = q.eq('categoria_aplicada', categoria);
    if (asociacion)         q = q.ilike('rodeos.asociacion', `%${asociacion}%`);
    if (club)               q = q.ilike('rodeos.club', `%${club}%`);
    if (tipo_rodeo_id)      q = q.eq('rodeos.tipo_rodeo_id', tipo_rodeo_id);
    if (categoria_rodeo_id) q = q.eq('rodeos.categoria_rodeo_id', categoria_rodeo_id);
    return q;
    };

    // (antes: un solo `await q` sin paginar — ver nota en agregarBonos)
    const data = await seleccionarPaginado({ construirConsulta: (opc) => construirConFiltros(opc), ordenarPor: 'id' })
        .catch(e => { throw new Error('Error en query asignaciones: ' + e.message); });
    // Mismo orden que antes (fecha del rodeo descendente), id como desempate estable.
    return data.sort((a, b) => String(b.rodeos?.fecha || '').localeCompare(String(a.rodeos?.fecha || '')) || (String(a.id) < String(b.id) ? -1 : 1));
}

// Decisión 2026-12-07: los reportes financieros usan el mismo criterio de
// inclusión que el cálculo oficial de pagos (calcularResumenMensual): las
// designaciones RECHAZADAS no suman (las anuladas ya se excluyen por
// estado='activo'; un jurado reemplazado no figura porque el reemplazo
// reescribe la designación). Las pendientes de aceptación siguen sumando.
const esPagable = (a) => a.estado_designacion !== 'rechazado';

// ─── Agregar bonos aprobados a asignaciones ───────────────────
// Release 4 (2026-12-07): antes, con el año completo, el `.in('asignacion_id',
// todas las asignaciones)` de bonos fallaba (cabeceras > 16 KB) y el error se
// ignoraba: los reportes por asociación/club/tipo/jurado/categoría y el Excel
// agregado informaban los bonos en $0 SIN aviso. Las asignaciones tampoco se
// paginaban (corte silencioso en 1000). Ahora: asignaciones paginadas, bonos
// por lotes, errores explícitos. Mismas reglas de suma de bonos que antes.
async function agregarBonos(asignaciones) {
    if (!asignaciones.length) return asignaciones;
    const ids = asignaciones.map(a => a.id);
    const bonos = await seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
        construirConsulta: (opc) => supabase.from('bonos_solicitados')
            .select('id, asignacion_id, estado, monto_aprobado, monto_solicitado, distancia_declarada, created_at', opc),
        columna: 'asignacion_id', ids, ordenarPor: 'id'
    }).catch(e => { throw new Error('bonos_solicitados: ' + e.message); });
    // Orden estable por solicitud (el "último bono" se toma como antes: el último de la lista).
    bonos.sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')) || (String(a.id) < String(b.id) ? -1 : 1));

    const bonoMap = {};
    (bonos || []).forEach(b => {
        if (!bonoMap[b.asignacion_id]) bonoMap[b.asignacion_id] = [];
        bonoMap[b.asignacion_id].push(b);
    });

    return asignaciones.map(a => {
        const bs = bonoMap[a.id] || [];
        const ultimo = bs[bs.length - 1] || null;
        // aprobado_auto tiene monto_aprobado=0, lo incluimos para consistencia (no suma al total)
        const bono_aprobado = bs
            .filter(b => ['aprobado', 'modificado', 'aprobado_auto'].includes(b.estado))
            .reduce((s, b) => s + (b.monto_aprobado || b.monto_solicitado || 0), 0);
        return { ...a, bonos: bs, ultimo_bono: ultimo, bono_aprobado };
    });
}

// ─── Calcular totales por jurado ──────────────────────────────
// Las asignaciones con estado_designacion='rechazado' no suman a totales
function calcularTotalesPorJurado(asignaciones, porcentajeRetencion) {
    const mapa = {};

    for (const a of asignaciones) {
        const u = a.usuarios_pagados;
        if (!u) continue;
        const uid = u.id;
        const esRechazada = a.estado_designacion === 'rechazado';
        if (!mapa[uid]) {
            mapa[uid] = {
                id:             uid,
                codigo_interno: u.codigo_interno,
                nombre_completo: u.nombre_completo,
                rut:            u.rut || '—',
                categoria:      u.categoria || '—',
                tipo_persona:   u.tipo_persona,
                cant_rodeos:    0,
                total_pago_base: 0,
                total_bono_aprobado: 0,
                rodeos_detalle: [],
                _seenRodeos:    new Set(),
            };
        }
        if (!esRechazada) {
            mapa[uid].cant_rodeos++;
            mapa[uid].total_pago_base     += (a.pago_base_calculado || 0);
            mapa[uid].total_bono_aprobado += (a.bono_aprobado || 0);
            const rid = a.rodeos?.id;
            if (rid && !mapa[uid]._seenRodeos.has(rid)) {
                mapa[uid]._seenRodeos.add(rid);
                mapa[uid].rodeos_detalle.push({ club: a.rodeos?.club || '—', fecha: a.rodeos?.fecha || '' });
            }
        }
    }

    return Object.values(mapa).map(j => {
        const bruto     = j.total_pago_base + j.total_bono_aprobado;
        const retencion = Math.round(bruto * porcentajeRetencion / 100);
        j.rodeos_detalle.sort((a, b) => a.fecha.localeCompare(b.fecha));
        delete j._seenRodeos;
        return { ...j, bruto, retencion_monto: retencion, liquido: bruto - retencion };
    }).sort((a, b) => a.nombre_completo.localeCompare(b.nombre_completo));
}

// ══════════════════════════════════════════════════════════════
// GET /api/admin/reportes/resumen-mensual
// Resumen financiero agrupado por jurado, con una fila por rodeo
// (rodeos_detalle). Usa la MISMA fuente que la exportación Excel/CSV
// (services/resumenJurados.js) — pantalla y archivo no pueden divergir.
// Acepta todos los filtros globales, incluido usuario_pagado_id (Jurado).
// ══════════════════════════════════════════════════════════════
router.get('/resumen-mensual', async (req, res) => {
    try {
        const r = await obtenerResumenJurados(req.query);
        res.json({
            data: r.jurados,
            totales_global: r.totales_global,
            retencion_porcentaje: r.retencion_porcentaje,
            periodo: r.periodo,
            conciliacion: r.conciliacion,
            total: r.jurados.length,
        });
    } catch(err) {
        res.status(500).json({ error: err.message });
    }
});

// ══════════════════════════════════════════════════════════════
// GET /api/admin/reportes/detalle-jurado
// Detalle rodeo a rodeo de un jurado específico
// ══════════════════════════════════════════════════════════════
router.get('/detalle-jurado', async (req, res) => {
    try {
        const { usuario_pagado_id, año, mes, fechaDesde, fechaHasta, categoria_rodeo_id } = req.query;
        if (!usuario_pagado_id) return res.status(400).json({ error: 'usuario_pagado_id requerido' });

        const asignaciones = await queryAsignaciones({ usuario_pagado_id, año, mes, fechaDesde, fechaHasta, categoria_rodeo_id });
        const conBonos     = await agregarBonos(asignaciones);
        const porcentaje   = await obtenerRetencion();

        // Rechazados: visibles en historial pero con montos en 0 y marcados
        const filas = conBonos.map(a => {
            const esRechazada = a.estado_designacion === 'rechazado';
            const pago_base   = esRechazada ? 0 : (a.pago_base_calculado || 0);
            const bono_ap     = esRechazada ? 0 : (a.bono_aprobado || 0);
            const bruto       = pago_base + bono_ap;
            const retencion   = Math.round(bruto * porcentaje / 100);
            return {
                fecha:              a.rodeos?.fecha,
                club:               a.rodeos?.club,
                asociacion:         a.rodeos?.asociacion,
                tipo_rodeo:         a.rodeos?.tipo_rodeo_nombre,
                categoria_rodeo:    a.rodeos?.categoria_rodeo_nombre || null,
                duracion_dias:      a.duracion_dias_aplicada,
                categoria:          a.categoria_aplicada,
                estado_designacion: a.estado_designacion || null,
                distancia_km:       a.distancia_km || a.ultimo_bono?.distancia_declarada || null,
                pago_base,
                bono_aprobado:      bono_ap,
                estado_bono:        a.ultimo_bono?.estado || null,
                bruto,
                retencion_monto:    retencion,
                liquido:            bruto - retencion,
                excluido:           esRechazada,
            };
        });

        // Totales: solo filas no rechazadas
        const totales = filas.filter(f => !f.excluido).reduce((acc, f) => ({
            pago_base:     acc.pago_base     + f.pago_base,
            bono_aprobado: acc.bono_aprobado + f.bono_aprobado,
            bruto:         acc.bruto         + f.bruto,
            retencion:     acc.retencion     + f.retencion_monto,
            liquido:       acc.liquido       + f.liquido,
        }), { pago_base:0, bono_aprobado:0, bruto:0, retencion:0, liquido:0 });

        // Contar bonos aprobados/modificados por tramo de monto
        let bonos_35k = 0, bonos_50k = 0;
        for (const a of conBonos) {
            for (const b of (a.bonos || [])) {
                if (['aprobado', 'modificado'].includes(b.estado)) {
                    const m = b.monto_aprobado || b.monto_solicitado || 0;
                    if (m === 35000) bonos_35k++;
                    else if (m === 50000) bonos_50k++;
                }
            }
        }
        totales.bonos_35k = bonos_35k;
        totales.bonos_50k = bonos_50k;

        const { data: usr } = await supabase
            .from('usuarios_pagados')
            .select('codigo_interno, nombre_completo, rut, categoria, tipo_persona')
            .eq('id', usuario_pagado_id)
            .single();

        res.json({ jurado: usr, data: filas, totales, retencion_porcentaje: porcentaje });
    } catch(err) {
        res.status(500).json({ error: err.message });
    }
});

// ══════════════════════════════════════════════════════════════
// GET /api/admin/reportes/por-asociacion
// Agrupado por asociación
// ══════════════════════════════════════════════════════════════
router.get('/por-asociacion', async (req, res) => {
    try {
        const asignaciones = await queryAsignaciones(req.query);
        const conBonos     = await agregarBonos(asignaciones);

        const mapa = {};
        for (const a of conBonos.filter(esPagable)) {
            const asoc = a.rodeos?.asociacion || 'Sin asociación';
            if (!mapa[asoc]) mapa[asoc] = { asociacion: asoc, cant_rodeos: new Set(), cant_jurados: 0, total_pago_base: 0, total_bono_aprobado: 0 };
            mapa[asoc].cant_rodeos.add(a.rodeos?.id);
            mapa[asoc].cant_jurados++;
            mapa[asoc].total_pago_base     += (a.pago_base_calculado || 0);
            mapa[asoc].total_bono_aprobado += (a.bono_aprobado || 0);
        }

        const data = Object.values(mapa).map(a => ({
            ...a,
            cant_rodeos:  a.cant_rodeos.size,
            total_bruto:  a.total_pago_base + a.total_bono_aprobado,
        })).sort((a, b) => b.total_bruto - a.total_bruto);

        res.json({ data, total: data.length });
    } catch(err) {
        res.status(500).json({ error: err.message });
    }
});

// ══════════════════════════════════════════════════════════════
// GET /api/admin/reportes/por-club
// Agrupado por club
// ══════════════════════════════════════════════════════════════
router.get('/por-club', async (req, res) => {
    try {
        const asignaciones = await queryAsignaciones(req.query);
        const conBonos     = await agregarBonos(asignaciones);

        const mapa = {};
        for (const a of conBonos.filter(esPagable)) {
            const club = a.rodeos?.club || 'Sin club';
            const asoc = a.rodeos?.asociacion || '—';
            const key  = club + '|' + asoc;
            if (!mapa[key]) mapa[key] = { club, asociacion: asoc, cant_rodeos: new Set(), cant_jurados: 0, total_pago_base: 0, total_bono_aprobado: 0 };
            mapa[key].cant_rodeos.add(a.rodeos?.id);
            mapa[key].cant_jurados++;
            mapa[key].total_pago_base     += (a.pago_base_calculado || 0);
            mapa[key].total_bono_aprobado += (a.bono_aprobado || 0);
        }

        const data = Object.values(mapa).map(c => ({
            ...c,
            cant_rodeos: c.cant_rodeos.size,
            total_bruto: c.total_pago_base + c.total_bono_aprobado,
        })).sort((a, b) => b.total_bruto - a.total_bruto);

        res.json({ data, total: data.length });
    } catch(err) {
        res.status(500).json({ error: err.message });
    }
});

// ══════════════════════════════════════════════════════════════
// GET /api/admin/reportes/por-tipo-rodeo
// Agrupado por tipo de rodeo
// ══════════════════════════════════════════════════════════════
router.get('/por-tipo-rodeo', async (req, res) => {
    try {
        const asignaciones = await queryAsignaciones(req.query);
        const conBonos     = await agregarBonos(asignaciones);

        const mapa = {};
        for (const a of conBonos.filter(esPagable)) {
            const tipo = a.rodeos?.tipo_rodeo_nombre || '—';
            if (!mapa[tipo]) mapa[tipo] = { tipo_rodeo: tipo, cant_rodeos: new Set(), cant_jurados: 0, total_pago_base: 0, total_bono_aprobado: 0 };
            mapa[tipo].cant_rodeos.add(a.rodeos?.id);
            mapa[tipo].cant_jurados++;
            mapa[tipo].total_pago_base     += (a.pago_base_calculado || 0);
            mapa[tipo].total_bono_aprobado += (a.bono_aprobado || 0);
        }

        const data = Object.values(mapa).map(t => ({
            ...t,
            cant_rodeos: t.cant_rodeos.size,
            total_bruto: t.total_pago_base + t.total_bono_aprobado,
        })).sort((a, b) => b.cant_rodeos - a.cant_rodeos);

        res.json({ data, total: data.length });
    } catch(err) {
        res.status(500).json({ error: err.message });
    }
});

// ══════════════════════════════════════════════════════════════
// GET /api/admin/reportes/detalle-asociacion?asociacion=...
// Rodeos de una asociación específica con sus jurados
// ══════════════════════════════════════════════════════════════
router.get('/detalle-asociacion', async (req, res) => {
    try {
        const { asociacion, año, mes, fechaDesde, fechaHasta } = req.query;
        if (!asociacion) return res.status(400).json({ error: 'asociacion requerida' });

        const asignaciones = await queryAsignaciones({ asociacion, año, mes, fechaDesde, fechaHasta });
        const conBonos     = await agregarBonos(asignaciones);

        // Agrupar por rodeo
        const rodeoMap = {};
        for (const a of conBonos) {
            const rid = a.rodeos?.id;
            if (!rid) continue;
            if (!rodeoMap[rid]) {
                rodeoMap[rid] = {
                    rodeo_id: rid,
                    club:          a.rodeos?.club,
                    fecha:         a.rodeos?.fecha,
                    tipo_rodeo:    a.rodeos?.tipo_rodeo_nombre,
                    duracion_dias: a.rodeos?.duracion_dias,
                    personas: [],
                    total_pago_base: 0,
                    total_bono_aprobado: 0
                };
            }
            const pagable = esPagable(a);
            rodeoMap[rid].personas.push({
                nombre:    a.usuarios_pagados?.nombre_completo || a.nombre_importado || '—',
                tipo:      a.tipo_persona,
                categoria: a.categoria_aplicada,
                pago_base: pagable ? (a.pago_base_calculado || 0) : 0,
                bono:      pagable ? (a.bono_aprobado || 0) : 0,
                excluido:  !pagable
            });
            if (pagable) {
                rodeoMap[rid].total_pago_base     += (a.pago_base_calculado || 0);
                rodeoMap[rid].total_bono_aprobado += (a.bono_aprobado || 0);
            }
        }

        const data = Object.values(rodeoMap)
            .map(r => ({ ...r, total_bruto: r.total_pago_base + r.total_bono_aprobado }))
            .sort((a, b) => b.fecha.localeCompare(a.fecha));

        res.json({ asociacion, data, total: data.length });
    } catch(err) {
        res.status(500).json({ error: err.message });
    }
});

// ══════════════════════════════════════════════════════════════
// GET /api/admin/reportes/por-jurado
// Lista todos los jurados con su conteo de rodeos y total
// ══════════════════════════════════════════════════════════════
router.get('/por-jurado', async (req, res) => {
    try {
        const asignaciones = await queryAsignaciones(req.query);
        const conBonos     = await agregarBonos(asignaciones);
        const porcentaje   = await obtenerRetencion();
        const data         = calcularTotalesPorJurado(conBonos, porcentaje);
        res.json({ data, total: data.length, retencion_porcentaje: porcentaje });
    } catch(err) {
        res.status(500).json({ error: err.message });
    }
});

// ══════════════════════════════════════════════════════════════
// GET /api/admin/reportes/por-categoria-rodeo
// Agrupado por categoría de rodeo
// ══════════════════════════════════════════════════════════════
router.get('/por-categoria-rodeo', async (req, res) => {
    try {
        const asignaciones = await queryAsignaciones(req.query);
        const conBonos     = await agregarBonos(asignaciones);

        const mapa = {};
        for (const a of conBonos) {
            const esRechazada = a.estado_designacion === 'rechazado';
            const cat  = a.rodeos?.categoria_rodeo_nombre || 'Sin categoría';
            if (!mapa[cat]) mapa[cat] = { categoria: cat, cant_rodeos: new Set(), cant_asignaciones: 0, total_pago_base: 0, total_bono_aprobado: 0 };
            if (!esRechazada) {
                mapa[cat].cant_rodeos.add(a.rodeos?.id);
                mapa[cat].cant_asignaciones++;
                mapa[cat].total_pago_base     += (a.pago_base_calculado || 0);
                mapa[cat].total_bono_aprobado += (a.bono_aprobado || 0);
            }
        }

        const data = Object.values(mapa).map(c => ({
            ...c,
            cant_rodeos:  c.cant_rodeos.size,
            total_bruto:  c.total_pago_base + c.total_bono_aprobado,
        })).sort((a, b) => b.total_bruto - a.total_bruto);

        res.json({ data, total: data.length });
    } catch(err) {
        res.status(500).json({ error: err.message });
    }
});

// ══════════════════════════════════════════════════════════════
// GET /api/admin/reportes/categorias-rodeo/lista
// ══════════════════════════════════════════════════════════════
router.get('/categorias-rodeo/lista', async (req, res) => {
    const { activo } = req.query;
    let q = supabase.from('categorias_rodeo').select('*').order('nombre');
    if (activo !== undefined) q = q.eq('activo', activo === 'true');
    const { data, error } = await q;
    if (error) return res.status(500).json({ error: error.message });
    res.json(data || []);
});

// ══════════════════════════════════════════════════════════════
// GET /api/admin/reportes/bonos-por-persona
// Listado de bonos filtrable por persona, tipo, asociación, fecha, estado
// ══════════════════════════════════════════════════════════════
// Release 4 (2026-12-07): asignaciones del filtro paginadas; bonos por lotes
// (o paginados sin filtro) y su asignación/rodeo cargados aparte por lotes —
// antes: `.in('asignacion_id', todas las asignaciones del período)` → HTTP
// 500 con el año 2026, y la lectura de bonos sin paginar (corte en 1000).
// Mismos filtros, mismas columnas (misma forma de respuesta) y mismos totales.
router.get('/bonos-por-persona', async (req, res) => {
    try {
        const { tipo_persona, usuario_pagado_id, asociacion, fecha_desde, fecha_hasta, estado_bono } = req.query;
        const conPrefijo = async (p, prom) => { try { return await prom; } catch (e) { throw new Error(p + ': ' + e.message); } };

        const needsAsigFilter = tipo_persona || asociacion || fecha_desde || fecha_hasta;
        let asigIds = null;
        if (needsAsigFilter) {
            const asigs = await conPrefijo('Error filtrando asignaciones', seleccionarPaginado({
                construirConsulta: (opc) => {
                    let sq = supabase.from('asignaciones').select('id, rodeos!inner(asociacion, fecha)', opc).eq('estado', 'activo');
                    if (tipo_persona) sq = sq.eq('tipo_persona', tipo_persona);
                    if (asociacion)   sq = sq.ilike('rodeos.asociacion', `%${asociacion}%`);
                    if (fecha_desde)  sq = sq.gte('rodeos.fecha', fecha_desde);
                    if (fecha_hasta)  sq = sq.lte('rodeos.fecha', fecha_hasta);
                    return sq;
                },
                ordenarPor: 'id'
            }));
            asigIds = asigs.map(a => a.id);
        }

        if (asigIds !== null && asigIds.length === 0) {
            return res.json({
                data: [],
                resumen: { total: 0, aprobados: 0, pendientes: 0, rechazados: 0,
                           monto_aprobado_total: 0, monto_pendiente_total: 0 }
            });
        }

        const construirBonos = (opc) => {
            let q = supabase.from('bonos_solicitados')
                .select('id, estado, monto_solicitado, monto_aprobado, distancia_declarada, created_at, observacion_admin, asignacion_id, usuario_pagado_id, usuarios_pagados(id, codigo_interno, nombre_completo, rut, tipo_persona, categoria)', opc);
            if (estado_bono)       q = q.eq('estado', estado_bono);
            if (usuario_pagado_id) q = q.eq('usuario_pagado_id', usuario_pagado_id);
            return q;
        };
        const filasBonos = await conPrefijo('bonos_solicitados', asigIds !== null
            ? seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES, construirConsulta: construirBonos, columna: 'asignacion_id', ids: asigIds, ordenarPor: 'id' })
            : seleccionarPaginado({ construirConsulta: construirBonos, ordenarPor: 'id' }));

        // Asignación y rodeo de cada bono (antes: embebidos con !inner — un bono
        // sin asignación o sin rodeo no se lista, igual que antes).
        const idsAsig = [...new Set(filasBonos.map(b => b.asignacion_id).filter(Boolean))];
        const asigsBono = idsAsig.length ? await conPrefijo('asignaciones', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
            construirConsulta: (opc) => supabase.from('asignaciones').select('id, tipo_persona, rodeo_id, estado_designacion', opc),
            columna: 'id', ids: idsAsig, ordenarPor: 'id'
        })) : [];
        const idsRodeo = [...new Set(asigsBono.map(a => a.rodeo_id).filter(Boolean))];
        const rodeosBono = idsRodeo.length ? await conPrefijo('rodeos', seleccionarPorLotes({ concurrencia: CONCURRENCIA_LOTES,
            construirConsulta: (opc) => supabase.from('rodeos').select('id, club, asociacion, fecha, tipo_rodeo_nombre', opc),
            columna: 'id', ids: idsRodeo, ordenarPor: 'id'
        })) : [];
        const rodeoPorId = new Map(rodeosBono.map(x => [x.id, x]));
        const asigPorId = new Map(asigsBono.map(a => [a.id, a]));

        const bonos = filasBonos
            .map(b => {
                const a = asigPorId.get(b.asignacion_id);
                const rd = a ? rodeoPorId.get(a.rodeo_id) : null;
                if (!a || !rd) return null;
                if (!esPagable(a)) return null;   // decisión 2026-12-07: bonos de designaciones rechazadas no se informan como pagables
                const { asignacion_id, usuario_pagado_id: _u, ...resto } = b;
                return { ...resto, asignaciones: { id: a.id, tipo_persona: a.tipo_persona, rodeos: rd } };
            })
            .filter(Boolean)
            // Orden: más recientes primero (como antes), id como desempate estable.
            .sort((x, y) => String(y.created_at || '').localeCompare(String(x.created_at || '')) || (String(x.id) < String(y.id) ? -1 : 1));

        const aprobados = bonos.filter(b => ['aprobado', 'modificado'].includes(b.estado));
        const pendientes = bonos.filter(b => b.estado === 'pendiente');
        const rechazados = bonos.filter(b => b.estado === 'rechazado');

        res.json({
            data: bonos,
            resumen: {
                total:                bonos.length,
                aprobados:            aprobados.length,
                pendientes:           pendientes.length,
                rechazados:           rechazados.length,
                monto_aprobado_total: aprobados.reduce((s, b) => s + (b.monto_aprobado || b.monto_solicitado || 0), 0),
                monto_pendiente_total: pendientes.reduce((s, b) => s + (b.monto_solicitado || 0), 0)
            }
        });
    } catch(err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /api/admin/reportes/categorias-rodeo
router.post('/categorias-rodeo', async (req, res) => {
    const { nombre } = req.body;
    if (!nombre || !nombre.trim()) return res.status(400).json({ error: 'nombre requerido' });
    const { data, error } = await supabase
        .from('categorias_rodeo')
        .insert({ nombre: nombre.trim() })
        .select().single();
    if (error) return res.status(500).json({ error: error.message });
    res.status(201).json(data);
});

// PATCH /api/admin/reportes/categorias-rodeo/:id
router.patch('/categorias-rodeo/:id', async (req, res) => {
    const { nombre, activo } = req.body;
    const cambios = {};
    if (nombre) cambios.nombre = nombre.trim();
    if (activo !== undefined) cambios.activo = !!activo;
    const { data, error } = await supabase
        .from('categorias_rodeo')
        .update(cambios)
        .eq('id', req.params.id)
        .select().single();
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
});

// ─── Reportes del módulo Evaluación Técnica ────────────────────────────────

// GET /api/admin/reportes/evaluaciones
// Filtros: temporada (año), asociacion (string), estado
// Release 4 (2026-12-07): misma carga completa que la exportación CSV
// (services/reportesEvaluacionTecnicaExport.js). Antes: `.in('rodeo_id', todos
// los rodeos del año)` → HTTP 500 con el año 2026, y casos/asignaciones con
// errores ignorados (contadores en 0).
router.get('/evaluaciones', async (req, res) => {
    try {
        const { temporada, asociacion, estado } = req.query;
        const { evaluaciones, rodeoMap, casosPorEval, juradosPorRodeo } =
            await cargarDatosExportEvaluaciones({ temporada, asociacion, estado });

        const resultado = evaluaciones.map(ev => {
            const casos = casosPorEval[ev.id] || [];
            let tiempo_resolucion_dias = null;
            if (ev.fecha_decision_jefe) {
                const ms = new Date(ev.fecha_decision_jefe) - new Date(ev.created_at);
                tiempo_resolucion_dias = Math.round(ms / 86400000);
            }
            return {
                id:                    ev.id,
                estado:                ev.estado,
                nota_promedio:         ev.nota_final,
                puntaje_final:         ev.puntaje_final,
                created_at:            ev.created_at,
                fecha_decision_jefe:   ev.fecha_decision_jefe,
                tiempo_resolucion_dias,
                casos_total:           casos.length,
                casos_sin_descuento:   casos.filter(c => c.resolucion_final === 'sin_descuento').length,
                casos_faltas:          casos.filter(c => ['interpretativa_confirmada', 'reglamentaria_confirmada', 'apelacion_rechazada'].includes(c.resolucion_final)).length,
                casos_derivados:       casos.filter(c => c.estado === 'derivado_comision' || c.decision_analista === 'derivar_comision').length,
                jurados_count:         juradosPorRodeo[ev.rodeo_id] || 0,
                rodeo:                 rodeoMap[ev.rodeo_id] || null
            };
        });
        res.json(resultado);
    } catch (err) {
        res.status(500).json({ error: 'No se pudo cargar el reporte de evaluaciones: ' + err.message });
    }
});

// GET /api/admin/reportes/evaluaciones/exportar — CSV
// Release 3 (2026-12-07): datos completos (lotes + paginación) desde
// services/reportesEvaluacionTecnicaExport.js; si cualquier consulta falla
// responde 500 y NO genera el CSV (antes: CSV con solo el encabezado).
function csvCampo(v) {
    const s = v == null ? '' : String(v);
    return s.includes(';') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g, '""')}"` : s;
}
router.get('/evaluaciones/exportar', async (req, res) => {
    try {
        const { temporada, asociacion, estado } = req.query;
        const { evaluaciones, rodeoMap, casosPorEval, juradosPorRodeo } =
            await cargarDatosExportEvaluaciones({ temporada, asociacion, estado });

        let csv = '\uFEFFClub;Asociación;Fecha;Estado;Casos;Sin desc.;Faltas;Deriv.;Jurados;Nota;Tiempo (días)\r\n';
        evaluaciones.forEach(ev => {
            const cs   = casosPorEval[ev.id] || [];
            const rodeo = rodeoMap[ev.rodeo_id] || {};
            const total  = cs.length;
            const sinD   = cs.filter(c => c.resolucion_final === 'sin_descuento').length;
            const faltas = cs.filter(c => ['interpretativa_confirmada', 'reglamentaria_confirmada', 'apelacion_rechazada'].includes(c.resolucion_final)).length;
            const deriv  = cs.filter(c => c.estado === 'derivado_comision' || c.decision_analista === 'derivar_comision').length;
            const jur    = juradosPorRodeo[ev.rodeo_id] || 0;
            let tiempo = '';
            if (ev.fecha_decision_jefe) tiempo = Math.round((new Date(ev.fecha_decision_jefe) - new Date(ev.created_at)) / 86400000);

            csv += [csvCampo(rodeo.club), csvCampo(rodeo.asociacion), csvCampo(rodeo.fecha), csvCampo(ev.estado),
                total, sinD, faltas, deriv, jur,
                ev.nota_final != null ? parseFloat(ev.nota_final).toFixed(2) : '', tiempo
            ].join(';') + '\r\n';
        });

        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="evaluaciones.csv"');
        res.send(csv);
    } catch (err) {
        res.status(500).json({ error: 'No se pudo generar la exportación de evaluaciones: ' + err.message + '. No se generó ningún archivo.' });
    }
});

// GET /api/admin/reportes/jurados
// Filtros: temporada (año), asociacion
// Release 4 (2026-12-07): misma carga completa que la exportación CSV. Antes:
// `.in('rodeo_id', …)` → HTTP 500 con el año 2026 y respuestas acepta/rechaza
// con el error ignorado. `usuario.categoria` sigue siendo la categoría
// ACTUAL (sin cambio de significado en pantalla); `categoria_aplicada` es la
// histórica de la designación (la del CSV) — campo adicional.
router.get('/jurados', async (req, res) => {
    try {
        const { temporada, asociacion, jurado } = req.query;
        const filas = await cargarDatosExportJurados({ temporada, asociacion });
        const resultado = filas
            .filter(f => !jurado || (f.usuario.nombre_completo || '').toLowerCase().includes(String(jurado).toLowerCase()))
            .map(f => ({
                asignacion_id:            f.asignacion_id,
                usuario:                  { id: f.usuario.id, nombre_completo: f.usuario.nombre_completo, rut: f.usuario.rut, categoria: f.usuario.categoria },
                categoria_aplicada:       f.categoria_aplicada,
                rodeo:                    f.rodeo,
                nota:                     f.nota?.nota ?? null,
                puntaje_evaluacion:       f.nota?.puntaje_evaluacion ?? null,
                calificacion_cualitativa: f.nota?.calificacion_cualitativa ?? null,
                fuente:                   f.nota?.fuente ?? null,
                acepta_count:             f.respuestas.acepta,
                rechaza_count:            f.respuestas.rechaza
            }));
        res.json(resultado);
    } catch (err) {
        res.status(500).json({ error: 'No se pudo cargar el reporte de jurados: ' + err.message });
    }
});

// GET /api/admin/reportes/jurados/exportar — CSV
// Release 3 (2026-12-07): mismas reglas que antes; datos completos desde
// services/reportesEvaluacionTecnicaExport.js y errores explícitos (antes:
// CSV con solo el encabezado cuando fallaba la consulta de asignaciones).
router.get('/jurados/exportar', async (req, res) => {
    try {
        const { temporada, asociacion } = req.query;
        const filas = await cargarDatosExportJurados({ temporada, asociacion });

        let csv = '\uFEFFJurado;RUT;Categoría;Club;Asociación;Fecha;Nota;Puntaje;Calificación;Acepta;Rechaza;Fuente\r\n';
        filas.forEach(({ usuario: usr, rodeo, nota, respuestas: resp, categoria_aplicada }) => {
            csv += [
                // Categoría (Release 3, decisión 2026-12-07): la aplicada en ESA
                // designación (histórica); antes, la categoría actual de la persona.
                // Sin dato histórico la celda queda vacía (nunca la actual).
                csvCampo(usr.nombre_completo), csvCampo(usr.rut), csvCampo(categoria_aplicada),
                csvCampo(rodeo.club), csvCampo(rodeo.asociacion), csvCampo(rodeo.fecha),
                nota?.nota != null ? parseFloat(nota.nota).toFixed(2) : '',
                nota?.puntaje_evaluacion ?? '',
                csvCampo(nota?.calificacion_cualitativa ?? ''),
                resp.acepta, resp.rechaza,
                csvCampo(nota?.fuente ?? '')
            ].join(';') + '\r\n';
        });

        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="jurados-evaluaciones.csv"');
        res.send(csv);
    } catch (err) {
        res.status(500).json({ error: 'No se pudo generar la exportación de jurados: ' + err.message + '. No se generó ningún archivo.' });
    }
});

module.exports = router;

const express = require('express');
const router = express.Router();
const { calcularResumenMensual } = require('../../services/calculo');
const supabase = require('../../config/supabase');
const { seleccionarPorLotes, seleccionarPaginado } = require('../../services/consultaPorLotes');

// GET /api/usuario/resumen/historial
// Retorna todos los meses con totales para el historial financiero
router.get('/historial', async (req, res) => {
    const { data, error } = await supabase
        .from('asignaciones')
        .select(`
            id, pago_base_calculado, estado_designacion,
            rodeos!inner(fecha),
            bonos_solicitados(estado, monto_aprobado, monto_solicitado)
        `)
        .eq('usuario_pagado_id', req.usuario.id)
        .eq('estado', 'activo')
        .eq('publicado', true);

    if (error) return res.status(500).json({ error: error.message });

    const meses = {};
    (data || []).forEach(a => {
        const fecha = a.rodeos?.fecha;
        if (!fecha) return;
        const [año, mes] = fecha.split('-');
        const key = `${año}-${mes}`;
        if (!meses[key]) meses[key] = { año: parseInt(año), mes: parseInt(mes), total_pago_base: 0, total_bono: 0, rodeos: 0 };
        if (a.estado_designacion !== 'rechazado') {
            meses[key].total_pago_base += a.pago_base_calculado || 0;
            meses[key].rodeos += 1;
            const bonoAprobado = (a.bonos_solicitados || [])
                .filter(b => ['aprobado', 'modificado'].includes(b.estado))
                .reduce((s, b) => s + (b.monto_aprobado || b.monto_solicitado || 0), 0);
            meses[key].total_bono += bonoAprobado;
        }
    });

    const result = Object.values(meses)
        .sort((a, b) => b.año !== a.año ? b.año - a.año : b.mes - a.mes)
        .map(m => ({ ...m, bruto: m.total_pago_base + m.total_bono }));

    res.json(result);
});

// GET /api/usuario/resumen/desempeno
// KPIs globales del jurado: total rodeos histórico, promedio nota propio, promedio categoría
router.get('/desempeno', async (req, res) => {
    const uid = req.usuario.id;
    try {
        // 1. Perfil para obtener categoría y tipo
        const { data: perfil, error: errPerfil } = await supabase
            .from('usuarios_pagados')
            .select('categoria, tipo_persona')
            .eq('id', uid)
            .maybeSingle();
        if (errPerfil) throw new Error('usuarios_pagados: ' + errPerfil.message);

        const esDelegado = perfil?.tipo_persona === 'delegado_rentado';
        const categoria  = esDelegado ? 'DR' : (perfil?.categoria || null);

        // 2. Todas las asignaciones activas y no rechazadas del usuario, de
        // rodeos que YA OCURRIERON (fecha <= hoy en Chile — mismo criterio
        // que motorPropuestaDesignacion.js/usuario/asignaciones.js: un rodeo
        // programado con designación ya aceptada y publicada no es un "rodeo
        // asistido" todavía). Sin este filtro, rodeos futuros ya aceptados
        // se contaban como asistidos y, peor, inflaban "pendientes de
        // evaluación" (un rodeo futuro nunca tiene evaluación, no porque
        // esté atrasada sino porque aún no se jura).
        const hoyChile = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date());
        // Release 4: paginada (todas las temporadas del jurado) y con error explícito.
        const asigs = await seleccionarPaginado({
            construirConsulta: (opc) => supabase
                .from('asignaciones')
                .select('id, rodeo_id, estado_designacion, rodeos(fecha)', opc)
                .eq('usuario_pagado_id', uid)
                .eq('estado', 'activo')
                .eq('publicado', true),
            ordenarPor: 'id'
        }).catch(e => { throw new Error('asignaciones: ' + e.message); });

        const propias = (asigs || []).filter(a =>
            a.estado_designacion !== 'rechazado' && a.rodeos?.fecha && a.rodeos.fecha <= hoyChile
        );
        const total_rodeos = propias.length;
        const propiosIds   = propias.map(a => a.id);

        // 2.5 Resultados alterados / pendientes de evaluación — mismo universo
        // "total_rodeos" de arriba (asignaciones activas, publicadas, no
        // rechazadas). Fuente: evaluaciones.resultados_alterados (anulada=false,
        // es_historica_importacion=false — mismo criterio que GET /usuario/evaluaciones
        // y admin/hojavida.js: el jurado nunca ve registros históricos importados
        // como evaluaciones, y estos de todos modos nunca llegan acá porque sus
        // asignaciones se crean con publicado=false, ver migración 060). Un rodeo
        // asistido sin evaluación PUBLICADA/CERRADA cuenta como "pendiente", nunca
        // como "no alterado" (regla de publicación del requerimiento).
        const rodeoIdsPropios = [...new Set(propias.map(a => a.rodeo_id).filter(Boolean))];
        let rodeos_alterados = 0;
        let rodeos_pendientes_evaluacion = 0;
        // Release 4 (2026-12-07): lecturas por lotes/paginadas y con errores
        // explícitos (antes: un fallo se mostraba como "sin promedio" o como
        // rodeos "pendientes"; el promedio de categoría leía TODAS las
        // asignaciones de los pares sin paginar y con un `.in()` que crece cada
        // temporada). Mismas reglas; redondeo exacto (sin depender del orden).
        const conPrefijo = async (p, prom) => { try { return await prom; } catch (e) { throw new Error(p + ': ' + e.message); } };
        const redondear = (n, d) => { const f = 10 ** d; return Math.round(Number((n * f).toPrecision(12))) / f; };
        if (rodeoIdsPropios.length > 0) {
            const evalsPropios = await conPrefijo('evaluaciones', seleccionarPorLotes({
                construirConsulta: (opc) => supabase.from('evaluaciones')
                    .select('id, rodeo_id, estado, resultados_alterados', opc)
                    .eq('anulada', false)
                    .eq('es_historica_importacion', false),
                columna: 'rodeo_id', ids: rodeoIdsPropios, ordenarPor: 'id'
            }));
            const evalMapPropio = {};
            evalsPropios.forEach(e => { evalMapPropio[e.rodeo_id] = e; });

            for (const rodeoId of rodeoIdsPropios) {
                const ev = evalMapPropio[rodeoId];
                if (!ev || !['publicado', 'cerrado'].includes(ev.estado)) {
                    rodeos_pendientes_evaluacion++;
                } else if (ev.resultados_alterados) {
                    rodeos_alterados++;
                }
            }
        }
        // Un decimal; "Sin datos" (null) si no hay rodeos asistidos — nunca división por cero.
        const porcentaje_alteracion = total_rodeos > 0
            ? redondear((rodeos_alterados / total_rodeos) * 100, 1)
            : null;

        // 3. Notas propias
        let promedio_nota = null;
        if (propiosIds.length > 0) {
            const notas = await conPrefijo('notas_rodeo', seleccionarPorLotes({
                construirConsulta: (opc) => supabase.from('notas_rodeo').select('id, nota', opc),
                columna: 'asignacion_id', ids: propiosIds, ordenarPor: 'id'
            }));
            const vals = notas.map(n => parseFloat(n.nota)).filter(n => !isNaN(n));
            if (vals.length > 0)
                promedio_nota = redondear(vals.reduce((s, n) => s + n, 0) / vals.length, 2);
        }

        // 4. Promedio de categoría (todos los usuarios ACTIVOS del mismo tipo/categoría — regla vigente)
        let promedio_categoria = null;
        if (categoria) {
            const pares = await conPrefijo('usuarios_pagados (pares)', seleccionarPaginado({
                construirConsulta: (opc) => {
                    const q = supabase.from('usuarios_pagados').select('id', opc).eq('activo', true);
                    return esDelegado ? q.eq('tipo_persona', 'delegado_rentado') : q.eq('tipo_persona', 'jurado').eq('categoria', categoria);
                },
                ordenarPor: 'id'
            }));
            const pareIds = pares.map(u => u.id);
            if (pareIds.length > 0) {
                const asigsPares = await conPrefijo('asignaciones (pares)', seleccionarPorLotes({
                    construirConsulta: (opc) => supabase.from('asignaciones')
                        .select('id, estado_designacion', opc)
                        .eq('estado', 'activo')
                        .eq('publicado', true),
                    columna: 'usuario_pagado_id', ids: pareIds, ordenarPor: 'id'
                }));
                const asigIdsPares = asigsPares
                    .filter(a => a.estado_designacion !== 'rechazado')
                    .map(a => a.id);

                if (asigIdsPares.length > 0) {
                    const notasPares = await conPrefijo('notas_rodeo (pares)', seleccionarPorLotes({
                        construirConsulta: (opc) => supabase.from('notas_rodeo').select('id, nota', opc),
                        columna: 'asignacion_id', ids: asigIdsPares, ordenarPor: 'id'
                    }));
                    const vals = notasPares.map(n => parseFloat(n.nota)).filter(n => !isNaN(n));
                    if (vals.length > 0)
                        promedio_categoria = redondear(vals.reduce((s, n) => s + n, 0) / vals.length, 2);
                }
            }
        }

        res.json({
            total_rodeos, promedio_nota, promedio_categoria, categoria,
            rodeos_alterados, rodeos_pendientes_evaluacion, porcentaje_alteracion
        });
    } catch (err) {
        console.error('[resumen/desempeno]', err.message);
        res.status(500).json({ error: err.message });
    }
});

// GET /api/usuario/resumen?año=&mes=
router.get('/', async (req, res) => {
    const ahora = new Date();
    const año = req.query.año || ahora.getFullYear().toString();
    const mes = req.query.mes || String(ahora.getMonth() + 1).padStart(2, '0');

    try {
        const resumen = await calcularResumenMensual(req.usuario.id, año, mes, { soloPublicadas: true });

        // Adjuntar notas y estado de cartilla por asignación
        const esDelegado = req.usuario.tipo_persona === 'delegado_rentado';
        const asigIds  = (resumen.asignaciones || []).map(a => a.id);
        const rodeoIds = (resumen.asignaciones || []).map(a => a.rodeo_id).filter(Boolean);
        if (asigIds.length > 0) {
            // Nota siempre; cartilla depende del perfil
            const promesas = [
                supabase.from('notas_rodeo').select('asignacion_id, nota, comentario').in('asignacion_id', asigIds)
            ];
            if (esDelegado && rodeoIds.length > 0) {
                // Delegados: cartilla propia por rodeo
                promesas.push(
                    supabase.from('cartillas_delegado')
                        .select('rodeo_id, estado')
                        .eq('delegado_id', req.usuario.id)
                        .in('rodeo_id', rodeoIds)
                );
            } else if (!esDelegado) {
                // Jurados: cartilla digital por asignación
                promesas.push(
                    supabase.from('cartillas_jurado').select('asignacion_id, estado').in('asignacion_id', asigIds).eq('es_actual', true)
                );
            }

            const [notasRes, cartillasRes] = await Promise.all(promesas);
            const notasMap     = {};
            const cartillasMap = {};
            (notasRes.data || []).forEach(n => { notasMap[n.asignacion_id] = n; });

            if (esDelegado) {
                (cartillasRes?.data || []).forEach(c => { cartillasMap[c.rodeo_id] = c.estado; });
                resumen.asignaciones = resumen.asignaciones.map(a => ({
                    ...a,
                    nota_rodeo:      notasMap[a.id]      || null,
                    cartilla_estado: cartillasMap[a.rodeo_id] || null
                }));
            } else {
                (cartillasRes?.data || []).forEach(c => { cartillasMap[c.asignacion_id] = c.estado; });
                resumen.asignaciones = resumen.asignaciones.map(a => ({
                    ...a,
                    nota_rodeo:      notasMap[a.id] || null,
                    cartilla_estado: cartillasMap[a.id] || null
                }));
            }
        }

        res.json({ año: parseInt(año), mes: parseInt(mes), ...resumen });
    } catch (err) {
        res.status(500).json({ error: 'Error al calcular resumen: ' + err.message });
    }
});

// GET /api/usuario/resumen/meses-disponibles
// Retorna los meses en que el usuario tiene asignaciones
router.get('/meses-disponibles', async (req, res) => {
    const { data, error } = await supabase
        .from('asignaciones')
        .select('rodeos!inner(fecha)')
        .eq('usuario_pagado_id', req.usuario.id)
        .eq('estado', 'activo')
        .eq('publicado', true);

    if (error) return res.status(500).json({ error: error.message });

    // Extraer años y meses únicos
    const mesesSet = new Set();
    (data || []).forEach(a => {
        const fecha = a.rodeos?.fecha;
        if (fecha) {
            const [año, mes] = fecha.split('-');
            mesesSet.add(`${año}-${mes}`);
        }
    });

    const meses = Array.from(mesesSet)
        .sort((a, b) => b.localeCompare(a))
        .map(m => {
            const [año, mes] = m.split('-');
            return { año: parseInt(año), mes: parseInt(mes) };
        });

    res.json(meses);
});

module.exports = router;

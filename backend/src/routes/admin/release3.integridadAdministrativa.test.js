// ═════════════════════════════════════════════════════════════════════════
// Release 3 — Integridad administrativa (2026-12-07).
//
// En producción, con el año 2026 (501 rodeos, 555 asignaciones, 1.594 casos):
//   · CSV de Evaluaciones y de Jurados: HTTP 200 con SOLO el encabezado
//     (`.in('rodeo_id', 501 IDs)` → cabeceras > 16 KB en Node, error ignorado);
//   · Dashboard de desempeño (temporada/año): "0 notas" y promedios vacíos
//     para todos (`.in('asignacion_id', 555 IDs)` fallaba, error ignorado), y
//     las personas hoy inactivas desaparecían de los indicadores históricos;
//   · Excel de Rodeos con filtros de estado del jurado/designaciones/
//     cartillas: VACÍO (`.in('id', ~450 IDs)` con error ignorado); los
//     contadores del panel con esos filtros respondían 500.
// Fixture postgrestLimitado (límites reales) con volumen > 1000 filas y
// > 400 IDs; referencias independientes; fallos inyectados → 500 sin archivo.
// ═════════════════════════════════════════════════════════════════════════
const { Writable } = require('stream');
const ExcelJS = require('exceljs');

const mockEstado = { cliente: null };
jest.mock('../../config/supabase', () => ({ from: (t) => mockEstado.cliente.from(t) }));
jest.mock('../../middleware/auth', () => ({ soloNoAnalista: (q, r, n) => n(), soloNoComisionTecnica: (q, r, n) => n(), soloNoMonitor: (q, r, n) => n(), soloRolEvaluacion: () => (q, r, n) => n() }));
const { crearPostgrestLimitado } = require('../../services/__fixtures__/postgrestLimitado');
const reportes = require('./reportes');
const dashboard = require('./dashboard');
const exportacion = require('./exportacion');
const rodeosRouter = require('./rodeos');
const { leerRodeosFiltrados, obtenerTodosLosIdsFiltrados } = require('../../services/rodeosListado');

jest.setTimeout(120000);

// ─── Datos (deterministas) ─────────────────────────────────────────────────
function generar() {
    let semilla = 2027;
    const rnd = () => (semilla = (semilla * 1103515245 + 12345) % 2147483648) / 2147483648;
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    const uid = (p, i) => `${p}${String(i).padStart(7, '0')}-0000-4000-8000-000000000000`.slice(0, 36);
    let seq = 0; const id = (p) => uid(p, ++seq);
    const T = { rodeos: [], asignaciones: [], usuarios_pagados: [], notas_rodeo: [], evaluaciones: [], evaluacion_casos: [], evaluacion_respuestas_jurado: [],
        rodeo_links: [], rodeo_notas_secundarias: [], rodeo_adjuntos: [], cartillas_jurado: [], cartillas_delegado: [], tipos_rodeo: [] };
    for (let i = 0; i < 60; i++) T.usuarios_pagados.push({ id: uid('j', i), nombre_completo: `JURADO ${String(i).padStart(2, '0')}`, rut: `${i}-K`,
        categoria: ['A', 'B', 'C'][i % 3], tipo_persona: 'jurado', activo: i % 9 !== 4 });
    // Cambio de función: hoy delegado rentado, ejerció como jurado en el período.
    T.usuarios_pagados.push({ id: uid('j', 99), nombre_completo: 'EX JURADO HOY DR', rut: '99-9', categoria: null, tipo_persona: 'delegado_rentado', activo: true });
    for (let i = 0; i < 12; i++) T.usuarios_pagados.push({ id: uid('d', i), nombre_completo: `DELEGADO ${i}`, rut: '', categoria: null, tipo_persona: 'delegado_rentado', activo: i !== 3 });
    // Persona activa sin salidas (dotación) y persona INACTIVA sin salidas (nunca en sin_salidas).
    T.usuarios_pagados.push({ id: uid('j', 98), nombre_completo: 'JURADO SIN SALIDAS', rut: '', categoria: 'A', tipo_persona: 'jurado', activo: true });
    T.usuarios_pagados.push({ id: uid('j', 97), nombre_completo: 'INACTIVO SIN SALIDAS', rut: '', categoria: 'B', tipo_persona: 'jurado', activo: false });
    const jurados = T.usuarios_pagados.filter(u => u.tipo_persona === 'jurado' && u.id !== uid('j', 98) && u.id !== uid('j', 97));
    const delegados = T.usuarios_pagados.filter(u => u.id.startsWith('d'));
    for (let i = 0; i < 600; i++) {
        const fecha = new Date(Date.UTC(2026, 0, 3) + Math.floor(i * 0.6) * 86400000).toISOString().slice(0, 10);
        const r = { id: id('r'), club: `CLUB ${i % 90}`, asociacion: `ASOC ${i % 30}`, fecha, tipo_rodeo_nombre: 'Provincial', duracion_dias: 1,
            estado: rnd() < 0.04 ? 'anulado' : 'activo', categoria_rodeo_id: null, tipo_rodeo_id: null, temporada_id: null, origen: 'manual', observacion: null };
        T.rodeos.push(r);
        const nJur = rnd() < 0.15 ? 1 : 2;
        for (let k = 0; k < nJur; k++) {
            const u = (i % 50 === 7 && k === 0) ? T.usuarios_pagados.find(x => x.id === uid('j', 99)) : pick(jurados);
            const a = { id: id('a'), rodeo_id: r.id, usuario_pagado_id: u.id, tipo_persona: 'jurado', estado: rnd() < 0.04 ? 'anulado' : 'activo',
                estado_designacion: pick(['aceptado', 'aceptado', 'aceptado', null, 'pendiente', 'rechazado']), publicado: true,
                // Categoría aplicada (histórica): a veces distinta de la actual (cambios de categoría).
                categoria_aplicada: (i % 7 === 3) ? (u.categoria === 'A' ? 'B' : 'A') : (u.categoria || 'B'),
                created_at: `${fecha}T10:00:00Z`, nombre_importado: null, pago_base_calculado: 1000 };
            T.asignaciones.push(a);
            if (rnd() < 0.75) T.notas_rodeo.push({ id: id('n'), asignacion_id: a.id, nota: Math.round((4 + rnd() * 3) * 10) / 10, puntaje_evaluacion: Math.floor(rnd() * 40),
                calificacion_cualitativa: pick(['Buena', 'Regular', null]), fuente: pick(['evaluacion_tecnica', 'evaluacion_tecnica', 'manual']), evaluacion_id: null });
            if (rnd() < 0.1) T.evaluacion_respuestas_jurado.push({ id: id('q'), asignacion_id: a.id, decision: pick(['acepta', 'rechaza']) });
        }
        // Asignación importada sin persona (nunca cuenta como jurado vinculado).
        if (i % 40 === 0) T.asignaciones.push({ id: id('a'), rodeo_id: r.id, usuario_pagado_id: null, tipo_persona: 'jurado', estado: 'activo', estado_designacion: 'aceptado',
            publicado: true, categoria_aplicada: 'C', created_at: `${fecha}T09:00:00Z`, nombre_importado: 'IMPORTADO', pago_base_calculado: 0 });
        T.asignaciones.push({ id: id('a'), rodeo_id: r.id, usuario_pagado_id: pick(delegados).id, tipo_persona: 'delegado_rentado', estado: 'activo',
            estado_designacion: pick(['aceptado', null, 'pendiente']), publicado: rnd() < 0.95, categoria_aplicada: 'DR', created_at: `${fecha}T11:00:00Z`, nombre_importado: null, pago_base_calculado: 1000 });
        if (rnd() < 0.8) {
            const ev = { id: id('e'), rodeo_id: r.id, estado: pick(['publicado', 'cerrado', 'en_proceso', 'borrador']), nota_final: rnd() < 0.7 ? Math.round((4 + rnd() * 3) * 100) / 100 : null,
                puntaje_final: 30, created_at: `${fecha}T12:00:00Z`, fecha_decision_jefe: rnd() < 0.6 ? `${fecha}T12:00:00Z`.replace('T12', 'T23') : null,
                es_historica_importacion: rnd() < 0.05, analista_id: null };
            T.evaluaciones.push(ev);
            const nCasos = Math.floor(rnd() * 5);
            for (let k = 0; k < nCasos; k++) T.evaluacion_casos.push({ id: id('k'), evaluacion_id: ev.id, resolucion_final: pick(['sin_descuento', 'reglamentaria_confirmada', 'interpretativa_confirmada', 'apelacion_rechazada', null]),
                decision_analista: pick(['derivar_comision', null, null]), estado: pick(['cerrado', 'derivado_comision']), descuento_puntos: 1, anulado: false });
        }
        if (rnd() < 0.4) T.rodeo_links.push({ id: id('l'), rodeo_id: r.id });
        if (rnd() < 0.5) T.rodeo_notas_secundarias.push({ id: id('m'), rodeo_id: r.id, nota_comision: rnd() < 0.7 ? 6 : null, nota_delegado: null });
    }
    // Promedio en el límite de redondeo para una persona: 5.1, 5.2, 5.2, 5.2 → 5.175 → 5.18.
    return T;
}
const DATOS = generar();
const activos = (r) => r.estado === 'activo';

// ─── Utilidades ────────────────────────────────────────────────────────────
function llamar(router, url, query = {}) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        const res = new Writable({ write(c, e, cb) { chunks.push(Buffer.from(c)); cb(); } });
        Object.assign(res, { statusCode: 200, headersSent: false, enviado: null });
        res.setHeader = () => {};
        res.status = (c) => { res.statusCode = c; return res; };
        res.json = (p) => { res.cuerpo = p; resolve(res); return res; };
        res.send = (b) => { res.enviado = String(b); resolve(res); return res; };
        res.buffer = () => Buffer.concat(chunks);
        res.on('finish', () => resolve(res));
        router({ method: 'GET', url: url + '?' + new URLSearchParams(query), originalUrl: url, path: url, query, params: {}, body: {}, headers: {},
            usuario: { id: 'admin', tipo: 'administrador', rol: 'administrador', rol_evaluacion: null }, get() { return undefined; } },
            res, (err) => (err ? reject(err) : resolve(res)));
    });
}
const lineasCsv = (res) => res.enviado.replace(/^﻿/, '').split('\r\n').filter(Boolean).slice(1);
const redondeoExacto = (num, den, dec) => { const e = 10n ** BigInt(dec); return Number((num * e * 2n + den) / (den * 2n)) / Number(e); };
let errorConsola;
beforeAll(() => { errorConsola = jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterAll(() => errorConsola.mockRestore());
beforeEach(() => { mockEstado.cliente = crearPostgrestLimitado(DATOS); });

describe('el volumen supera los límites reales', () => {
    test('> 400 rodeos en 2026, > 1000 asignaciones y > 1000 notas/casos; un `.in()` de 400 IDs falla', async () => {
        expect(DATOS.rodeos.length).toBeGreaterThan(400);
        expect(DATOS.asignaciones.length).toBeGreaterThan(1000);
        expect(DATOS.evaluacion_casos.length + DATOS.notas_rodeo.length).toBeGreaterThan(1000);
        const { error } = await mockEstado.cliente.from('evaluaciones').select('id').in('rodeo_id', DATOS.rodeos.slice(0, 400).map(r => r.id));
        expect(error.message).toBe('TypeError: fetch failed');
    });
});

// ─── CSV Evaluaciones ──────────────────────────────────────────────────────
function referenciaEvaluaciones() {
    const rodeoMap = new Map(DATOS.rodeos.map(r => [r.id, r]));
    const jur = {};
    DATOS.asignaciones.filter(a => a.estado === 'activo' && a.estado_designacion !== null && a.estado_designacion !== 'rechazado' && a.tipo_persona === 'jurado' && a.usuario_pagado_id)
        .forEach(a => { jur[a.rodeo_id] = (jur[a.rodeo_id] || 0) + 1; });
    return DATOS.evaluaciones.filter(e => !e.es_historica_importacion).map(ev => {
        const r = rodeoMap.get(ev.rodeo_id);
        const cs = DATOS.evaluacion_casos.filter(c => c.evaluacion_id === ev.id);
        const tiempo = ev.fecha_decision_jefe ? Math.round((new Date(ev.fecha_decision_jefe) - new Date(ev.created_at)) / 86400000) : '';
        return [r.club, r.asociacion, r.fecha, ev.estado, cs.length, cs.filter(c => c.resolucion_final === 'sin_descuento').length,
            cs.filter(c => ['interpretativa_confirmada', 'reglamentaria_confirmada', 'apelacion_rechazada'].includes(c.resolucion_final)).length,
            cs.filter(c => c.estado === 'derivado_comision' || c.decision_analista === 'derivar_comision').length,
            jur[ev.rodeo_id] || 0, ev.nota_final != null ? ev.nota_final.toFixed(2) : '', tiempo].join(';');
    }).sort();
}

describe('GET /reportes/evaluaciones/exportar — CSV completo o ningún archivo', () => {
    test('año 2026: TODAS las evaluaciones (> 400 rodeos, > 1000 casos) iguales a la referencia; lotes ≤ 150', async () => {
        const res = await llamar(reportes, '/evaluaciones/exportar', { temporada: '2026' });
        expect(res.statusCode).toBe(200);
        const lineas = lineasCsv(res);
        expect(lineas.length).toBeGreaterThan(400);
        expect([...lineas].sort()).toEqual(referenciaEvaluaciones());
        expect(mockEstado.cliente.consultas.every(c => c.maxIn <= 150)).toBe(true);
    });
    test('orden estable: más recientes primero (independiente del orden físico)', async () => {
        const a = lineasCsv(await llamar(reportes, '/evaluaciones/exportar', { temporada: '2026' }));
        mockEstado.cliente = crearPostgrestLimitado({ ...DATOS, evaluaciones: [...DATOS.evaluaciones].reverse(), rodeos: [...DATOS.rodeos].reverse() });
        const b = lineasCsv(await llamar(reportes, '/evaluaciones/exportar', { temporada: '2026' }));
        expect(b).toEqual(a);
    });
    test('año sin rodeos: CSV solo con encabezado (ausencia real, no error)', async () => {
        const res = await llamar(reportes, '/evaluaciones/exportar', { temporada: '2019' });
        expect(res.statusCode).toBe(200);
        expect(lineasCsv(res)).toEqual([]);
    });
    test.each(['rodeos', 'evaluaciones', 'evaluacion_casos', 'asignaciones'])('fallo en %s (incluida una página intermedia) → 500 y SIN archivo', async (tabla) => {
        let vistas = 0;
        mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === tabla && ++vistas === (tabla === 'rodeos' ? 1 : 2) });
        const res = await llamar(reportes, '/evaluaciones/exportar', { temporada: '2026' });
        expect(res.statusCode).toBe(500);
        expect(res.enviado).toBeNull();
        expect(res.cuerpo.error).toMatch(new RegExp(`^No se pudo generar la exportación de evaluaciones: ${tabla}: .*fetch failed.*No se generó ningún archivo`));
    });
});

// ─── CSV Jurados ───────────────────────────────────────────────────────────
function referenciaJurados() {
    const rodeoMap = new Map(DATOS.rodeos.map(r => [r.id, r]));
    const usu = new Map(DATOS.usuarios_pagados.map(u => [u.id, u]));
    const nota = new Map(DATOS.notas_rodeo.map(n => [n.asignacion_id, n]));
    return DATOS.asignaciones.filter(a => a.estado === 'activo' && a.estado_designacion !== null && a.estado_designacion !== 'rechazado' && a.tipo_persona === 'jurado' && a.usuario_pagado_id)
        .map(a => {
            const u = usu.get(a.usuario_pagado_id), r = rodeoMap.get(a.rodeo_id), n = nota.get(a.id);
            const resp = DATOS.evaluacion_respuestas_jurado.filter(x => x.asignacion_id === a.id);
            const q = (v) => (v == null ? '' : String(v));
            return [q(u.nombre_completo), q(u.rut), q(a.categoria_aplicada), r.club, r.asociacion, r.fecha, n ? n.nota.toFixed(2) : '', n ? n.puntaje_evaluacion : '',
                q(n?.calificacion_cualitativa), resp.filter(x => x.decision === 'acepta').length, resp.filter(x => x.decision === 'rechaza').length, q(n?.fuente)].join(';');
        }).sort();
}

describe('GET /reportes/jurados/exportar — CSV completo o ningún archivo', () => {
    test('año 2026: todas las asignaciones de jurado vigentes con nota y respuestas = referencia', async () => {
        const res = await llamar(reportes, '/jurados/exportar', { temporada: '2026' });
        expect(res.statusCode).toBe(200);
        const lineas = lineasCsv(res);
        expect(lineas.length).toBeGreaterThan(400);
        expect([...lineas].sort()).toEqual(referenciaJurados());
        expect(mockEstado.cliente.consultas.every(c => c.maxIn <= 150)).toBe(true);
    });
    test('Categoría = la aplicada en cada designación (histórica), no la actual de la persona', async () => {
        const res = await llamar(reportes, '/jurados/exportar', { temporada: '2026' });
        const usu = new Map(DATOS.usuarios_pagados.map(u => [u.id, u]));
        const cambiadas = DATOS.asignaciones.filter(a => a.tipo_persona === 'jurado' && a.usuario_pagado_id && usu.get(a.usuario_pagado_id).categoria !== a.categoria_aplicada);
        expect(cambiadas.length).toBeGreaterThan(10);
        expect([...lineasCsv(res)].sort()).toEqual(referenciaJurados());   // la referencia usa categoria_aplicada
    });
    test.each(['rodeos', 'asignaciones', 'usuarios_pagados', 'notas_rodeo', 'evaluacion_respuestas_jurado'])('fallo en %s → 500 y SIN archivo', async (tabla) => {
        mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === tabla });
        const res = await llamar(reportes, '/jurados/exportar', { temporada: '2026' });
        expect(res.statusCode).toBe(500);
        expect(res.enviado).toBeNull();
        expect(res.cuerpo.error).toMatch(new RegExp(`^No se pudo generar la exportación de jurados: ${tabla}: .*fetch failed`));
    });
});

// ─── Dashboard de desempeño ────────────────────────────────────────────────
function referenciaDesempeno(desde, hasta) {
    const rodeoMap = new Map(DATOS.rodeos.map(r => [r.id, r]));
    const nota = new Map(DATOS.notas_rodeo.map(n => [n.asignacion_id, n.nota]));
    const porPersona = {};
    DATOS.asignaciones.filter(a => a.estado === 'activo' && a.estado_designacion !== 'rechazado' && a.usuario_pagado_id)
        .filter(a => { const f = rodeoMap.get(a.rodeo_id).fecha; return f >= desde && f <= hasta; })
        .forEach(a => {
            const k = a.usuario_pagado_id + '::' + a.tipo_persona;
            const p = porPersona[k] = porPersona[k] || { salidas: 0, notas: [] };
            p.salidas++;
            if (nota.has(a.id)) p.notas.push(BigInt(Math.round(nota.get(a.id) * 10)));
        });
    const out = {};
    for (const [k, p] of Object.entries(porPersona)) {
        out[k] = { salidas: p.salidas, evaluaciones: p.notas.length,
            promedio_nota: p.notas.length ? redondeoExacto(p.notas.reduce((s, n) => s + n, 0n), BigInt(p.notas.length) * 10n, 2) : null };
    }
    return out;
}

describe('GET /dashboard/desempeno — notas completas, personas inactivas en lo histórico', () => {
    test('año 2026: cada persona (activa o inactiva, incluido cambio de función) = referencia exacta', async () => {
        const res = await llamar(dashboard, '/desempeno', { año: '2026' });
        expect(res.statusCode).toBe(200);
        const ref = referenciaDesempeno('2026-01-01', '2026-12-31');
        const obtenido = {};
        res.cuerpo.ranking_salidas.forEach(u => { obtenido[u.id + '::' + u.tipo] = { salidas: u.salidas, evaluaciones: u.evaluaciones, promedio_nota: u.promedio_nota }; });
        expect(obtenido).toEqual(ref);
        expect(res.cuerpo.resumen.total_notas).toBeGreaterThan(400);                 // antes: 0 (consulta de notas fallida e ignorada)
        const inactivos = res.cuerpo.ranking_salidas.filter(u => u.activo === false);
        expect(inactivos.length).toBeGreaterThan(3);                                // antes: excluidos
        expect(res.cuerpo.ranking_salidas.some(u => u.nombre === 'EX JURADO HOY DR' && u.tipo === 'jurado')).toBe(true);
        expect(mockEstado.cliente.consultas.every(c => c.maxIn <= 150)).toBe(true);
    });
    test('resumen: totales y promedio general exactos sobre todas las notas del período', async () => {
        const res = await llamar(dashboard, '/desempeno', { año: '2026' });
        const ref = referenciaDesempeno('2026-01-01', '2026-12-31');
        const todas = DATOS.asignaciones.filter(a => a.estado === 'activo' && a.estado_designacion !== 'rechazado' && a.usuario_pagado_id)
            .map(a => DATOS.notas_rodeo.find(n => n.asignacion_id === a.id)).filter(Boolean).map(n => BigInt(Math.round(n.nota * 10)));
        expect(res.cuerpo.resumen.total_usuarios).toBe(Object.keys(ref).length);
        expect(res.cuerpo.resumen.total_salidas).toBe(Object.values(ref).reduce((s, p) => s + p.salidas, 0));
        expect(res.cuerpo.resumen.total_notas).toBe(todas.length);
        expect(res.cuerpo.resumen.promedio_nota_general).toBe(redondeoExacto(todas.reduce((s, n) => s + n, 0n), BigInt(todas.length) * 10n, 2));
    });
    test('dotación activa (sin_salidas): solo personas HOY activas; nunca una inactiva', async () => {
        const res = await llamar(dashboard, '/desempeno', { año: '2026' });
        const nombres = res.cuerpo.sin_salidas.map(u => u.nombre);
        expect(nombres).toContain('JURADO SIN SALIDAS');
        expect(nombres).not.toContain('INACTIVO SIN SALIDAS');
        const activosIds = new Set(DATOS.usuarios_pagados.filter(u => u.activo).map(u => u.id));
        expect(res.cuerpo.sin_salidas.every(u => activosIds.has(u.id))).toBe(true);
    });
    test('promedio en el límite de redondeo: 5,1 / 5,2 / 5,2 / 5,2 → 5,18 (antes 5,17 según el orden)', async () => {
        const D = generar();
        const u = { id: 'zz000000-0000-4000-8000-000000000000', nombre_completo: 'LIMITE', categoria: 'A', tipo_persona: 'jurado', activo: true };
        D.usuarios_pagados.push(u);
        [5.1, 5.2, 5.2, 5.2].forEach((n, i) => {
            const a = { id: `zza${i}0000-0000-4000-8000-000000000000`, rodeo_id: D.rodeos[i].id, usuario_pagado_id: u.id, tipo_persona: 'jurado', estado: 'activo', estado_designacion: 'aceptado', categoria_aplicada: 'A' };
            D.asignaciones.push(a); D.notas_rodeo.push({ id: `zzn${i}0000-0000-4000-8000-000000000000`, asignacion_id: a.id, nota: n });
        });
        mockEstado.cliente = crearPostgrestLimitado(D);
        const res = await llamar(dashboard, '/desempeno', { año: '2026' });
        expect(res.cuerpo.ranking_salidas.find(x => x.id === u.id).promedio_nota).toBe(5.18);
    });
    test('filtro tipo=jurado: incluye a quien hoy es delegado pero ejerció como jurado; no a los delegados', async () => {
        const res = await llamar(dashboard, '/desempeno', { año: '2026', tipo: 'jurado' });
        expect(res.cuerpo.ranking_salidas.every(u => u.tipo === 'jurado')).toBe(true);
        expect(res.cuerpo.ranking_salidas.some(u => u.nombre === 'EX JURADO HOY DR')).toBe(true);
        expect(res.cuerpo.sin_salidas.some(u => u.nombre === 'EX JURADO HOY DR')).toBe(false);
    });
    test('alertas de sobre/subutilización: solo personas activas; umbral con el promedio de las ACTIVAS de su categoría', async () => {
        const res = await llamar(dashboard, '/desempeno', { año: '2026' });
        const stats = res.cuerpo.ranking_salidas;
        const inactivos = new Set(stats.filter(u => u.activo === false).map(u => u.nombre));
        const operativas = res.cuerpo.alertas.filter(x => x.tipo === 'sobreutilizado' || x.tipo === 'subutilizado');
        expect(operativas.length).toBeGreaterThan(0);
        expect(operativas.some(x => inactivos.has(x.nombre))).toBe(false);
        for (const x of operativas) {
            const act = stats.filter(u => u.activo !== false && u.categoria === x.categoria);
            const prom = Math.round(Number((act.reduce((s2, u) => s2 + u.salidas, 0) / act.length * 10).toPrecision(12))) / 10;
            expect(x.promedio_cat).toBe(prom);
        }
        // Los indicadores históricos sí incluyen a las inactivas.
        expect(inactivos.size).toBeGreaterThan(0);
        expect(res.cuerpo.metodologia.alertas_operativas).toMatch(/solo personas activas/);
        expect(res.cuerpo.metodologia.categoria).toMatch(/ACTUAL/);
    });
    test.each(['asignaciones', 'usuarios_pagados', 'notas_rodeo'])('fallo en %s → 500 con el motivo (nunca "0 notas")', async (tabla) => {
        mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === tabla });
        const res = await llamar(dashboard, '/desempeno', { año: '2026' });
        expect(res.statusCode).toBe(500);
        expect(res.cuerpo.error).toMatch(new RegExp(`${tabla}.*fetch failed`));
        expect(res.cuerpo.resumen).toBeUndefined();
    });
});

// ─── Rodeos: filtros compartidos, exportación y contadores ─────────────────
const conEstadoJurado = (estado) => new Set(DATOS.asignaciones.filter(a => a.tipo_persona === 'jurado' && a.estado === 'activo'
    && (estado === 'aceptado' ? (a.estado_designacion === 'aceptado' || a.estado_designacion === null) : a.estado_designacion === estado)).map(a => a.rodeo_id));
const refRodeos = (pred) => DATOS.rodeos.filter(r => activos(r) && pred(r))
    .sort((a, b) => b.fecha.localeCompare(a.fecha) || (a.id < b.id ? -1 : 1)).map(r => r.id);

describe('Rodeos — filtros con cientos de IDs: lectura completa, nunca vacía por error', () => {
    test('estado del jurado "aceptado" (> 390 rodeos): todos, en orden fecha desc / id asc', async () => {
        const s = conEstadoJurado('aceptado');
        const ref = refRodeos(r => s.has(r.id));
        expect(ref.length).toBeGreaterThan(390);
        const { rodeos } = await leerRodeosFiltrados({ estado_jurado: 'aceptado' }, 'id, fecha');
        expect(rodeos.map(r => r.id)).toEqual(ref);
        expect(mockEstado.cliente.consultas.every(c => c.maxIn <= 150)).toBe(true);
    });
    test('filtros por exclusión (video "sin") con cientos de IDs: se aplican en memoria', async () => {
        const conVideo = new Set(DATOS.rodeo_links.map(l => l.rodeo_id));
        expect(conVideo.size).toBeGreaterThan(200);
        const { rodeos } = await leerRodeosFiltrados({ video: 'sin' }, 'id, fecha');
        expect(rodeos.map(r => r.id)).toEqual(refRodeos(r => !conVideo.has(r.id)));
    });
    test('designaciones "aceptadas" + nota de comisión "con": intersección exacta', async () => {
        const acept = new Set(DATOS.asignaciones.filter(a => a.estado === 'activo' && (a.estado_designacion === 'aceptado' || a.estado_designacion === null)).map(a => a.rodeo_id));
        const conNota = new Set(DATOS.rodeo_notas_secundarias.filter(n => n.nota_comision !== null).map(n => n.rodeo_id));
        const { rodeos } = await leerRodeosFiltrados({ designacion_estado: 'aceptadas', nota_comision_estado: 'con' }, 'id, fecha');
        expect(rodeos.map(r => r.id)).toEqual(refRodeos(r => acept.has(r.id) && conNota.has(r.id)));
    });
    test('obtenerTodosLosIdsFiltrados (contadores / Priorizar) con el mismo filtro: completo', async () => {
        const s = conEstadoJurado('aceptado');
        const { ids } = await obtenerTodosLosIdsFiltrados({ estado_jurado: 'aceptado' });
        expect(ids).toEqual(refRodeos(r => s.has(r.id)));
    });
    test.each([['asignaciones', { estado_jurado: 'aceptado' }], ['rodeo_links', { video: 'con' }], ['rodeo_notas_secundarias', { nota_comision_estado: 'con' }], ['rodeos', {}]])(
        'fallo en la pre-consulta %s → error explícito (nunca "ningún rodeo")', async (tabla, q) => {
            mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === tabla });
            await expect(leerRodeosFiltrados(q, 'id, fecha')).rejects.toThrow(/fetch failed/);
        });

    test('GET /exportacion/rodeos con estado del jurado "aceptado": Excel con TODAS las filas (antes vacío)', async () => {
        const s = conEstadoJurado('aceptado');
        const ref = refRodeos(r => s.has(r.id));
        const res = await llamar(exportacion, '/rodeos', { estado_jurado: 'aceptado' });
        expect(res.statusCode).toBe(200);
        const wb = new ExcelJS.Workbook(); await wb.xlsx.load(res.buffer());
        const ws = wb.getWorksheet('Rodeos');
        expect(ws.rowCount - 1).toBe(ref.length);
        const clubes = []; for (let i = 2; i <= ws.rowCount; i++) clubes.push(ws.getRow(i).getCell(2).value);
        expect(clubes).toEqual(ref.map(id => DATOS.rodeos.find(r => r.id === id).club));
    });
    test('GET /exportacion/rodeos: fallo en un filtro → 500 y SIN archivo', async () => {
        mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === 'asignaciones' });
        const res = await llamar(exportacion, '/rodeos', { estado_jurado: 'aceptado' });
        expect(res.statusCode).toBe(500);
        expect(res.cuerpo.error).toMatch(/^Error al generar exportación: filtro estado jurado: .*fetch failed/);
        expect(res.buffer().length).toBe(0);
    });
    test('GET /rodeos/contadores-pendientes con filtro de cientos de rodeos: responde (antes 500)', async () => {
        const res = await llamar(rodeosRouter, '/contadores-pendientes', { estado_jurado: 'aceptado' });
        expect(res.statusCode).toBe(200);
        expect(res.cuerpo.total).toBe(conEstadoJurado('aceptado').size - DATOS.rodeos.filter(r => !activos(r) && conEstadoJurado('aceptado').has(r.id)).length);
    });
});

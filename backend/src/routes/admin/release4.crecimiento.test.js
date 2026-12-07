// ═════════════════════════════════════════════════════════════════════════
// Release 4 — Crecimiento de varias temporadas (2026-12-07).
//
// Producción (2026): el listado normal de Rodeos, reportes/evaluaciones,
// reportes/jurados, reportes/bonos-por-persona, el listado y la exportación
// de Análisis de Casos respondían HTTP 500 (`.in()` de cientos de IDs); el
// filtro "estado de respuesta" del listado mostraba 0 / 300 en vez de 7 / 380
// (error ignorado y corte en las 300 más recientes). Este archivo reproduce
// varias temporadas (miles de rodeos, asignaciones, evaluaciones, casos y
// notas) con los límites reales de PostgREST (fixture postgrestLimitado) y
// exige resultados completos y exactos, sin truncamientos ni duplicados, y
// errores explícitos ante fallos intermedios.
// ═════════════════════════════════════════════════════════════════════════
const mockEstado = { cliente: null };
jest.mock('../../config/supabase', () => ({ from: (t) => mockEstado.cliente.from(t) }));
jest.mock('../../middleware/auth', () => {
    const pasa = (q, r, n) => n();
    return { soloNoAnalista: pasa, soloNoComisionTecnica: pasa, soloNoMonitor: pasa, soloRolEvaluacion: () => pasa };
});
const { crearPostgrestLimitado } = require('../../services/__fixtures__/postgrestLimitado');
const { seleccionarPorCursor, seleccionarPaginado, seleccionarPorLotes } = require('../../services/consultaPorLotes');
const { leerPaginado } = require('../../services/informeGestion/cargaDatos');
const rodeosRouter = require('./rodeos');
const evaluacionesRouter = require('./evaluaciones');
const reportes = require('./reportes');
const resumenUsuario = require('../usuario/resumen');

jest.setTimeout(240000);

// ─── Datos: ~5 temporadas ──────────────────────────────────────────────────
function generar({ rodeos = 5000 } = {}) {
    let semilla = 777;
    const rnd = () => (semilla = (semilla * 1103515245 + 12345) % 2147483648) / 2147483648;
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    const uid = (p, i) => `${p}${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`.slice(0, 36);
    let seq = 0; const id = (p) => uid(p, ++seq);
    const T = { rodeos: [], asignaciones: [], usuarios_pagados: [], notas_rodeo: [], evaluaciones: [], evaluacion_casos: [], evaluacion_ciclos: [],
        evaluacion_respuestas_jurado: [], evaluacion_revisiones_comision: [], bonos_solicitados: [], administradores: [], rodeo_links: [], rodeo_notas_secundarias: [],
        rodeo_adjuntos: [], cartillas_jurado: [], cartillas_delegado: [], tipos_rodeo: [] };
    for (let i = 0; i < 4; i++) T.administradores.push({ id: uid('n', i), nombre_completo: `ANALISTA ${i}` });
    for (let i = 0; i < 120; i++) T.usuarios_pagados.push({ id: uid('j', i), nombre_completo: `JURADO ${String(i).padStart(3, '0')}`, codigo_interno: `J${i}`, rut: '',
        categoria: ['A', 'B', 'C'][i % 3], tipo_persona: i < 100 ? 'jurado' : 'delegado_rentado', activo: i % 11 !== 2 });
    const jur = T.usuarios_pagados.filter(u => u.tipo_persona === 'jurado'), del = T.usuarios_pagados.filter(u => u.tipo_persona !== 'jurado');
    const inicio = Date.UTC(2022, 3, 1);
    for (let i = 0; i < rodeos; i++) {
        const fecha = new Date(inicio + Math.floor(i * 0.35) * 86400000).toISOString().slice(0, 10);
        const r = { id: id('r'), club: pick(['CLUB NORTE', 'CLUB SUR', 'LOS ANDES', 'EL BOSQUE', 'PUREN', 'OSORNO']) + ' ' + (i % 97), asociacion: pick(['ÑUBLE', 'MAULE', 'TALCA', 'BIO BIO']),
            fecha, estado: rnd() < 0.03 ? 'anulado' : 'activo', tipo_rodeo_id: null, categoria_rodeo_id: null, temporada_id: null, origen: 'manual', duracion_dias: 1, tipo_rodeo_nombre: 'Provincial' };
        T.rodeos.push(r);
        const a = { id: id('a'), rodeo_id: r.id, usuario_pagado_id: pick(jur).id, tipo_persona: 'jurado', estado: rnd() < 0.04 ? 'anulado' : 'activo',
            estado_designacion: pick(['aceptado', 'aceptado', null, 'pendiente', 'rechazado']), publicado: rnd() < 0.97, nombre_importado: null, created_at: `${fecha}T10:00:00Z`, categoria_aplicada: 'B' };
        T.asignaciones.push(a);
        T.asignaciones.push({ id: id('a'), rodeo_id: r.id, usuario_pagado_id: pick(del).id, tipo_persona: 'delegado_rentado', estado: 'activo', estado_designacion: 'aceptado',
            publicado: true, nombre_importado: null, created_at: `${fecha}T11:00:00Z`, categoria_aplicada: 'DR' });
        if (rnd() < 0.7) T.notas_rodeo.push({ id: id('m'), asignacion_id: a.id, nota: Math.round((4 + rnd() * 3) * 10) / 10, fuente: 'evaluacion_tecnica' });
        if (rnd() < 0.4) T.bonos_solicitados.push({ id: id('b'), asignacion_id: a.id, usuario_pagado_id: a.usuario_pagado_id, estado: pick(['aprobado', 'pendiente', 'rechazado', 'modificado']),
            monto_solicitado: 50000, monto_aprobado: rnd() < 0.5 ? 35000 : null, distancia_declarada: 300, created_at: `${fecha}T12:00:00Z`, observacion_admin: null });
        if (rnd() < 0.8) {
            const ev = { id: id('e'), rodeo_id: r.id, estado: pick(['publicado', 'cerrado', 'en_proceso', 'borrador']), created_at: `${fecha}T13:${String(i % 60).padStart(2, '0')}:00Z`,
                analista_id: rnd() < 0.8 ? pick(T.administradores).id : null, nota_final: 5.5, resultados_alterados: rnd() < 0.3, anulada: rnd() < 0.02, es_historica_importacion: rnd() < 0.02,
                puntaje_final: 30, fecha_decision_jefe: null };
            T.evaluaciones.push(ev);
            const ci = { id: id('c'), evaluacion_id: ev.id, numero_ciclo: 1, estado: pick(['abierto', 'cerrado', 'en_revision']), fecha_limite_respuesta: null, notificacion_enviada_at: null };
            T.evaluacion_ciclos.push(ci);
            const nCasos = Math.floor(rnd() * 3);
            for (let k = 0; k < nCasos; k++) {
                const caso = { id: id('k'), evaluacion_id: ev.id, ciclo_id: ci.id, tipo_caso: pick(['reglamentaria', 'interpretativa', 'informativo']), estado: 'resuelto', decision_analista: null, anulado: false };
                T.evaluacion_casos.push(caso);
                if (rnd() < 0.15) T.evaluacion_respuestas_jurado.push({ id: id('q'), caso_id: caso.id, asignacion_id: a.id, decision: pick(['acepta', 'rechaza']) });
            }
        }
    }
    return T;
}
const DATOS = generar();
const enSet = (arr) => new Set(arr);

function llamar(router, url, query = {}, usuario = { id: 'admin', tipo: 'administrador', rol_evaluacion: null }) {
    return new Promise((resolve, reject) => {
        const res = { statusCode: 200, headersSent: false, status(c) { this.statusCode = c; return this; }, json(p) { this.cuerpo = p; resolve(this); return this; },
            setHeader() {}, send(b) { this.enviado = b; resolve(this); return this; } };
        router({ method: 'GET', url: url + '?' + new URLSearchParams(query), originalUrl: url, path: url, query, params: {}, body: {}, headers: {}, usuario, get() { return undefined; } },
            res, (err) => (err ? reject(err) : resolve({ statusCode: 404 })));
    });
}
let errorConsola;
beforeAll(() => { errorConsola = jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterAll(() => errorConsola.mockRestore());
beforeEach(() => { mockEstado.cliente = crearPostgrestLimitado(DATOS); });

describe('volumen de varias temporadas', () => {
    test('5.000 rodeos, > 10.000 asignaciones, > 3.000 evaluaciones y casos, > 3.000 notas', () => {
        expect(DATOS.rodeos.length).toBe(5000);
        expect(DATOS.asignaciones.length).toBeGreaterThanOrEqual(10000);
        expect(DATOS.evaluaciones.length).toBeGreaterThan(3000);
        expect(DATOS.evaluacion_casos.length).toBeGreaterThan(3000);
        expect(DATOS.notas_rodeo.length).toBeGreaterThan(3000);
    });
});

// ─── Utilidades de paginación ──────────────────────────────────────────────
describe('seleccionarPorCursor (paginación por clave)', () => {
    test('10.000 filas: todas, en orden, sin duplicados; count exacto', async () => {
        const filas = Array.from({ length: 10000 }, (_, i) => ({ id: `x${String(i).padStart(6, '0')}`, v: i }));
        mockEstado.cliente = crearPostgrestLimitado({ t: filas });
        const r = await seleccionarPorCursor({ construirConsulta: (opc) => mockEstado.cliente.from('t').select('id, v', opc) });
        expect(r.map(f => f.id)).toEqual(filas.map(f => f.id));
    });
    test('datos borrados o insertados ENTRE páginas → error explícito, nunca un resultado incompleto en silencio (cursor y offset)', async () => {
        for (const leer of [
            (c) => seleccionarPorCursor({ construirConsulta: (opc) => c.from('t').select('id', opc) }),
            (c) => seleccionarPaginado({ construirConsulta: (opc) => c.from('t').select('id', opc), ordenarPor: 'id' })
        ]) {
            const tabla = Array.from({ length: 3000 }, (_, i) => ({ id: `x${String(i).padStart(6, '0')}` }));
            const base = crearPostgrestLimitado({ t: tabla });
            let consultas = 0;
            // Tras la 1.ª página se borran 50 filas ya leídas y se insertan 30 al final.
            const c = { from: (t) => { const q = base.from(t); const then = q.then.bind(q);
                q.then = (ok, ko) => then((r) => { if (++consultas === 1) { tabla.splice(0, 50); for (let k = 0; k < 30; k++) tabla.push({ id: `y${k}` }); } return ok(r); }, ko); return q; } };
            await expect(leer(c)).rejects.toThrow(/Resultado incompleto|datos cambiaron|datos modificados/);
        }
    });
    test('fallo en una página intermedia → error (nunca parcial)', async () => {
        const filas = Array.from({ length: 3000 }, (_, i) => ({ id: `x${String(i).padStart(6, '0')}` }));
        let n = 0;
        mockEstado.cliente = crearPostgrestLimitado({ t: filas }, { fallarEn: () => ++n === 3 });
        await expect(seleccionarPorCursor({ construirConsulta: (opc) => mockEstado.cliente.from('t').select('id', opc) })).rejects.toThrow(/fetch failed/);
    });
});

describe('seleccionarPorLotes: fila repetida entre páginas → error (antes se devolvía duplicada)', () => {
    test('una página que repite una fila ya leída', async () => {
        let llamada = 0;
        const fila = (i) => ({ id: `f${String(i).padStart(5, '0')}`, k: 'a' });
        const cliente = { from: () => {
            const q = { _rango: null, select() { return q; }, in() { return q; }, order() { return q; }, range(a, z) { q._rango = [a, z]; return q; },
                then(ok) { llamada++; const [a] = q._rango; const datos = Array.from({ length: a === 0 ? 900 : 200 }, (_, i) => fila(a === 0 ? i : i + 899)); return Promise.resolve({ data: datos, error: null, count: 1100 }).then(ok); } };
            return q; } };
        await expect(seleccionarPorLotes({ construirConsulta: (opc) => cliente.from('t').select('id', opc), columna: 'k', ids: ['a'], ordenarPor: 'id' }))
            .rejects.toThrow(/fila repetida/);
    });
});

describe('Informe de Gestión: leerPaginado no trunca en silencio', () => {
    test('al alcanzar el máximo de páginas lanza error', async () => {
        await expect(leerPaginado(() => Promise.resolve({ data: Array.from({ length: 1000 }, () => ({})), error: null })))
            .rejects.toThrow(/Resultado incompleto: se alcanzó el máximo de 50 páginas/);
    });
    test('menos de una página: devuelve todo', async () => {
        await expect(leerPaginado(() => Promise.resolve({ data: [{ a: 1 }], error: null }))).resolves.toEqual([{ a: 1 }]);
    });
});

// ─── Rodeos: listado normal, priorizado y contadores coherentes ────────────
const refRodeos = (pred) => DATOS.rodeos.filter(r => r.estado === 'activo' && pred(r))
    .sort((a, b) => b.fecha.localeCompare(a.fecha) || (a.id < b.id ? -1 : 1)).map(r => r.id);

describe('GET /rodeos — listado normal con filtros de miles de rodeos', () => {
    const aceptado = enSet(DATOS.asignaciones.filter(a => a.tipo_persona === 'jurado' && a.estado === 'activo' && (a.estado_designacion === 'aceptado' || a.estado_designacion === null)).map(a => a.rodeo_id));
    test('estado del jurado "aceptado": total exacto y páginas = referencia (fecha desc, id asc), sin duplicados entre páginas', async () => {
        const ref = refRodeos(r => aceptado.has(r.id));
        expect(ref.length).toBeGreaterThan(2000);
        const vistos = [];
        for (const page of ['1', '2', '40']) {
            const r = await llamar(rodeosRouter, '/', { estado_jurado: 'aceptado', page, limit: '50' });
            expect(r.statusCode).toBe(200);
            expect(r.cuerpo.total).toBe(ref.length);
            const off = (parseInt(page) - 1) * 50;
            expect(r.cuerpo.data.map(x => x.id)).toEqual(ref.slice(off, off + 50));
            vistos.push(...r.cuerpo.data.map(x => x.id));
        }
        expect(new Set(vistos).size).toBe(vistos.length);
        expect(mockEstado.cliente.consultas.every(c => c.maxIn <= 150)).toBe(true);
    });
    test('búsqueda libre que coincide con miles de rodeos por jurado: se resuelve en memoria con la misma regla', async () => {
        const nombre = 'JURADO 01';   // JURADO 010…019 y 001: muchos rodeos
        const usuarios = enSet(DATOS.usuarios_pagados.filter(u => u.nombre_completo.toLowerCase().includes(nombre.toLowerCase())).map(u => u.id));
        const porJurado = enSet(DATOS.asignaciones.filter(a => a.estado === 'activo' && usuarios.has(a.usuario_pagado_id)).map(a => a.rodeo_id));
        expect(porJurado.size).toBeGreaterThan(390);
        const ref = refRodeos(r => r.club.toLowerCase().includes('jurado 01') || r.asociacion.toLowerCase().includes('jurado 01') || porJurado.has(r.id));
        const r = await llamar(rodeosRouter, '/', { buscar: nombre, page: '3', limit: '25' });
        expect(r.statusCode).toBe(200);
        expect(r.cuerpo.total).toBe(ref.length);
        expect(r.cuerpo.data.map(x => x.id)).toEqual(ref.slice(50, 75));
    });
    test('sin filtros: paginación en la base con orden único (fecha desc, id asc)', async () => {
        const ref = refRodeos(() => true);
        const r = await llamar(rodeosRouter, '/', { page: '7', limit: '50' });
        expect(r.cuerpo.total).toBe(ref.length);
        expect(r.cuerpo.data.map(x => x.id)).toEqual(ref.slice(300, 350));
    });
    test('listado normal, priorizado y contadores usan la misma selección (mismo total)', async () => {
        const normal = await llamar(rodeosRouter, '/', { estado_jurado: 'aceptado', page: '1', limit: '10' });
        const prior = await llamar(rodeosRouter, '/', { estado_jurado: 'aceptado', priorizar_pendientes: 'true', page: '1', limit: '10' });
        const cont = await llamar(rodeosRouter, '/contadores-pendientes', { estado_jurado: 'aceptado' });
        expect(prior.cuerpo.total).toBe(normal.cuerpo.total);
        expect(cont.cuerpo.total).toBe(normal.cuerpo.total);
    });
    test('fallo en una página intermedia de la lectura → 500 explícito', async () => {
        let n = 0;
        mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === 'rodeos' && ++n === 4 });
        const r = await llamar(rodeosRouter, '/', { estado_jurado: 'aceptado', page: '1', limit: '50' });
        expect(r.statusCode).toBe(500);
        expect(r.cuerpo.error).toMatch(/fetch failed/);
    });
});

// ─── Análisis de Casos: listado y exportación ─────────────────────────────
describe('GET /evaluaciones — listado y filtros con miles de evaluaciones', () => {
    const vigentes = DATOS.evaluaciones.filter(e => !e.anulada && !e.es_historica_importacion);
    const orden = (arr) => [...arr].sort((a, b) => b.created_at.localeCompare(a.created_at) || (a.id < b.id ? -1 : 1));
    test('filtro de fechas de varias temporadas: total y página exactos (antes HTTP 500)', async () => {
        const enRango = enSet(DATOS.rodeos.filter(r => r.fecha >= '2023-01-01' && r.fecha <= '2025-12-31').map(r => r.id));
        const ref = orden(vigentes.filter(e => enRango.has(e.rodeo_id)));
        expect(ref.length).toBeGreaterThan(390);
        const r = await llamar(evaluacionesRouter, '/', { fecha_desde: '2023-01-01', fecha_hasta: '2025-12-31', page: '5', limit: '20' });
        expect(r.statusCode).toBe(200);
        expect(r.cuerpo.total).toBe(ref.length);
        expect(r.cuerpo.evaluaciones.map(e => e.id)).toEqual(ref.slice(80, 100).map(e => e.id));
        expect(mockEstado.cliente.consultas.every(c => c.maxIn <= 150)).toBe(true);
    });
    test('estado de respuesta: considera TODAS las evaluaciones (antes solo las 300 más recientes)', async () => {
        const conResp = enSet(DATOS.evaluacion_respuestas_jurado.map(q => DATOS.evaluacion_casos.find(k => k.id === q.caso_id).evaluacion_id));
        const refCon = vigentes.filter(e => conResp.has(e.id)), refSin = vigentes.filter(e => !conResp.has(e.id));
        expect(refSin.length).toBeGreaterThan(300);
        const con = await llamar(evaluacionesRouter, '/', { respuesta_estado: 'con_respuestas', page: '1', limit: '20' });
        const sin = await llamar(evaluacionesRouter, '/', { respuesta_estado: 'sin_respuestas', page: '1', limit: '20' });
        expect(con.cuerpo.total).toBe(refCon.length);
        expect(sin.cuerpo.total).toBe(refSin.length);
    });
    test('búsqueda por nombre de jurado con miles de rodeos (antes or(rodeo_id.in.(…)) sin límite)', async () => {
        const usuarios = enSet(DATOS.usuarios_pagados.filter(u => u.nombre_completo.includes('JURADO 00')).map(u => u.id));
        const rodeos = enSet(DATOS.asignaciones.filter(a => a.tipo_persona === 'jurado' && a.estado === 'activo' && usuarios.has(a.usuario_pagado_id)).map(a => a.rodeo_id));
        const ref = vigentes.filter(e => rodeos.has(e.rodeo_id));
        const r = await llamar(evaluacionesRouter, '/', { buscar: 'JURADO 00', page: '1', limit: '20' });
        expect(r.statusCode).toBe(200);
        expect(r.cuerpo.total).toBe(ref.length);
    });
    test('fallo en el enriquecimiento (casos) → 500 (antes: resumen de faltas vacío en silencio)', async () => {
        mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === 'evaluacion_casos' });
        const r = await llamar(evaluacionesRouter, '/', { page: '1', limit: '20' });
        expect(r.statusCode).toBe(500);
        expect(r.cuerpo.error).toMatch(/evaluacion_casos: .*fetch failed/);
    });
});

// ─── Reportes ──────────────────────────────────────────────────────────────
describe('reportes/bonos-por-persona — miles de bonos y asignaciones', () => {
    test('filtro de fechas de varias temporadas: total y montos exactos (antes HTTP 500)', async () => {
        const asig = new Map(DATOS.asignaciones.map(a => [a.id, a]));
        const rod = new Map(DATOS.rodeos.map(r => [r.id, r]));
        const ref = DATOS.bonos_solicitados.filter(b => { const a = asig.get(b.asignacion_id); const f = rod.get(a.rodeo_id).fecha; return a.estado === 'activo' && a.estado_designacion !== 'rechazado' && f >= '2023-01-01' && f <= '2025-12-31'; });   // decisión 2026-12-07: sin rechazadas
        expect(ref.length).toBeGreaterThan(390);
        const r = await llamar(reportes, '/bonos-por-persona', { fecha_desde: '2023-01-01', fecha_hasta: '2025-12-31' });
        expect(r.statusCode).toBe(200);
        expect(r.cuerpo.resumen.total).toBe(ref.length);
        const aprob = ref.filter(b => ['aprobado', 'modificado'].includes(b.estado));
        expect(r.cuerpo.resumen.monto_aprobado_total).toBe(aprob.reduce((s, b) => s + (b.monto_aprobado || b.monto_solicitado || 0), 0));
        expect(new Set(r.cuerpo.data.map(b => b.id)).size).toBe(r.cuerpo.data.length);
        expect(r.cuerpo.data[0].asignaciones.rodeos.fecha).toBeDefined();
    });
    test('fallo al leer bonos → 500', async () => {
        mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === 'bonos_solicitados' });
        const r = await llamar(reportes, '/bonos-por-persona', { fecha_desde: '2023-01-01' });
        expect(r.statusCode).toBe(500);
    });
});

describe('Portal del Jurado — "Mi desempeño" con miles de asignaciones de pares', () => {
    test('promedio de categoría exacto sobre todas las notas de los pares activos (antes `.in()` creciente y errores ignorados)', async () => {
        const yo = DATOS.usuarios_pagados.find(u => u.tipo_persona === 'jurado' && u.activo && u.categoria === 'B');
        const pares = enSet(DATOS.usuarios_pagados.filter(u => u.activo && u.tipo_persona === 'jurado' && u.categoria === 'B').map(u => u.id));
        const asigs = DATOS.asignaciones.filter(a => a.estado === 'activo' && a.publicado === true && pares.has(a.usuario_pagado_id) && a.estado_designacion !== 'rechazado');
        expect(asigs.length).toBeGreaterThan(390);
        const ids = enSet(asigs.map(a => a.id));
        const notas = DATOS.notas_rodeo.filter(n => ids.has(n.asignacion_id)).map(n => BigInt(Math.round(n.nota * 10)));
        const num = notas.reduce((s, n) => s + n, 0n), den = BigInt(notas.length) * 10n;
        const esperado = Number((num * 100n * 2n + den) / (den * 2n)) / 100;
        const r = await llamar(resumenUsuario, '/desempeno', {}, { id: yo.id, tipo_persona: 'jurado' });
        expect(r.statusCode).toBe(200);
        expect(r.cuerpo.promedio_categoria).toBe(esperado);
        expect(mockEstado.cliente.consultas.every(c => c.maxIn <= 150)).toBe(true);
    });
    test.each(['evaluaciones', 'notas_rodeo', 'asignaciones'])('fallo en %s → 500 (nunca "sin promedio")', async (tabla) => {
        const yo = DATOS.usuarios_pagados.find(u => u.tipo_persona === 'jurado' && u.activo);
        mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === tabla });
        const r = await llamar(resumenUsuario, '/desempeno', {}, { id: yo.id, tipo_persona: 'jurado' });
        expect(r.statusCode).toBe(500);
    });
});

// ─── Reportes financieros por agrupación (hallazgo Release 4) ─────────────
describe('reportes por asociación / club / tipo / jurado — bonos con miles de asignaciones', () => {
    const asigRango = () => {
        const rod = new Map(DATOS.rodeos.map(r => [r.id, r]));
        return DATOS.asignaciones.filter(a => a.estado === 'activo' && rod.get(a.rodeo_id).fecha >= '2023-01-01' && rod.get(a.rodeo_id).fecha <= '2025-12-31');
    };
    const bonoDe = (ids, estados) => DATOS.bonos_solicitados.filter(b => ids.has(b.asignacion_id) && estados.includes(b.estado))
        .reduce((s, b) => s + (b.monto_aprobado || b.monto_solicitado || 0), 0);
    test.each(['/por-asociacion', '/por-club', '/por-tipo-rodeo', '/por-jurado'])('%s: bonos y pago base completos (antes bonos $0 en silencio)', async (ruta) => {
        const asigs = asigRango();
        expect(asigs.length).toBeGreaterThan(390);
        const ids = new Set(asigs.map(a => a.id));
        const r = await llamar(reportes, ruta, { fechaDesde: '2023-01-01', fechaHasta: '2025-12-31' });
        expect(r.statusCode).toBe(200);
        const totBono = r.cuerpo.data.reduce((s, x) => s + (x.total_bono_aprobado || 0), 0);
        // Decisión 2026-12-07: TODOS los reportes financieros excluyen las designaciones rechazadas.
        const pagables = new Set(asigs.filter(a => a.estado_designacion !== 'rechazado').map(a => a.id));
        expect(pagables.size).toBeLessThan(ids.size);                       // hay rechazadas en los datos
        const esperado = bonoDe(pagables, ['aprobado', 'modificado', 'aprobado_auto']);
        const baseEsperada = asigs.filter(a => pagables.has(a.id)).reduce((t, a) => t + (a.pago_base_calculado || 0), 0);
        expect(r.cuerpo.data.reduce((t, x) => t + (x.total_pago_base || 0), 0)).toBe(baseEsperada);
        expect(esperado).toBeGreaterThan(0);
        expect(totBono).toBe(esperado);
        expect(mockEstado.cliente.consultas.every(c => c.maxIn <= 150)).toBe(true);
    });
    test('fallo al leer bonos → 500 (nunca bonos en $0)', async () => {
        mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === 'bonos_solicitados' });
        const r = await llamar(reportes, '/por-asociacion', { fechaDesde: '2023-01-01', fechaHasta: '2025-12-31' });
        expect(r.statusCode).toBe(500);
        expect(r.cuerpo.error).toMatch(/bonos_solicitados: .*fetch failed/);
    });
});

describe('Decisión 2026-12-07 — designaciones rechazadas fuera de los cálculos financieros', () => {
    const { Writable } = require('stream');
    const ExcelJS = require('exceljs');
    const exportacion = require('./exportacion');
    const conPagos = () => {
        const D = generar({ rodeos: 600 });
        D.asignaciones.forEach((a, i) => { a.pago_base_calculado = 1000 + (i % 7); });
        return D;
    };
    test('detalle-asociacion: la rechazada se conserva como fila (historial) con montos 0 y marcada; no suma al total', async () => {
        const D = conPagos(); mockEstado.cliente = crearPostgrestLimitado(D);
        const r = await llamar(reportes, '/detalle-asociacion', { asociacion: 'MAULE' });
        expect(r.statusCode).toBe(200);
        const personas = r.cuerpo.data.flatMap(x => x.personas);
        const excl = personas.filter(p => p.excluido);
        expect(excl.length).toBeGreaterThan(0);
        expect(excl.every(p => p.pago_base === 0 && p.bono === 0)).toBe(true);
        for (const rd of r.cuerpo.data) expect(rd.total_pago_base).toBe(rd.personas.reduce((t, p) => t + p.pago_base, 0));
    });
    test('bonos-por-persona: no informa bonos de designaciones rechazadas', async () => {
        const D = conPagos(); mockEstado.cliente = crearPostgrestLimitado(D);
        const rech = new Set(D.asignaciones.filter(a => a.estado_designacion === 'rechazado').map(a => a.id));
        const deRech = D.bonos_solicitados.filter(b => rech.has(b.asignacion_id));
        expect(deRech.length).toBeGreaterThan(0);
        const r = await llamar(reportes, '/bonos-por-persona', {});
        expect(r.statusCode).toBe(200);
        const ids = new Set(r.cuerpo.data.map(b => b.id));
        expect(deRech.some(b => ids.has(b.id))).toBe(false);
        const activas = new Set(D.asignaciones.filter(a => a.estado === 'activo' && !rech.has(a.id)).map(a => a.id));
        expect(r.cuerpo.resumen.total).toBe(D.bonos_solicitados.filter(b => activas.has(b.asignacion_id) || (!rech.has(b.asignacion_id) && D.asignaciones.find(a => a.id === b.asignacion_id))).length);
    });
    test('Excel agregado por asociación: pago base y bonos solo de designaciones pagables', async () => {
        const D = conPagos(); mockEstado.cliente = crearPostgrestLimitado(D);
        const chunks = [];
        const res = new Writable({ write(c, e, cb) { chunks.push(Buffer.from(c)); cb(); } });
        Object.assign(res, { statusCode: 200, headersSent: false });
        res.setHeader = () => {}; res.status = (c) => { res.statusCode = c; return res; }; res.json = (p) => { res.cuerpo = p; return res; };
        await new Promise((ok, ko) => { res.on('finish', ok); exportacion({ method: 'GET', url: '/agregado?tipo=asociacion', originalUrl: '/agregado', query: { tipo: 'asociacion' }, params: {}, body: {}, headers: {}, usuario: { id: 'admin' }, get() {} }, res, ko); });
        const wb = new ExcelJS.Workbook(); await wb.xlsx.load(Buffer.concat(chunks));
        const ws = wb.worksheets[0]; const enc = ws.getRow(1).values; const ib = enc.indexOf('Total Pago Base');
        let base = 0; for (let i = 2; i <= ws.rowCount; i++) { const v = ws.getRow(i).getCell(ib).value; base += typeof v === 'number' ? v : Number(String(v ?? '0').replace(/[^0-9-]/g, '')) || 0; }
        const esperado = D.asignaciones.filter(a => a.estado === 'activo' && a.estado_designacion !== 'rechazado').reduce((t, a) => t + a.pago_base_calculado, 0);
        const conRech = D.asignaciones.filter(a => a.estado === 'activo').reduce((t, a) => t + a.pago_base_calculado, 0);
        expect(conRech).toBeGreaterThan(esperado);
        expect(base).toBe(esperado);
    });
});

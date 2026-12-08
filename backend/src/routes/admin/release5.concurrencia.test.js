// ═════════════════════════════════════════════════════════════════════════
// Release 5 — Concurrencia acumulada de varias peticiones simultáneas.
// Los límites por petición (4 lotes, 12 personas) se SUMAN entre usuarios;
// el tope global del proceso (LIMITE_GLOBAL_CONSULTAS_PARALELAS, 24) acota el
// total. Aquí se simulan 1, 5, 10 y 20 peticiones simultáneas sobre datos
// sintéticos de 5.000 rodeos, con latencia de red simulada, y se exige:
//   · resultados IDÉNTICOS a los de una petición aislada (nada se omite);
//   · consultas en curso dentro del tope global (paralelas) + secuenciales;
//   · sin bloqueos con paralelismo anidado; cupo liberado ante errores.
// Sin red real: no se prueba carga contra Supabase ni Render.
// ═════════════════════════════════════════════════════════════════════════
const mockEstado = { cliente: null };
jest.mock('../../config/supabase', () => ({ from: (t) => mockEstado.cliente.from(t) }));
jest.mock('../../middleware/auth', () => {
    const pasa = (q, r, n) => n();
    return { soloNoAnalista: pasa, soloNoComisionTecnica: pasa, soloNoMonitor: pasa, soloRolEvaluacion: () => pasa };
});
const fs = require('fs');
const { crearPostgrestLimitado } = require('../../services/__fixtures__/postgrestLimitado');
const { generar } = require('../../services/__fixtures__/temporadasSinteticas');
const { mapConcurrente, estadoCupoGlobal, reiniciarMaxCupoGlobal, LIMITE_GLOBAL_PARALELO } = require('../../services/consultaPorLotes');
const reportes = require('./reportes');
const rodeosRouter = require('./rodeos');
const evaluacionesRouter = require('./evaluaciones');

jest.setTimeout(600000);
const esperar = (ms) => new Promise(r => setTimeout(r, ms));

// Cliente con latencia simulada que cuenta las consultas EN CURSO.
function conLatencia(base, ms) {
    const est = { enCurso: 0, max: 0, total: 0 };
    const cliente = { from: (t) => {
        const q = base.from(t); const then = q.then.bind(q);
        q.then = async (ok, ko) => { est.enCurso++; est.total++; est.max = Math.max(est.max, est.enCurso); try { await esperar(ms); return await then(ok, ko); } finally { est.enCurso--; } };
        return q;
    } };
    return { cliente, est };
}
function llamar(router, url, query = {}) {
    return new Promise((resolve, reject) => {
        const res = { statusCode: 200, headersSent: false, status(c) { this.statusCode = c; return this; }, json(p) { this.cuerpo = p; resolve(this); return this; },
            setHeader() {}, send(b) { this.enviado = b; resolve(this); return this; } };
        router({ method: 'GET', url: url + '?' + new URLSearchParams(query), originalUrl: url, path: url, query, params: {}, body: {}, headers: {},
            usuario: { id: 'admin', tipo: 'administrador', rol_evaluacion: null }, get() { return undefined; } }, res, (err) => (err ? reject(err) : resolve({ statusCode: 404 })));
    });
}
let errorConsola;
beforeAll(() => { errorConsola = jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterAll(() => errorConsola.mockRestore());

describe('tope global de tareas paralelas', () => {
    test(`10 llamadas simultáneas de 40 tareas con límite 8 → nunca más de ${LIMITE_GLOBAL_PARALELO} en curso; resultados en orden`, async () => {
        reiniciarMaxCupoGlobal();
        let enCurso = 0, max = 0;
        const llamadas = Array.from({ length: 10 }, (_, k) => mapConcurrente(Array.from({ length: 40 }, (_, i) => i), 8, async (i) => {
            enCurso++; max = Math.max(max, enCurso); await esperar(3); enCurso--; return k * 100 + i;
        }));
        const r = await Promise.all(llamadas);
        r.forEach((lista, k) => expect(lista).toEqual(Array.from({ length: 40 }, (_, i) => k * 100 + i)));
        expect(max).toBe(LIMITE_GLOBAL_PARALELO);
        expect(estadoCupoGlobal()).toMatchObject({ enUso: 0, enCola: 0, maxEnUso: LIMITE_GLOBAL_PARALELO });
    });
    test('paralelismo anidado (mapConcurrente dentro de mapConcurrente) con el cupo agotado: termina, sin bloqueo', async () => {
        const externas = Array.from({ length: 6 }, () => mapConcurrente(Array.from({ length: 30 }, (_, i) => i), 8, (i) =>
            mapConcurrente([1, 2, 3, 4], 4, async (x) => { await esperar(1); return i * 10 + x; })));
        const r = await Promise.race([Promise.all(externas), esperar(20000).then(() => 'BLOQUEO')]);
        expect(r).not.toBe('BLOQUEO');
        expect(r[0][2]).toEqual([21, 22, 23, 24]);
        expect(estadoCupoGlobal()).toMatchObject({ enUso: 0, enCola: 0 });
    });
    test('una tarea falla: el error se propaga, las tareas en curso terminan y el cupo se libera por completo', async () => {
        let enVuelo = 0, terminadasDespuesDelError = 0, falloOcurrio = false;
        await expect(mapConcurrente(Array.from({ length: 50 }, (_, i) => i), 8, async (i) => {
            enVuelo++;
            await esperar(i === 5 ? 1 : 10);
            enVuelo--;
            if (i === 5) { falloOcurrio = true; throw new Error('fallo simulado'); }
            if (falloOcurrio) terminadasDespuesDelError++;
            return i;
        })).rejects.toThrow('fallo simulado');
        expect(enVuelo).toBe(0);                       // ninguna consulta queda suelta al responder
        expect(terminadasDespuesDelError).toBeGreaterThan(0);
        expect(estadoCupoGlobal()).toMatchObject({ enUso: 0, enCola: 0 });
        await expect(mapConcurrente([1, 2, 3], 3, async (x) => x)).resolves.toEqual([1, 2, 3]);   // el proceso sigue sano
    });
    test('las lecturas secuenciales (límite 1) no usan ni esperan cupo', async () => {
        const bloqueo = mapConcurrente(Array.from({ length: LIMITE_GLOBAL_PARALELO * 2 }, (_, i) => i), LIMITE_GLOBAL_PARALELO * 2, () => esperar(40));
        await esperar(5);
        expect(estadoCupoGlobal().enUso).toBe(LIMITE_GLOBAL_PARALELO);
        const t0 = Date.now();
        await mapConcurrente([1, 2, 3], 1, async (x) => x);
        expect(Date.now() - t0).toBeLessThan(30);
        await bloqueo;
    });
});

describe('peticiones simultáneas sobre 5.000 rodeos (latencia simulada 15 ms por consulta)', () => {
    const DATOS = generar({ rodeos: 5000 });
    const desde = DATOS.rodeos[500].fecha, hasta = DATOS.rodeos[4500].fecha;
    const CASOS = [
        ['reportes/por-asociacion', reportes, '/por-asociacion', { fechaDesde: desde, fechaHasta: hasta }],
        ['reportes/bonos-por-persona', reportes, '/bonos-por-persona', { fecha_desde: desde, fecha_hasta: hasta }],
        ['rodeos (estado aceptado)', rodeosRouter, '/', { estado_jurado: 'aceptado', page: '2', limit: '50' }],
        ['analisis de casos (fechas)', evaluacionesRouter, '/', { fecha_desde: desde, fecha_hasta: hasta, page: '2', limit: '20' }],
    ];
    const salida = [];
    afterAll(() => { if (process.env.R5_CONCURRENCIA_SALIDA) fs.writeFileSync(process.env.R5_CONCURRENCIA_SALIDA, JSON.stringify(salida, null, 1)); });

    test.each(CASOS)('%s: 1, 5, 10 y 20 peticiones simultáneas → resultados idénticos, consultas en curso acotadas', async (nombre, router, url, query) => {
        const referencia = await (async () => { mockEstado.cliente = crearPostgrestLimitado(DATOS); const r = await llamar(router, url, query); return JSON.stringify(r.cuerpo); })();
        let maxAislada = 0;
        for (const N of [1, 5, 10, 20]) {
            const { cliente, est } = conLatencia(crearPostgrestLimitado(DATOS), 15);
            mockEstado.cliente = cliente;
            reiniciarMaxCupoGlobal();
            if (global.gc) global.gc();
            const heap0 = process.memoryUsage().heapUsed; let heapMax = heap0;
            const muestreo = setInterval(() => { heapMax = Math.max(heapMax, process.memoryUsage().heapUsed); }, 5);
            const t0 = Date.now();
            const rs = await Promise.all(Array.from({ length: N }, () => llamar(router, url, query)));
            const ms = Date.now() - t0;
            clearInterval(muestreo);
            rs.forEach(r => { expect(r.statusCode).toBe(200); expect(JSON.stringify(r.cuerpo)).toBe(referencia); });
            // Las lecturas por lotes en paralelo (Release 5) nunca superan el tope
            // global. Algunas rutas ya tenían paralelismo propio ANTERIOR al
            // Release 5 (Promise.all de lecturas secuenciales), fuera del cupo:
            // ese parte crece con N, acotado por la concurrencia de una petición aislada.
            expect(estadoCupoGlobal().maxEnUso).toBeLessThanOrEqual(LIMITE_GLOBAL_PARALELO);
            if (N === 1) maxAislada = est.max;
            expect(est.max).toBeLessThanOrEqual(LIMITE_GLOBAL_PARALELO + N * maxAislada);
            expect(estadoCupoGlobal()).toMatchObject({ enUso: 0, enCola: 0 });
            salida.push({ caso: nombre, peticiones: N, ms, consultas: est.total, maxEnCurso: est.max, maxCupoGlobal: estadoCupoGlobal().maxEnUso, heapPicoMB: Math.round((heapMax - heap0) / 1048576) });
        }
    });

    test('20 peticiones simultáneas y una falla intermedia en bonos: solo esas peticiones fallan (500), el cupo se libera y las demás son exactas', async () => {
        mockEstado.cliente = crearPostgrestLimitado(DATOS);
        const referencia = JSON.stringify((await llamar(reportes, '/por-asociacion', { fechaDesde: desde, fechaHasta: hasta })).cuerpo);
        let n = 0;
        const { cliente } = conLatencia(crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === 'bonos_solicitados' && ++n === 7 }), 15);
        mockEstado.cliente = cliente;
        const rs = await Promise.all(Array.from({ length: 20 }, () => llamar(reportes, '/por-asociacion', { fechaDesde: desde, fechaHasta: hasta })));
        const fallidas = rs.filter(r => r.statusCode === 500), ok = rs.filter(r => r.statusCode === 200);
        expect(fallidas).toHaveLength(1);
        expect(ok).toHaveLength(19);
        ok.forEach(r => expect(JSON.stringify(r.cuerpo)).toBe(referencia));
        expect(estadoCupoGlobal()).toMatchObject({ enUso: 0, enCola: 0 });
    });
});

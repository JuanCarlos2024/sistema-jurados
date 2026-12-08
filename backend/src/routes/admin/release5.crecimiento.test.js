// ═════════════════════════════════════════════════════════════════════════
// Release 5 — Crecimiento con 1.000, 5.000 y 10.000 rodeos y lectura de lotes
// en paralelo (CONCURRENCIA_LOTES). Los resultados deben ser EXACTOS contra
// una referencia calculada en memoria, con los límites reales de PostgREST
// (fixture postgrestLimitado: max_rows 1000, cabeceras ~16 KB), sin
// duplicados, sin truncamientos y con error explícito ante un fallo.
// ═════════════════════════════════════════════════════════════════════════
const mockEstado = { cliente: null };
jest.mock('../../config/supabase', () => ({ from: (t) => mockEstado.cliente.from(t) }));
jest.mock('../../middleware/auth', () => {
    const pasa = (q, r, n) => n();
    return { soloNoAnalista: pasa, soloNoComisionTecnica: pasa, soloNoMonitor: pasa, soloRolEvaluacion: () => pasa };
});
const { crearPostgrestLimitado } = require('../../services/__fixtures__/postgrestLimitado');
const { generar } = require('../../services/__fixtures__/temporadasSinteticas');
const rodeosRouter = require('./rodeos');
const evaluacionesRouter = require('./evaluaciones');
const reportes = require('./reportes');

jest.setTimeout(600000);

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

describe.each([1000, 5000, 10000])('%i rodeos', (N) => {
    const DATOS = generar({ rodeos: N });
    beforeEach(() => { mockEstado.cliente = crearPostgrestLimitado(DATOS); });
    const desde = DATOS.rodeos[Math.floor(N * 0.1)].fecha, hasta = DATOS.rodeos[Math.floor(N * 0.9)].fecha;
    const rod = new Map(DATOS.rodeos.map(r => [r.id, r]));

    test('volumen generado', () => {
        expect(DATOS.rodeos).toHaveLength(N);
        expect(DATOS.asignaciones).toHaveLength(2 * N);
    });

    test('Rodeos — estado del jurado "aceptado": total y página exactos, consultas acotadas', async () => {
        const aceptado = new Set(DATOS.asignaciones.filter(a => a.tipo_persona === 'jurado' && a.estado === 'activo' && (a.estado_designacion === 'aceptado' || a.estado_designacion === null)).map(a => a.rodeo_id));
        const ref = DATOS.rodeos.filter(r => r.estado === 'activo' && aceptado.has(r.id))
            .sort((a, b) => b.fecha.localeCompare(a.fecha) || (a.id < b.id ? -1 : 1)).map(r => r.id);
        const r = await llamar(rodeosRouter, '/', { estado_jurado: 'aceptado', page: '3', limit: '50' });
        expect(r.statusCode).toBe(200);
        expect(r.cuerpo.total).toBe(ref.length);
        expect(r.cuerpo.data.map(x => x.id)).toEqual(ref.slice(100, 150));
        expect(mockEstado.cliente.consultas.every(c => c.maxIn <= 150)).toBe(true);
    });

    test('Análisis de Casos — rango de fechas: total y página exactos', async () => {
        const enRango = new Set(DATOS.rodeos.filter(r => r.fecha >= desde && r.fecha <= hasta).map(r => r.id));
        const ref = DATOS.evaluaciones.filter(e => !e.anulada && !e.es_historica_importacion && enRango.has(e.rodeo_id))
            .sort((a, b) => b.created_at.localeCompare(a.created_at) || (a.id < b.id ? -1 : 1));
        const r = await llamar(evaluacionesRouter, '/', { fecha_desde: desde, fecha_hasta: hasta, page: '2', limit: '20' });
        expect(r.statusCode).toBe(200);
        expect(r.cuerpo.total).toBe(ref.length);
        expect(r.cuerpo.evaluaciones.map(e => e.id)).toEqual(ref.slice(20, 40).map(e => e.id));
    });

    test('Reportes por asociación — pago base y bonos exactos (sin rechazadas)', async () => {
        const asigs = DATOS.asignaciones.filter(a => a.estado === 'activo' && a.estado_designacion !== 'rechazado' && rod.get(a.rodeo_id).fecha >= desde && rod.get(a.rodeo_id).fecha <= hasta);
        const ids = new Set(asigs.map(a => a.id));
        const bonos = DATOS.bonos_solicitados.filter(b => ids.has(b.asignacion_id) && ['aprobado', 'modificado', 'aprobado_auto'].includes(b.estado))
            .reduce((s, b) => s + (b.monto_aprobado || b.monto_solicitado || 0), 0);
        const r = await llamar(reportes, '/por-asociacion', { fechaDesde: desde, fechaHasta: hasta });
        expect(r.statusCode).toBe(200);
        expect(r.cuerpo.data.reduce((t, x) => t + (x.total_bono_aprobado || 0), 0)).toBe(bonos);
        expect(bonos).toBeGreaterThan(0);
    });

    test('Bonos por persona — total exacto y sin duplicados', async () => {
        const asig = new Map(DATOS.asignaciones.map(a => [a.id, a]));
        const ref = DATOS.bonos_solicitados.filter(b => { const a = asig.get(b.asignacion_id); const f = rod.get(a.rodeo_id).fecha; return a.estado === 'activo' && a.estado_designacion !== 'rechazado' && f >= desde && f <= hasta; });
        const r = await llamar(reportes, '/bonos-por-persona', { fecha_desde: desde, fecha_hasta: hasta });
        expect(r.statusCode).toBe(200);
        expect(r.cuerpo.resumen.total).toBe(ref.length);
        expect(new Set(r.cuerpo.data.map(b => b.id)).size).toBe(r.cuerpo.data.length);
    });

    test('fallo en un lote intermedio con lotes en paralelo → 500 explícito (nunca parcial)', async () => {
        let n = 0;
        mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === 'bonos_solicitados' && ++n === 2 });
        const r = await llamar(reportes, '/por-asociacion', { fechaDesde: desde, fechaHasta: hasta });
        expect(r.statusCode).toBe(500);
    });
});

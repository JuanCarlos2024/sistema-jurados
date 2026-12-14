// FASE 2.6 — Comparativa "Colleras completas" (temporada actual vs anterior) en el Reporte Fin de Semana.
// Workbook ExcelJS REAL escrito y releído. Solo fixtures/mocks, sin datos reales. El Reporte Directorio
// (mismo módulo, código NO tocado) debe quedar exactamente igual.
//
// Sin fake timers: usar jest.useFakeTimers() rompe el escritor de streams/zip de ExcelJS (zip corrupto) y
// cuelga zlib.deflateSync en otras partes del código. En su lugar, las fechas esperadas se calculan con el
// MISMO motor de fechas equivalentes (fechasEquivalentes.js) a partir de la fecha real de ejecución, para
// que el test no dependa de qué día corre la suite.
const { Writable } = require('stream');
const ExcelJS = require('exceljs');
const F = require('../../services/informeGestion/fechasEquivalentes');

jest.mock('../../config/supabase', () => ({ from: jest.fn() }));
jest.mock('../../services/colleras-completas', () => ({ obtenerCollerasCompletas: jest.fn() }));

const supabase = require('../../config/supabase');
const { obtenerCollerasCompletas } = require('../../services/colleras-completas');
const router = require('./reporte-deportivo');

const fmtFecha = iso => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const HOY = F.hoyChile(new Date());
const FECHA_OBJETIVO_HIST = F.desplazarFechaEquivalente(HOY, 1);   // fecha equivalente en la temporada anterior

let respuestas, llamadas;
function crearChain(tabla) {
    const chain = {};
    ['select', 'eq', 'neq', 'gte', 'lte', 'ilike', 'or', 'in', 'not', 'is', 'order', 'range', 'limit'].forEach(m => {
        chain[m] = (...args) => { llamadas.push({ tabla, m, args }); return chain; };
    });
    chain.then = (resolve, reject) => Promise.resolve(respuestas[tabla] || { data: [], error: null, count: 0 }).then(resolve, reject);
    return chain;
}

beforeEach(() => {
    llamadas = [];
    respuestas = {
        rodeos: { data: [], error: null, count: 0 },
        evaluaciones: { data: [], error: null },
        datos_monitor_rodeo: { data: [], error: null },
        asignaciones: { data: [], error: null },
        cartillas_jurado: { data: [], error: null },
        temporadas: { data: [{ id: 'T1', nombre: '2026-2027', fecha_inicio: '2026-04-01', fecha_fin: '2027-03-31', activa: true }], error: null },
        // `id` (PK real de ambas tablas): la lectura pagina de forma determinista por id (CLAUDE.md §2).
        historico_colleras_medicion: {
            data: [
                { id: 'h1', temporada: '2025-2026', fecha_medicion: F.addDays(FECHA_OBJETIVO_HIST, -14), total_colleras: 20, fecha_confirmada: true },
                { id: 'h2', temporada: '2025-2026', fecha_medicion: F.addDays(FECHA_OBJETIVO_HIST, -7), total_colleras: 28, fecha_confirmada: true },
                { id: 'h3', temporada: '2025-2026', fecha_medicion: FECHA_OBJETIVO_HIST, total_colleras: 34, fecha_confirmada: true },
                // Otra temporada, mucho más antigua: NO debe aparecer en la comparativa (solo actual vs 2025-2026)
                { id: 'h4', temporada: '2000-2001', fecha_medicion: F.addDays(FECHA_OBJETIVO_HIST, -14), total_colleras: 999, fecha_confirmada: true }
            ], error: null
        },
        colleras_completas_snapshots: {
            data: [
                { id: 's1', fecha_snapshot: F.addDays(HOY, -18) + 'T15:00:00Z', total_colleras: 25 },
                { id: 's2', fecha_snapshot: F.addDays(HOY, -10) + 'T15:00:00Z', total_colleras: 33 }
            ], error: null
        }
    };
    supabase.from.mockReset();
    supabase.from.mockImplementation(tabla => crearChain(tabla));
    obtenerCollerasCompletas.mockReset();
    obtenerCollerasCompletas.mockResolvedValue({
        filas: [{ caballo1: 'A', caballo2: 'B', sexoCriadero: 'M', ptj: 1, r: 1, c: 1, jinetes: 'X', zona: 'Sur', asociacion: 'ÑUBLE', zonaClasif: 'S' }],
        resumen: { totalCompletas: 41, zonaNorte: 5, centroNorte: 2, zonaCentro: 10, centroSur: 3, zonaSur: 26 }
    });
});

function crearResFake() {
    const chunks = [];
    const sink = new Writable({ write(chunk, enc, cb) { chunks.push(chunk); cb(); } });
    sink.headers = {}; sink.statusCode = 200;
    sink.setHeader = (k, v) => { sink.headers[k] = v; };
    sink.status = (c) => { sink.statusCode = c; return sink; };
    sink.json = (payload) => { sink.jsonBody = payload; return sink; };
    sink.getBuffer = () => Buffer.concat(chunks);
    return sink;
}
function llamar(ruta, query = {}) {
    return new Promise((resolve, reject) => {
        const req = { method: 'GET', url: ruta, originalUrl: ruta, query, params: {}, headers: {}, usuario: { id: 'admin-test' }, get() { return undefined; } };
        const res = crearResFake();
        const originalEnd = res.end.bind(res);
        res.end = (...args) => { originalEnd(...args); resolve(res); };
        const jsonOriginal = res.json;
        res.json = (p) => { jsonOriginal(p); resolve(res); return res; };
        router(req, res, (err) => err ? reject(err) : resolve(res));
    });
}
async function cargar(ruta, nombreHoja, query) {
    const res = await llamar(ruta, query);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.getBuffer());
    return { res, wb, ws: nombreHoja ? wb.getWorksheet(nombreHoja) : null };
}
function buscarFilaConValor(ws, col, valor, maxFila = 80) {
    for (let r = 1; r <= maxFila; r++) if (ws.getCell(r, col).value === valor) return r;
    return -1;
}
function textoCompletoHoja(ws) {
    const partes = [];
    ws.eachRow(row => row.eachCell({ includeEmpty: false }, cell => { if (typeof cell.value === 'string') partes.push(cell.value); }));
    return partes.join(' | ');
}

describe('FASE 2.6 — bloque comparativo numérico', () => {
    test('B/D: temporada actual, anterior, diferencia y variación (numéricas) y fecha efectiva de cada medición, sin la tabla de detalle', async () => {
        const { wb } = await cargar('/export-fin-semana', 'Colleras completas');
        const ws2 = wb.getWorksheet('Colleras completas');
        const filaComp = buscarFilaConValor(ws2, 1, 'COMPARATIVA ENTRE TEMPORADAS (A FECHA EQUIVALENTE)');
        expect(filaComp).toBeGreaterThan(0);
        expect(ws2.getCell(filaComp + 2, 1).value).toBe('Temporada 2026-2027');
        expect(ws2.getCell(filaComp + 2, 2).value).toBe(41);
        expect(ws2.getCell(filaComp + 3, 1).value).toBe('Temporada 2025-2026');
        expect(ws2.getCell(filaComp + 3, 2).value).toBe(34);   // medición exactamente en la fecha equivalente
        expect(ws2.getCell(filaComp + 4, 1).value).toBe('Diferencia');
        expect(ws2.getCell(filaComp + 4, 2).value).toBe(7);
        expect(ws2.getCell(filaComp + 4, 2).numFmt).toBe('+#,##0;-#,##0;0');
        expect(ws2.getCell(filaComp + 5, 1).value).toBe('Variación');
        expect(ws2.getCell(filaComp + 5, 2).value).toBeCloseTo(0.206, 10);   // +20,6 % (1 decimal)
        expect(ws2.getCell(filaComp + 5, 2).numFmt).toBe('+0.0 %;-0.0 %;0.0 %');
        // Fecha efectiva de cada medición (celda de fecha dd/mm/yyyy; ExcelJS la relee como Date UTC)
        const iso = v => (v instanceof Date ? v.toISOString().slice(0, 10) : v);
        expect(iso(ws2.getCell(filaComp + 2, 3).value)).toBe(HOY);
        expect(iso(ws2.getCell(filaComp + 3, 3).value)).toBe(FECHA_OBJETIVO_HIST);
        // Se escribe 'dd\/mm\/yyyy' (barra literal); el lector de ExcelJS la devuelve sin la barra invertida.
        expect(ws2.getCell(filaComp + 2, 3).numFmt).toMatch(/^dd\\?\/mm\\?\/yyyy$/);
        expect(ws2.getCell(filaComp + 6, 1).value).toContain(`Medición actual: ${fmtFecha(HOY)}.`);

        // En Reporte Fin de Semana esta hoja NO lleva la tabla completa de colleras (exclusiva de /export-directorio).
        expect(buscarFilaConValor(ws2, 1, 'CABALLO 1')).toBe(-1);
    });

    test('G: solo se comparan 2 temporadas (2026-2027 y 2025-2026); temporadas más antiguas no aparecen en ningún lado de la hoja', async () => {
        const { ws } = await cargar('/export-fin-semana', 'Colleras completas');
        const texto = textoCompletoHoja(ws);
        expect(texto).toContain('2026-2027');
        expect(texto).toContain('2025-2026');
        expect(texto).not.toContain('2000-2001');
        expect(texto).not.toContain('999');   // el valor de la temporada excluida tampoco se filtra
    });

    test('C/H (corrección posterior: sin gráficos): NUNCA se incrusta ninguna imagen en esta hoja, con o sin datos de comparativa', async () => {
        const { wb } = await cargar('/export-fin-semana', 'Colleras completas');
        const ws2 = wb.getWorksheet('Colleras completas');
        expect(ws2.getImages().length).toBe(0);
        expect(wb.model.media.length).toBe(0);
    });

    test('sin histórico ni snapshots (solo el dato en vivo de hoy): "sin dato histórico comparable" en texto, sin gráfico, sin tabla, no revienta', async () => {
        respuestas.historico_colleras_medicion = { data: [], error: null };
        respuestas.colleras_completas_snapshots = { data: [], error: null };
        const { res, ws } = await cargar('/export-fin-semana', 'Colleras completas');
        expect(res.statusCode).toBe(200);
        const texto = textoCompletoHoja(ws);
        expect(texto).toContain('Sin dato histórico comparable');
        expect(ws.getImages().length).toBe(0);
        expect(buscarFilaConValor(ws, 1, 'CABALLO 1')).toBe(-1);
    });

    test('I/J (corrección posterior): sin ningún dato (ni actual, ni histórico, ni snapshots): 200, bloque comparativo con "—", sin tabla, cero gráficos', async () => {
        obtenerCollerasCompletas.mockResolvedValue({
            filas: [{ caballo1: 'A', caballo2: 'B', sexoCriadero: 'M', ptj: 1, r: 1, c: 1, jinetes: 'X', zona: 'Sur', asociacion: 'ÑUBLE', zonaClasif: 'S' }],
            resumen: { totalCompletas: null, zonaNorte: null, centroNorte: null, zonaCentro: null, centroSur: null, zonaSur: null }
        });
        respuestas.historico_colleras_medicion = { data: [], error: null };
        respuestas.colleras_completas_snapshots = { data: [], error: null };
        const { res, ws } = await cargar('/export-fin-semana', 'Colleras completas');
        expect(res.statusCode).toBe(200);
        expect(ws.getImages().length).toBe(0);
        expect(buscarFilaConValor(ws, 1, 'CABALLO 1')).toBe(-1);
    });

    test('sin temporada resuelta (tabla temporadas vacía): no revienta, sin gráfico (nunca se intenta graficar), sin tabla de detalle', async () => {
        respuestas.temporadas = { data: [], error: null };
        const { res, ws } = await cargar('/export-fin-semana', 'Colleras completas');
        expect(res.statusCode).toBe(200);
        expect(ws.getImages().length).toBe(0);
        const texto = textoCompletoHoja(ws);
        expect(texto).toContain('Temporada —');
        expect(texto).toContain('Calendario pendiente de confirmación');
        expect(buscarFilaConValor(ws, 1, 'CABALLO 1')).toBe(-1);
    });

    // Integridad de información (Release 2, 2026-12-02): un ERROR al leer la
    // serie histórica ya no se presenta como "Sin dato histórico comparable"
    // (reservado para la ausencia REAL de mediciones). La tabla existe en
    // producción; si la consulta falla, el Reporte Fin de Semana no se genera
    // y se informa el motivo — nunca un archivo aparentemente completo.
    test('error de BD al leer "historico_colleras_medicion" → no se genera el archivo (500 con el motivo)', async () => {
        respuestas.historico_colleras_medicion = { data: null, error: { message: 'TypeError: fetch failed' } };
        const res = await llamar('/export-fin-semana', {});
        expect(res.statusCode).toBe(500);
        expect(res.getBuffer().length).toBe(0);
        expect(res.jsonBody.error).toMatch(/^No se pudo generar el Reporte Fin de Semana: historico_colleras_medicion: TypeError: fetch failed\. No se generó ningún archivo/);
    });
    test('sin mediciones históricas REALES (tabla vacía) → el reporte se genera con "Sin dato histórico comparable"', async () => {
        respuestas.historico_colleras_medicion = { data: [], error: null };
        const { res, ws } = await cargar('/export-fin-semana', 'Colleras completas');
        expect(res.statusCode).toBe(200);
        expect(textoCompletoHoja(ws)).toMatch(/Sin dato histórico comparable/);
    });

    test('el archivo generado no queda corrupto: se reabre sin lanzar y conserva la Hoja 1', async () => {
        const { wb } = await cargar('/export-fin-semana', 'Reporte Fin de Semana');
        expect(wb.getWorksheet('Reporte Fin de Semana')).toBeDefined();
        expect(wb.getWorksheet('Colleras completas')).toBeDefined();
    });
});

describe('FASE 2.6 — el Reporte Directorio NO cambia (mismo código, no tocado)', () => {
    test('A: /export-directorio no agrega el bloque comparativo ni ninguna imagen; header de la tabla sigue en la fila 8', async () => {
        const { res, wb } = await cargar('/export-directorio', 'Reporte Deportivo');
        expect(res.statusCode).toBe(200);
        const ws2 = wb.getWorksheet('Colleras completas');
        expect(ws2).toBeDefined();
        expect(ws2.getImages().length).toBe(0);
        expect(wb.model.media.length).toBe(0);
        expect(ws2.getCell(8, 1).value).toBe('CABALLO 1');    // posición original, sin cambios
        expect(ws2.getCell(9, 1).value).toBe('A');
        const texto = textoCompletoHoja(ws2);
        expect(texto).not.toMatch(/COMPARATIVA COLLERAS COMPLETAS/);
        expect(texto).not.toMatch(/Temporada actual/);
        // El Directorio no debería siquiera consultar las tablas nuevas de la comparativa
        expect(llamadas.some(c => c.tabla === 'historico_colleras_medicion')).toBe(false);
        expect(llamadas.some(c => c.tabla === 'colleras_completas_snapshots')).toBe(false);
    });
});

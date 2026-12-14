// ═════════════════════════════════════════════════════════════════════════
// Reporte Fin de Semana — 4 hojas y gráficos nativos (GET /export-fin-semana).
// Flujo real de la ruta con el fixture postgrestLimitado (límites reales de
// PostgREST), fecha fijada al lunes 14/12/2026 10:00 (Chile) y selección del
// fin de semana 12–13/12/2026. El archivo se relee con ExcelJS y con JSZip
// (partes OOXML de los gráficos). Solo fixtures, sin datos reales.
// ═════════════════════════════════════════════════════════════════════════
const { Writable } = require('stream');
const ExcelJS = require('exceljs');
const JSZip = require('jszip');

const mockEstado = { cliente: null };
jest.mock('../../config/supabase', () => ({ from: (t) => mockEstado.cliente.from(t) }));
jest.mock('../../services/colleras-completas', () => ({ obtenerCollerasCompletas: jest.fn() }));
const { obtenerCollerasCompletas } = require('../../services/colleras-completas');
const { crearPostgrestLimitado } = require('../../services/__fixtures__/postgrestLimitado');
const F = require('../../services/informeGestion/fechasEquivalentes');
const router = require('./reporte-deportivo');

jest.setTimeout(60000);
const AHORA = new Date('2026-12-14T13:00:00Z');
const pad = (n) => String(n).padStart(6, '0');
const VIDEO = 'https://videos.example.org/caso-1';

function generar() {
    const D = {
        temporadas: [{ id: 't1', nombre: '2026-2027', fecha_inicio: '2026-04-01', fecha_fin: '2027-03-31', activa: true }],
        rodeos: [], historico_rodeos_temporada: [], historico_colleras_medicion: [], colleras_completas_snapshots: [],
        evaluaciones: [], evaluacion_ciclos: [], evaluacion_casos: [], datos_monitor_rodeo: [], rodeo_notas_secundarias: [],
        asignaciones: [], cartillas_jurado: [], usuarios_pagados: [], evaluacion_comentarios_jurado_ciclo: []
    };
    for (let i = 0; i < 1100; i++) {
        D.rodeos.push({ id: `r${pad(i)}`, club: `CLUB ${i % 40}`, asociacion: `ASOC ${i % 9}`, fecha: F.addDays('2026-04-04', Math.floor(i * 250 / 1100)),
            tipo_rodeo_nombre: 'Provincial', categoria_rodeo_nombre: 'A', observacion: null, estado: i % 41 === 0 ? 'anulado' : 'activo', es_prueba: i % 59 === 0 });
    }
    // Fin de semana seleccionado: 6 rodeos válidos + 1 anulado + 1 de prueba; uno con caso y video (hipervínculo en Detalle).
    for (let i = 0; i < 8; i++) {
        D.rodeos.push({ id: `w${pad(i)}`, club: `FINDE ${i}`, asociacion: 'ÑUBLE', fecha: i % 2 ? '2026-12-13' : '2026-12-12', tipo_rodeo_nombre: 'Provincial',
            categoria_rodeo_nombre: 'A', observacion: null, estado: i === 6 ? 'anulado' : 'activo', es_prueba: i === 7 });
    }
    D.rodeos.push({ id: 'x000001', club: 'FUTURO', asociacion: 'MAULE', fecha: '2026-12-19', tipo_rodeo_nombre: 'Provincial', categoria_rodeo_nombre: 'A', observacion: null, estado: 'activo', es_prueba: false });
    D.evaluaciones.push({ id: 'e1', rodeo_id: 'w000000', estado: 'publicado', nota_final: 6, resultados_alterados: false, comentario_resultados_alterados: '', anulada: false, es_historica_importacion: false, comentario_jefe: '' });
    D.evaluacion_ciclos.push({ id: 'c1', evaluacion_id: 'e1', numero_ciclo: 1 });
    D.evaluacion_casos.push({ id: 'k1', ciclo_id: 'c1', evaluacion_id: 'e1', numero_caso: 1, tipo_caso: 'reglamentaria', descripcion: 'Caso', video_url: VIDEO, descuento_puntos: 1, resolucion_final: null, anulado: false });
    for (let i = 0; i < 1050; i++) D.historico_rodeos_temporada.push({ id: `h${pad(i)}`, temporada: '2025-2026', fecha_rodeo: F.addDays('2025-04-05', Math.floor(i * 300 / 1050)) });
    [['2025-2026', '2025-11-30', 152], ['2025-2026', '2025-12-08', 178], ['2025-2026', '2026-02-01', 340], ['2024-2025', '2024-12-07', 170], ['2024-2025', '2025-02-01', 358],
        ['2023-2024', '2023-12-09', 160], ['2023-2024', '2024-02-01', 353]]
        .forEach(([temporada, fecha_medicion, total_colleras], i) => D.historico_colleras_medicion.push({ id: `m${i}`, temporada, fecha_medicion, total_colleras, fecha_confirmada: true }));
    D.colleras_completas_snapshots.push({ id: 's1', fecha_snapshot: '2026-09-29T16:46:24+00:00', total_colleras: 42, estado_fuente: 'OK' },
        { id: 's2', fecha_snapshot: '2026-11-30T15:58:25+00:00', total_colleras: 147, estado_fuente: 'OK' });
    return D;
}
const DATOS = generar();
const COLLERAS = { filas: [{ caballo1: 'A' }], resumen: { totalCompletas: 176, zonaNorte: 63, zonaCentro: 61, zonaSur: 49, centroNorte: 20, centroSur: 15 } };
const REF_ACUM = DATOS.rodeos.filter(r => r.estado === 'activo' && !r.es_prueba && r.fecha >= '2026-04-01' && r.fecha <= '2026-12-13').length;
const REF_HIST = DATOS.historico_rodeos_temporada.filter(h => h.fecha_rodeo >= F.desplazarFechaEquivalente('2026-04-01', 1) && h.fecha_rodeo <= '2025-12-14').length;

function crearRes() {
    const chunks = [];
    const res = new Writable({ write(c, e, cb) { chunks.push(c); cb(); } });
    res.headers = {}; res.statusCode = 200;
    res.setHeader = (k, v) => { res.headers[k] = v; };
    res.status = (c) => { res.statusCode = c; return res; };
    res.getBuffer = () => Buffer.concat(chunks);
    return res;
}
function llamar(ruta, query) {
    return new Promise((resolve, reject) => {
        const res = crearRes();
        const end = res.end.bind(res);
        res.end = (...a) => { end(...a); resolve(res); };
        res.json = (p) => { res.jsonBody = p; resolve(res); return res; };
        router({ method: 'GET', url: ruta, originalUrl: ruta, query, params: {}, headers: {}, usuario: { id: 'admin' }, get() {} }, res, (err) => (err ? reject(err) : resolve(res)));
    });
}
async function descargar(query = { fecha_desde: '2026-12-12', fecha_hasta: '2026-12-13' }, opciones = {}) {
    mockEstado.cliente = crearPostgrestLimitado(opciones.datos || DATOS, opciones);
    const res = await llamar('/export-fin-semana', query);
    if (res.statusCode !== 200) return { res };
    const buffer = res.getBuffer();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    return { res, wb, zip: await JSZip.loadAsync(buffer), buffer };
}
const textoHoja = (ws) => { const t = []; ws.eachRow(r => r.eachCell(c => { if (typeof c.value === 'string') t.push(c.value); })); return t.join(' | '); };
const fila = (ws, col, valor) => { for (let r = 1; r <= ws.rowCount; r++) if (ws.getCell(r, col).value === valor) return r; return -1; };

beforeAll(() => {
    // Solo se fija la fecha (Date); los temporizadores reales siguen activos (ExcelJS/zip los necesitan).
    jest.useFakeTimers({ now: AHORA, doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] });
});
afterAll(() => jest.useRealTimers());
beforeEach(() => { obtenerCollerasCompletas.mockReset(); obtenerCollerasCompletas.mockResolvedValue(COLLERAS); });

describe('estructura del libro', () => {
    test('la fecha de la prueba está fijada (no depende del día de ejecución)', () => {
        expect(new Date().toISOString()).toBe(AHORA.toISOString());
        expect(F.hoyChile(new Date())).toBe('2026-12-14');
    });

    test('1. cuatro hojas en orden y nombre de archivo con la fecha de Chile', async () => {
        const { res, wb } = await descargar();
        expect(res.statusCode).toBe(200);
        expect(wb.worksheets.map(w => w.name)).toEqual(['Reporte Fin de Semana', 'Detalle', 'Colleras completas', 'Gráficos de temporada']);
        expect(res.headers['Content-Disposition']).toBe('attachment; filename="reporte_fin_semana_2026-12-14.xlsx"');
    });

    test('2. hojas 1 y 2 conservadas: filas del período, autofiltro, columnas y el hipervínculo del Detalle', async () => {
        const { wb } = await descargar();
        const h1 = wb.getWorksheet('Reporte Fin de Semana');
        expect(h1.autoFilter).toBe('A1:N1');
        expect(h1.rowCount - 1).toBe(DATOS.rodeos.filter(r => r.estado === 'activo' && r.fecha >= '2026-12-12' && r.fecha <= '2026-12-13').length);
        const det = wb.getWorksheet('Detalle');
        expect(det.getRow(1).cellCount).toBe(27);
        const celdas = [];
        det.eachRow(r => r.eachCell(c => { if (c.value && c.value.hyperlink) celdas.push(c.value.hyperlink); }));
        expect(celdas).toEqual([VIDEO]);
    });

    test('4. la fuente externa de colleras se consulta UNA sola vez por descarga', async () => {
        await descargar();
        expect(obtenerCollerasCompletas).toHaveBeenCalledTimes(1);
    });
});

describe('hoja "Colleras completas"', () => {
    test('3/4. título con el total oficial y la fecha de consulta; solo Total/Norte/Centro/Sur; nota provisional y diferencia de zonas', async () => {
        const { wb } = await descargar();
        const ws = wb.getWorksheet('Colleras completas');
        expect(ws.getCell(1, 1).value).toBe('176 COLLERAS COMPLETAS AL 14/12/2026');
        const r = fila(ws, 1, 'Total colleras completas');
        expect([1, 2].map(c => ws.getCell(r, c).value)).toEqual(['Total colleras completas', 176]);
        expect([1, 2, 3].map(i => [ws.getCell(r + i, 1).value, ws.getCell(r + i, 2).value])).toEqual([['Zona Norte', 63], ['Zona Centro', 61], ['Zona Sur', 49]]);
        const texto = textoHoja(ws);
        expect(texto).not.toMatch(/centro norte|centro sur/i);
        expect(texto).toContain('Información provisional al momento de la consulta. El total de colleras completas puede aumentar con la incorporación de resultados pendientes.');
        expect(texto).toContain('la suma de las zonas (173) difiere del total oficial (176) en -3');
        expect(texto).not.toContain('CABALLO 1');
        expect(ws.getImages()).toHaveLength(0);
    });

    test('4. actualización dinámica: otro total oficial cambia título, resumen, comparativa y gráficos', async () => {
        obtenerCollerasCompletas.mockResolvedValue({ filas: [], resumen: { totalCompletas: 181, zonaNorte: 64, zonaCentro: 63, zonaSur: 54 } });
        const { wb, zip } = await descargar();
        const ws = wb.getWorksheet('Colleras completas');
        expect(ws.getCell(1, 1).value).toBe('181 COLLERAS COMPLETAS AL 14/12/2026');
        const rc = fila(ws, 1, 'Temporada 2026-2027');
        expect(ws.getCell(rc, 2).value).toBe(181);
        const g = wb.getWorksheet('Gráficos de temporada');
        expect(g.getCell(fila(g, 1, 'Colleras completas acumuladas (provisional)'), 2).value).toBe(181);
        const chart1 = await zip.file('xl/charts/chart1.xml').async('string');
        expect(chart1).toContain('<c:v>181</c:v>');
        const chart3 = await zip.file('xl/charts/chart3.xml').async('string');
        expect(chart3).toContain('<c:v>181</c:v>');
    });

    test('comparativa: 176 vs 178, diferencia -2, variación -1,1 %, fechas efectivas 14/12/2026 y 08/12/2025', async () => {
        const { wb } = await descargar();
        const ws = wb.getWorksheet('Colleras completas');
        const r = fila(ws, 1, 'Temporada 2026-2027');
        const iso = v => (v instanceof Date ? v.toISOString().slice(0, 10) : v);
        expect([ws.getCell(r, 2).value, iso(ws.getCell(r, 3).value)]).toEqual([176, '2026-12-14']);
        expect([ws.getCell(r + 1, 2).value, iso(ws.getCell(r + 1, 3).value)]).toEqual([178, '2025-12-08']);
        expect(ws.getCell(r + 2, 2).value).toBe(-2);
        expect(ws.getCell(r + 3, 2).value).toBeCloseTo(-0.011, 10);
        expect(textoHoja(ws)).toContain('Medición histórica disponible: 08/12/2025 (fecha equivalente: 15/12/2025');
    });

    test('7. fechas pendientes al 14/12/2026: 12, por mes', async () => {
        const { wb } = await descargar();
        const ws = wb.getWorksheet('Colleras completas');
        const r = fila(ws, 1, 'DICIEMBRE 2026');
        expect([ws.getCell(r, 2).value, ws.getCell(r, 3).value, ws.getCell(r, 4).value]).toEqual(['19 y 20\n26 y 27', '25 de diciembre, Navidad', 3]);
        expect([ws.getCell(r + 1, 1).value, ws.getCell(r + 1, 4).value]).toEqual(['ENERO 2027', 6]);
        expect(ws.getCell(r + 1, 3).value).toBe('1 de enero, Año Nuevo');
        expect([ws.getCell(r + 2, 1).value, ws.getCell(r + 2, 4).value]).toEqual(['FEBRERO 2027', 3]);
        expect([ws.getCell(r + 3, 1).value, ws.getCell(r + 3, 4).value]).toEqual(['TOTAL DE FECHAS PENDIENTES', 12]);
    });

    test('9. Clasificatorios y 78.º Campeonato Nacional, con la fila del Nacional destacada', async () => {
        const { wb } = await descargar();
        const ws = wb.getWorksheet('Colleras completas');
        expect(fila(ws, 1, 'CLASIFICATORIOS Y CAMPEONATO NACIONAL DE RODEO 2027')).toBeGreaterThan(fila(ws, 1, 'TOTAL DE FECHAS PENDIENTES'));
        const filas = ['CLASIFICATORIO ZONA SUR', 'CLASIFICATORIO ZONA CENTRO', 'CLASIFICATORIO ZONA NORTE', '78.º CAMPEONATO NACIONAL DE RODEO'].map(n => fila(ws, 1, n));
        expect(filas.every(x => x > 0)).toBe(true);
        expect(filas.map(r => [ws.getCell(r, 2).value, ws.getCell(r, 3).value])).toEqual([
            ['3 al 7 de marzo de 2027', 'Medialuna SOFO, Temuco'],
            ['10 al 14 de marzo de 2027', 'Medialuna de San Carlos'],
            ['17 al 21 de marzo de 2027', 'Medialuna Valle Hermoso, Paine'],
            ['31 de marzo al 4 de abril de 2027', 'Medialuna Monumental Gonzalo Vial Vial, Rancagua']
        ]);
        const nac = ws.getCell(filas[3], 1);
        expect(nac.fill.fgColor.argb).toBe('FFFCE9B8');
        expect(ws.getCell(filas[0], 1).fill.fgColor.argb).not.toBe('FFFCE9B8');
    });
});

describe('hoja "Gráficos de temporada"', () => {
    test('5. resumen ejecutivo con corte al cierre del fin de semana y fecha equivalente', async () => {
        const { wb } = await descargar();
        const ws = wb.getWorksheet('Gráficos de temporada');
        const r = fila(ws, 1, 'Rodeos realizados acumulados');
        expect([2, 3, 4].map(c => ws.getCell(r, c).value)).toEqual([REF_ACUM, REF_HIST, REF_ACUM - REF_HIST]);
        expect(ws.getCell(r, 6).value).toBe('13/12/2026 · 14/12/2025');
        expect(ws.getCell(r, 5).numFmt).toBe('+0.0 %;-0.0 %;0.0 %');
        const c = fila(ws, 1, 'Colleras completas acumuladas (provisional)');
        expect([2, 3, 4].map(x => ws.getCell(c, x).value)).toEqual([176, 178, -2]);
        expect(ws.getCell(c, 6).value).toBe('14/12/2026 · 08/12/2025');
        const p = fila(ws, 1, 'Rodeos realizados en el fin de semana seleccionado (12/12/2026 al 13/12/2026)');
        expect(ws.getCell(p, 2).value).toBe(6);   // sin el anulado ni el de prueba
    });

    test('5/6. sin período seleccionado (lunes 14): mismo corte del último fin de semana finalizado (13/12, no el feriado del 08/12)', async () => {
        const { wb } = await descargar({});
        const ws = wb.getWorksheet('Gráficos de temporada');
        expect(ws.getCell(fila(ws, 1, 'Rodeos realizados acumulados'), 6).value).toBe('13/12/2026 · 14/12/2025');
    });

    test('10. tres gráficos nativos vinculados a sus tablas, en la cuarta hoja', async () => {
        const { zip } = await descargar();
        const sheet4 = await zip.file('xl/worksheets/sheet4.xml').async('string');
        expect(sheet4).toMatch(/<drawing r:id="rId\d+"\/>/);
        const rels = await zip.file('xl/worksheets/_rels/sheet4.xml.rels').async('string');
        expect(rels).toContain('../drawings/drawing1.xml');
        const drawing = await zip.file('xl/drawings/drawing1.xml').async('string');
        expect(drawing.match(/<c:chart /g)).toHaveLength(3);
        const ct = await zip.file('[Content_Types].xml').async('string');
        for (const n of [1, 2, 3]) expect(ct).toContain(`/xl/charts/chart${n}.xml`);
        const [g1, g2, g3] = await Promise.all([1, 2, 3].map(n => zip.file(`xl/charts/chart${n}.xml`).async('string')));
        expect(g1).toContain('<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>');
        expect(g2).toContain('<c:lineChart>');
        expect(g3).toContain('<c:scatterChart>');
        expect(g1).toContain("<c:f>'Gráficos de temporada'!$B$");
        for (const g of [g1, g2, g3]) expect(g).toMatch(/<c:numCache>/);
        // Ninguna otra hoja recibe dibujos ni imágenes
        for (const n of [1, 2, 3]) expect(await zip.file(`xl/worksheets/sheet${n}.xml`).async('string')).not.toContain('<drawing');
    });

    test('12. gráfico 1: valores visibles sobre las cuatro barras, en negrita y rojo oscuro', async () => {
        const { zip } = await descargar();
        const g1 = await zip.file('xl/charts/chart1.xml').async('string');
        const series = g1.split('<c:ser>').slice(1);
        expect(series).toHaveLength(2);
        for (const s of series) {
            expect(s).toMatch(/<c:dLbls>.*<a:defRPr sz="1100" b="1"><a:solidFill><a:srgbClr val="8B0000"\/>.*<c:dLblPos val="outEnd"\/><c:showLegendKey val="0"\/><c:showVal val="1"\/>/);
        }
        expect(series[0]).toContain(`<c:v>${REF_ACUM}</c:v>`);
        expect(series[0]).toContain('<c:v>176</c:v>');
        expect(series[1]).toContain(`<c:v>${REF_HIST}</c:v>`);
        expect(series[1]).toContain('<c:v>178</c:v>');
        expect(series[0]).toContain('<a:srgbClr val="1F3A5F"/>');
        expect(series[1]).toContain('<a:srgbClr val="9DC3E6"/>');
    });

    test('11. gráficos 2 y 3: etiqueta numérica SOLO en el último punto de cada serie', async () => {
        const { zip, wb } = await descargar();
        for (const n of [2, 3]) {
            const g = await zip.file(`xl/charts/chart${n}.xml`).async('string');
            const series = g.split('<c:ser>').slice(1);
            expect(series.length).toBe(n === 2 ? 2 : 4);
            for (const s of series) {
                const etiquetas = s.match(/<c:dLbl>/g) || [];
                expect(etiquetas).toHaveLength(1);
                const idx = Number(/<c:dLbl><c:idx val="(\d+)"\/>/.exec(s)[1]);
                const ptCount = Number(/<c:(?:val|yVal)><c:numRef>.*?<c:ptCount val="(\d+)"\/>/.exec(s)[1]);
                expect(idx).toBe(ptCount - 1);
                // Por defecto (resto de los puntos) sin valor, sin nombre de serie ni categoría
                expect(s).toMatch(/<\/c:dLbl><c:showLegendKey val="0"\/><c:showVal val="0"\/><c:showCatName val="0"\/><c:showSerName val="0"\/>/);
            }
        }
        // Gráfico 2: la curva termina en el corte con los mismos valores del resumen
        const g2 = await zip.file('xl/charts/chart2.xml').async('string');
        expect(g2).toContain(`<c:v>${REF_ACUM}</c:v></c:pt></c:numCache>`);
        expect(g2).toContain(`<c:v>${REF_HIST}</c:v></c:pt></c:numCache>`);
        // Gráfico 3: actual + 3 temporadas anteriores, con leyenda
        const g3 = await zip.file('xl/charts/chart3.xml').async('string');
        for (const t of ['2026-2027', '2025-2026', '2024-2025', '2023-2024']) expect(g3).toContain(`<c:v>Temporada ${t}</c:v>`);
        expect(g3).toContain('<c:legend>');
        expect(wb.getWorksheet('Gráficos de temporada')).toBeDefined();
    });

    test('etiquetas finales cercanas del gráfico 3 se distribuyen (desplazamientos distintos)', async () => {
        const { zip } = await descargar();
        const g3 = await zip.file('xl/charts/chart3.xml').async('string');
        const dys = [...g3.matchAll(/<c:dLbl><c:idx val="\d+"\/>(?:<c:layout><c:manualLayout><c:x val="[^"]+"\/><c:y val="([^"]+)"\/><\/c:manualLayout><\/c:layout>)?/g)].map(m => Number(m[1] || 0));
        expect(dys).toHaveLength(4);
        expect(new Set(dys.slice(1)).size).toBe(3);   // 340, 358 y 353 terminan juntos (01/02): cada una con su posición
    });
});

describe('13/14. históricos inexistentes y fallas de consultas', () => {
    test('13. sin históricos: "Sin dato histórico comparable" en ambas hojas, sin ceros inventados', async () => {
        const datos = { ...DATOS, historico_rodeos_temporada: [], historico_colleras_medicion: [] };
        const { res, wb, zip } = await descargar(undefined, { datos });
        expect(res.statusCode).toBe(200);
        const ws = wb.getWorksheet('Gráficos de temporada');
        const r = fila(ws, 1, 'Rodeos realizados acumulados');
        expect(ws.getCell(r, 3).value).toBe('Sin dato histórico comparable');
        expect(ws.getCell(r, 4).value).toBe('—');
        expect(ws.getCell(r + 1, 3).value).toBe('Sin dato histórico comparable');
        expect(textoHoja(wb.getWorksheet('Colleras completas'))).toContain('Sin dato histórico comparable');
        // Gráfico 1: la barra histórica queda vacía (sin punto en la caché), nunca 0
        const g1 = await zip.file('xl/charts/chart1.xml').async('string');
        const hist = g1.split('<c:ser>')[2];
        expect(hist).toMatch(/<c:val><c:numRef>.*<c:ptCount val="2"\/><\/c:numCache>/);
        // Gráfico 2 solo con la temporada actual; gráfico 3 solo con la actual
        expect((await zip.file('xl/charts/chart2.xml').async('string')).split('<c:ser>')).toHaveLength(2);
        expect((await zip.file('xl/charts/chart3.xml').async('string')).split('<c:ser>')).toHaveLength(2);
    });

    test.each([
        ['historico_rodeos_temporada', /historico_rodeos_temporada/],
        ['historico_colleras_medicion', /historico_colleras_medicion/],
        ['colleras_completas_snapshots', /colleras_completas_snapshots/],
        ['temporadas', /temporadas/]
    ])('14. falla al leer %s → 500, ningún archivo', async (tabla, patron) => {
        const { res } = await descargar(undefined, { fallarEn: (t) => t === tabla });
        expect(res.statusCode).toBe(500);
        expect(res.getBuffer().length).toBe(0);
        expect(res.headers['Content-Disposition']).toBeUndefined();
        expect(res.jsonBody.error).toMatch(/^No se pudo generar el Reporte Fin de Semana: /);
        expect(res.jsonBody.error).toMatch(patron);
        expect(res.jsonBody.error).toMatch(/No se generó ningún archivo/);
    });

    test('14. falla en una página intermedia de los rodeos de la temporada → 500, ningún archivo', async () => {
        let n = 0;
        const { res } = await descargar(undefined, { fallarEn: (t, i) => t === 'rodeos' && ++n === 3 });
        expect(res.statusCode).toBe(500);
        expect(res.getBuffer().length).toBe(0);
    });

    test('fuente externa de colleras no disponible → 502, ningún archivo', async () => {
        obtenerCollerasCompletas.mockRejectedValue(new Error('tiempo de espera agotado'));
        const { res } = await descargar();
        expect(res.statusCode).toBe(502);
        expect(res.getBuffer().length).toBe(0);
    });

    test('fecha de filtro inválida → 400, ningún archivo', async () => {
        const { res } = await descargar({ fecha_desde: '2026-02-31' });
        expect(res.statusCode).toBe(400);
        expect(res.getBuffer().length).toBe(0);
    });
});

describe('15. el resto de los reportes no cambia', () => {
    test.each([['/export', 'Reporte Deportivo'], ['/export-detalle', 'Reporte Deportivo Detalle'], ['/export-directorio', 'Reporte Deportivo']])('%s sigue generándose sin hoja de gráficos', async (ruta, hoja) => {
        mockEstado.cliente = crearPostgrestLimitado(DATOS);
        const res = await llamar(ruta, { fecha_desde: '2026-12-12', fecha_hasta: '2026-12-13' });
        expect(res.statusCode).toBe(200);
        const wb = new ExcelJS.Workbook();
        await wb.xlsx.load(res.getBuffer());
        expect(wb.getWorksheet(hoja)).toBeDefined();
        expect(wb.getWorksheet('Gráficos de temporada')).toBeUndefined();
        const zip = await JSZip.loadAsync(res.getBuffer());
        expect(Object.keys(zip.files).some(f => f.startsWith('xl/charts/'))).toBe(false);
    });
});

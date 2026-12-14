// Datos de temporada del Reporte Fin de Semana con los límites reales de PostgREST (fixture
// postgrestLimitado: corte silencioso en 1000 filas, fallos inyectables). Volumen de varias
// temporadas: > 1000 rodeos y > 1000 filas históricas. Referencia independiente calculada aquí.
jest.mock('../../config/supabase', () => ({ from: () => { throw new Error('usar db inyectado'); } }));
const { crearPostgrestLimitado } = require('../__fixtures__/postgrestLimitado');
const { cargarDatosTemporada, construirDatosTemporada } = require('./datosTemporada');
const F = require('../informeGestion/fechasEquivalentes');

const AHORA = new Date('2026-12-14T13:00:00Z');   // 10:00 en Chile
const PERIODO = { desde: '2026-12-12', hasta: '2026-12-13', corte: '2026-12-13', corteHistorico: '2025-12-14', advertencia: null };
const pad = (n, w = 6) => String(n).padStart(w, '0');

function generar() {
    const T = {
        temporadas: [
            { id: 't0', nombre: '2025-2026', fecha_inicio: '2025-08-15', fecha_fin: '2026-03-31', activa: false },
            { id: 't1', nombre: '2026-2027', fecha_inicio: '2026-04-01', fecha_fin: '2027-03-31', activa: true }
        ],
        rodeos: [], historico_rodeos_temporada: [], historico_colleras_medicion: [], colleras_completas_snapshots: []
    };
    // Rodeos de dos temporadas en la tabla operativa (1.300 + 400 de la temporada anterior).
    const dia = (base, i) => F.addDays(base, i);
    for (let i = 0; i < 1300; i++) {
        const fecha = dia('2026-04-04', Math.floor(i * 300 / 1300));   // 04/04/2026 → ~30/01/2027
        T.rodeos.push({ id: `r${pad(i)}`, fecha, estado: i % 37 === 0 ? 'anulado' : 'activo', es_prueba: i % 53 === 0 });
    }
    for (let i = 0; i < 400; i++) T.rodeos.push({ id: `q${pad(i)}`, fecha: dia('2025-09-01', i % 200), estado: 'activo', es_prueba: false });
    // Histórico de la temporada anterior (1.200 filas) y de una temporada más antigua que no debe contar.
    for (let i = 0; i < 1200; i++) T.historico_rodeos_temporada.push({ id: `h${pad(i)}`, temporada: '2025-2026', fecha_rodeo: dia('2025-04-05', Math.floor(i * 320 / 1200)) });
    for (let i = 0; i < 300; i++) T.historico_rodeos_temporada.push({ id: `g${pad(i)}`, temporada: '2024-2025', fecha_rodeo: dia('2024-09-01', i % 150) });
    // Colleras: 3 temporadas históricas + una muy antigua (no debe aparecer) + snapshots actuales.
    const meds = [['2025-2026', '2025-11-30', 152], ['2025-2026', '2025-12-08', 178], ['2025-2026', '2025-12-22', 197], ['2025-2026', '2026-02-01', 340],
        ['2024-2025', '2024-12-07', 170], ['2024-2025', '2025-02-01', 358], ['2023-2024', '2023-12-09', 160], ['2023-2024', '2024-02-01', 353],
        ['2019-2020', '2019-12-10', 999], ['2025-2026', '2025-12-15', 185]];
    meds.forEach(([temporada, fecha_medicion, total_colleras], i) => T.historico_colleras_medicion.push({ id: `m${pad(i)}`, temporada, fecha_medicion, total_colleras, fecha_confirmada: fecha_medicion !== '2025-12-15' }));
    T.colleras_completas_snapshots.push(
        { id: 's3', fecha_snapshot: '2026-11-30T20:00:00+00:00', total_colleras: 147, estado_fuente: 'OK' },
        { id: 's1', fecha_snapshot: '2026-09-29T16:46:24+00:00', total_colleras: 42, estado_fuente: 'OK' },
        { id: 's2', fecha_snapshot: '2026-11-30T15:58:25+00:00', total_colleras: 140, estado_fuente: 'OK' },   // mismo día que s3: gana la más reciente
        { id: 's4', fecha_snapshot: '2026-12-01T10:00:00+00:00', total_colleras: null, estado_fuente: 'ERROR' }
    );
    return T;
}
const DATOS = generar();
const COLLERAS = { filas: [], resumen: { totalCompletas: 176, zonaNorte: 63, zonaCentro: 61, zonaSur: 49, centroNorte: 20, centroSur: 15 } };

// Referencia independiente
function refRodeos(desde, hasta) {
    return DATOS.rodeos.filter(r => r.estado === 'activo' && r.es_prueba !== true && r.fecha >= desde && r.fecha <= hasta).length;
}
const refHist = DATOS.historico_rodeos_temporada.filter(h => h.temporada === '2025-2026' && h.fecha_rodeo >= F.desplazarFechaEquivalente('2026-04-01', 1) && h.fecha_rodeo <= '2025-12-14').length;

async function cargar(opts = {}) {
    const db = crearPostgrestLimitado(DATOS, opts);
    const datos = await cargarDatosTemporada({ db, corte: PERIODO.corte });
    return { db, datos, res: construirDatosTemporada({ datos, colleras: COLLERAS, periodo: PERIODO, ahora: AHORA }) };
}

describe('rodeos acumulados a fecha equivalente', () => {
    test('acumulado completo (> 1000 filas): activos, sin anulados, sin prueba, sin programados posteriores al corte', async () => {
        const { res } = await cargar();
        const esperado = refRodeos('2026-04-01', '2026-12-13');
        expect(esperado).toBeGreaterThan(1000);
        expect(res.rodeos.comparacion.actual).toBe(esperado);
        expect(res.rodeos.comparacion.historico).toBe(refHist);
        expect(refHist).toBeGreaterThan(900);
        expect(res.rodeos.comparacion.diferencia).toBe(esperado - refHist);
        // Programados posteriores al corte existen pero no cuentan
        expect(refRodeos('2026-12-14', '2027-03-31')).toBeGreaterThan(0);
    });

    test('rodeos del fin de semana seleccionado (12–13/12/2026)', async () => {
        const { res } = await cargar();
        expect(res.rodeos.rodeosPeriodo).toBe(refRodeos('2026-12-12', '2026-12-13'));
        expect(res.rodeos.corteHistorico).toBe('2025-12-14');
    });

    test('curva: desde el inicio de temporada hasta el corte; el último punto coincide con el resumen', async () => {
        const { res } = await cargar();
        const pts = res.series.rodeos;
        expect(pts[0].fecha >= '2026-04-01').toBe(true);
        expect(pts[pts.length - 1].fecha).toBe('2026-12-13');
        expect(pts.every(p => p.fecha <= '2026-12-13')).toBe(true);
        expect(pts[pts.length - 1].actual).toBe(res.rodeos.comparacion.actual);
        expect(pts[pts.length - 1].historico).toBe(res.rodeos.comparacion.historico);
        expect(pts[pts.length - 1].fecha_historica).toBe('2025-12-14');
    });

    test('sin histórico de la temporada anterior: "sin dato", nunca 0', async () => {
        const db = crearPostgrestLimitado({ ...DATOS, historico_rodeos_temporada: DATOS.historico_rodeos_temporada.filter(h => h.temporada !== '2025-2026') });
        const datos = await cargarDatosTemporada({ db, corte: PERIODO.corte });
        const res = construirDatosTemporada({ datos, colleras: COLLERAS, periodo: PERIODO, ahora: AHORA });
        expect(res.rodeos.historicoDisponible).toBe(false);
        expect(res.rodeos.comparacion.disponible).toBe(false);
        expect(res.rodeos.comparacion.historico).toBeNull();
        expect(res.series.rodeos.every(p => p.historico === null)).toBe(true);
    });

    test('fallo en una página intermedia del histórico → error (nunca un acumulado parcial)', async () => {
        let n = 0;
        await expect(cargar({ fallarEn: (tabla) => tabla === 'historico_rodeos_temporada' && ++n === 2 }))
            .rejects.toThrow(/historico_rodeos_temporada: .*fetch failed/);
    });

    test('fallo al leer rodeos → error con el nombre de la consulta', async () => {
        await expect(cargar({ fallarEn: (tabla) => tabla === 'rodeos' })).rejects.toThrow(/^rodeos \(acumulado de temporada\)/);
    });

    test('solo lectura: ninguna consulta de escritura', async () => {
        const { db } = await cargar();
        expect(db.consultas.length).toBeGreaterThan(0);
        expect(typeof db.from('rodeos').insert).toBe('undefined');   // el fixture no admite escrituras: cualquier intento fallaría
    });
});

describe('colleras completas', () => {
    test('resumen con el total OFICIAL y diferencia de zonas informada (sin Centro Norte/Centro Sur)', async () => {
        const { res } = await cargar();
        expect(res.resumenColleras).toMatchObject({ total: 176, zonaNorte: 63, zonaCentro: 61, zonaSur: 49, sumaZonas: 173, diferenciaZonas: -3, fecha: '2026-12-14' });
        expect(res.resumenColleras).not.toHaveProperty('centroNorte');
        expect(res.resumenColleras).not.toHaveProperty('centroSur');
    });

    test('comparativa: medición histórica real más cercana (08/12/2025) dentro de la tolerancia; la no confirmada se ignora', async () => {
        const { res } = await cargar();
        const c = res.comparativaColleras;
        expect(c.fecha_objetivo_historico).toBe('2025-12-15');
        expect(c.medicion_historica).toEqual({ fecha_medicion: '2025-12-08', total_colleras: 178 });
        expect(c.resumen).toMatchObject({ actual: 176, historico: 178, diferencia: -2, variacion_pct: -1.1 });
    });

    test('gráfico 3: actual + 3 temporadas anteriores; solo puntos reales; un punto por fecha; mismo total oficial', async () => {
        const { res } = await cargar();
        const t = res.series.colleras;
        expect(t.map(x => x.temporada)).toEqual(['2026-2027', '2025-2026', '2024-2025', '2023-2024']);
        const actual = t[0];
        expect(actual.puntos.map(p => [p.fecha, p.valor])).toEqual([['2026-09-29', 42], ['2026-11-30', 147], ['2026-12-14', 176]]);
        expect(actual.puntos[actual.puntos.length - 1].valor).toBe(res.comparativaColleras.resumen.actual);
        expect(t[1].puntos.map(p => p.valor)).toEqual([152, 178, 197, 340]);   // la no confirmada (185) queda fuera
        expect(JSON.stringify(t)).not.toContain('2019-2020');
        for (const s of t) expect(new Set(s.puntos.map(p => p.fecha)).size).toBe(s.puntos.length);
    });

    test('sin mediciones históricas: "Sin dato histórico comparable" (disponible=false), la serie actual se mantiene', async () => {
        const db = crearPostgrestLimitado({ ...DATOS, historico_colleras_medicion: [] });
        const datos = await cargarDatosTemporada({ db, corte: PERIODO.corte });
        const res = construirDatosTemporada({ datos, colleras: COLLERAS, periodo: PERIODO, ahora: AHORA });
        expect(res.comparativaColleras.disponible).toBe(false);
        expect(res.comparativaColleras.motivo).toBe('SIN_DATO_HISTORICO_COMPARABLE');
        expect(res.series.colleras.map(x => x.temporada)).toEqual(['2026-2027']);
    });

    test('fallo al leer historico_colleras_medicion → error', async () => {
        await expect(cargar({ fallarEn: (tabla) => tabla === 'historico_colleras_medicion' })).rejects.toThrow(/^historico_colleras_medicion/);
    });
});

test('sin temporada registrada: sin datos de rodeos ni series (no inventa)', async () => {
    const db = crearPostgrestLimitado({ ...DATOS, temporadas: [] });
    const datos = await cargarDatosTemporada({ db, corte: PERIODO.corte });
    const res = construirDatosTemporada({ datos, colleras: COLLERAS, periodo: PERIODO, ahora: AHORA });
    expect(res.T).toBeNull();
    expect(res.rodeos).toBeNull();
    expect(res.resumenColleras.total).toBe(176);
});

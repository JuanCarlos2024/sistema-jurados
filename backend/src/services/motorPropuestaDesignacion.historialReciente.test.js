// ═════════════════════════════════════════════════════════════════════════
// Hotfix 2026-12-02 — "Modificar jurado" en Propuestas de Designación
// respondía HTTP 500 "No se pudo cargar notas para historial reciente".
// cargarHistorialRecienteBatch pedía las notas de TODO el historial de los
// ~59 candidatos en un solo `.in()` (~420 asignaciones → URL 16,7 KB →
// UND_ERR_HEADERS_OVERFLOW). El fixture postgrestLimitado reproduce los
// límites reales: `.in()` > 390 IDs falla y las respuestas se cortan en 1000.
// ═════════════════════════════════════════════════════════════════════════
const mockEstado = { cliente: null };
jest.mock('../config/supabase', () => ({ from: (t) => mockEstado.cliente.from(t) }));
const { crearPostgrestLimitado } = require('./__fixtures__/postgrestLimitado');
const { cargarHistorialRecienteBatch } = require('./motorPropuestaDesignacion');

jest.setTimeout(60000);

function generar() {
    let semilla = 7;
    const rnd = () => (semilla = (semilla * 1103515245 + 12345) % 2147483648) / 2147483648;
    const uid = (p, i) => `${p}${String(i).padStart(7, '0')}-0000-4000-8000-000000000000`.slice(0, 36);
    let seq = 0; const id = (p) => uid(p, ++seq);
    const T = { rodeos: [], asignaciones: [], notas_rodeo: [] };
    for (let r = 0; r < 600; r++) T.rodeos.push({ id: id('r'), club: `CLUB ${r}`, asociacion: 'X', fecha: `2026-${String(1 + (r % 12)).padStart(2, '0')}-10` });
    const jurados = Array.from({ length: 60 }, (_, i) => uid('j', i));
    for (const j of jurados) for (let k = 0; k < 30; k++) {
        // created_at con EMPATES frecuentes (mismo segundo) para probar el desempate estable.
        const a = { id: id('a'), usuario_pagado_id: j, rodeo_id: T.rodeos[Math.floor(rnd() * 600)].id,
            estado: rnd() < 0.08 ? 'anulado' : 'activo', created_at: `2026-0${1 + (k % 9)}-15T10:00:0${k % 3}+00:00` };
        T.asignaciones.push(a);
        if (rnd() < 0.8) T.notas_rodeo.push({ id: id('n'), asignacion_id: a.id, nota: Math.round((4 + rnd() * 3) * 10) / 10 });
    }
    return { T, jurados };
}
const { T: DATOS, jurados: JURADOS } = generar();

// Referencia independiente: estado != 'anulado', created_at DESC (id DESC en empates), máximo 4.
function referencia(j) {
    const nota = new Map(DATOS.notas_rodeo.map(n => [n.asignacion_id, n.nota]));
    const rodeo = new Map(DATOS.rodeos.map(r => [r.id, r]));
    return DATOS.asignaciones.filter(a => a.usuario_pagado_id === j && a.estado !== 'anulado')
        .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : (a.id < b.id ? 1 : -1)))
        .slice(0, 4)
        .map(a => ({ rodeo_id: a.rodeo_id, club: rodeo.get(a.rodeo_id).club, asociacion: 'X', fecha: rodeo.get(a.rodeo_id).fecha, nota: nota.get(a.id) ?? null }));
}

beforeEach(() => { mockEstado.cliente = crearPostgrestLimitado(DATOS); });

describe('cargarHistorialRecienteBatch — 60 candidatos, ~1.800 asignaciones', () => {
    test('el volumen reproduce el incidente: > 1000 asignaciones y > 400 IDs de notas', () => {
        expect(DATOS.asignaciones.length).toBeGreaterThan(1000);
        expect(DATOS.asignaciones.filter(a => a.estado !== 'anulado').length).toBeGreaterThan(400);
    });

    test('historial reciente (4 más recientes) y notas = referencia para cada candidato, sin error', async () => {
        const mapa = await cargarHistorialRecienteBatch(JURADOS);
        expect(mapa.size).toBe(JURADOS.length);
        for (const j of JURADOS) expect([j, mapa.get(j)]).toEqual([j, referencia(j)]);
        expect(mockEstado.cliente.consultas.every(c => c.maxIn <= 150)).toBe(true);
    });

    test('determinista con created_at empatados: dos ejecuciones idénticas', async () => {
        const a = await cargarHistorialRecienteBatch(JURADOS);
        mockEstado.cliente = crearPostgrestLimitado(DATOS);
        const b = await cargarHistorialRecienteBatch([...JURADOS].reverse());
        for (const j of JURADOS) expect(b.get(j)).toEqual(a.get(j));
    });

    test('sin notas registradas → nota null (nunca un valor inventado)', async () => {
        const mapa = await cargarHistorialRecienteBatch(JURADOS);
        const conNota = new Set(DATOS.notas_rodeo.map(n => n.asignacion_id));
        const algunaSinNota = DATOS.asignaciones.some(a => !conNota.has(a.id));
        expect(algunaSinNota).toBe(true);
        expect([...mapa.values()].flat().some(h => h.nota === null)).toBe(true);
    });

    test.each([['asignaciones', /^No se pudo cargar historial reciente: .*fetch failed/], ['notas_rodeo', /^No se pudo cargar notas para historial reciente: .*fetch failed/]])(
        'falla de una página/lote intermedio de "%s" → error explícito, nunca historial o notas parciales', async (tabla, patron) => {
            let vistas = 0;
            mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === tabla && ++vistas === 2 });
            await expect(cargarHistorialRecienteBatch(JURADOS)).rejects.toThrow(patron);
            expect(vistas).toBe(2);
        }
    );

    test('lista vacía → Map vacío sin consultas', async () => {
        expect((await cargarHistorialRecienteBatch([])).size).toBe(0);
        expect(mockEstado.cliente.consultas).toHaveLength(0);
    });
});

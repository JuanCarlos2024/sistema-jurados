// ═════════════════════════════════════════════════════════════════════════
// Release 2 — Portal del Jurado ("Mi historial de evaluaciones"), integridad.
//
// Antes, situacionesEvaluacion.js tenía un "modo por defecto" que ante un
// fallo de consulta devolvía { porRodeo: {}, porTipoPorRodeo: {} }: el jurado
// veía "0 situaciones" en rodeos que sí tenían casos. Notas, evaluaciones y
// datos del monitor también ignoraban su error (nota "—", "pendiente",
// puntajes "Sin registro"), y en el detalle un fallo se mostraba como 404/403.
// Regla: 0 situaciones / sin nota solo cuando realmente no existen; un fallo
// responde 500 con un mensaje explícito.
// ═════════════════════════════════════════════════════════════════════════
let mockDb;
jest.mock('../../config/supabase', () => new Proxy({}, { get: (_, k) => mockDb[k] }));

const { crearSupabaseMemoria, llamarRouter } = require('../../services/__fixtures__/supabaseMemoria');
const router = require('./evaluaciones');

const ASIG1 = { id: 'A1', usuario_pagado_id: 'J1', rodeo_id: 'R1', estado: 'activo', publicado: true, estado_designacion: 'aceptado', categoria_aplicada: 'B',
    rodeos: { id: 'R1', club: 'Club Uno', fecha: '2026-03-10', asociacion: 'X', tipo_rodeo_nombre: 'Provincial', temporada_id: 'T1' } };
const EVAL1 = { id: 'EV1', rodeo_id: 'R1', estado: 'publicado', resultados_alterados: true, anulada: false, es_historica_importacion: false,
    observacion_general: 'obs', puntaje_analista_1er: '32', puntaje_analista_2do: null, puntaje_analista_3er: null,
    rodeo: { id: 'R1', club: 'Club Uno', fecha: '2026-03-10', asociacion: 'X', tipo_rodeo_nombre: 'Provincial' } };
const CASOS = [
    { id: 'K1', evaluacion_id: 'EV1', tipo_caso: 'reglamentaria', anulado: false },
    { id: 'K2', evaluacion_id: 'EV1', tipo_caso: 'interpretativa', anulado: false }
];

// Envuelve el cliente en memoria: las consultas a `tabla` responden
// { data: null, error } (como un "TypeError: fetch failed" de PostgREST).
function conFalloEn(cliente, tabla) {
    const error = { message: 'TypeError: fetch failed' };
    const fallida = () => {
        const p = new Proxy(function () {}, {
            get(_, k) {
                if (k === 'then') return (ok, ko) => Promise.resolve({ data: null, error, count: null }).then(ok, ko);
                if (k === 'single' || k === 'maybeSingle') return () => Promise.resolve({ data: null, error });
                return () => p;
            }
        });
        return p;
    };
    return new Proxy(cliente, { get: (obj, k) => k === 'from' ? (t) => (t === tabla ? fallida() : obj.from(t)) : obj[k] });
}

function preparar(tablaFallida) {
    const base = crearSupabaseMemoria({
        tablas: {
            usuarios_pagados: [{ id: 'J1', tipo_persona: 'jurado' }],
            asignaciones: [ASIG1],
            evaluaciones: [EVAL1],
            notas_rodeo: [{ asignacion_id: 'A1', nota: 6.2, fuente: 'evaluacion_tecnica' }],
            evaluacion_casos: CASOS,
            datos_monitor_rodeo: [{ rodeo_id: 'R1', puntaje_oficial_1er: '32', puntaje_oficial_2do: '21', puntaje_oficial_3er: '28' }]
        }
    });
    mockDb = tablaFallida ? conFalloEn(base, tablaFallida) : base;
}

const getHistorial = () => llamarRouter(router, { metodo: 'GET', url: '/historial', query: {}, usuario: { id: 'J1' } });
const getDetalle = () => llamarRouter(router, { metodo: 'GET', url: '/EV1/detalle-historial', params: { id: 'EV1' }, usuario: { id: 'J1' } });

describe('GET /historial — un fallo nunca se muestra como 0 situaciones / sin nota / pendiente', () => {
    test('control: sin fallos, 2 situaciones y nota 6.2', async () => {
        preparar();
        const res = await getHistorial();
        expect(res.statusCode).toBe(200);
        expect(res.body.filas).toHaveLength(1);
        expect(res.body.filas[0].situaciones_total).toBe(2);
        expect(res.body.filas[0].nota).toBe(6.2);
    });
    test.each([
        ['evaluacion_casos', /evaluacion_casos: .*fetch failed/],
        ['evaluaciones', /evaluaciones: .*fetch failed/],
        ['notas_rodeo', /notas_rodeo: .*fetch failed/],
        ['asignaciones', /fetch failed/],
        ['usuarios_pagados', /fetch failed/]
    ])('fallo en %s → 500 con mensaje explícito', async (tabla, motivo) => {
        preparar(tabla);
        const res = await getHistorial();
        expect(res.statusCode).toBe(500);
        expect(res.body.error).toMatch(/^No se pudo cargar tu historial de evaluaciones: /);
        expect(res.body.error).toMatch(motivo);
        expect(res.body.filas).toBeUndefined();
    });
});

describe('GET /:id/detalle-historial — un fallo nunca se muestra como 0 situaciones, 404 ni 403', () => {
    test('control: sin fallos, 200 con nota y puntaje oficial', async () => {
        preparar();
        const res = await getDetalle();
        expect(res.statusCode).toBe(200);
        expect(JSON.stringify(res.body)).toContain('6.2');
    });
    test.each([
        ['evaluacion_casos', /evaluacion_casos: .*fetch failed/],
        ['notas_rodeo', /notas_rodeo: .*fetch failed/],
        ['datos_monitor_rodeo', /datos_monitor_rodeo: .*fetch failed/],
        ['evaluaciones', /evaluaciones: .*fetch failed/],
        ['asignaciones', /asignaciones: .*fetch failed/]
    ])('fallo en %s → 500 con mensaje explícito', async (tabla, motivo) => {
        preparar(tabla);
        const res = await getDetalle();
        expect(res.statusCode).toBe(500);
        expect(res.body.error).toMatch(/^No se pudo cargar el detalle de la evaluación: /);
        expect(res.body.error).toMatch(motivo);
    });
});

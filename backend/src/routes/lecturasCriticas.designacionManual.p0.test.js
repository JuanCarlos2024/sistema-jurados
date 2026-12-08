// ═════════════════════════════════════════════════════════════════════════
// P0 — Designación manual (POST /admin/asignaciones), con fallos inyectados.
// Si falla la lectura de disponibilidad o de cruces de fechas, la operación
// se detiene SIN escribir, con un mensaje comprensible y sin detalle técnico.
// Una lectura EXITOSA sin filas (sin disponibilidad / sin cruces) se trata
// distinto de una lectura FALLIDA. El caso legítimo sigue creando la
// designación. La elegibilidad y la tarifa se simulan (no son parte del cambio).
// ═════════════════════════════════════════════════════════════════════════
jest.mock('../config/supabase', () => ({ from: (t) => global.__sb.from(t), rpc: (...a) => global.__sb.rpc(...a) }));
jest.mock('../middleware/auth', () => {
    const pasa = (q, r, n) => n();
    return new Proxy({}, { get: (_, k) => (k === 'soloRolEvaluacion' ? () => pasa : pasa) });
});
jest.mock('../services/motorPropuestaDesignacion', () => ({ cargarDatosMotor: async () => ({ simulado: true }) }));
jest.mock('../services/configuracionDesignacionRepositorio', () => ({ cargarConfiguracionDesignacionActiva: async () => ({ configuracion: { simulada: true } }) }));
jest.mock('../services/elegibilidadJurado', () => ({
    ...jest.requireActual('../services/elegibilidadJurado'),
    evaluarElegibilidadJurado: () => ({ estado: 'DISPONIBLE_Y_HABILITADO', causas_obligatorias: [], causas_relajables: [] }),
}));
jest.mock('../services/calculo', () => ({
    ...jest.requireActual('../services/calculo'),
    obtenerTarifas: async () => [],
    calcularPagoBase: () => ({ categoria_aplicada: 'B', valor_diario_aplicado: 245000, pago_base_calculado: 245000 }),
}));
jest.mock('../services/auditoria', () => ({ registrar: jest.fn(async () => {}) }));

const FECHA = '2026-12-20';
const FALLA = { data: null, error: { message: 'TypeError: fetch failed' } };

function crearSb(responder) {
    const escrituras = [];
    const from = (tabla) => {
        const q = { tabla, op: 'select' };
        const b = {};
        ['select', 'eq', 'neq', 'in', 'gte', 'lte', 'ilike', 'order', 'limit', 'range', 'not', 'is', 'or'].forEach(m => { b[m] = () => b; });
        ['insert', 'update', 'upsert', 'delete'].forEach(m => { b[m] = (p) => { q.op = m; escrituras.push({ tabla, op: m, payload: p }); return b; }; });
        const resolver = () => Promise.resolve(responder(q) || { data: q.op === 'select' ? [] : null, error: null });
        b.single = () => resolver(); b.maybeSingle = () => resolver();
        b.then = (ok, ko) => resolver().then(ok, ko);
        return b;
    };
    return { from, rpc: jest.fn(async () => ({ data: null, error: null })), escrituras };
}
const base = ({ disponibilidad, cruces }) => (q) => {
    if (q.tabla === 'rodeos') return { data: { id: 'R1', duracion_dias: 1, estado: 'activo', fecha: FECHA }, error: null };
    if (q.tabla === 'usuarios_pagados') return { data: { id: 'U1', nombre_completo: 'JURADO PRUEBA', tipo_persona: 'jurado', categoria: 'B', activo: true }, error: null };
    if (q.tabla === 'disponibilidad_usuarios') return disponibilidad;
    if (q.tabla === 'asignaciones' && q.op === 'select') return cruces;
    if (q.tabla === 'asignaciones' && q.op === 'insert') return { data: { id: 'A-NUEVA', rodeo_id: 'R1' }, error: null };
    return null;
};
const router = require('./admin/asignaciones');
function crear() {
    return new Promise((resolve, reject) => {
        const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(p) { this.cuerpo = p; resolve(this); return this; } };
        router({ method: 'POST', url: '/', originalUrl: '/', path: '/', query: {}, params: {}, headers: {}, ip: '127.0.0.1', get() {},
            body: { rodeo_id: 'R1', personas: [{ usuario_pagado_id: 'U1', tipo_persona: 'jurado' }] },
            usuario: { id: 'admin', tipo: 'administrador', nombre: 'Admin' } }, res, (err) => (err ? reject(err) : resolve({ statusCode: 404 })));
    });
}
const insertsAsignacion = () => global.__sb.escrituras.filter(e => e.tabla === 'asignaciones');
const sinDetalleTecnico = (txt) => expect(txt).not.toMatch(/fetch failed|TypeError/);

describe('POST /admin/asignaciones — designación manual', () => {
    test('falla la lectura de disponibilidad → 422, NINGUNA escritura, mensaje comprensible', async () => {
        global.__sb = crearSb(base({ disponibilidad: FALLA, cruces: { data: [], error: null } }));
        const r = await crear();
        expect(r.statusCode).toBe(422);
        expect(r.cuerpo.error).toMatch(/No se pudo verificar la disponibilidad del jurado\. No se creó la designación/);
        sinDetalleTecnico(r.cuerpo.error);
        expect(global.__sb.escrituras).toEqual([]);
        expect(global.__sb.rpc).not.toHaveBeenCalled();
    });
    test('falla la lectura de cruces de fechas → 422, NINGUNA escritura', async () => {
        global.__sb = crearSb(base({ disponibilidad: { data: [{ fecha: FECHA }], error: null }, cruces: FALLA }));
        const r = await crear();
        expect(r.statusCode).toBe(422);
        expect(r.cuerpo.error).toMatch(/No se pudo verificar el cruce de fechas del jurado/);
        sinDetalleTecnico(r.cuerpo.error);
        expect(insertsAsignacion()).toEqual([]);
    });
    test('lectura EXITOSA sin disponibilidad declarada → motivo de negocio (distinto de un fallo), sin escritura', async () => {
        global.__sb = crearSb(base({ disponibilidad: { data: [], error: null }, cruces: { data: [], error: null } }));
        const r = await crear();
        expect(r.statusCode).toBe(422);
        expect(r.cuerpo.error).toBe('El jurado no tiene disponibilidad declarada para todas las fechas del rodeo');
        expect(insertsAsignacion()).toEqual([]);
    });
    test('lectura EXITOSA con un cruce real → motivo de negocio, sin escritura', async () => {
        global.__sb = crearSb(base({ disponibilidad: { data: [{ fecha: FECHA }], error: null }, cruces: { data: [{ id: 'A9', rodeos: { fecha: FECHA, duracion_dias: 1, club: 'OTRO CLUB' } }], error: null } }));
        const r = await crear();
        expect(r.statusCode).toBe(422);
        expect(r.cuerpo.error).toMatch(/ya está asignado a otro rodeo en fechas que se cruzan/);
        expect(insertsAsignacion()).toEqual([]);
    });
    test('control: lecturas exitosas, disponibilidad y sin cruces → 201 y UNA designación creada', async () => {
        global.__sb = crearSb(base({ disponibilidad: { data: [{ fecha: FECHA }], error: null }, cruces: { data: [], error: null } }));
        const r = await crear();
        expect(r.statusCode).toBe(201);
        expect(insertsAsignacion()).toHaveLength(1);
        expect(insertsAsignacion()[0].payload).toMatchObject({ rodeo_id: 'R1', usuario_pagado_id: 'U1', estado: 'activo', publicado: false });
    });
});

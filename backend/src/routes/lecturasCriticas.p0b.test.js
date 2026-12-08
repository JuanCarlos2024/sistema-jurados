// ═════════════════════════════════════════════════════════════════════════
// Hotfix P0 adicional (2026-12-08) — hallados en la revisión manual de P1.
// Cada prueba inyecta el error en ESA lectura y exige: la operación se
// detiene, NINGUNA escritura indebida, mensaje comprensible sin detalle
// técnico; y un control con lecturas exitosas que sigue funcionando.
// ═════════════════════════════════════════════════════════════════════════
jest.mock('../config/supabase', () => ({ from: (t) => global.__sb.from(t), rpc: (...a) => global.__sb.rpc(...a) }));
jest.mock('../middleware/auth', () => {
    const pasa = (q, r, n) => n();
    return new Proxy({}, { get: (_, k) => (k === 'soloRolEvaluacion' ? () => pasa : pasa) });
});
jest.mock('../services/asignacionHistorica', () => ({ ...jest.requireActual('../services/asignacionHistorica'), esAsignacionHistoricaImportada: async () => false }));
jest.mock('../services/calculo', () => ({ ...jest.requireActual('../services/calculo'), obtenerBonoParaDistancia: async () => ({ id: 'CFG1', nombre: 'Tramo 350+', monto: 50000 }) }));
jest.mock('../services/auditoria', () => ({ registrar: jest.fn(async () => {}) }));
jest.mock('../services/publicacion', () => ({ ...jest.requireActual('../services/publicacion'), intentarAutoPublicar: jest.fn(async () => null), generarRevisionResultadoAlterado: jest.fn(async () => ({})) }));

const FALLA = { data: null, count: null, error: { message: 'TypeError: fetch failed' } };
function crearSb(responder) {
    const escrituras = [];
    const from = (tabla) => {
        const q = { tabla, op: 'select', filtros: {}, opciones: {} };
        const b = {};
        ['neq', 'in', 'gte', 'lte', 'ilike', 'order', 'limit', 'range', 'not', 'is', 'or'].forEach(m => { b[m] = () => b; });
        b.select = (c, o) => { if (o) q.opciones = o; return b; };
        b.eq = (c, v) => { q.filtros[c] = v; return b; };
        ['insert', 'update', 'upsert', 'delete'].forEach(m => { b[m] = (p) => { q.op = m; q.payload = p; escrituras.push({ tabla, op: m, payload: p }); return b; }; });
        const resolver = () => Promise.resolve(responder(q) || { data: q.op === 'select' ? [] : null, error: null });
        b.single = () => resolver(); b.maybeSingle = () => resolver();
        b.then = (ok, ko) => resolver().then(ok, ko);
        return b;
    };
    return { from, rpc: jest.fn(async () => ({ data: null, error: null })), escrituras };
}
function llamar(router, metodo, url, { body = {}, params = {} } = {}) {
    return new Promise((resolve, reject) => {
        const res = { statusCode: 200, headersSent: false, status(c) { this.statusCode = c; return this; }, json(p) { this.cuerpo = p; resolve(this); return this; } };
        router({ method: metodo, url, originalUrl: url, path: url, query: {}, params, body, headers: {}, ip: '127.0.0.1', get() {},
            usuario: { id: 'admin', tipo: 'administrador', nombre: 'Admin', rol_evaluacion: null } }, res, (err) => (err ? reject(err) : resolve({ statusCode: 404 })));
    });
}
const sinDetalle = (t) => expect(t).not.toMatch(/fetch failed|TypeError/);
let errorConsola;
beforeAll(() => { errorConsola = jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterAll(() => errorConsola.mockRestore());

describe('Cerrar ciclo (modo apelación) — nunca resolver casos ignorando rechazos', () => {
    const router = require('./admin/ciclos');
    const base = ({ jurados, respuestas }) => (q) => {
        if (q.tabla === 'evaluacion_ciclos' && q.op === 'select') return { data: { id: 'C1', estado: 'abierto', numero_ciclo: 1, evaluacion_id: 'E1', es_ciclo_sin_casos: false, evaluacion: { id: 'E1', rodeo_id: 'R1', modo_flujo: 'apelacion_jurado' } }, error: null };
        if (q.tabla === 'evaluacion_casos' && q.op === 'select' && q.opciones.head) return { data: null, count: q.filtros.estado === 'pendiente_analista' ? 1 : 1, error: null };
        if (q.tabla === 'evaluacion_casos' && q.op === 'select') return { data: [{ id: 'K1', tipo_caso: 'reglamentaria', descuento_puntos: 2 }], error: null };
        if (q.tabla === 'asignaciones') return jurados;
        if (q.tabla === 'evaluacion_respuestas_jurado' && q.op === 'select') return respuestas;
        return null;
    };
    const cerrar = () => llamar(router, 'POST', '/C1/cerrar', { params: { id: 'C1' } });
    test('falla la lectura de jurados → 500 y NINGUNA escritura (antes: caso resuelto como "aceptado")', async () => {
        global.__sb = crearSb(base({ jurados: FALLA, respuestas: { data: [], error: null } }));
        const r = await cerrar();
        expect(r.statusCode).toBe(500);
        expect(r.cuerpo.error).toBe('No se pudieron leer los jurados del rodeo. El ciclo no se cerró; intente nuevamente.');
        expect(global.__sb.escrituras).toEqual([]);
    });
    test('falla la lectura de respuestas → 500 y NINGUNA escritura (antes: rechazos ignorados)', async () => {
        global.__sb = crearSb(base({ jurados: { data: [{ id: 'A1' }, { id: 'A2' }], error: null }, respuestas: FALLA }));
        const r = await cerrar();
        expect(r.statusCode).toBe(500);
        sinDetalle(r.cuerpo.error);
        expect(global.__sb.escrituras).toEqual([]);
    });
    test('control: con un rechazo real leído, el caso pasa a revisión del analista (nunca se resuelve solo)', async () => {
        global.__sb = crearSb(base({ jurados: { data: [{ id: 'A1' }, { id: 'A2' }], error: null }, respuestas: { data: [{ caso_id: 'K1', asignacion_id: 'A1', decision: 'rechaza' }, { caso_id: 'K1', asignacion_id: 'A2', decision: 'acepta' }], error: null } }));
        const r = await cerrar();
        expect(r.statusCode).toBe(200);
        const upd = global.__sb.escrituras.filter(e => e.tabla === 'evaluacion_casos' && e.op === 'update');
        expect(upd).toHaveLength(1);
        expect(upd[0].payload.estado).toBe('pendiente_analista');
    });
});

describe('Aprobar evaluación — sincronización previa a publicar', () => {
    const router = require('./admin/evaluaciones');
    const casos = [{ id: 'K1', ciclo_id: 'C1', tipo_caso: 'reglamentaria', descuento_puntos: 2, estado: 'pendiente_analista', decision_analista: null, decision_comision: null }];
    test('falla la lectura de respuestas → 500, NO resuelve casos y NO llama a la publicación', async () => {
        global.__sb = crearSb((q) => {
            if (q.tabla === 'evaluacion_casos' && q.op === 'select') return { data: casos, error: null };
            if (q.tabla === 'evaluacion_respuestas_jurado') return FALLA;
            return null;
        });
        const r = await llamar(router, 'POST', '/E1/aprobar', { params: { id: 'E1' } });
        expect(r.statusCode).toBe(500);
        expect(r.cuerpo.error).toBe('No se pudieron verificar los casos antes de publicar. La evaluación no se publicó; intente nuevamente.');
        expect(global.__sb.escrituras).toEqual([]);
        expect(global.__sb.rpc).not.toHaveBeenCalled();
    });
    test('falla la lectura de casos pendientes → 500 y NO llama a la publicación', async () => {
        global.__sb = crearSb((q) => (q.tabla === 'evaluacion_casos' ? FALLA : null));
        const r = await llamar(router, 'POST', '/E1/aprobar', { params: { id: 'E1' } });
        expect(r.statusCode).toBe(500);
        expect(global.__sb.rpc).not.toHaveBeenCalled();
    });
    test('control: rechazo con decisión "aceptada" del analista → sin_descuento y luego la publicación', async () => {
        global.__sb = crearSb((q) => {
            if (q.tabla === 'evaluacion_casos' && q.op === 'select') return { data: q.filtros.ciclo_id ? [] : casos, error: null };
            if (q.tabla === 'evaluacion_respuestas_jurado') return { data: [{ caso_id: 'K1', decision: 'rechaza', decision_analista: 'aceptada', decision_comite: null, descuento_final: 0 }], error: null };
            return null;
        });
        global.__sb.rpc.mockResolvedValue({ data: { ok: true }, error: null });
        const r = await llamar(router, 'POST', '/E1/aprobar', { params: { id: 'E1' } });
        expect(r.statusCode).toBe(200);
        const upd = global.__sb.escrituras.find(e => e.tabla === 'evaluacion_casos' && e.op === 'update');
        expect(upd.payload).toMatchObject({ estado: 'resuelto', resolucion_final: 'sin_descuento' });
        expect(global.__sb.rpc).toHaveBeenCalledWith('publicar_evaluacion', expect.any(Object));
    });
});

describe('Km desde administración — nunca un bono duplicado', () => {
    const router = require('./admin/asignaciones');
    const asig = { data: { id: 'A1', rodeo_id: 'R1', usuario_pagado_id: 'U1', distancia_km: 100, estado: 'activo' }, error: null };
    test('falla la lectura del bono existente → NO inserta bono; se informa para reintentar', async () => {
        global.__sb = crearSb((q) => {
            if (q.tabla === 'asignaciones' && q.op === 'select') return asig;
            if (q.tabla === 'bonos_solicitados' && q.op === 'select') return FALLA;
            return null;
        });
        const r = await llamar(router, 'PATCH', '/A1/km', { params: { id: 'A1' }, body: { distancia_km: 500 } });
        expect(global.__sb.escrituras.filter(e => e.tabla === 'bonos_solicitados')).toEqual([]);
        expect(JSON.stringify(r.cuerpo)).toMatch(/No se pudo verificar la solicitud de bono existente/);
        sinDetalle(JSON.stringify(r.cuerpo));
    });
    test('control: bono existente leído → se ACTUALIZA ese bono (no se inserta otro)', async () => {
        global.__sb = crearSb((q) => {
            if (q.tabla === 'asignaciones' && q.op === 'select') return asig;
            if (q.tabla === 'bonos_solicitados' && q.op === 'select') return { data: [{ id: 'B1', estado: 'pendiente', distancia_declarada: 400 }], error: null };
            if (q.tabla === 'bonos_solicitados' && q.op === 'update') return { data: { id: 'B1', estado: 'pendiente' }, error: null };
            return null;
        });
        await llamar(router, 'PATCH', '/A1/km', { params: { id: 'A1' }, body: { distancia_km: 500 } });
        const bonos = global.__sb.escrituras.filter(e => e.tabla === 'bonos_solicitados');
        expect(bonos.map(b => b.op)).toEqual(['update']);
    });
    test('control: sin bono previo (lectura exitosa vacía) → inserta UNO', async () => {
        global.__sb = crearSb((q) => {
            if (q.tabla === 'asignaciones' && q.op === 'select') return asig;
            if (q.tabla === 'bonos_solicitados' && q.op === 'insert') return { data: { id: 'B2', estado: 'pendiente' }, error: null };
            return null;
        });
        await llamar(router, 'PATCH', '/A1/km', { params: { id: 'A1' }, body: { distancia_km: 500 } });
        expect(global.__sb.escrituras.filter(e => e.tabla === 'bonos_solicitados').map(b => b.op)).toEqual(['insert']);
    });
});

describe('Capacitaciones — quitar asignación', () => {
    const router = require('./admin/capacitaciones');
    test('falla el conteo de intentos → 500 y NO borra (los intentos se borrarían en cascada)', async () => {
        global.__sb = crearSb((q) => (q.tabla === 'capacitacion_intentos' ? FALLA : null));
        const r = await llamar(router, 'DELETE', '/asignaciones/CA1', { params: { id: 'CA1' } });
        expect(r.statusCode).toBe(500);
        sinDetalle(r.cuerpo.error);
        expect(global.__sb.escrituras).toEqual([]);
    });
    test('con intentos (conteo exitoso) → 400, no borra; sin intentos → borra', async () => {
        global.__sb = crearSb((q) => (q.tabla === 'capacitacion_intentos' ? { data: null, count: 2, error: null } : null));
        expect((await llamar(router, 'DELETE', '/asignaciones/CA1', { params: { id: 'CA1' } })).statusCode).toBe(400);
        expect(global.__sb.escrituras).toEqual([]);
        global.__sb = crearSb((q) => (q.tabla === 'capacitacion_intentos' ? { data: null, count: 0, error: null } : null));
        expect((await llamar(router, 'DELETE', '/asignaciones/CA1', { params: { id: 'CA1' } })).statusCode).toBe(200);
        expect(global.__sb.escrituras.map(e => e.tabla + ':' + e.op)).toEqual(['capacitacion_asignaciones:delete']);
    });
});

describe('Escrituras intermedias fallidas — nunca se avanza al cierre ni a la publicación', () => {
    const ciclos = require('./admin/ciclos');
    const evaluaciones = require('./admin/evaluaciones');
    const cicloDe = (modo) => ({ data: { id: 'C1', estado: 'abierto', numero_ciclo: 2, evaluacion_id: 'E1', es_ciclo_sin_casos: false, evaluacion: { id: 'E1', rodeo_id: 'R1', modo_flujo: modo } }, error: null });
    const escenario = (modo, { falla }) => (q) => {
        if (q.tabla === 'evaluacion_ciclos' && q.op === 'select') return cicloDe(modo);
        if (q.tabla === 'evaluacion_casos' && q.op === 'select' && q.opciones.head) return { data: null, count: 0, error: null };
        if (q.tabla === 'evaluacion_casos' && q.op === 'select') return { data: [{ id: 'K1', tipo_caso: 'reglamentaria', descuento_puntos: 2 }, { id: 'K2', tipo_caso: 'reglamentaria', descuento_puntos: 2 }], error: null };
        if (q.tabla === 'asignaciones') return { data: [{ id: 'A1' }], error: null };
        if (q.tabla === 'evaluacion_respuestas_jurado' && q.op === 'select') return { data: [{ caso_id: 'K1', asignacion_id: 'A1', decision: 'acepta' }], error: null };
        return falla(q) || null;
    };
    const cerrar = () => llamar(ciclos, 'POST', '/C1/cerrar', { params: { id: 'C1' } });
    test('descuento automático: falla la actualización del 2.º caso → 500 y el ciclo NO se cierra', async () => {
        let n = 0;
        global.__sb = crearSb(escenario('descuento_automatico', { falla: (q) => (q.tabla === 'evaluacion_casos' && q.op === 'update' && ++n === 2 ? FALLA : null) }));
        const r = await cerrar();
        expect(r.statusCode).toBe(500);
        sinDetalle(r.cuerpo.error);
        expect(global.__sb.escrituras.filter(e => e.tabla === 'evaluacion_ciclos')).toEqual([]);
    });
    test('apelación: falla el registro de "sin respuesta" → 500, NINGÚN caso se actualiza', async () => {
        global.__sb = crearSb(escenario('apelacion_jurado', { falla: (q) => (q.tabla === 'evaluacion_respuestas_jurado' && q.op === 'insert' ? FALLA : null) }));
        const r = await cerrar();
        expect(r.statusCode).toBe(500);
        expect(global.__sb.escrituras.filter(e => e.tabla === 'evaluacion_casos' || e.tabla === 'evaluacion_ciclos')).toEqual([]);
    });
    test('apelación: falla la actualización de un caso → 500 y el ciclo NO se cierra', async () => {
        global.__sb = crearSb(escenario('apelacion_jurado', { falla: (q) => (q.tabla === 'evaluacion_casos' && q.op === 'update' ? FALLA : null) }));
        const r = await cerrar();
        expect(r.statusCode).toBe(500);
        expect(global.__sb.escrituras.filter(e => e.tabla === 'evaluacion_ciclos')).toEqual([]);
    });
    test('aprobar: falla la actualización de un caso en la sincronización → 500 y NO se publica', async () => {
        global.__sb = crearSb((q) => {
            if (q.tabla === 'evaluacion_casos' && q.op === 'select') return { data: [{ id: 'K1', ciclo_id: 'C1', tipo_caso: 'reglamentaria', descuento_puntos: 2, estado: 'pendiente_analista', decision_analista: null, decision_comision: null }], error: null };
            if (q.tabla === 'evaluacion_respuestas_jurado') return { data: [], error: null };
            if (q.tabla === 'evaluacion_casos' && q.op === 'update') return FALLA;
            return null;
        });
        const r = await llamar(evaluaciones, 'POST', '/E1/aprobar', { params: { id: 'E1' } });
        expect(r.statusCode).toBe(500);
        expect(global.__sb.rpc).not.toHaveBeenCalled();
        expect(global.__sb.escrituras.filter(e => e.tabla === 'evaluacion_ciclos')).toEqual([]);
    });
});

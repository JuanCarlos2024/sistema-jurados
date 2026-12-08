// ═════════════════════════════════════════════════════════════════════════
// Lecturas críticas P0 (2026-12-07): lecturas cuyo error se ignoraba y que
// "fallaban abiertas" antes de una ESCRITURA. Un error de lectura se
// interpretaba como "no existe / sin conflicto / sin pendientes" y la
// operación seguía: designación con cruce de fechas, rodeo duplicado, bono
// duplicado, evaluación finalizada con respuestas o descuentos sin leer.
// Cada prueba inyecta el error en ESA lectura y exige: respuesta de error
// explícita y NINGUNA escritura posterior.
// ═════════════════════════════════════════════════════════════════════════
jest.mock('../config/supabase', () => ({ from: (t) => global.__sb.from(t), rpc: (...a) => global.__sb.rpc(...a) }));
jest.mock('../middleware/auth', () => {
    const pasa = (q, r, n) => n();
    return new Proxy({}, { get: (_, k) => (k === 'soloRolEvaluacion' ? () => pasa : pasa) });
});

// Simulador: respuestas por tabla (función que recibe la consulta) y registro de escrituras.
function crearSb(responder) {
    const escrituras = [];
    const from = (tabla) => {
        const q = { tabla, op: 'select', filtros: {}, metodo: 'then' };
        const b = {};
        ['select', 'neq', 'in', 'gte', 'lte', 'ilike', 'order', 'limit', 'range', 'not', 'is', 'or'].forEach(m => { b[m] = (...a) => { if (m === 'neq') q.filtros['!' + a[0]] = a[1]; return b; }; });
        b.eq = (c, v) => { q.filtros[c] = v; return b; };
        ['insert', 'update', 'upsert', 'delete'].forEach(m => { b[m] = (p) => { q.op = m; q.payload = p; escrituras.push({ tabla, op: m, payload: p }); return b; }; });
        const resolver = () => Promise.resolve(responder(q) || { data: q.metodo === 'then' ? [] : null, error: null });
        b.single = () => { q.metodo = 'single'; return resolver(); };
        b.maybeSingle = () => { q.metodo = 'maybeSingle'; return resolver(); };
        b.then = (ok, ko) => resolver().then(ok, ko);
        return b;
    };
    return { from, rpc: jest.fn(async () => ({ data: null, error: null })), escrituras };
}
const FALLA = { data: null, error: { message: 'TypeError: fetch failed' } };

function llamar(router, metodo, url, { body = {}, params = {}, usuario = { id: 'admin', tipo: 'administrador', nombre: 'Admin' } } = {}) {
    return new Promise((resolve, reject) => {
        const res = { statusCode: 200, headersSent: false, status(c) { this.statusCode = c; return this; }, json(p) { this.cuerpo = p; resolve(this); return this; }, send(p) { this.cuerpo = p; resolve(this); return this; } };
        router({ method: metodo, url, originalUrl: url, path: url, query: {}, params, body, headers: {}, usuario, ip: '127.0.0.1', get() {} }, res, (err) => (err ? reject(err) : resolve({ statusCode: 404 })));
    });
}

describe('Portal del Jurado — bonos: nunca un bono duplicado por un error de lectura', () => {
    const router = require('./usuario/bonos');
    test('POST /usuario/bonos: falla la verificación de bono existente → 500 y NO inserta', async () => {
        global.__sb = crearSb((q) => {
            if (q.tabla === 'asignaciones') return { data: { id: 'A1', rodeo_id: 'R1', estado: 'activo' }, error: null };
            if (q.tabla === 'bonos_solicitados' && q.op === 'select') return FALLA;
            return null;
        });
        const r = await llamar(router, 'POST', '/', { body: { asignacion_id: 'A1', distancia_km: 500 }, usuario: { id: 'U1' } });
        expect(r.statusCode).toBe(500);
        expect(r.cuerpo.error).toMatch(/ya existe un bono/); expect(r.cuerpo.error).not.toMatch(/fetch failed|TypeError/);
        expect(global.__sb.escrituras).toEqual([]);
    });
    test('control: sin error de lectura y sin bono previo → inserta una vez', async () => {
        global.__sb = crearSb((q) => {
            if (q.tabla === 'asignaciones') return { data: { id: 'A1', rodeo_id: 'R1', estado: 'activo' }, error: null };
            if (q.tabla === 'bonos_config') return { data: [], error: null };
            if (q.tabla === 'bonos_solicitados' && q.op === 'insert') return { data: { id: 'B1', estado: 'aprobado_auto' }, error: null };
            return null;
        });
        const r = await llamar(router, 'POST', '/', { body: { asignacion_id: 'A1', distancia_km: 100 }, usuario: { id: 'U1' } });
        expect(r.statusCode).toBeLessThan(300);
        expect(global.__sb.escrituras.filter(e => e.tabla === 'bonos_solicitados' && e.op === 'insert')).toHaveLength(1);
    });
});

describe('Portal del Jurado — cambio de km', () => {
    const router = require('./usuario/asignaciones');
    const futuro = new Date(Date.now() + 20 * 86400000).toISOString().slice(0, 10);
    test('PATCH /:id/km: falla la lectura del bono existente → 500 y NINGUNA escritura (ni la distancia)', async () => {
        global.__sb = crearSb((q) => {
            if (q.tabla === 'asignaciones' && q.op === 'select') return { data: { id: 'A1', rodeo_id: 'R1', usuario_pagado_id: 'U1', estado: 'activo', estado_designacion: 'aceptado', distancia_km: 100, rodeos: { club: 'X', fecha: futuro } }, error: null };
            if (q.tabla === 'bonos_solicitados' && q.op === 'select') return FALLA;
            return null;
        });
        const r = await llamar(router, 'PATCH', '/A1/km', { params: { id: 'A1' }, body: { distancia_km: 600 }, usuario: { id: 'U1' } });
        expect(r.statusCode).toBe(500);
        expect(r.cuerpo.error).toMatch(/solicitud de bono/); expect(r.cuerpo.error).not.toMatch(/fetch failed|TypeError/);
        expect(global.__sb.escrituras).toEqual([]);
    });
});

describe('Análisis de Casos — finalizar evaluación', () => {
    const router = require('./admin/evaluaciones');
    const base = (extra) => (q) => {
        if (q.tabla === 'evaluaciones' && q.op === 'select') return { data: { id: 'E1', estado: 'en_proceso' }, error: null };
        return extra(q);
    };
    test('falla la lectura de casos no resueltos → 500 y NO finaliza ni escribe', async () => {
        global.__sb = crearSb(base((q) => (q.tabla === 'evaluacion_casos' ? FALLA : null)));
        const r = await llamar(router, 'POST', '/E1/finalizar', { params: { id: 'E1' } });
        expect(r.statusCode).toBe(500);
        expect(r.cuerpo.error).toMatch(/casos de la evaluación/); expect(r.cuerpo.error).not.toMatch(/fetch failed|TypeError/);
        expect(global.__sb.escrituras).toEqual([]);
        expect(global.__sb.rpc).not.toHaveBeenCalled();
    });
    const casos = [{ id: 'K1', ciclo_id: 'C1', tipo_caso: 'reglamentaria', estado: 'abierto', decision_analista: null, decision_comision: null }];
    test('falla la lectura de respuestas pendientes → 500 y NO escribe', async () => {
        global.__sb = crearSb(base((q) => {
            if (q.tabla === 'evaluacion_casos' && q.op === 'select') return { data: casos, error: null };
            if (q.tabla === 'evaluacion_respuestas_jurado') return FALLA;
            return null;
        }));
        const r = await llamar(router, 'POST', '/E1/finalizar', { params: { id: 'E1' } });
        expect(r.statusCode).toBe(500);
        expect(r.cuerpo.error).toMatch(/respuestas de los jurados/); expect(r.cuerpo.error).not.toMatch(/fetch failed|TypeError/);
        expect(global.__sb.escrituras).toEqual([]);
    });
    test('falla la lectura de descuentos → 500; NUNCA resuelve los casos como "sin_descuento"', async () => {
        let lecturasResp = 0;
        global.__sb = crearSb(base((q) => {
            if (q.tabla === 'evaluacion_casos' && q.op === 'select') return { data: casos, error: null };
            if (q.tabla === 'evaluacion_respuestas_jurado') return ++lecturasResp === 1 ? { data: [], error: null } : FALLA;
            return null;
        }));
        const r = await llamar(router, 'POST', '/E1/finalizar', { params: { id: 'E1' } });
        expect(r.statusCode).toBe(500);
        expect(r.cuerpo.error).toMatch(/descuentos/); expect(r.cuerpo.error).not.toMatch(/fetch failed|TypeError/);
        expect(global.__sb.escrituras.filter(e => e.tabla === 'evaluacion_casos')).toEqual([]);
    });
});

describe('Pendientes de importación — POST /pendientes/:id/resolver', () => {
    const router = require('./admin/asignaciones');
    const pend = (rodeos, extra = () => null) => (q) => {
        if (q.tabla === 'importaciones_pendientes' && q.op === 'select') return { data: { id: 'P1', estado: 'pendiente', importacion_id: 'I1', datos_originales: { Fecha: '2026-11-07', Club: 'CLUB' } }, error: null };
        if (q.tabla === 'usuarios_pagados') return { data: { id: 'U1', nombre_completo: 'J', tipo_persona: 'jurado', categoria: 'B' }, error: null };
        if (q.tabla === 'tipos_rodeo') return { data: { id: 'T1', nombre: 'Provincial', duracion_dias: 1 }, error: null };
        if (q.tabla === 'configuracion_tarifas') return { data: [{ categoria: 'B', valor_diario: 245000, valor_2_dias: 490000 }], error: null };
        if (q.tabla === 'rodeos' && q.op === 'select') return rodeos;
        return extra(q);
    };
    const resolver = () => llamar(router, 'POST', '/pendientes/P1/resolver', { params: { id: 'P1' }, body: { accion: 'insertar', usuario_pagado_id: 'U1', tipo_rodeo_id: 'T1' } });
    test('falla la lectura del pendiente → 500 (no "no encontrado"), sin escrituras', async () => {
        global.__sb = crearSb((q) => (q.tabla === 'importaciones_pendientes' ? FALLA : null));
        const r = await resolver();
        expect(r.statusCode).toBe(500);
        expect(r.cuerpo.error).toBe('No se pudo leer el registro pendiente.');
        expect(global.__sb.escrituras).toEqual([]);
    });
    test('pendiente inexistente (lectura exitosa, sin fila) → 404, distinto de un fallo', async () => {
        global.__sb = crearSb((q) => (q.tabla === 'importaciones_pendientes' ? { data: null, error: null } : null));
        const r = await resolver();
        expect(r.statusCode).toBe(404);
    });
    test('falla la búsqueda del rodeo → 500 y NO crea rodeo ni designación', async () => {
        global.__sb = crearSb(pend(FALLA));
        const r = await resolver();
        expect(r.statusCode).toBe(500);
        expect(r.cuerpo.error).toMatch(/rodeo ya existe/); expect(r.cuerpo.error).not.toMatch(/fetch failed|TypeError/);
        expect(global.__sb.escrituras).toEqual([]);
    });
    test('control: rodeo existente → reutiliza el rodeo, crea UNA designación y marca el pendiente', async () => {
        global.__sb = crearSb(pend({ data: [{ id: 'R-EXISTE' }], error: null }, (q) => (q.tabla === 'asignaciones' && q.op === 'insert' ? { data: { id: 'A1' }, error: null } : null)));
        const r = await resolver();
        expect(r.statusCode).toBe(200);
        const esc = global.__sb.escrituras;
        expect(esc.filter(e => e.tabla === 'rodeos')).toEqual([]);
        expect(esc.filter(e => e.tabla === 'asignaciones')).toHaveLength(1);
        expect(esc.find(e => e.tabla === 'asignaciones').payload.rodeo_id).toBe('R-EXISTE');
        expect(esc.filter(e => e.tabla === 'importaciones_pendientes' && e.op === 'update')).toHaveLength(1);
    });
    test('falla la creación de la designación → 500 y el pendiente NO se marca como resuelto', async () => {
        global.__sb = crearSb(pend({ data: [{ id: 'R-EXISTE' }], error: null }, (q) => (q.tabla === 'asignaciones' && q.op === 'insert' ? FALLA : null)));
        const r = await resolver();
        expect(r.statusCode).toBe(500);
        expect(r.cuerpo.error).not.toMatch(/fetch failed|TypeError/);
        expect(global.__sb.escrituras.filter(e => e.tabla === 'importaciones_pendientes')).toEqual([]);
    });
});

describe('Finalizar evaluación — sin escrituras parciales que habiliten el cierre', () => {
    const router = require('./admin/evaluaciones');
    const casos = [
        { id: 'K1', ciclo_id: 'C1', tipo_caso: 'reglamentaria', estado: 'abierto', decision_analista: null, decision_comision: null },
        { id: 'K2', ciclo_id: 'C1', tipo_caso: 'reglamentaria', estado: 'abierto', decision_analista: null, decision_comision: null },
    ];
    const escenario = (falloUpdateN) => {
        let updates = 0, lecturasResp = 0;
        return (q) => {
            if (q.tabla === 'evaluaciones' && q.op === 'select') return { data: { id: 'E1', estado: 'en_proceso' }, error: null };
            if (q.tabla === 'evaluacion_casos' && q.op === 'select') return { data: q.filtros.ciclo_id ? [] : casos, error: null };   // tras resolverlos, el ciclo ya no tiene pendientes
            if (q.tabla === 'evaluacion_respuestas_jurado') return ++lecturasResp === 1 ? { data: [], error: null } : { data: [{ caso_id: 'K1', descuento_final: 2 }], error: null };
            if (q.tabla === 'evaluacion_casos' && q.op === 'update') return ++updates === falloUpdateN ? FALLA : { data: null, error: null };
            return null;
        };
    };
    test('falla la actualización del 2.º caso → 500; NO cierra ciclos ni intenta publicar; mensaje sin detalle técnico', async () => {
        global.__sb = crearSb(escenario(2));
        const r = await llamar(router, 'POST', '/E1/finalizar', { params: { id: 'E1' } });
        expect(r.statusCode).toBe(500);
        expect(r.cuerpo.error).toMatch(/No se pudo resolver uno de los casos. La evaluación no se finalizó; reintente/);
        expect(r.cuerpo.error).not.toMatch(/fetch failed|TypeError|K2/);
        expect(global.__sb.escrituras.filter(e => e.tabla === 'evaluacion_ciclos')).toEqual([]);
        expect(global.__sb.escrituras.filter(e => e.tabla === 'evaluacion_auditoria')).toEqual([]);
        expect(global.__sb.rpc).not.toHaveBeenCalled();
    });
    test('control: todas las lecturas y escrituras OK → resuelve ambos casos y continúa al cierre', async () => {
        global.__sb = crearSb(escenario(-1));
        const r = await llamar(router, 'POST', '/E1/finalizar', { params: { id: 'E1' } });
        const upd = global.__sb.escrituras.filter(e => e.tabla === 'evaluacion_casos' && e.op === 'update');
        expect(r.statusCode).toBe(409);   // la publicación (RPC simulada) no se completa: respuesta explícita
        expect(upd).toHaveLength(2);
        expect(upd.map(u => [u.payload.estado, u.payload.resolucion_final])).toEqual([['resuelto', 'reglamentaria_confirmada'], ['resuelto', 'sin_descuento']]);
        expect(global.__sb.escrituras.filter(e => e.tabla === 'evaluacion_ciclos')).toHaveLength(1);
    });
});

describe('Importación — búsqueda de rodeo existente (verificación estructural)', () => {
    // procesarImportacion requiere un archivo Excel completo; el error lanzado
    // queda dentro del try/catch de la fila: se cuenta como error y la fila no
    // se inserta (el detalle solo va al log del servidor).
    test('el código verifica el error de ambas búsquedas antes de crear el rodeo', () => {
        const src = require('fs').readFileSync(require('path').join(__dirname, '../services/importacion.js'), 'utf8');
        expect((src.match(/const \{ data: rodeoExistente, error: errRodeoEx \}/g) || []).length).toBe(2);
        expect((src.match(/if \(errRodeoEx\) throw new Error/g) || []).length).toBe(2);
    });
});

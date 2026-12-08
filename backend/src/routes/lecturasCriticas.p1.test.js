// ═════════════════════════════════════════════════════════════════════════
// Correcciones P1 (2026-12-08) — revisión manual de lecturas sin verificación
// de error. Cada prueba inyecta el error en ESA lectura y exige que no quede
// un estado inconsistente (ciclo cerrado con casos sin resolver, publicación
// intentada, borrado parcial, Excel vacío o truncado), con mensaje sin
// detalle técnico; y controles con lecturas exitosas.
// ═════════════════════════════════════════════════════════════════════════
jest.mock('../config/supabase', () => ({ from: (t) => global.__sb.from(t), rpc: (...a) => global.__sb.rpc(...a) }));
jest.mock('../middleware/auth', () => {
    const pasa = (q, r, n) => n();
    return new Proxy({}, { get: (_, k) => (k === 'soloRolEvaluacion' ? () => pasa : pasa) });
});

const FALLA = { data: null, count: null, error: { message: 'TypeError: fetch failed' } };
function crearSb(responder) {
    const escrituras = [];
    const from = (tabla) => {
        const q = { tabla, op: 'select', filtros: {}, opciones: {} };
        const b = {};
        ['neq', 'in', 'gte', 'lte', 'ilike', 'order', 'limit', 'not', 'is', 'or'].forEach(m => { b[m] = () => b; });
        b.range = (d, h) => { q.rango = [d, h]; return b; };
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

describe('Cerrar ciclo — nunca cerrar sin haber leído lo necesario', () => {
    const router = require('./admin/ciclos');
    const ciclo = (modo) => ({ data: { id: 'C1', estado: 'abierto', numero_ciclo: 2, evaluacion_id: 'E1', es_ciclo_sin_casos: false, evaluacion: { id: 'E1', rodeo_id: 'R1', modo_flujo: modo } }, error: null });
    const cerrar = () => llamar(router, 'POST', '/C1/cerrar', { params: { id: 'C1' } });
    test.each([
        ['descuento automático: conteo de derivados a Comisión', 'descuento_automatico', (q) => q.opciones.head && q.filtros.estado === 'derivado_comision'],
        ['descuento automático: casos visibles', 'descuento_automatico', (q) => !q.opciones.head && q.filtros.estado === 'visible_jurado'],
        ['apelación: total de casos', 'apelacion_jurado', (q) => q.opciones.head && !q.filtros.estado],
        ['apelación: casos visibles', 'apelacion_jurado', (q) => !q.opciones.head && q.filtros.estado === 'visible_jurado'],
        ['apelación: pendientes del analista', 'apelacion_jurado', (q) => q.opciones.head && q.filtros.estado === 'pendiente_analista'],
    ])('falla %s → 500 y el ciclo NO se cierra', async (_n, modo, esLaLectura) => {
        global.__sb = crearSb((q) => {
            if (q.tabla === 'evaluacion_ciclos' && q.op === 'select') return ciclo(modo);
            if (q.tabla === 'evaluacion_casos' && q.op === 'select' && esLaLectura(q)) return FALLA;
            if (q.tabla === 'evaluacion_casos' && q.opciones.head) return { data: null, count: 0, error: null };
            return null;
        });
        const r = await cerrar();
        expect(r.statusCode).toBe(500);
        sinDetalle(r.cuerpo.error);
        expect(global.__sb.escrituras.filter(e => e.tabla === 'evaluacion_ciclos')).toEqual([]);
    });
    test('control: descuento automático sin derivados → resuelve los casos y cierra el ciclo', async () => {
        global.__sb = crearSb((q) => {
            if (q.tabla === 'evaluacion_ciclos' && q.op === 'select') return ciclo('descuento_automatico');
            if (q.tabla === 'evaluacion_ciclos' && q.op === 'update') return { data: { id: 'C1', estado: 'cerrado' }, error: null };
            if (q.tabla === 'evaluacion_casos' && q.opciones.head) return { data: null, count: 0, error: null };
            if (q.tabla === 'evaluacion_casos' && q.op === 'select') return { data: [{ id: 'K1', tipo_caso: 'reglamentaria', descuento_puntos: 2 }], error: null };
            return null;
        });
        const r = await cerrar();
        expect(r.statusCode).toBe(200);
        expect(global.__sb.escrituras.find(e => e.tabla === 'evaluacion_casos' && e.op === 'update').payload).toMatchObject({ estado: 'resuelto', resolucion_final: 'reglamentaria_confirmada' });
        expect(global.__sb.escrituras.find(e => e.tabla === 'evaluacion_ciclos' && e.op === 'update').payload.estado).toBe('cerrado');
    });
});

describe('Abrir ciclo — configuración de plazos', () => {
    const router = require('./admin/ciclos');
    const ciclo = { data: { id: 'C1', estado: 'cargado', numero_ciclo: 1, evaluacion_id: 'E1', evaluacion: { id: 'E1', estado: 'en_proceso', rodeo_id: 'R1', rodeo: { id: 'R1', club: 'X', fecha: '2026-12-01', asociacion: 'A' } } }, error: null };
    test('error técnico al leer la configuración → 500 y el ciclo NO se abre', async () => {
        global.__sb = crearSb((q) => {
            if (q.tabla === 'evaluacion_ciclos' && q.op === 'select') return ciclo;
            if (q.tabla === 'evaluacion_configuracion') return FALLA;
            return null;
        });
        const r = await llamar(router, 'POST', '/C1/abrir', { params: { id: 'C1' } });
        expect(r.statusCode).toBe(500);
        sinDetalle(r.cuerpo.error);
        expect(global.__sb.escrituras.filter(e => e.tabla === 'evaluacion_ciclos')).toEqual([]);
    });
    test('sin configuración activa (PGRST116, ausencia real) → NO es un error: sigue como antes', async () => {
        global.__sb = crearSb((q) => {
            if (q.tabla === 'evaluacion_ciclos' && q.op === 'select') return ciclo;
            if (q.tabla === 'evaluacion_configuracion') return { data: null, error: { code: 'PGRST116', message: 'no rows' } };
            return null;
        });
        const r = await llamar(router, 'POST', '/C1/abrir', { params: { id: 'C1' } });
        expect(r.cuerpo?.error || '').not.toMatch(/configuración de plazos/);
    });
});

describe('Publicación automática y cierre tras decisión de Comisión', () => {
    const { intentarAutoPublicar, continuarTrasDecisionComision } = require('../services/publicacion');
    test('falla el conteo de casos pendientes → NO publica ni cambia el estado de la evaluación', async () => {
        global.__sb = crearSb((q) => {
            if (q.tabla === 'evaluaciones' && q.op === 'select') return { data: { id: 'E1', estado: 'en_proceso', resultados_alterados: false }, error: null };
            if (q.tabla === 'evaluacion_revisiones_comision') return { data: [], count: 0, error: null };
            if (q.tabla === 'evaluacion_ciclos') return { data: [{ numero_ciclo: 1, estado: 'cerrado' }, { numero_ciclo: 2, estado: 'cerrado' }], error: null };
            if (q.tabla === 'evaluacion_casos' && q.opciones.head) return FALLA;
            return null;
        });
        const r = await intentarAutoPublicar('E1', 'admin', 'Admin', '127.0.0.1');
        expect(r).toBeNull();
        expect(global.__sb.escrituras.filter(e => e.tabla === 'evaluaciones')).toEqual([]);
        expect(global.__sb.rpc).not.toHaveBeenCalledWith('publicar_evaluacion', expect.anything());
    });
    test('falla la lectura de casos sin resolver → el ciclo NO se cierra', async () => {
        global.__sb = crearSb((q) => {
            if (q.tabla === 'evaluacion_casos' && !q.opciones.head && q.filtros.ciclo_id) return FALLA;
            if (q.tabla === 'evaluaciones') return { data: { id: 'E1', estado: 'publicado' }, error: null };
            return null;
        });
        const r = await continuarTrasDecisionComision({ evaluacion_id: 'E1', ciclo_id: 'C1', actor_id: 'admin', actor_nombre: 'Admin', ip: null });
        expect(r.ciclo_cerrado).toBe(false);
        expect(global.__sb.escrituras.filter(e => e.tabla === 'evaluacion_ciclos')).toEqual([]);
    });
    test('control: sin casos pendientes (lectura exitosa vacía) → el ciclo se cierra', async () => {
        global.__sb = crearSb((q) => (q.tabla === 'evaluaciones' ? { data: { id: 'E1', estado: 'publicado' }, error: null } : null));
        const r = await continuarTrasDecisionComision({ evaluacion_id: 'E1', ciclo_id: 'C1', actor_id: 'admin', actor_nombre: 'Admin', ip: null });
        expect(r.ciclo_cerrado).toBe(true);
    });
});

describe('Eliminación definitiva de una evaluación — nunca un borrado parcial', () => {
    const router = require('./admin/evaluaciones');
    const ev = { data: { id: 'E1', estado: 'anulada', rodeo: { club: 'X', asociacion: 'A', fecha: '2026-01-01' } }, error: null };
    test.each([['ciclos', 'evaluacion_ciclos'], ['casos', 'evaluacion_casos']])('falla la lectura de %s → 500 y NO borra nada', async (_n, tabla) => {
        global.__sb = crearSb((q) => {
            if (q.tabla === 'evaluaciones' && q.op === 'select') return ev;
            if (q.tabla === 'evaluacion_ciclos' && q.op === 'select') return tabla === 'evaluacion_ciclos' ? FALLA : { data: [{ id: 'C1' }], error: null };
            if (q.tabla === 'evaluacion_casos' && q.op === 'select') return FALLA;
            return null;
        });
        const r = await llamar(router, 'DELETE', '/E1/definitivo', { params: { id: 'E1' }, body: { confirmacion: 'ELIMINAR', motivo: 'prueba' } });
        expect(r.statusCode).toBe(500);
        sinDetalle(r.cuerpo.error);
        expect(global.__sb.escrituras.filter(e => e.op === 'delete')).toEqual([]);
    });
});

describe('Excel de bonos y de pendientes — completos (más de 1.000 filas) o error', () => {
    const { crearPostgrestLimitado } = require('../services/__fixtures__/postgrestLimitado');
    const ExcelJS = require('exceljs');
    const { Writable } = require('stream');
    const { exportarBonos, exportarPendientes } = require('../services/exportacion');
    const generarRes = () => {
        const partes = [];
        const res = new Writable({ write(c, e, cb) { partes.push(Buffer.from(c)); cb(); } });
        res.setHeader = () => {}; res.status = () => res; res.json = () => res;
        res.buffer = () => Buffer.concat(partes);
        return res;
    };
    const leerFilas = async (buf) => { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf); return wb.worksheets[0].rowCount - 1; };
    const N = 2500;
    const bonos = Array.from({ length: N }, (_, i) => ({ id: `b${String(i).padStart(5, '0')}`, estado: i % 3 ? 'aprobado' : 'pendiente', created_at: `2026-${String(1 + (i % 12)).padStart(2, '0')}-10T10:00:00Z`, monto_solicitado: 50000, distancia_declarada: 400 }));
    const pend = Array.from({ length: 1300 }, (_, i) => ({ id: `p${String(i).padStart(5, '0')}`, estado: 'pendiente', created_at: `2026-11-${String(1 + (i % 28)).padStart(2, '0')}T10:00:00Z`, datos_originales: {}, problema: 'jurado_no_encontrado' }));
    test('2.500 bonos → el Excel trae TODAS las filas (antes: 1.000)', async () => {
        global.__sb = crearPostgrestLimitado({ bonos_solicitados: bonos });
        const res = generarRes();
        await exportarBonos('todos', res);
        expect(await leerFilas(res.buffer())).toBe(N);
    });
    test('filtro por estado: solo ese estado, completo', async () => {
        global.__sb = crearPostgrestLimitado({ bonos_solicitados: bonos });
        const res = generarRes();
        await exportarBonos('pendiente', res);
        expect(await leerFilas(res.buffer())).toBe(bonos.filter(b => b.estado === 'pendiente').length);
    });
    test('falla una página intermedia → error (nunca un Excel vacío o parcial)', async () => {
        let n = 0;
        global.__sb = crearPostgrestLimitado({ bonos_solicitados: bonos }, { fallarEn: () => ++n === 2 });
        await expect(exportarBonos('todos', generarRes())).rejects.toThrow(/fetch failed/);
    });
    test('pendientes de importación: 1.300 → todas; falla → error', async () => {
        global.__sb = crearPostgrestLimitado({ importaciones_pendientes: pend });
        const res = generarRes();
        await exportarPendientes(res);
        expect(await leerFilas(res.buffer())).toBe(1300);
        global.__sb = crearPostgrestLimitado({ importaciones_pendientes: pend }, { fallarEn: () => true });
        await expect(exportarPendientes(generarRes())).rejects.toThrow(/fetch failed/);
    });
});

describe('Verificación estructural (flujos con muchas dependencias)', () => {
    const fs = require('fs'); const path = require('path');
    const leer = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
    test('anular caso, decisión del analista y resolver caso: el ciclo solo se cierra si la lectura fue exitosa', () => {
        expect((leer('admin/casos.js').match(/if \(!errNoResueltos && \(!noResueltos \|\| noResueltos\.length === 0\)\) \{/g) || []).length).toBe(2);
        expect((leer('admin/respuestas-jurado.js').match(/if \(!errNoResueltos && \(!noResueltos \|\| noResueltos\.length === 0\)\) \{/g) || []).length).toBe(1);
    });
    test('decisión del comité: la evaluación no vuelve a "en proceso" sin contar los derivados', () => {
        expect(leer('admin/respuestas-jurado.js')).toMatch(/if \(!errDerivadoCount && \(!derivadoCount \|\| derivadoCount === 0\)\) \{/);
    });
    test('liberar fila de propuesta: no se escribe metricas_json sin haberla leído', () => {
        expect(leer('admin/propuesta-designacion.js')).toMatch(/if \(errDetalleAnterior\) \{[^}]*return res\.status\(500\)/);
    });
});

describe('Eliminación definitiva — cada borrado verificado (reclasificado a P0)', () => {
    const router = require('./admin/evaluaciones');
    const base = (fallaEn) => (q) => {
        if (q.tabla === 'evaluaciones' && q.op === 'select') return { data: { id: 'E1', estado: 'anulada', rodeo: { club: 'X', asociacion: 'A', fecha: '2026-01-01' } }, error: null };
        if (q.tabla === 'evaluacion_ciclos' && q.op === 'select') return { data: [{ id: 'C1' }], error: null };
        if (q.tabla === 'evaluacion_casos' && q.op === 'select') return { data: [{ id: 'K1' }], error: null };
        if (q.op === 'delete' && q.tabla === fallaEn) return FALLA;
        return null;
    };
    const eliminar = () => llamar(router, 'DELETE', '/E1/definitivo', { params: { id: 'E1' }, body: { confirmacion: 'ELIMINAR', motivo: 'prueba' } });
    test.each(['evaluacion_respuestas_jurado', 'evaluacion_auditoria', 'evaluacion_casos', 'evaluaciones'])('falla el borrado de %s → 500, se detiene ahí y nunca informa éxito', async (tabla) => {
        global.__sb = crearSb(base(tabla));
        const r = await eliminar();
        expect(r.statusCode).toBe(500);
        expect(r.cuerpo.error).toMatch(/La evaluación NO fue eliminada.*repetible/);
        sinDetalle(r.cuerpo.error);
        const orden = global.__sb.escrituras.filter(e => e.op === 'delete').map(e => e.tabla);
        expect(orden[orden.length - 1]).toBe(tabla);                 // nada se borra después del paso fallido
    });
    test('control: todos los pasos OK → 200, en el orden de las claves foráneas', async () => {
        global.__sb = crearSb(base(null));
        const r = await eliminar();
        expect(r.statusCode).toBe(200);
        expect(global.__sb.escrituras.filter(e => e.op === 'delete').map(e => e.tabla)).toEqual(
            ['evaluacion_respuestas_jurado', 'evaluacion_auditoria', 'evaluacion_comentarios_finales', 'evaluacion_casos', 'evaluacion_ciclos', 'evaluaciones']);
    });
});

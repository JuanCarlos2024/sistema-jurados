// ═════════════════════════════════════════════════════════════════════════
// Hotfix 2026-12-02 — integridad de consultas en Propuestas de Designación.
//   · GET /propuestas: detalles de TODAS las propuestas (crece ~30 filas por
//     propuesta) y la verificación "aplicada a Rodeos" (calcularAplicacionReal)
//     se pedían en un solo `.in()`, sin paginar, y el error de la segunda se
//     IGNORABA (todas parecían "no aplicadas" → "Eliminar" habilitado).
//   · DELETE /propuestas/:id: si fallaba la lectura del detalle o de la
//     aplicación, se interpretaba como "no aplicada" y el borrado seguía.
// Fixture postgrestLimitado: `.in()` > 390 IDs falla; respuestas cortadas en 1000.
// ═════════════════════════════════════════════════════════════════════════
const mockEstado = { cliente: null };
jest.mock('../../config/supabase', () => ({
    from: (t) => mockEstado.cliente.from(t),
    rpc: () => Promise.resolve({ data: null, error: { message: 'rpc no disponible' } })
}));
const { crearPostgrestLimitado } = require('../../services/__fixtures__/postgrestLimitado');
const router = require('./propuesta-designacion');

jest.setTimeout(60000);

function generar() {
    const uid = (p, i) => `${p}${String(i).padStart(7, '0')}-0000-4000-8000-000000000000`.slice(0, 36);
    let seq = 0; const id = (p) => uid(p, ++seq);
    const T = { propuestas_designacion: [], propuestas_designacion_detalle: [], asignaciones: [] };
    for (let p = 0; p < 45; p++) {
        const prop = { id: id('p'), temporada_id: 't', estado: 'BORRADOR', creado_por: null, created_at: `2026-${String(1 + (p % 12)).padStart(2, '0')}-01T00:00:00+00:00`, updated_at: null };
        T.propuestas_designacion.push(prop);
        for (let k = 0; k < 30; k++) {
            const d = { id: id('d'), propuesta_id: prop.id, rodeo_id: id('r'), jurado_id_seleccionado: id('j'), estado_revision: k % 3 === 0 ? 'PENDIENTE' : 'ACEPTADO' };
            T.propuestas_designacion_detalle.push(d);
            // Las propuestas pares están aplicadas en parte (asignación vinculada al detalle).
            if (p % 2 === 0 && k % 3 === 1) T.asignaciones.push({ id: id('a'), propuesta_detalle_id: d.id });
        }
    }
    return T;
}
const DATOS = generar();

function llamar(method, url, body) {
    return new Promise((resolve, reject) => {
        const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.cuerpo = b; resolve(this); return this; } };
        router({ method, url, originalUrl: url, query: {}, params: {}, body: body || {}, headers: {}, ip: '127.0.0.1',
            usuario: { id: 'admin', tipo: 'administrador', rol_evaluacion: null }, get() { return undefined; } }, res, (e) => (e ? reject(e) : resolve({ statusCode: 404 })));
    });
}
beforeEach(() => { mockEstado.cliente = crearPostgrestLimitado(DATOS); });

describe('GET /propuestas — listado completo con > 1000 detalles', () => {
    test('el volumen supera los límites: 1.350 detalles y > 400 detalles aplicables', () => {
        expect(DATOS.propuestas_designacion_detalle.length).toBeGreaterThan(1000);
        expect(DATOS.propuestas_designacion_detalle.filter(d => d.estado_revision === 'ACEPTADO').length).toBeGreaterThan(400);
    });

    test('resumen de CADA propuesta con sus 30 filas e indicador "aplicada" correcto (sin truncar)', async () => {
        const r = await llamar('GET', '/propuestas');
        expect(r.statusCode).toBe(200);
        expect(r.cuerpo.propuestas).toHaveLength(45);
        for (const p of r.cuerpo.propuestas) {
            const idx = DATOS.propuestas_designacion.findIndex(x => x.id === p.id);
            expect([p.id, p.resumen.total_rodeos, p.resumen.aceptados, p.resumen.pendientes]).toEqual([p.id, 30, 20, 10]);
            expect([p.id, p.bloqueada_para_eliminar]).toEqual([p.id, idx % 2 === 0]);
        }
        expect(mockEstado.cliente.consultas.every(c => c.maxIn <= 150)).toBe(true);
    });

    test.each(['propuestas_designacion_detalle', 'asignaciones'])('falla de "%s" → 500 (antes: "no aplicada" en silencio)', async (tabla) => {
        let vistas = 0;
        mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === tabla && ++vistas === 2 });
        const r = await llamar('GET', '/propuestas');
        expect(vistas).toBe(2);
        expect(r.statusCode).toBe(500);
        expect(r.cuerpo.error).toMatch(/^No se pudo cargar el listado de propuestas: .*fetch failed/);
    });
});

describe('DELETE /propuestas/:id — nunca borrar sin verificar', () => {
    const noAplicada = () => DATOS.propuestas_designacion[1].id;   // impar: sin asignaciones
    test.each(['propuestas_designacion_detalle', 'asignaciones'])('falla de "%s" al verificar → 500 y NO se intenta borrar', async (tabla) => {
        let borrado = false;
        const base = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === tabla });
        mockEstado.cliente = { ...base, from: (t) => { const q = base.from(t); q.delete = () => { borrado = true; return q; }; return q; } };
        const r = await llamar('DELETE', '/propuestas/' + noAplicada());
        expect(r.statusCode).toBe(500);
        expect(r.cuerpo.error).toMatch(/fetch failed/);
        expect(borrado).toBe(false);
    });
    test('propuesta con aplicación real → 409 (sin cambios de regla)', async () => {
        const r = await llamar('DELETE', '/propuestas/' + DATOS.propuestas_designacion[0].id);
        expect(r.statusCode).toBe(409);
    });
});

// ═════════════════════════════════════════════════════════════════════════
// Hotfix 2026-12-07 — Panel de pendientes de Rodeos en 0.
// calcularPendientesPorRodeo() pedía `.in('id', TODOS los rodeos)` (~458 IDs →
// cabeceras > 16 KB en Node) e IGNORABA el error: los contadores mostraban 0
// (en producción ocultaban 251 cartillas de delegado y 307 rodeos con notas
// pendientes) y "priorizar pendientes" no marcaba ninguno. Con el fixture
// postgrestLimitado (límites reales) y 1.200 rodeos, se exige el conteo
// EXACTO contra una implementación independiente de las mismas reglas, y que
// un fallo se informe (500) en vez de mostrarse como "0 pendientes".
// ═════════════════════════════════════════════════════════════════════════
const mockEstado = { cliente: null };
jest.mock('../../config/supabase', () => ({ from: (t) => mockEstado.cliente.from(t), rpc: () => Promise.resolve({ data: null, error: null }) }));
const { crearPostgrestLimitado } = require('../../services/__fixtures__/postgrestLimitado');
const router = require('./rodeos');
const adjuntosRouter = require('./adjuntos');

jest.setTimeout(120000);

const HOY = new Date().toISOString().slice(0, 10);
function generar() {
    let semilla = 31;
    const rnd = () => (semilla = (semilla * 1103515245 + 12345) % 2147483648) / 2147483648;
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    const uid = (p, i) => `${p}${String(i).padStart(7, '0')}-0000-4000-8000-000000000000`.slice(0, 36);
    let seq = 0; const id = (p) => uid(p, ++seq);
    const T = { rodeos: [], asignaciones: [], cartillas_jurado: [], cartillas_delegado: [], rodeo_adjuntos: [], rodeo_links: [],
        rodeo_notas_secundarias: [], notas_rodeo: [], evaluaciones: [], usuarios_pagados: [], temporadas: [] };
    const base = Date.parse(HOY + 'T00:00:00Z');
    for (let i = 0; i < 1200; i++) {
        // ~2/3 de rodeos ya realizados, ~1/3 futuros.
        const fecha = new Date(base + Math.round((i - 800) * 0.6) * 86400000).toISOString().slice(0, 10);
        const r = { id: id('r'), club: `CLUB ${i}`, asociacion: 'X', fecha, estado: rnd() < 0.03 ? 'anulado' : 'activo' };
        T.rodeos.push(r);
        for (let k = 0; k < 2; k++) {
            const a = { id: id('a'), rodeo_id: r.id, usuario_pagado_id: id('u'), tipo_persona: 'jurado', estado: rnd() < 0.05 ? 'anulado' : 'activo',
                estado_designacion: pick(['aceptado', 'aceptado', 'aceptado', null, 'rechazado', 'pendiente']), publicado: rnd() < 0.95,
                pago_base_calculado: 1000, nombre_importado: `JURADO ${i}-${k}`, created_at: `2026-01-01T00:00:0${k}+00:00` };
            T.asignaciones.push(a);
            if (rnd() < 0.7) T.notas_rodeo.push({ id: id('n'), asignacion_id: a.id, nota: 5.5, fuente: rnd() < 0.85 ? 'evaluacion_tecnica' : 'manual' });
            if (rnd() < 0.6) T.cartillas_jurado.push({ id: id('c'), rodeo_id: r.id, estado: pick(['enviada', 'enviada', 'borrador', 'reabierta']), es_actual: rnd() < 0.95 });
        }
        // Delegado rentado: a veces reemplazado (dos asignaciones; la antigua rechazada).
        const del1 = id('u'), del2 = id('u');
        const reemplazo = rnd() < 0.2;
        T.asignaciones.push({ id: id('a'), rodeo_id: r.id, usuario_pagado_id: del1, tipo_persona: 'delegado_rentado', estado: 'activo',
            estado_designacion: reemplazo ? 'rechazado' : 'aceptado', publicado: true, pago_base_calculado: 1, nombre_importado: 'DEL', created_at: '2026-01-01T00:00:00+00:00' });
        if (reemplazo) T.asignaciones.push({ id: id('a'), rodeo_id: r.id, usuario_pagado_id: del2, tipo_persona: 'delegado_rentado', estado: 'activo',
            estado_designacion: 'aceptado', publicado: true, pago_base_calculado: 1, nombre_importado: 'DEL2', created_at: '2026-02-01T00:00:00+00:00' });
        const modalidad = rnd();
        if (modalidad < 0.3) T.cartillas_delegado.push({ id: id('d'), rodeo_id: r.id, estado: pick(['enviada', 'borrador', 'observada', 'aprobada']), delegado_id: null, delegado_asociacion_id: id('x') });
        else if (modalidad < 0.6) T.cartillas_delegado.push({ id: id('d'), rodeo_id: r.id, estado: pick(['enviada', 'borrador', 'reabierta']), delegado_id: reemplazo ? pick([del1, del2]) : del1, delegado_asociacion_id: null });
        if (rnd() < 0.25) T.rodeo_adjuntos.push({ id: id('j'), rodeo_id: r.id, tipo_adjunto: pick(['cartilla_jurado', 'cartilla', 'cartilla_delegado']), cartilla_clasificacion: pick(['version_cartilla', 'pendiente', 'complementario', null]) });
        if (rnd() < 0.3) T.rodeo_links.push({ id: id('l'), rodeo_id: r.id });
        if (rnd() < 0.8) T.rodeo_notas_secundarias.push({ id: id('s'), rodeo_id: r.id, nota_comision: rnd() < 0.2 ? null : 6, nota_delegado: rnd() < 0.2 ? null : 6 });
    }
    return T;
}
const DATOS = generar();

// ─── Referencia independiente de las reglas de "pendiente" ─────────────────
function referencia() {
    const activos = DATOS.rodeos.filter(r => r.estado === 'activo');
    const asg = DATOS.asignaciones.filter(a => a.estado === 'activo');
    const RECEP = new Set(['enviada', 'reenviada', 'observada', 'reabierta', 'aprobada', 'cerrada']);
    const res = { total: activos.length, designaciones: 0, cartilla_jurado: 0, cartilla_delegado: 0, cartilla_correccion: 0, notas: 0 };
    const pendientes = new Map();
    for (const r of activos) {
        const realizado = r.fecha <= HOY;
        const a = asg.filter(x => x.rodeo_id === r.id);
        const desig = a.some(x => !x.publicado) || a.some(x => x.tipo_persona === 'jurado' && x.estado_designacion !== null && !['aceptado', 'rechazado'].includes(x.estado_designacion));
        const cjRec = DATOS.rodeo_adjuntos.some(x => x.rodeo_id === r.id && ['cartilla_jurado', 'cartilla'].includes(x.tipo_adjunto))
            || DATOS.cartillas_jurado.some(x => x.rodeo_id === r.id && x.es_actual && x.estado === 'enviada');
        const cjCorr = DATOS.cartillas_jurado.some(x => x.rodeo_id === r.id && x.es_actual && x.estado === 'reabierta');
        const dels = a.filter(x => x.tipo_persona === 'delegado_rentado').sort((p, q) => (p.created_at < q.created_at ? 1 : -1));
        const vigente = (dels.find(x => x.estado_designacion !== 'rechazado') || dels[0])?.usuario_pagado_id;
        const dig = DATOS.cartillas_delegado.filter(c => c.rodeo_id === r.id && (c.delegado_asociacion_id || (c.delegado_id && c.delegado_id === vigente)));
        const adjVig = DATOS.rodeo_adjuntos.some(x => x.rodeo_id === r.id && x.tipo_adjunto === 'cartilla_delegado' && x.cartilla_clasificacion === 'version_cartilla');
        const cdRec = dig.some(c => RECEP.has(c.estado)) || adjVig;
        const cdCorr = dig.some(c => ['observada', 'reabierta'].includes(c.estado));
        const ns = DATOS.rodeo_notas_secundarias.find(n => n.rodeo_id === r.id);
        const juradoIds = new Set(a.filter(x => x.tipo_persona === 'jurado').map(x => x.id));
        const conAD = DATOS.notas_rodeo.some(n => juradoIds.has(n.asignacion_id) && n.fuente === 'evaluacion_tecnica');
        const notasPend = realizado && (!ns || ns.nota_comision === null || ns.nota_delegado === null || !conAD);
        const p = { desig, cj: realizado && !cjRec, cd: realizado && !cdRec, corr: cdCorr || cjCorr, notas: notasPend };
        if (p.desig) res.designaciones++;
        if (p.cj) res.cartilla_jurado++;
        if (p.cd) res.cartilla_delegado++;
        if (p.corr) res.cartilla_correccion++;
        if (p.notas) res.notas++;
        pendientes.set(r.id, Object.values(p).some(Boolean));
    }
    return { res, pendientes };
}
const REF = referencia();

function llamar(rt, url, query) {
    return new Promise((resolve, reject) => {
        const res = { statusCode: 200, headersSent: false, status(c) { this.statusCode = c; return this; }, json(b) { this.cuerpo = b; resolve(this); return this; }, set() { return this; }, setHeader() {} };
        rt({ method: 'GET', url, originalUrl: url, path: url, query, params: {}, body: {}, headers: {}, usuario: { id: 'a', tipo: 'administrador', rol_evaluacion: null }, get() {} },
            res, (e) => (e ? reject(e) : resolve({ statusCode: 404 })));
    });
}
let errorConsola;
beforeAll(() => { errorConsola = jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterAll(() => errorConsola.mockRestore());
beforeEach(() => { mockEstado.cliente = crearPostgrestLimitado(DATOS); });

describe('GET /contadores-pendientes — exactos con > 1000 rodeos', () => {
    test('el volumen supera los límites (> 1000 rodeos activos y miles de asignaciones)', () => {
        expect(REF.res.total).toBeGreaterThan(1000);
        expect(DATOS.asignaciones.length).toBeGreaterThan(3000);
        expect(REF.res.cartilla_delegado).toBeGreaterThan(50);
    });

    test('cada contador = referencia independiente (antes: todos en 0)', async () => {
        const r = await llamar(router, '/contadores-pendientes', {});
        expect(r.statusCode).toBe(200);
        expect(r.cuerpo).toEqual(REF.res);
        expect(mockEstado.cliente.consultas.every(c => c.maxIn <= 150)).toBe(true);
    });

    test.each(['rodeos', 'asignaciones', 'cartillas_jurado', 'cartillas_delegado', 'rodeo_adjuntos', 'rodeo_links', 'rodeo_notas_secundarias', 'notas_rodeo', 'evaluaciones'])(
        'falla de "%s" (lote/página intermedio) → 500 PENDIENTES_NO_DISPONIBLES, nunca "0 pendientes"', async (tabla) => {
            let vistas = 0;
            mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === tabla && ++vistas === 2 });
            const r = await llamar(router, '/contadores-pendientes', {});
            if (vistas < 2) return;     // esa tabla no participa con 2+ lotes en este cálculo (p. ej. rodeo_links)
            expect(r.statusCode).toBe(500);
            expect(r.cuerpo.error).toMatch(/fetch failed/);
            expect(r.cuerpo.designaciones).toBeUndefined();          // nunca contadores en 0 ante un error
            // La 2.ª lectura de `rodeos` es la paginación de ids filtrados (ya
            // informaba su error); el resto ocurre al calcular los pendientes.
            if (tabla !== 'rodeos') expect(r.cuerpo.code).toBe('PENDIENTES_NO_DISPONIBLES');
        }
    );
});

describe('GET / con priorizar_pendientes — orden global correcto', () => {
    test('la primera página contiene solo rodeos con pendientes y marca el indicador', async () => {
        const r = await llamar(router, '/', { priorizar_pendientes: '1', page: '1', limit: '50' });
        expect(r.statusCode).toBe(200);
        expect(r.cuerpo.total).toBe(REF.res.total);
        expect(r.cuerpo.data).toHaveLength(50);
        for (const f of r.cuerpo.data) expect([f.id, f.tiene_pendientes, REF.pendientes.get(f.id)]).toEqual([f.id, true, true]);
    });
    test('un fallo de las fuentes → 500 con el motivo (nunca una lista sin pendientes)', async () => {
        let vistas = 0;
        mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === 'cartillas_delegado' && ++vistas === 2 });
        const r = await llamar(router, '/', { priorizar_pendientes: '1', page: '1', limit: '50' });
        expect(r.statusCode).toBe(500);
        expect(r.cuerpo.error).toMatch(/^No se pudo cargar el listado de Rodeos: cartillas_delegado.*fetch failed/);
    });
});

describe('GET /admin/adjuntos/resumen — indicadores visuales', () => {
    test('un fallo → 500 con el motivo (antes: todos los rodeos "sin cartilla/sin video")', async () => {
        mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === 'rodeo_links' });
        const ids = DATOS.rodeos.slice(0, 50).map(r => r.id).join(',');
        const r = await llamar(adjuntosRouter, '/resumen', { rodeo_ids: ids });
        expect(r.statusCode).toBe(500);
        expect(r.cuerpo.error).toMatch(/^No se pudieron cargar los indicadores de cartillas: rodeo_links/);
    });
    test('sin fallos: indicador de video = existencia real de rodeo_links', async () => {
        const muestra = DATOS.rodeos.slice(0, 50);
        const r = await llamar(adjuntosRouter, '/resumen', { rodeo_ids: muestra.map(x => x.id).join(',') });
        for (const x of muestra) expect([x.id, r.cuerpo[x.id].vy]).toEqual([x.id, DATOS.rodeo_links.some(l => l.rodeo_id === x.id)]);
    });
});

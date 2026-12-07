// ═════════════════════════════════════════════════════════════════════════
// Release 2 — Hoja de Vida de Jurados (pantalla), incidente 2026-12-02.
//
// En producción, la "Comparación vs pares" salía VACÍA para los 57 jurados:
// las notas de todas las asignaciones de los pares se pedían en un solo
// `.in()` (~420 IDs → cabeceras > 16 KB en Node) y el error se ignoraba
// (promedio_general_tipo null, pares_con_nota 0, percentil null). Notas,
// evaluaciones, frecuencia comparada, historial y observaciones también
// ignoraban su error. Con el fixture postgrestLimitado (límites reales) y
// ~2.100 asignaciones, se exige el resultado EXACTO (aritmética racional) y
// que cualquier fallo se informe (500) en vez de mostrar secciones vacías.
// ═════════════════════════════════════════════════════════════════════════
const mockEstado = { cliente: null };
jest.mock('../../config/supabase', () => ({ from: (t) => mockEstado.cliente.from(t) }));
// La generación del Excel no es parte de esta prueba: se captura lo que se habría escrito.
jest.mock('../../services/exportacion', () => ({ exportarHistorialHojaVida: jest.fn(async (perfil, filas, resumen, res) => res.json({ perfil, filas, resumen })) }));
const { crearPostgrestLimitado } = require('../../services/__fixtures__/postgrestLimitado');
const router = require('./hojavida');
const { calcularSituacionesPorRodeo } = require('../../services/situacionesEvaluacion');

jest.setTimeout(120000);

function generar() {
    let semilla = 99;
    const rnd = () => (semilla = (semilla * 1103515245 + 12345) % 2147483648) / 2147483648;
    const uid = (p, i) => `${p}${String(i).padStart(7, '0')}-0000-4000-8000-000000000000`.slice(0, 36);
    let seq = 0; const id = (p) => uid(p, ++seq);
    const T = { usuarios_pagados: [], asignaciones: [], rodeos: [], notas_rodeo: [], evaluaciones: [], evaluacion_casos: [], fichas_internas: [],
        usuario_historial_cambios: [], usuario_observaciones_administrativas: [] };
    for (let i = 0; i < 70; i++) T.usuarios_pagados.push({ id: uid('j', i), nombre_completo: `JURADO ${i}`, tipo_persona: 'jurado', categoria: ['A', 'B', 'C'][i % 3], activo: i % 17 !== 5, rut: '', estado_usuario: 'activo', created_at: '2026-01-01' });
    for (let r = 0; r < 700; r++) T.rodeos.push({ id: id('r'), club: `CLUB ${r}`, asociacion: 'X', fecha: new Date(Date.UTC(2025, 7, 15) + r * 86400000 * 0.85).toISOString().slice(0, 10), tipo_rodeo_nombre: 'Zonal', duracion_dias: 1 });
    for (const u of T.usuarios_pagados) {
        if (u.id === uid('j', 0)) continue;                                  // jurado 0: datos construidos a mano (límite de redondeo)
        for (let k = 0; k < 30; k++) {
            const r = T.rodeos[Math.floor(rnd() * T.rodeos.length)];
            const a = { id: id('a'), usuario_pagado_id: u.id, rodeo_id: r.id, estado: rnd() < 0.05 ? 'anulado' : 'activo', estado_designacion: rnd() < 0.06 ? 'rechazado' : (rnd() < 0.1 ? null : 'aceptado'),
                categoria_aplicada: u.categoria, valor_diario_aplicado: 10000, duracion_dias_aplicada: 1, pago_base_calculado: 10000, comentario_admin: null, created_at: `2026-01-${String(1 + (k % 28)).padStart(2, '0')}T00:00:00Z` };
            T.asignaciones.push(a);
            if (rnd() < 0.8) T.notas_rodeo.push({ id: id('n'), asignacion_id: a.id, nota: Math.round((4 + rnd() * 3) * 10) / 10, comentario: null, evaluado_en: null, updated_by: null, fuente: 'evaluacion_tecnica' });
        }
    }
    // Jurado 0: notas 5.1, 5.2, 5.2, 5.2 → promedio exacto 5.175 → 5.18 (2 decimales).
    for (const nota of [5.1, 5.2, 5.2, 5.2]) {
        const a = { id: id('a'), usuario_pagado_id: uid('j', 0), rodeo_id: T.rodeos[0].id, estado: 'activo', estado_designacion: 'aceptado', categoria_aplicada: 'A',
            valor_diario_aplicado: 1, duracion_dias_aplicada: 1, pago_base_calculado: 1, comentario_admin: null, created_at: '2026-02-01T00:00:00Z' };
        T.asignaciones.push(a);
        T.notas_rodeo.push({ id: id('n'), asignacion_id: a.id, nota, comentario: null, evaluado_en: null, updated_by: null, fuente: 'evaluacion_tecnica' });
    }
    for (const r of T.rodeos) if (rnd() < 0.7) {
        const e = { id: id('e'), rodeo_id: r.id, estado: 'cerrado', resultados_alterados: rnd() < 0.3, anulada: false, es_historica_importacion: false };
        T.evaluaciones.push(e);
        for (let k = 0; k < 3; k++) if (rnd() < 0.6) T.evaluacion_casos.push({ id: id('k'), evaluacion_id: e.id, tipo_caso: 'reglamentaria', anulado: rnd() < 0.1 });
    }
    return T;
}
const DATOS = generar();
const JURADO_0 = DATOS.usuarios_pagados[0].id;
const JURADO_X = DATOS.usuarios_pagados[10].id;

// Referencia exacta (BigInt sobre décimas/centésimas).
const cent = (x) => BigInt(Math.round(x * 100));
const redondeoExacto = (num, den, dec) => { const e = 10n ** BigInt(dec); return Number((num * e * 2n + den) / (den * 2n)) / Number(e); };
function referencia(uid) {
    const notaDe = new Map(DATOS.notas_rodeo.map(n => [n.asignacion_id, n.nota]));
    const vigentes = (u) => DATOS.asignaciones.filter(a => a.usuario_pagado_id === u && a.estado === 'activo' && a.estado_designacion !== 'rechazado');
    const propias = vigentes(uid).map(a => notaDe.get(a.id)).filter(n => n !== undefined);
    const promedioNota = propias.length ? redondeoExacto(propias.reduce((s, n) => s + cent(n), 0n), BigInt(propias.length) * 100n, 2) : null;
    const pares = DATOS.usuarios_pagados.filter(u => u.tipo_persona === 'jurado' && u.id !== uid);
    const promPares = pares.map(p => vigentes(p.id).map(a => notaDe.get(a.id)).filter(n => n !== undefined))
        .filter(ns => ns.length).map(ns => ({ num: ns.reduce((s, n) => s + cent(n), 0n), den: BigInt(ns.length) * 100n }));
    // promedio de promedios (fracciones) exacto
    let N = 0n, D = 1n; for (const p of promPares) { N = N * p.den + p.num * D; D = D * p.den; }
    const promGeneral = promPares.length ? redondeoExacto(N, D * BigInt(promPares.length), 2) : null;
    const pctRank = promPares.length && promedioNota !== null
        ? redondeoExacto(BigInt(promPares.filter(p => p.num * 100n <= BigInt(Math.round(promedioNota * 100)) * p.den).length) * 100n, BigInt(promPares.length), 0) : null;
    const activos = DATOS.usuarios_pagados.filter(u => u.tipo_persona === 'jurado' && u.activo);
    const conteos = activos.map(u => vigentes(u.id).length);
    const promFrecGeneral = redondeoExacto(BigInt(conteos.reduce((s, n) => s + n, 0)), BigInt(conteos.length), 1);
    return { promedioNota, comparacion: { promedio_general_tipo: promGeneral, total_pares: pares.length, pares_con_nota: promPares.length, percentil: pctRank }, promFrecGeneral };
}

function llamar(uid) {
    return new Promise((resolve, reject) => {
        const res = { statusCode: 200, headersSent: false, status(c) { this.statusCode = c; return this; }, json(p) { this.cuerpo = p; resolve(this); return this; } };
        router({ method: 'GET', url: '/' + uid, originalUrl: '/' + uid, params: { id: uid }, query: {}, body: {}, headers: {}, usuario: { id: 'admin', tipo: 'administrador', rol_evaluacion: null }, get() { return undefined; } },
            res, (err) => (err ? reject(err) : resolve({ statusCode: 404 })));
    });
}
beforeEach(() => { mockEstado.cliente = crearPostgrestLimitado(DATOS); });
let errorConsola;
beforeAll(() => { errorConsola = jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterAll(() => errorConsola.mockRestore());

describe('Hoja de Vida — Comparación vs pares y frecuencia comparada completas y exactas', () => {
    test('el volumen supera el límite de 1000 filas y el umbral de ~390 IDs', () => {
        expect(DATOS.asignaciones.length).toBeGreaterThan(2000);
        expect(DATOS.notas_rodeo.length).toBeGreaterThan(1000);
    });

    test.each([['jurado con historial aleatorio', 10], ['jurado con promedio en el límite de redondeo (5,175 → 5,18)', 0], ['jurado inactivo', 5]])('%s: igual a la referencia exacta', async (_n, i) => {
        const uid = DATOS.usuarios_pagados[i].id;
        const r = await llamar(uid);
        expect(r.statusCode).toBe(200);
        const ref = referencia(uid);
        expect(r.cuerpo.indicadores.promedio_nota).toBe(ref.promedioNota);
        expect(r.cuerpo.comparacion).toEqual(ref.comparacion);
        expect(r.cuerpo.comparacion.pares_con_nota).toBeGreaterThan(50);         // antes: 0 (consulta fallida ignorada)
        expect(r.cuerpo.comparacion_frecuencia.promedio_general).toBe(ref.promFrecGeneral);
        expect(mockEstado.cliente.consultas.every(c => c.maxIn <= 150)).toBe(true);
    });

    test('promedio_nota exacto en el límite de redondeo, cualquiera sea el orden de las notas', async () => {
        const r = await llamar(JURADO_0);
        expect(r.cuerpo.indicadores.promedio_nota).toBe(5.18);
    });

    test('sin ficha interna (ausencia real) → ficha null y la pantalla carga (no es un error)', async () => {
        const r = await llamar(JURADO_X);
        expect(r.statusCode).toBe(200);
        expect(r.cuerpo.ficha).toBeNull();
    });

    test('situaciones por rodeo = casos no anulados de su evaluación (sin cortes con > 1000 casos)', async () => {
        const r = await llamar(JURADO_X);
        const evPorRodeo = new Map(DATOS.evaluaciones.map(e => [e.rodeo_id, e.id]));
        for (const h of r.cuerpo.historial) {
            const e = evPorRodeo.get(h.rodeos.id);
            expect(h.situaciones).toBe(e ? DATOS.evaluacion_casos.filter(k => k.evaluacion_id === e && !k.anulado).length : 0);
        }
    });
});

describe('Errores: nunca una sección vacía como si no hubiera datos', () => {
    test.each(['notas_rodeo', 'evaluaciones', 'evaluacion_casos', 'fichas_internas', 'usuarios_pagados', 'asignaciones', 'usuario_historial_cambios', 'usuario_observaciones_administrativas'])(
        'falla de "%s" → 500 con el motivo (sin respuesta parcial)', async (tabla) => {
            // usuarios_pagados/asignaciones: 1.ª llamada es el perfil/historial propio; se hace
            // fallar la consulta de comparación (2.ª/3.ª) para cubrir el caso antes silencioso.
            const llamadaObjetivo = { usuarios_pagados: 2, asignaciones: 3 }[tabla] || 1;
            let vistas = 0;
            mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === tabla && ++vistas === llamadaObjetivo });
            const r = await llamar(JURADO_X);
            expect(vistas).toBeGreaterThanOrEqual(llamadaObjetivo);
            expect(r.statusCode).toBe(500);
            expect(r.cuerpo.error).toMatch(new RegExp(`^No se pudo cargar la Hoja de Vida: .*${tabla}.*fetch failed\\. No se muestran datos incompletos`));
            expect(r.cuerpo.comparacion).toBeUndefined();
        }
    );
});

describe('services/situacionesEvaluacion — un fallo NUNCA se convierte en "0 situaciones" (todos los consumidores)', () => {
    const rodeoIds = DATOS.rodeos.map(r => r.id);
    test('fallo en evaluacion_casos: se lanza', async () => {
        mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === 'evaluacion_casos' });
        await expect(calcularSituacionesPorRodeo(rodeoIds)).rejects.toThrow(/evaluacion_casos: .*fetch failed/);
    });
    test('fallo en una página intermedia de casos: se lanza (nunca un conteo parcial)', async () => {
        let vistas = 0;
        mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === 'evaluacion_casos' && ++vistas === 2 });
        await expect(calcularSituacionesPorRodeo(rodeoIds)).rejects.toThrow(/evaluacion_casos: /);
        expect(vistas).toBeGreaterThanOrEqual(2);
    });
    test('fallo en evaluaciones: se lanza', async () => {
        mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === 'evaluaciones' });
        await expect(calcularSituacionesPorRodeo(rodeoIds)).rejects.toThrow(/^evaluaciones: /);
    });
    test('cero situaciones reales (sin evaluaciones) sigue siendo un resultado vacío válido', async () => {
        mockEstado.cliente = crearPostgrestLimitado({ ...DATOS, evaluaciones: [], evaluacion_casos: [] });
        await expect(calcularSituacionesPorRodeo(rodeoIds)).resolves.toEqual({ porRodeo: {}, porTipoPorRodeo: {} });
    });
    test('sin errores: conteo completo con > 400 rodeos y > 1000 casos', async () => {
        const r = await calcularSituacionesPorRodeo(rodeoIds);
        const total = Object.values(r.porRodeo).reduce((s, n) => s + n, 0);
        expect(total).toBe(DATOS.evaluacion_casos.filter(k => !k.anulado).length);
        expect(mockEstado.cliente.consultas.every(c => c.maxIn <= 150)).toBe(true);
    });
});

function exportar(uid) {
    return new Promise((resolve, reject) => {
        const res = { statusCode: 200, headersSent: false, status(c) { this.statusCode = c; return this; }, json(p) { this.cuerpo = p; resolve(this); return this; } };
        const url = '/' + uid + '/exportar';
        router({ method: 'GET', url, originalUrl: url, params: { id: uid }, query: {}, body: {}, headers: {}, usuario: { id: 'admin', tipo: 'administrador', rol_evaluacion: null }, get() { return undefined; } },
            res, (err) => (err ? reject(err) : resolve({ statusCode: 404 })));
    });
}

describe('GET /:id/exportar — exportación completa, o error explícito (nunca un Excel con 0 situaciones / sin notas)', () => {
    test('sin fallos: situaciones y promedio iguales a la pantalla, consultas por lotes', async () => {
        const pantalla = await llamar(JURADO_X);
        mockEstado.cliente = crearPostgrestLimitado(DATOS);
        const r = await exportar(JURADO_X);
        expect(r.statusCode).toBe(200);
        expect(r.cuerpo.resumen.promedioNota).toBe(pantalla.cuerpo.indicadores.promedio_nota);
        const totalPantalla = pantalla.cuerpo.historial.filter(h => h.estado === 'activo').reduce((s, h) => s + h.situaciones, 0);
        expect(r.cuerpo.resumen.totalSituaciones).toBe(totalPantalla);
        expect(mockEstado.cliente.consultas.every(c => c.maxIn <= 150)).toBe(true);
    });
    test('promedio en el límite de redondeo (5,175 → 5,18) igual que la pantalla', async () => {
        const r = await exportar(JURADO_0);
        expect(r.cuerpo.resumen.promedioNota).toBe(5.18);
    });
    test.each(['usuarios_pagados', 'asignaciones', 'notas_rodeo', 'evaluaciones', 'evaluacion_casos'])(
        'falla de "%s" → 500 con el motivo y sin archivo', async (tabla) => {
            mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === tabla });
            const r = await exportar(JURADO_X);
            expect(r.statusCode).toBe(500);
            expect(r.cuerpo.error).toMatch(new RegExp(`^No se pudo generar la exportación de la Hoja de Vida: .*${tabla}.*fetch failed\\. No se generó ningún archivo`));
            expect(r.cuerpo.filas).toBeUndefined();
        }
    );
});

// ═════════════════════════════════════════════════════════════════════════
// Release 2 — Integridad de información deportiva (incidente 2026-12-02).
//
// Con períodos amplios, las exportaciones del Reporte Deportivo (general,
// Detalle, Directorio y Fin de Semana) generaban un Excel 200 OK con
// jurados, notas, monitoreo, cartillas y casos VACÍOS: los `.in()` de cientos
// de IDs fallaban (cabeceras > 16 KB en Node / URL > ~28 KB → HTTP 400) y el
// código ignoraba el error; además la API corta en 1000 filas sin avisar.
//
// Este archivo reproduce esos límites (fixture postgrestLimitado) con un
// volumen de dos temporadas — 1.200 rodeos (> 1000), > 4.800 asignaciones,
// miles de casos — y exige: Excel completo y exacto contra una referencia
// independiente, ningún `.in()` > 150 IDs, y si cualquier consulta falla,
// NINGÚN archivo (500 con el motivo).
// ═════════════════════════════════════════════════════════════════════════
const { Writable } = require('stream');
const ExcelJS = require('exceljs');

const mockEstado = { cliente: null };
jest.mock('../../config/supabase', () => ({ from: (t) => mockEstado.cliente.from(t) }));
jest.mock('../../services/colleras-completas', () => ({
    obtenerCollerasCompletas: jest.fn(async () => ({
        filas: [{ caballo1: 'A', caballo2: 'B', sexoCriadero: 'M', ptj: 1, r: 1, c: 1, jinetes: 'X', zona: 'Sur', asociacion: 'X', zonaClasif: 'S' }],
        resumen: { totalCompletas: 1, zonaNorte: 0, centroNorte: 0, zonaCentro: 0, centroSur: 0, zonaSur: 1 }
    }))
}));
const { crearPostgrestLimitado } = require('../../services/__fixtures__/postgrestLimitado');
const router = require('./reporte-deportivo');

jest.setTimeout(120000);

// ─── Datos: dos temporadas (determinista) ──────────────────────────────────
function generar() {
    let semilla = 4242;
    const rnd = () => (semilla = (semilla * 1103515245 + 12345) % 2147483648) / 2147483648;
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    const uid = (p, i) => `${p}${String(i).padStart(7, '0')}-0000-4000-8000-000000000000`.slice(0, 36);
    const usuarios = [];
    for (let i = 0; i < 60; i++) usuarios.push({ id: uid('a', i), nombre_completo: `JURADO ${i}`, tipo_persona: 'jurado', activo: true, categoria: 'B' });
    for (let i = 0; i < 20; i++) usuarios.push({ id: uid('b', i), nombre_completo: `DELEGADO ${i}`, tipo_persona: 'delegado_rentado', activo: true });
    const jur = usuarios.slice(0, 60), del = usuarios.slice(60);
    const T = { rodeos: [], asignaciones: [], evaluaciones: [], evaluacion_ciclos: [], evaluacion_casos: [], evaluacion_comentarios_jurado_ciclo: [],
        datos_monitor_rodeo: [], rodeo_notas_secundarias: [], cartillas_jurado: [], usuarios_pagados: usuarios,
        temporadas: [{ id: 't1', nombre: '2026-2027', fecha_inicio: '2026-04-01', fecha_fin: '2027-03-31', activa: true }],
        historico_colleras_medicion: [], colleras_completas_snapshots: [] };
    const inicio = Date.UTC(2025, 7, 15);
    let seq = 0; const id = (p) => uid(p, ++seq);
    for (let i = 0; i < 1200; i++) {
        const fecha = new Date(inicio + Math.floor(i * 595 / 1200) * 86400000).toISOString().slice(0, 10);
        const r = { id: id('r'), club: `CLUB ${i % 70}`, asociacion: `ASOC ${i % 25}`, fecha, tipo_rodeo_nombre: pick(['Zonal', 'Provincial']), categoria_rodeo_nombre: 'A',
            observacion: rnd() < 0.3 ? `Acción ${i}` : (rnd() < 0.5 ? '' : null), estado: rnd() < 0.03 ? 'anulado' : 'activo' };
        T.rodeos.push(r);
        const asJ = [];
        for (let k = 0; k < 3; k++) {
            const a = { id: id('s'), rodeo_id: r.id, usuario_pagado_id: pick(jur).id, tipo_persona: 'jurado', estado: rnd() < 0.04 ? 'anulado' : 'activo',
                estado_designacion: rnd() < 0.05 ? 'rechazado' : (rnd() < 0.1 ? null : 'aceptado'), nombre_importado: null };
            T.asignaciones.push(a); asJ.push(a);
        }
        T.asignaciones.push({ id: id('s'), rodeo_id: r.id, usuario_pagado_id: pick(del).id, tipo_persona: 'delegado_rentado', estado: 'activo', estado_designacion: 'aceptado', nombre_importado: null });
        if (rnd() < 0.85) {
            const ev = { id: id('e'), rodeo_id: r.id, estado: 'cerrado', nota_final: Math.round((4 + rnd() * 3) * 100) / 100, updated_at: '2026-01-01T00:00:00Z',
                puntaje_analista_1er: '30', puntaje_analista_2do: '28', puntaje_analista_3er: '25', observacion_general: `Obs ${i}`, modo_flujo: rnd() < 0.5 ? 'descuento_automatico' : null,
                resultados_alterados: rnd() < 0.3, comentario_resultados_alterados: rnd() < 0.5 ? `Alteración ${i}` : '', casos_whatsapp: Math.floor(rnd() * 4), comentario_jefe: `Jefe ${i}`,
                anulada: rnd() < 0.04, es_historica_importacion: rnd() < 0.04 };
            T.evaluaciones.push(ev);
            for (const num of [1, 2]) {
                const ci = { id: id('c'), evaluacion_id: ev.id, numero_ciclo: num, estado: 'cerrado', es_ciclo_sin_casos: false, comentario_sin_casos: null };
                T.evaluacion_ciclos.push(ci);
                const nCasos = Math.floor(rnd() * 3);
                for (let k = 1; k <= nCasos; k++) T.evaluacion_casos.push({ id: id('k'), ciclo_id: ci.id, evaluacion_id: ev.id, numero_caso: k, tipo_caso: pick(['reglamentaria', 'interpretativa', 'informativo']),
                    descripcion: `Caso ${i}-${num}-${k}`, video_url: null, descuento_puntos: 1, resolucion_final: pick(['sin_descuento', 'reglamentaria_confirmada', null]), estado: 'cerrado',
                    comentario_analista: null, decision_analista: null, comentario_comision: null, decision_comision: null, anulado: rnd() < 0.1 });
                if (rnd() < 0.3) T.evaluacion_comentarios_jurado_ciclo.push({ id: id('m'), ciclo_id: ci.id, comentario: `Comentario ${i}`, asignacion_id: asJ[0].id, estado: 'enviado' });
            }
        }
        if (rnd() < 0.7) T.datos_monitor_rodeo.push({ id: id('d'), rodeo_id: r.id, puntaje_oficial_1er: '30', puntaje_oficial_2do: '28', puntaje_oficial_3er: null, comentario_monitor: rnd() < 0.8 ? `Monitor ${i}` : null });
        if (rnd() < 0.8) T.rodeo_notas_secundarias.push({ id: id('n'), rodeo_id: r.id, nota_delegado: rnd() < 0.2 ? null : 6.1, nota_comision: rnd() < 0.2 ? null : 5.4 });
        for (const a of asJ) if (rnd() < 0.5) T.cartillas_jurado.push({ id: id('t'), rodeo_id: r.id, usuario_pagado_id: a.usuario_pagado_id, estado: rnd() < 0.85 ? 'enviada' : 'borrador', es_actual: true,
            enviada_en: '2026-01-02T00:00:00Z', storage_path_pdf: null,
            datos: { caseta_adecuada: pick(['si', 'no']), hubo_faltas: pick(['si', 'no']), descripcion_faltas: `Falta ${i}`, serie_campeones_2_vueltas: pick(['si', 'no']),
                hubo_ganado_fuera_peso: pick(['si', 'no']), hubo_movimiento_rienda: pick(['si', 'no']), hora_inicio: '10:00', observaciones_finales: '' } });
    }
    return T;
}
const DATOS = generar();
const DESDE = '2025-08-15', HASTA = '2027-03-31';

// ─── Referencia independiente ──────────────────────────────────────────────
function referencia() {
    const rodeos = DATOS.rodeos.filter(r => r.estado === 'activo' && r.fecha >= DESDE && r.fecha <= HASTA)
        .sort((a, b) => (b.fecha.localeCompare(a.fecha)) || (b.id < a.id ? -1 : 1));
    const nombre = new Map(DATOS.usuarios_pagados.map(u => [u.id, u.nombre_completo]));
    const ev = new Map(DATOS.evaluaciones.filter(e => !e.anulada && !e.es_historica_importacion).map(e => [e.rodeo_id, e]));
    const ciclosPorEval = {};
    DATOS.evaluacion_ciclos.forEach(c => (ciclosPorEval[c.evaluacion_id] = ciclosPorEval[c.evaluacion_id] || []).push(c));
    const casosPorCiclo = {};
    DATOS.evaluacion_casos.forEach(k => (casosPorCiclo[k.ciclo_id] = casosPorCiclo[k.ciclo_id] || []).push(k));
    return rodeos.map(r => {
        const e = ev.get(r.id);
        const asig = DATOS.asignaciones.filter(a => a.rodeo_id === r.id && a.estado === 'activo' && a.estado_designacion !== null && a.estado_designacion !== 'rechazado')
            .sort((a, b) => (a.id < b.id ? -1 : 1));
        const ciclos = e ? (ciclosPorEval[e.id] || []) : [];
        const casos = ciclos.flatMap(c => casosPorCiclo[c.id] || []);
        // Regla aprobada 2026-12-07: cartillas OFICIALES = vigentes, enviadas y de
        // jurados con designación vigente; orden por nombre; coinciden → un valor,
        // discrepan → "Valor (Jurado) / …"; nunca la de UUID menor.
        const vigentes = new Set(asig.filter(a => a.tipo_persona === 'jurado').map(a => a.usuario_pagado_id));
        const oficiales = DATOS.cartillas_jurado.filter(c => c.rodeo_id === r.id && c.es_actual && c.estado === 'enviada' && vigentes.has(c.usuario_pagado_id))
            .map(c => ({ ...c, jurado: nombre.get(c.usuario_pagado_id) }))
            .sort((a, b) => a.jurado.localeCompare(b.jurado, 'es', { sensitivity: 'base' }) || a.jurado.localeCompare(b.jurado)
                || a.usuario_pagado_id.localeCompare(b.usuario_pagado_id) || a.id.localeCompare(b.id));
        const componer = (campo, m) => {
            if (!oficiales.length) return '—';
            const v = oficiales.map(c => m(c.datos[campo]));
            return v.every(x => x === v[0]) ? (v[0] ?? '—') : oficiales.map((c, i) => `${v[i] ?? 'Sin respuesta'} (${c.jurado})`).join(' / ');
        };
        const siNo = (v) => (v === 'si' ? 'Sí' : v === 'no' ? 'No' : null);
        return {
            id: r.id,
            jurados: asig.filter(a => a.tipo_persona === 'jurado').map(a => nombre.get(a.usuario_pagado_id)).join(', '),
            alterado: e && e.resultados_alterados ? 'Sí' : 'No',
            totalSit: casos.filter(k => ciclos.find(c => c.id === k.ciclo_id && [1, 2].includes(c.numero_ciclo))).length,
            caseta: componer('caseta_adecuada', v => (v === 'si' ? 'Cumple' : v === 'no' ? 'No cumple' : null)),
            faltas: componer('hubo_faltas', siNo),
            discrepante: oficiales.length > 1 && new Set(oficiales.map(c => c.datos.hubo_faltas)).size > 1,
            excluidas: DATOS.cartillas_jurado.filter(c => c.rodeo_id === r.id && c.es_actual && c.estado === 'enviada' && !vigentes.has(c.usuario_pagado_id)).length,
            nOficiales: oficiales.length,
            acciones: (r.observacion || '').trim() || 'No aplica',
            filasDetalle: Math.max(1, casos.filter(k => !k.anulado).length),
            notaDelegado: (DATOS.rodeo_notas_secundarias.find(n => n.rodeo_id === r.id) || {}).nota_delegado ?? 'SIN INFORMACIÓN',
            wsp: e ? e.casos_whatsapp ?? 0 : 0
        };
    });
}
const REF = referencia();

// ─── Utilidades ────────────────────────────────────────────────────────────
function llamar(url, query) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        const res = new Writable({ write(c, e, cb) { chunks.push(c); cb(); } });
        Object.assign(res, { statusCode: 200, headersSent: false });
        res.setHeader = () => {};
        res.status = (c) => { res.statusCode = c; return res; };
        res.json = (p) => { res.cuerpo = p; resolve(res); return res; };
        res.buffer = () => Buffer.concat(chunks);
        res.on('finish', () => resolve(res));
        router({ method: 'GET', url, originalUrl: url, query, params: {}, body: {}, headers: {}, usuario: { id: 'admin', rol_evaluacion: null }, get() { return undefined; } },
            res, (err) => (err ? reject(err) : resolve(res)));
    });
}
async function hoja(res, nombre) {
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(res.buffer());
    const ws = wb.getWorksheet(nombre);
    const enc = ws.getRow(1).values;
    const filas = [];
    for (let i = 2; i <= ws.rowCount; i++) { const v = ws.getRow(i).values; if (v.some(x => x !== null && x !== undefined && x !== '')) filas.push(v); }
    return { enc, filas, col: (n) => enc.indexOf(n) };
}
const Q = { fecha_desde: DESDE, fecha_hasta: HASTA };
beforeEach(() => { mockEstado.cliente = crearPostgrestLimitado(DATOS); });

describe('el volumen supera los límites reales (si no, la prueba no probaría nada)', () => {
    test('1.200 rodeos, > 4.800 asignaciones y > 1.000 casos; un `.in()` de 400 IDs falla', async () => {
        expect(REF.length).toBeGreaterThan(1000);
        expect(DATOS.asignaciones.length).toBeGreaterThanOrEqual(4800);
        expect(DATOS.evaluacion_casos.length).toBeGreaterThan(1000);
        const { error } = await mockEstado.cliente.from('evaluaciones').select('id').in('rodeo_id', REF.slice(0, 400).map(r => r.id));
        expect(error.message).toBe('TypeError: fetch failed');
    });
    test('cartillas: hay rodeos con 2 y 3 cartillas oficiales, discrepantes, y cartillas de jurados no vigentes excluidas', () => {
        expect(REF.filter(r => r.nOficiales === 2).length).toBeGreaterThan(20);
        expect(REF.filter(r => r.nOficiales >= 3).length).toBeGreaterThan(5);
        expect(REF.filter(r => r.discrepante).length).toBeGreaterThan(20);
        expect(REF.filter(r => r.excluidas > 0).length).toBeGreaterThan(20);
        expect(REF.filter(r => / \/ /.test(r.faltas)).length).toBe(REF.filter(r => r.discrepante).length);
    });
});

describe('Reporte Directorio — completo y exacto (todas las filas, columnas clave por rodeo)', () => {
    test('una fila por rodeo (> 1000) y Jurado(s)/Resultado/Total Situaciones/Caseta/Faltas/Acciones = referencia', async () => {
        const res = await llamar('/export-directorio', Q);
        expect(res.statusCode).toBe(200);
        const { filas, col } = await hoja(res, 'Reporte Deportivo');
        expect(filas).toHaveLength(REF.length);
        const porId = new Map(filas.map(f => [f[col('Rodeo ID')], f]));
        expect(porId.size).toBe(REF.length);                                  // sin duplicados
        for (const r of REF) {
            const f = porId.get(r.id);
            expect([r.id, f[col('Jurado(s)')] ?? '', f[col('Resultado Alterado')], f[col('Total Situaciones')], f[col('Caseta Jurado')], f[col('Faltas Disciplinarias/Reglamentarias')], f[col('Acciones Área Deportiva')]])
                .toEqual([r.id, r.jurados, r.alterado, r.totalSit, r.caseta, r.faltas, r.acciones]);
        }
        expect(mockEstado.cliente.consultas.every(c => c.maxIn <= 150)).toBe(true);
    });
});

describe('Reporte Deportivo general, Detalle y Fin de Semana — completos', () => {
    test('general: filas en orden fecha desc/id desc; Jurado(s), Nota Delegado y Total Casos WSP = referencia', async () => {
        const res = await llamar('/export', Q);
        const { filas, col } = await hoja(res, 'Reporte Deportivo');
        expect(filas).toHaveLength(REF.length);
        REF.forEach((r, i) => expect([i, filas[i][col('Jurado(s)')] ?? '', filas[i][col('Nota Delegado')], filas[i][col('Total Casos WSP')]])
            .toEqual([i, r.jurados, r.notaDelegado, r.wsp]));
    });
    test('Detalle: una fila por caso no anulado (o 1 por rodeo sin casos) — miles de casos, sin cortes', async () => {
        const res = await llamar('/export-detalle', Q);
        const { filas } = await hoja(res, 'Reporte Deportivo Detalle');
        expect(filas).toHaveLength(REF.reduce((s, r) => s + r.filasDetalle, 0));
        expect(filas.length).toBeGreaterThan(1000);
    });
    test('Fin de Semana: Hoja 1 (Jurado(s), Total Situaciones) y Hoja Detalle completas', async () => {
        const res = await llamar('/export-fin-semana', Q);
        expect(res.statusCode).toBe(200);
        const h1 = await hoja(res, 'Reporte Fin de Semana');
        expect(h1.filas).toHaveLength(REF.length);
        REF.forEach((r, i) => expect([i, h1.filas[i][h1.col('Jurado(s)')] ?? '', h1.filas[i][h1.col('Total Situaciones')]]).toEqual([i, r.jurados, r.totalSit]));
        const det = await hoja(res, 'Detalle');
        expect(det.filas).toHaveLength(REF.reduce((s, r) => s + r.filasDetalle, 0));
    });
    test('determinista: dos descargas producen exactamente las mismas celdas', async () => {
        const a = await hoja(await llamar('/export-fin-semana', Q), 'Detalle');
        mockEstado.cliente = crearPostgrestLimitado(DATOS);
        const b = await hoja(await llamar('/export-fin-semana', Q), 'Detalle');
        expect(JSON.stringify(b.filas)).toBe(JSON.stringify(a.filas));
    });
});

describe('REGLA OBLIGATORIA: si una consulta necesaria falla, NO se genera ningún archivo', () => {
    const TABLAS = ['rodeos', 'evaluaciones', 'datos_monitor_rodeo', 'rodeo_notas_secundarias', 'asignaciones', 'cartillas_jurado',
        'evaluacion_ciclos', 'evaluacion_casos', 'evaluacion_comentarios_jurado_ciclo'];
    const EXPORTS = [['/export', 'el Reporte Deportivo'], ['/export-detalle', 'el Reporte Deportivo Detalle'],
        ['/export-directorio', 'el Reporte Directorio'], ['/export-fin-semana', 'el Reporte Fin de Semana']];
    test.each(EXPORTS.flatMap(([ep, nom]) => TABLAS.map(t => [ep, nom, t])))('%s: falla de "%s"… en %s (página/lote intermedio) → 500 sin archivo', async (ep, nom, tabla) => {
        let vistas = 0;
        const objetivo = ['rodeos'].includes(tabla) ? 2 : 3;        // un lote/página INTERMEDIO, no el primero
        mockEstado.cliente = crearPostgrestLimitado(DATOS, { fallarEn: (t) => t === tabla && ++vistas === objetivo });
        const res = await llamar(ep, Q);
        // El fallo se inyectó de verdad en un lote/página intermedio. Release 5: con lotes en
        // paralelo, los lotes ya iniciados terminan aunque otro haya fallado (no se puede cancelar
        // una petición HTTP en curso) — por eso "al menos"; el resultado exigido no cambia: 500 y
        // NINGÚN archivo, con el motivo.
        expect(vistas).toBeGreaterThanOrEqual(objetivo);
        expect(res.statusCode).toBe(500);
        expect(res.buffer().length).toBe(0);
        expect(res.cuerpo.error).toMatch(new RegExp(`^No se pudo generar ${nom}: ${tabla}.*fetch failed\\. No se generó ningún archivo`));
    });
    test('si la API recortara por debajo de la página (max_rows=500) → 500, nunca un Excel incompleto', async () => {
        mockEstado.cliente = crearPostgrestLimitado(DATOS, { maxRows: 500 });
        const res = await llamar('/export-directorio', Q);
        expect(res.statusCode).toBe(500);
        expect(res.cuerpo.error).toMatch(/Resultado incompleto/);
    });
});

describe('Pantalla (GET /, paginada): desempate estable entre páginas', () => {
    test('recorrer todas las páginas da cada rodeo exactamente una vez', async () => {
        const vistos = [];
        for (let page = 1; page <= Math.ceil(REF.length / 50); page++) {
            const res = await new Promise((resolve) => router({ method: 'GET', url: '/', originalUrl: '/', query: { ...Q, page, limit: 50 }, params: {}, body: {}, headers: {}, usuario: { id: 'a' }, get() {} },
                { status() { return this; }, json(p) { resolve(p); } }, () => {}));
            vistos.push(...res.data.map(f => f.rodeo_id));
        }
        expect(vistos).toEqual(REF.map(r => r.id));
    });
});

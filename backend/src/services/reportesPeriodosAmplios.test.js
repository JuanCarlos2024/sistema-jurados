// ═════════════════════════════════════════════════════════════════════════
// Incidente 2026-12-02 — Evaluación de Desempeño Jurados y Matriz de
// Participación fallaban con HTTP 500 en períodos amplios.
//
// Causa raíz (verificada en producción): un único `.in()` con ~400 UUIDs del
// período → PostgREST devuelve la consulta en la cabecera Content-Location →
// cabeceras > 16 KB → Node: UND_ERR_HEADERS_OVERFLOW → "TypeError: fetch
// failed". Además, las consultas del período sin paginar quedan cortadas EN
// SILENCIO en max_rows = 1000.
//
// Este PostgREST en memoria reproduce AMBOS límites reales: un `.in()` de más
// de 390 IDs falla igual que en producción, y una respuesta nunca trae más de
// 1000 filas (sin error). Con un volumen de dos temporadas, los servicios
// deben devolver resultados COMPLETOS y EXACTOS, iguales a una implementación
// de referencia independiente (aritmética racional exacta con BigInt).
// ═════════════════════════════════════════════════════════════════════════
const { Writable } = require('stream');
const ExcelJS = require('exceljs');

const mockEstado = { cliente: null };
jest.mock('../config/supabase', () => ({ from: (t) => mockEstado.cliente.from(t) }));

const { obtenerEvaluacionDesempeno, round1 } = require('./evaluacionDesempenoJurados');
const { obtenerMatrizParticipacion, round2 } = require('./matrizParticipacion');

jest.setTimeout(60000);

// ─── PostgREST en memoria con los límites reales ───────────────────────────
function crearPostgrest(tablas, { maxRows = 1000, maxIdsIn = 390, fallarEn = null } = {}) {
    const consultas = [];
    const rodeoPorId = new Map((tablas.rodeos || []).map(r => [r.id, r]));
    function from(tabla) {
        const st = { tabla, filtros: [], embed: false, orden: null, rango: null, contar: false, overflow: false, maxIn: 0 };
        const valor = (fila, col) => col.startsWith('rodeos.') ? fila.rodeos?.[col.slice(7)] : fila[col];
        const b = {
            select(cols, opts) { st.embed = /rodeos!inner\(/.test(cols || ''); st.contar = !!(opts && opts.count === 'exact'); return b; },
            eq(c, v) { st.filtros.push(f => valor(f, c) === v); return b; },
            neq(c, v) { st.filtros.push(f => valor(f, c) !== v); return b; },
            gte(c, v) { st.filtros.push(f => valor(f, c) >= v); return b; },
            lte(c, v) { st.filtros.push(f => valor(f, c) <= v); return b; },
            in(c, vals) {
                st.maxIn = Math.max(st.maxIn, vals.length);
                if (vals.length > maxIdsIn) st.overflow = true;          // cabeceras > 16 KB en producción
                const s = new Set(vals); st.filtros.push(f => s.has(valor(f, c))); return b;
            },
            order(c, o) { st.orden = { c, asc: !(o && o.ascending === false) }; return b; },
            range(a, z) { st.rango = [a, z]; return b; },
            then(resolve, reject) {
                const n = consultas.push({ tabla, maxIn: st.maxIn, rango: st.rango });
                if (st.overflow) return Promise.resolve({ data: null, error: { message: 'TypeError: fetch failed' } }).then(resolve, reject);
                if (fallarEn && fallarEn(tabla, n)) return Promise.resolve({ data: null, error: { message: 'TypeError: fetch failed' } }).then(resolve, reject);
                let filas = (tablas[tabla] || []).map(f => st.embed ? { ...f, rodeos: rodeoPorId.get(f.rodeo_id) } : { ...f });
                if (st.embed) filas = filas.filter(f => f.rodeos);
                filas = filas.filter(f => st.filtros.every(fn => fn(f)));
                if (st.orden) filas.sort((x, y) => String(x[st.orden.c]).localeCompare(String(y[st.orden.c])) * (st.orden.asc ? 1 : -1));
                const total = filas.length;
                const [a, z] = st.rango || [0, Infinity];
                filas = filas.slice(a, Math.min(z + 1, a + maxRows));     // corte SILENCIOSO por max_rows
                return Promise.resolve({ data: filas, error: null, count: st.contar ? total : null }).then(resolve, reject);
            }
        };
        return b;
    }
    return { from, consultas };
}

// ─── Datos: dos temporadas completas (determinista) ────────────────────────
function generarDatos() {
    let semilla = 12345;
    const rnd = () => (semilla = (semilla * 1103515245 + 12345) % 2147483648) / 2147483648;
    const elegir = (arr) => arr[Math.floor(rnd() * arr.length)];
    const nota1 = () => Math.round((3 + rnd() * 4) * 10) / 10;          // 1 decimal
    const nota2 = () => Math.round((3 + rnd() * 4) * 100) / 100;        // 2 decimales
    const id = (p, i) => `${p}-${String(i).padStart(6, '0')}`;

    const usuarios = [];
    for (let i = 0; i < 70; i++) usuarios.push({ id: id('jur', i), nombre_completo: `JURADO ${i}`, categoria: ['A', 'B', 'C'][i % 3], tipo_persona: 'jurado', activo: i % 23 !== 7 });
    for (let i = 0; i < 25; i++) usuarios.push({ id: id('del', i), nombre_completo: `DELEGADO ${i}`, categoria: null, tipo_persona: 'delegado_rentado', activo: true });
    // Ex jurado: hoy Delegado Rentado, actuó como jurado en el período (migración 100).
    usuarios.push({ id: 'ex-jurado', nombre_completo: 'EX JURADO', categoria: null, tipo_persona: 'delegado_rentado', activo: true });
    // Personas sin ninguna salida.
    usuarios.push({ id: 'sin-salidas-j', nombre_completo: 'JURADO SIN SALIDAS', categoria: 'B', tipo_persona: 'jurado', activo: true });
    usuarios.push({ id: 'sin-salidas-d', nombre_completo: 'DELEGADO SIN SALIDAS', categoria: null, tipo_persona: 'delegado_rentado', activo: true });

    const jurados = usuarios.filter(u => u.tipo_persona === 'jurado' && u.id.startsWith('jur'));
    const delegados = usuarios.filter(u => u.tipo_persona === 'delegado_rentado' && u.id.startsWith('del'));
    const rodeos = [], asignaciones = [], evaluaciones = [], notasSec = [], comision = [], notas = [], manual = [];
    const inicio = Date.UTC(2025, 7, 15);
    for (let i = 0; i < 1600; i++) {
        const fecha = new Date(inicio + Math.floor(i * 595 / 1600) * 86400000).toISOString().slice(0, 10); // 2025-08-15 .. 2027-03-31
        const r = { id: id('rod', i), fecha, club: `CLUB ${i % 90}`, asociacion: `ASOC ${i % 30}`, tipo_rodeo_nombre: elegir(['Zonal', 'Provincial', 'Regional']) };
        rodeos.push(r);
        const elegidos = new Set();
        while (elegidos.size < 3) elegidos.add(elegir(jurados));
        for (const j of elegidos) {
            const a = { id: id('asg', asignaciones.length), rodeo_id: r.id, usuario_pagado_id: j.id, tipo_persona: 'jurado',
                categoria_aplicada: j.categoria, estado: rnd() < 0.04 ? 'anulado' : 'activo',
                estado_designacion: rnd() < 0.05 ? 'rechazado' : elegir(['aceptado', 'pendiente', null]) };
            asignaciones.push(a);
            if (rnd() < 0.75) notas.push({ id: id('not', notas.length), asignacion_id: a.id, nota: nota1(), fuente: rnd() < 0.85 ? 'evaluacion_tecnica' : 'manual' });
            if (rnd() < 0.6) comision.push({ id: id('com', comision.length), asignacion_id: a.id, nota_individual_calculada: nota2(), estado: elegir(['enviada', 'corregida_admin', 'borrador']) });
        }
        if (i % 50 === 3) {
            const a = { id: id('asg', asignaciones.length), rodeo_id: r.id, usuario_pagado_id: 'ex-jurado', tipo_persona: 'jurado', categoria_aplicada: elegir(['A', 'B', 'C']), estado: 'activo', estado_designacion: 'aceptado' };
            asignaciones.push(a);
            notas.push({ id: id('not', notas.length), asignacion_id: a.id, nota: nota1(), fuente: 'evaluacion_tecnica' });
        }
        const d = elegir(delegados);
        asignaciones.push({ id: id('asg', asignaciones.length), rodeo_id: r.id, usuario_pagado_id: d.id, tipo_persona: 'delegado_rentado', categoria_aplicada: null, estado: 'activo', estado_designacion: 'aceptado' });
        if (rnd() < 0.85) {
            const wsp = rnd() < 0.5 ? 0 : Math.floor(rnd() * 6);
            const conDesglose = rnd() < 0.7;                                     // históricos sin desglose → null
            const bien = conDesglose ? Math.floor(rnd() * (wsp + 1)) : null;
            evaluaciones.push({ id: id('eva', evaluaciones.length), rodeo_id: r.id, resultados_alterados: rnd() < 0.3,
                casos_whatsapp: rnd() < 0.05 ? null : wsp, casos_whatsapp_bien_jurado: bien, casos_whatsapp_mal_jurado: conDesglose ? wsp - bien : null,
                anulada: rnd() < 0.05, es_historica_importacion: rnd() < 0.05 });
        }
        if (rnd() < 0.8) notasSec.push({ id: id('sec', notasSec.length), rodeo_id: r.id, nota_delegado: rnd() < 0.15 ? null : nota2(), nota_comision: rnd() < 0.15 ? null : nota2() });
    }
    manual.push({ id: 'man-1', usuario_pagado_id: jurados[0].id, periodo_desde: '2025-08-15', periodo_hasta: '2027-03-31', mal_jurado: 4, analisis_tecnico: 'texto', actualizado_en: null, actualizado_por: null });
    return { usuarios_pagados: usuarios, rodeos, asignaciones, evaluaciones, rodeo_notas_secundarias: notasSec, comision_evaluaciones_jurado: comision, notas_rodeo: notas, evaluacion_desempeno_manual: manual };
}
const DATOS = generarDatos();

// ─── Referencia independiente (aritmética exacta) ──────────────────────────
const cent = (x) => BigInt(Math.round(x * 100));
// Math.round(media * 10^dec) / 10^dec, exacto: floor(media*10^dec + 1/2).
function mediaRedondeada(valores, dec) {
    if (!valores.length) return null;
    const escala = 10n ** BigInt(dec);
    const N = valores.reduce((s, v) => s + cent(v), 0n) * escala * 2n + 100n * BigInt(valores.length);
    const D = 100n * BigInt(valores.length) * 2n;
    return Number(N / D) / Number(escala);
}
function referenciaDesempeno(desde, hasta) {
    const t = DATOS;
    const activosJurado = new Map(t.usuarios_pagados.filter(u => u.activo && u.tipo_persona === 'jurado').map(u => [u.id, u]));
    const rodeo = new Map(t.rodeos.map(r => [r.id, r]));
    const asigs = t.asignaciones.filter(a => a.estado === 'activo' && a.tipo_persona === 'jurado' && a.estado_designacion !== 'rechazado' && a.usuario_pagado_id
        && rodeo.get(a.rodeo_id).fecha >= desde && rodeo.get(a.rodeo_id).fecha <= hasta);
    const evalPorRodeo = new Map(t.evaluaciones.filter(e => !e.anulada && !e.es_historica_importacion).map(e => [e.rodeo_id, e]));
    const secPorRodeo = new Map(t.rodeo_notas_secundarias.map(n => [n.rodeo_id, n]));
    const comPorAsig = new Map(t.comision_evaluaciones_jurado.filter(c => ['enviada', 'corregida_admin'].includes(c.estado)).map(c => [c.asignacion_id, c]));
    const adPorAsig = new Map(t.notas_rodeo.filter(n => n.fuente === 'evaluacion_tecnica').map(n => [n.asignacion_id, n]));
    const universo = new Map([...activosJurado.keys()].map(id => [id, []]));
    const ex = t.usuarios_pagados.find(u => u.id === 'ex-jurado');
    if (ex.activo && asigs.some(a => a.usuario_pagado_id === ex.id)) universo.set(ex.id, []);
    for (const a of asigs) if (universo.has(a.usuario_pagado_id)) universo.get(a.usuario_pagado_id).push(a);
    const res = new Map();
    for (const [uid, lista] of universo) {
        const vistos = new Set(); const propias = [];
        for (const a of lista) if (!vistos.has(a.rodeo_id)) { vistos.add(a.rodeo_id); propias.push(a); }
        let alt = 0, wsp = 0, wspR = 0, bien = 0, mal = 0, conD = 0, sinD = 0; const del = [], com = [], ad = [];
        for (const a of propias) {
            const e = evalPorRodeo.get(a.rodeo_id);
            if (e) {
                if (e.resultados_alterados) alt++;
                const w = e.casos_whatsapp || 0; wsp += w; if (w > 0) wspR++;
                if (e.casos_whatsapp_bien_jurado !== null && e.casos_whatsapp_mal_jurado !== null) { bien += e.casos_whatsapp_bien_jurado; mal += e.casos_whatsapp_mal_jurado; conD++; }
                else if (w > 0) sinD++;
            }
            const s = secPorRodeo.get(a.rodeo_id); if (s && s.nota_delegado !== null) del.push(s.nota_delegado);
            const c = comPorAsig.get(a.id); if (c) com.push(c.nota_individual_calculada);
            const n = adPorAsig.get(a.id); if (n) ad.push(n.nota);
        }
        const total = propias.length;
        const pD = mediaRedondeada(del, 1), pC = mediaRedondeada(com, 1);
        res.set(uid, {
            total_rodeos: total, altera_resultado: alt,
            pct_alterado_individual: total > 0 ? Number((BigInt(alt) * 2000n + BigInt(total)) / (BigInt(total) * 2n)) / 10 : null,
            consultas_wsp_total: wsp, consultas_wsp_rodeos: wspR,
            wsp_bien_jurado: conD ? bien : null, wsp_mal_jurado: conD ? mal : null, wsp_rodeos_sin_desglose: sinD,
            nota_delegado_promedio: pD, nota_comision_promedio: pC,
            promedio_d_com: pD !== null && pC !== null ? mediaRedondeada([pD, pC], 1) : (pD ?? pC),
            nota_ad_promedio: mediaRedondeada(ad, 1)
        });
    }
    return res;
}
function referenciaMatriz(desde, hasta) {
    const t = DATOS;
    const activos = new Map(t.usuarios_pagados.filter(u => u.activo).map(u => [u.id, u]));
    const rodeo = new Map(t.rodeos.map(r => [r.id, r]));
    const notaPorAsig = new Map(t.notas_rodeo.map(n => [n.asignacion_id, n.nota]));
    const secPorRodeo = new Map(t.rodeo_notas_secundarias.map(n => [n.rodeo_id, n]));
    const personas = new Map();
    for (const a of t.asignaciones) {
        const r = rodeo.get(a.rodeo_id);
        if (a.estado !== 'activo' || a.estado_designacion === 'rechazado' || r.fecha < desde || r.fecha > hasta || !activos.has(a.usuario_pagado_id)) continue;
        const k = a.usuario_pagado_id + '|' + a.tipo_persona;
        if (!personas.has(k)) personas.set(k, { salidas: 0, casos: [], comision: [], delegado: [] });
        const p = personas.get(k); p.salidas++;
        if (notaPorAsig.has(a.id)) p.casos.push(notaPorAsig.get(a.id));
        const s = secPorRodeo.get(a.rodeo_id);
        if (s && s.nota_comision !== null) p.comision.push(s.nota_comision);
        if (s && s.nota_delegado !== null) p.delegado.push(s.nota_delegado);
    }
    for (const u of activos.values()) {
        const k = u.id + '|' + u.tipo_persona;
        if (!personas.has(k)) personas.set(k, { salidas: 0, casos: [], comision: [], delegado: [] });
    }
    return new Map([...personas].map(([k, p]) => [k, { total_salidas: p.salidas, casos: mediaRedondeada(p.casos, 2), comision: mediaRedondeada(p.comision, 2), delegado: mediaRedondeada(p.delegado, 2) }]));
}

const PERIODOS = [
    ['un fin de semana', '2026-11-07', '2026-11-08'],
    ['un mes', '2026-11-01', '2026-11-30'],
    ['dos meses', '2026-10-01', '2026-11-30'],
    ['temporada 2025-2026 completa', '2025-08-15', '2026-03-31'],
    ['año 2026', '2026-01-01', '2026-12-31'],
    ['dos temporadas completas', '2025-08-15', '2027-03-31']
];

beforeEach(() => { mockEstado.cliente = crearPostgrest(DATOS); });

describe('el PostgREST en memoria reproduce los dos límites reales de producción', () => {
    test('un solo .in() con más de 390 IDs falla con "TypeError: fetch failed" (desbordamiento de cabeceras)', async () => {
        const ids = DATOS.asignaciones.slice(0, 400).map(a => a.id);
        const { error } = await mockEstado.cliente.from('notas_rodeo').select('asignacion_id, nota').in('asignacion_id', ids);
        expect(error.message).toBe('TypeError: fetch failed');
    });
    test('una consulta sin paginar se corta en 1000 filas SIN error (truncamiento silencioso)', async () => {
        const { data, error } = await mockEstado.cliente.from('asignaciones').select('id');
        expect(error).toBeNull();
        expect(DATOS.asignaciones.length).toBeGreaterThan(4000);
        expect(data).toHaveLength(1000);
    });
});

describe('Evaluación de Desempeño Jurados — períodos pequeños y amplios, completos y exactos', () => {
    test.each(PERIODOS)('%s (%s..%s): sin error, cada jurado igual a la referencia exacta', async (_n, desde, hasta) => {
        const { filas } = await obtenerEvaluacionDesempeno({ desde, hasta, order: 'total_rodeos_desc' });
        const ref = referenciaDesempeno(desde, hasta);
        expect(filas).toHaveLength(ref.size);
        expect(new Set(filas.map(f => f.usuario_pagado_id)).size).toBe(filas.length);   // sin duplicados
        for (const f of filas) {
            const esp = ref.get(f.usuario_pagado_id);
            for (const [campo, valor] of Object.entries(esp)) expect([f.usuario_pagado_id, campo, f[campo]]).toEqual([f.usuario_pagado_id, campo, valor]);
        }
        // Benchmarks de categoría sobre los registros base (no sobre resultados parciales).
        for (const cat of ['A', 'B', 'C']) {
            const grupo = filas.filter(f => f.categoria === cat);
            const conAD = grupo.filter(f => f.nota_ad_promedio !== null).map(f => f.nota_ad_promedio);
            grupo.forEach(f => expect(f.promedio_categoria_ad).toBe(mediaRedondeada(conAD, 1)));
        }
        // El período amplio realmente supera los límites de la API.
        if (hasta >= '2026-12-31') {
            const asigsEnPeriodo = [...ref.values()].reduce((s, r) => s + r.total_rodeos, 0);
            expect(asigsEnPeriodo).toBeGreaterThan(1000);
        }
        // Ninguna consulta superó los límites simulados.
        expect(mockEstado.cliente.consultas.every(c => c.maxIn <= 150)).toBe(true);
    });

    test('ex jurado (hoy Delegado Rentado) sigue en el reporte histórico con la categoría de su designación', async () => {
        const { filas } = await obtenerEvaluacionDesempeno({ desde: '2025-08-15', hasta: '2027-03-31' });
        const ex = filas.find(f => f.usuario_pagado_id === 'ex-jurado');
        expect(ex.total_rodeos).toBeGreaterThan(20);
        expect(['A', 'B', 'C']).toContain(ex.categoria);
    });

    test('jurados inactivos fuera del universo; jurado sin salidas presente con 0 y notas "sin registrar" (null)', async () => {
        const { filas } = await obtenerEvaluacionDesempeno({ desde: '2025-08-15', hasta: '2027-03-31' });
        const inactivos = DATOS.usuarios_pagados.filter(u => !u.activo).map(u => u.id);
        expect(filas.some(f => inactivos.includes(f.usuario_pagado_id))).toBe(false);
        const sin = filas.find(f => f.usuario_pagado_id === 'sin-salidas-j');
        expect(sin).toMatchObject({ total_rodeos: 0, nota_ad_promedio: null, nota_delegado_promedio: null, wsp_bien_jurado: null, wsp_mal_jurado: null, pct_alterado_individual: null });
    });

    test('Bien/Mal jurado: null = sin registrar (nunca 0) y rodeos históricos sin desglose se informan aparte', async () => {
        const { filas } = await obtenerEvaluacionDesempeno({ desde: '2025-08-15', hasta: '2027-03-31' });
        expect(filas.some(f => f.wsp_rodeos_sin_desglose > 0)).toBe(true);
        expect(filas.filter(f => f.total_rodeos > 0).every(f => f.wsp_bien_jurado !== 0 || f.wsp_mal_jurado !== null)).toBe(true);
    });

    test('filtros de categoría y búsqueda, y ordenamientos, sobre un período amplio', async () => {
        const todas = (await obtenerEvaluacionDesempeno({ desde: '2025-08-15', hasta: '2027-03-31' })).filas;
        const soloB = (await obtenerEvaluacionDesempeno({ desde: '2025-08-15', hasta: '2027-03-31', categoria: 'B' })).filas;
        expect(soloB.length).toBe(todas.filter(f => f.categoria === 'B').length);
        expect(soloB.every(f => f.categoria === 'B')).toBe(true);
        const busq = (await obtenerEvaluacionDesempeno({ desde: '2025-08-15', hasta: '2027-03-31', search: 'JURADO 1' })).filas;
        expect(busq.length).toBeGreaterThan(0);
        expect(busq.every(f => f.nombre.includes('JURADO 1'))).toBe(true);
        const desc = (await obtenerEvaluacionDesempeno({ desde: '2025-08-15', hasta: '2027-03-31', order: 'total_rodeos_desc' })).filas;
        desc.slice(1).forEach((f, i) => expect(desc[i].total_rodeos).toBeGreaterThanOrEqual(f.total_rodeos));
        // Determinismo: mismo resultado byte a byte en ejecuciones repetidas.
        mockEstado.cliente = crearPostgrest(DATOS);
        const otra = (await obtenerEvaluacionDesempeno({ desde: '2025-08-15', hasta: '2027-03-31', order: 'total_rodeos_desc' })).filas;
        expect(JSON.stringify(otra)).toBe(JSON.stringify(desc));
    });

    test.each(['asignaciones', 'evaluaciones', 'rodeo_notas_secundarias', 'comision_evaluaciones_jurado', 'notas_rodeo', 'evaluacion_desempeno_manual'])(
        'falla de una consulta intermedia de "%s" → error con su prefijo; nunca resultado parcial', async (tabla) => {
            let vistas = 0;
            // 2.ª llamada (página/lote intermedio); evaluacion_desempeno_manual tiene un solo lote.
            const enLlamada = tabla === 'evaluacion_desempeno_manual' ? 1 : 2;
            mockEstado.cliente = crearPostgrest(DATOS, { fallarEn: (t) => t === tabla && ++vistas === enLlamada });
            await expect(obtenerEvaluacionDesempeno({ desde: '2025-08-15', hasta: '2027-03-31' })).rejects.toThrow(new RegExp('^' + tabla + ': .*fetch failed'));
        }
    );

    test('si la API recortara por debajo de la página (max_rows=500) → error explícito, nunca datos incompletos', async () => {
        mockEstado.cliente = crearPostgrest(DATOS, { maxRows: 500 });
        await expect(obtenerEvaluacionDesempeno({ desde: '2025-08-15', hasta: '2027-03-31' })).rejects.toThrow(/Resultado incompleto/);
    });
});

describe('Matriz de Participación — períodos pequeños y amplios, completa y exacta', () => {
    test.each(PERIODOS)('%s (%s..%s): sin error, cada persona igual a la referencia exacta', async (_n, desde, hasta) => {
        const { personas } = await obtenerMatrizParticipacion({ año: 2026, mes: null, desde, hasta, tipo: null, order: 'salidas_desc', incluirSinSalidas: true });
        const ref = referenciaMatriz(desde, hasta);
        expect(personas).toHaveLength(ref.size);
        for (const p of personas) {
            const esp = ref.get(p.usuario_pagado_id + '|' + p.tipo_persona);
            expect([p.usuario_pagado_id, p.total_salidas, p.rodeos.length, p.promedios.casos.promedio, p.promedios.comision.promedio, p.promedios.delegado.promedio])
                .toEqual([p.usuario_pagado_id, esp.total_salidas, esp.total_salidas, esp.casos, esp.comision, esp.delegado]);
        }
        const asignacionIds = personas.flatMap(p => p.rodeos.map(r => r.asignacion_id));
        expect(new Set(asignacionIds).size).toBe(asignacionIds.length);           // sin duplicados
        expect(personas.find(p => p.usuario_pagado_id === 'sin-salidas-d').total_salidas).toBe(0);
        expect(mockEstado.cliente.consultas.every(c => c.maxIn <= 150)).toBe(true);
    });

    test('filtros de tipo, categoría, nombre e "incluir sin salidas" en período amplio', async () => {
        const base = { año: 2026, mes: null, desde: '2025-08-15', hasta: '2027-03-31', order: 'salidas_desc' };
        const todas = (await obtenerMatrizParticipacion({ ...base, incluirSinSalidas: true })).personas;
        const sinVacias = (await obtenerMatrizParticipacion({ ...base, incluirSinSalidas: false })).personas;
        expect(sinVacias.length).toBe(todas.filter(p => p.total_salidas > 0).length);
        const delegados = (await obtenerMatrizParticipacion({ ...base, tipo: 'delegado_rentado', incluirSinSalidas: true })).personas;
        expect(delegados.every(p => p.tipo_persona === 'delegado_rentado')).toBe(true);
        const ex = (await obtenerMatrizParticipacion({ ...base, tipo: 'jurado', incluirSinSalidas: true })).personas.find(p => p.usuario_pagado_id === 'ex-jurado');
        expect(ex.total_salidas).toBeGreaterThan(20);                         // salidas históricas como jurado
        const catA = (await obtenerMatrizParticipacion({ ...base, categoria: 'A', incluirSinSalidas: true })).personas;
        expect(catA.every(p => p.categoria === 'A')).toBe(true);
        todas.slice(1).forEach((p, i) => expect(todas[i].total_salidas).toBeGreaterThanOrEqual(p.total_salidas));
    });

    test.each(['asignaciones', 'usuarios_pagados', 'notas_rodeo', 'rodeo_notas_secundarias'])(
        'falla de una consulta intermedia de "%s" → error con su prefijo; nunca resultado parcial', async (tabla) => {
            let vistas = 0;
            mockEstado.cliente = crearPostgrest(DATOS, { fallarEn: (t) => t === tabla && ++vistas === (tabla === 'usuarios_pagados' ? 1 : 2) });
            await expect(obtenerMatrizParticipacion({ año: 2026, desde: '2025-08-15', hasta: '2027-03-31', incluirSinSalidas: true }))
                .rejects.toThrow(new RegExp('^' + tabla + ': .*fetch failed'));
        }
    );
});

describe('Rendimiento: cantidad de consultas acotada (sin N+1)', () => {
    test('dos temporadas: consultas proporcionales a lotes de 150 IDs, no a filas ni personas', async () => {
        await obtenerEvaluacionDesempeno({ desde: '2025-08-15', hasta: '2027-03-31' });
        const nD = mockEstado.cliente.consultas.length;
        mockEstado.cliente = crearPostgrest(DATOS);
        await obtenerMatrizParticipacion({ año: 2026, desde: '2025-08-15', hasta: '2027-03-31', incluirSinSalidas: true });
        const nM = mockEstado.cliente.consultas.length;
        const asigs = DATOS.asignaciones.length;
        expect(nD).toBeLessThan(Math.ceil(asigs / 150) * 3 + 30);
        expect(nM).toBeLessThan(Math.ceil(asigs / 150) * 2 + 20);
    });
});

describe('Redondeo independiente del orden de suma (límites exactos ,x5)', () => {
    test('round1: un promedio exacto de 5,15 se muestra 5,2 cualquiera sea el orden de las notas', () => {
        const notas = [4, 4.8, 4.8, 5.1, 5.9, 6.3];                  // caso real de producción
        const ordenes = [notas, [...notas].reverse(), [6.3, 4, 5.9, 4.8, 5.1, 4.8]];
        for (const o of ordenes) expect(round1(o.reduce((s, n) => s + n, 0) / o.length)).toBe(5.2);
        expect(round1((6.1 + 5.8) / 2)).toBe(6);                    // Promedio D+Com: 5,95 → 6,0
        expect(round1(5.149)).toBe(5.1);
        expect(round1(null)).toBeNull();
    });
    test('round2: 5,945 → 5,95 y 4,475 → 4,48 aunque el punto flotante dé 5,94499…/4,47499…', () => {
        expect(round2(5.944999999999999)).toBe(5.94 + 0.01);
        expect(round2(4.474999999999999)).toBe(4.48);
        expect(round2(5.9449)).toBe(5.94);
        expect(round2(-0.645)).toBe(-0.64);                          // misma regla Math.round (half → +∞)
    });
});

// ─── Exportaciones Excel con período amplio ────────────────────────────────
function crearResExcel() {
    const chunks = [];
    const res = new Writable({ write(c, e, cb) { chunks.push(c); cb(); } });
    res.headers = {}; res.statusCode = 200; res.headersSent = false;
    res.setHeader = (k, v) => { res.headers[k] = v; };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (p) => { res.cuerpo = p; res.emit('finish'); return res; };
    res.buffer = () => Buffer.concat(chunks);
    return res;
}
function llamarExcel(router, url, query) {
    return new Promise((resolve, reject) => {
        const res = crearResExcel();
        res.on('finish', () => resolve(res));
        const req = { method: 'GET', url, originalUrl: url, query, params: {}, body: {}, headers: {}, ip: '127.0.0.1', usuario: { id: 'admin', tipo: 'administrador', rol_evaluacion: null }, get() { return undefined; } };
        router(req, res, (err) => (err ? reject(err) : resolve(res)));
    });
}
async function hojaExcel(res, nombre) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.buffer());
    return nombre ? wb.getWorksheet(nombre) : wb.worksheets[0];
}

describe('Exportaciones Excel — período amplio completo', () => {
    test('Evaluación de Desempeño /excel: una fila por jurado del período, igual que la pantalla', async () => {
        const router = require('../routes/admin/evaluacion-desempeno');
        const query = { desde: '2025-08-15', hasta: '2027-03-31', order: 'total_rodeos_desc' };
        const res = await llamarExcel(router, '/excel', query);
        expect(res.statusCode).toBe(200);
        const ws = await hojaExcel(res);
        mockEstado.cliente = crearPostgrest(DATOS);
        const { filas } = await obtenerEvaluacionDesempeno(query);
        const nombres = []; ws.eachRow(r => nombres.push(...r.values.filter(v => typeof v === 'string' && v.startsWith('JURADO ') || v === 'EX JURADO')));
        expect(new Set(nombres)).toEqual(new Set(filas.map(f => f.nombre)));
    });

    test('Matriz /salidas-matriz/excel: una fila por persona×salida (todas las salidas del período)', async () => {
        const router = require('../routes/admin/dashboard');
        const query = { año: '2026', desde: '2025-08-15', hasta: '2027-03-31', incluir_sin_salidas: '1' };
        const res = await llamarExcel(router, '/salidas-matriz/excel', query);
        expect(res.statusCode).toBe(200);
        const ws = await hojaExcel(res, 'Matriz Salidas');
        const enc = ws.getRow(1).values;
        const iEstado = enc.indexOf('Estado salida');
        let conSalida = 0, sinSalida = 0;
        for (let i = 2; i <= ws.rowCount; i++) {
            const estado = ws.getRow(i).values[iEstado];
            if (estado === 'Activo') conSalida++;
            if (estado === 'Sin salidas') sinSalida++;
        }
        const ref = referenciaMatriz('2025-08-15', '2027-03-31');
        const totalSalidas = [...ref.values()].reduce((s, p) => s + p.total_salidas, 0);
        expect(totalSalidas).toBeGreaterThan(5000);
        expect(conSalida).toBe(totalSalidas);
        expect(sinSalida).toBe([...ref.values()].filter(p => p.total_salidas === 0).length);
    });
});

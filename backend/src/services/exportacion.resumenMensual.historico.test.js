// ═════════════════════════════════════════════════════════════════════════
// Planilla histórica "Resumen Mensual" (2026-12-07).
//
// Antes, la planilla recorría solo los usuarios HOY activos: una persona
// desactivada después desaparecía de las planillas de los meses en que sí
// ejerció (producción: 14 designaciones de 7 personas en abril, mayo,
// septiembre y octubre de 2026). Regla aprobada: las personas inactivas
// aparecen en los meses con designaciones pagables, con los montos del
// cálculo oficial (calcularResumenMensual) — sin recalcular tarifas, sin
// duplicar y sin incluir anuladas ni rechazadas. Fixture postgrestLimitado.
// ═════════════════════════════════════════════════════════════════════════
const { Writable } = require('stream');
const ExcelJS = require('exceljs');

const mockEstado = { cliente: null };
jest.mock('../config/supabase', () => ({ from: (t) => mockEstado.cliente.from(t) }));
const { crearPostgrestLimitado } = require('./__fixtures__/postgrestLimitado');
const { exportarResumenMensual } = require('./exportacion');

const U = (n) => `u${String(n).padStart(7, '0')}-0000-4000-8000-000000000000`;
const R = (n) => `r${String(n).padStart(7, '0')}-0000-4000-8000-000000000000`;
let seq = 0;
const asig = (u, r, extra = {}) => ({ id: `a${String(++seq).padStart(7, '0')}-0000-4000-8000-000000000000`, usuario_pagado_id: U(u), rodeo_id: R(r), estado: 'activo',
    estado_designacion: 'aceptado', publicado: true, tipo_persona: 'jurado', categoria_aplicada: 'C', valor_diario_aplicado: 213500, duracion_dias_aplicada: 2,
    pago_base_calculado: 427000, created_at: `2026-04-0${(seq % 9) + 1}T00:00:00Z`, ...extra });

function datos() {
    seq = 0;
    const T = {
        usuarios_pagados: [
            { id: U(1), codigo_interno: 'USR-1', nombre_completo: 'Zeta Activo', tipo_persona: 'jurado', activo: true },
            { id: U(2), codigo_interno: 'USR-2', nombre_completo: 'Beta Inactivo', tipo_persona: 'jurado', activo: false },
            { id: U(3), codigo_interno: 'USR-3', nombre_completo: 'Gama Inactivo Sin Mes', tipo_persona: 'jurado', activo: false },
            // Hoy jurado, en abril ejerció como Delegado Rentado (cambio de función).
            { id: U(4), codigo_interno: 'USR-4', nombre_completo: 'Alfa Cambio Función', tipo_persona: 'jurado', activo: false },
            { id: U(5), codigo_interno: 'USR-5', nombre_completo: 'Delta Activo', tipo_persona: 'delegado_rentado', activo: true }
        ],
        rodeos: [
            { id: R(1), club: 'CLUB ABRIL', asociacion: 'A', fecha: '2026-04-18', tipo_rodeo_nombre: 'Provincial', duracion_dias: 2 },
            { id: R(2), club: 'CLUB ABRIL 2', asociacion: 'A', fecha: '2026-04-30', tipo_rodeo_nombre: 'Provincial', duracion_dias: 2 },
            { id: R(3), club: 'CLUB MAYO', asociacion: 'A', fecha: '2026-05-01', tipo_rodeo_nombre: 'Provincial', duracion_dias: 1 },
            { id: R(4), club: 'CLUB MARZO', asociacion: 'A', fecha: '2026-03-31', tipo_rodeo_nombre: 'Provincial', duracion_dias: 1 }
        ],
        bonos_solicitados: [],
        configuracion_retencion: [{ id: 'cfg', porcentaje: 15.25 }]
    };
    T.asignaciones = [
        asig(1, 1),
        asig(2, 1),                                                             // inactivo con designación pagable en abril
        asig(2, 2, { valor_diario_aplicado: 200000, pago_base_calculado: 400000, categoria_aplicada: 'B' }), // tarifa/categoría históricas
        asig(2, 3),                                                             // mayo: no debe aparecer en abril
        asig(3, 4),                                                             // marzo: no debe aparecer en abril
        asig(4, 2, { tipo_persona: 'delegado_rentado', categoria_aplicada: 'DR', valor_diario_aplicado: 257250, pago_base_calculado: 514500 }),
        asig(2, 1, { estado: 'anulado' }),                                      // anulada: no pagable
        asig(5, 1, { tipo_persona: 'delegado_rentado', estado_designacion: 'rechazado', categoria_aplicada: 'DR' }), // rechazada: no pagable
        asig(5, 2, { tipo_persona: 'delegado_rentado', categoria_aplicada: 'DR', pago_base_calculado: 514500 })
    ];
    T.bonos_solicitados = [
        { id: 'b1', asignacion_id: T.asignaciones[1].id, estado: 'aprobado', monto_solicitado: 50000, monto_aprobado: 50000 },
        { id: 'b2', asignacion_id: T.asignaciones[2].id, estado: 'pendiente', monto_solicitado: 99999, monto_aprobado: null },
        { id: 'b3', asignacion_id: T.asignaciones[2].id, estado: 'rechazado', monto_solicitado: 88888, monto_aprobado: null }
    ];
    return T;
}

async function planilla(año = '2026', mes = '04') {
    const chunks = [];
    const res = new Writable({ write(c, e, cb) { chunks.push(c); cb(); } });
    res.setHeader = () => {};
    await exportarResumenMensual(año, mes, res);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(Buffer.concat(chunks));
    const ws = wb.getWorksheet('Resumen Mensual');
    const enc = ws.getRow(1).values;
    const filas = [];
    for (let i = 2; i <= ws.rowCount; i++) {
        const v = ws.getRow(i).values; if (!v[enc.indexOf('Nombre')]) continue;
        const o = {}; enc.forEach((h, j) => { if (h) o[h] = v[j]; }); filas.push(o);
    }
    return filas;
}
const pesos = (v) => Number(String(v ?? '0').replace(/[$.\s]/g, '')) || 0;

let D;
beforeEach(() => { D = datos(); mockEstado.cliente = crearPostgrestLimitado(D); });

describe('Planilla Resumen Mensual — personas hoy inactivas en meses con designaciones pagables', () => {
    test('aparece la persona inactiva con sus designaciones del mes; no la que solo ejerció en otro mes', async () => {
        const f = await planilla();
        const nombres = f.map(x => x.Nombre);
        expect(nombres.filter(n => n === 'Beta Inactivo')).toHaveLength(2);
        expect(nombres).not.toContain('Gama Inactivo Sin Mes');
        expect(f.some(x => x.Club === 'CLUB MAYO' || x.Club === 'CLUB MARZO')).toBe(false);
    });

    test('montos históricos de la designación (tarifa y categoría aplicadas), bonos solo aprobados; retención por fila igual que antes', async () => {
        const f = (await planilla()).filter(x => x.Nombre === 'Beta Inactivo');
        const abril18 = f.find(x => x.Club === 'CLUB ABRIL'), abril30 = f.find(x => x.Club === 'CLUB ABRIL 2');
        expect([pesos(abril18['Pago Base']), pesos(abril18['Bono Aprobado']), pesos(abril18.Bruto), pesos(abril18['Retención']), pesos(abril18['Líquido'])])
            .toEqual([427000, 50000, 477000, 72743, 404257]);
        expect(abril30['Categoría']).toBe('B');
        expect([pesos(abril30['Pago Base']), pesos(abril30['Bono Aprobado'])]).toEqual([400000, 0]);   // pendiente y rechazado no suman
    });

    test('función ejercida en la designación (cambio de función), no la actual', async () => {
        const f = (await planilla()).find(x => x.Nombre === 'Alfa Cambio Función');
        expect(f.Tipo).toBe('Delegado Rentado');
        expect(f['Categoría']).toBe('DR');
        expect(pesos(f['Pago Base'])).toBe(514500);
    });

    test('sin anuladas ni rechazadas, sin duplicados; totales = cálculo oficial', async () => {
        const f = await planilla();
        expect(f).toHaveLength(5);   // Zeta 1 + Beta 2 + Alfa 1 + Delta 1 (la rechazada no)
        const claves = f.map(x => `${x.Código}|${x.Club}`);
        expect(new Set(claves).size).toBe(claves.length);
        expect(f.reduce((s, x) => s + pesos(x['Pago Base']), 0)).toBe(427000 + 427000 + 400000 + 514500 + 514500);
    });

    test('las personas activas quedan exactamente igual que antes', async () => {
        const f = await planilla();
        const zeta = f.filter(x => x.Nombre === 'Zeta Activo');
        expect(zeta).toHaveLength(1);
        expect(pesos(zeta[0]['Líquido'])).toBe(427000 - Math.round(427000 * 15.25 / 100));
    });

    test('orden estable por nombre, independiente del orden de lectura', async () => {
        const a = (await planilla()).map(x => x.Nombre);
        const D2 = datos(); D2.usuarios_pagados.reverse(); D2.asignaciones.reverse();
        mockEstado.cliente = crearPostgrestLimitado(D2);
        const b = (await planilla()).map(x => x.Nombre);
        expect(b).toEqual(a);
        expect(a).toEqual(['Alfa Cambio Función', 'Beta Inactivo', 'Beta Inactivo', 'Delta Activo', 'Zeta Activo']);
    });

    test('mes sin designaciones: planilla vacía, sin error', async () => {
        expect(await planilla('2026', '07')).toEqual([]);
    });

    test.each(['asignaciones', 'usuarios_pagados'])('fallo en %s → error explícito (nunca una planilla parcial)', async (tabla) => {
        mockEstado.cliente = crearPostgrestLimitado(D, { fallarEn: (t) => t === tabla });
        await expect(planilla()).rejects.toThrow(/fetch failed/);
    });

    test('volumen: más de 1000 designaciones en el mes y más de 390 personas (lotes + paginación)', async () => {
        const G = datos();
        for (let i = 100; i < 600; i++) {
            G.usuarios_pagados.push({ id: U(i), codigo_interno: `USR-${i}`, nombre_completo: `PERSONA ${String(i).padStart(4, '0')}`, tipo_persona: 'jurado', activo: i % 3 !== 0 });
            G.asignaciones.push(asig(i, 1), asig(i, 2), { ...asig(i, 2), estado: 'anulado' });
        }
        mockEstado.cliente = crearPostgrestLimitado(G);
        const f = await planilla();
        expect(f).toHaveLength(5 + 1000);
        expect(f.filter(x => x.Nombre.startsWith('PERSONA')).length).toBe(1000);
        expect(mockEstado.cliente.consultas.every(c => c.maxIn <= 150)).toBe(true);
    });
});

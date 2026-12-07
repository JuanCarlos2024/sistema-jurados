// ═════════════════════════════════════════════════════════════════════════
// Release 2 — Cartillas de varios jurados (regla aprobada el 2026-12-07).
//
// Caso real: un rodeo con dos jurados vigentes cuyas cartillas oficiales
// discrepan en "Faltas" (uno No, otro Sí). Antes el reporte mostraba la
// "primera" cartilla leída (orden físico; luego, UUID menor) y ocultaba la
// otra respuesta. Regla: solo cartillas oficiales (vigentes, enviadas, de
// jurados con designación vigente); si coinciden → un valor; si difieren →
// "No (Jurado 1) / Sí (Jurado 2)" en orden estable por nombre; la ausencia de
// respuesta se rotula "Sin respuesta"; ningún comentario se descarta; ningún
// caso con faltas queda fuera de los resaltados/detalles.
// Fixture postgrestLimitado: aplica de verdad es_actual, estado y neq.
// ═════════════════════════════════════════════════════════════════════════
const { Writable } = require('stream');
const ExcelJS = require('exceljs');

const mockEstado = { cliente: null };
jest.mock('../../config/supabase', () => ({ from: (t) => mockEstado.cliente.from(t) }));
jest.mock('../../services/colleras-completas', () => ({
    obtenerCollerasCompletas: jest.fn(async () => ({ filas: [], resumen: { totalCompletas: 0, zonaNorte: 0, centroNorte: 0, zonaCentro: 0, centroSur: 0, zonaSur: 0 } }))
}));
const { crearPostgrestLimitado } = require('../../services/__fixtures__/postgrestLimitado');
const router = require('./reporte-deportivo');

jest.setTimeout(60000);

// UUIDs elegidos para que el orden por id sea el INVERSO del orden por nombre:
// si el código eligiera por UUID, las pruebas lo detectarían.
const U = { zoila: 'a1000000-0000-4000-8000-000000000001', maria: 'a2000000-0000-4000-8000-000000000002', juan: 'a3000000-0000-4000-8000-000000000003',
    bruno: 'a4000000-0000-4000-8000-000000000004', ana: 'a5000000-0000-4000-8000-000000000005', reemplazado: 'a6000000-0000-4000-8000-000000000006' };
const NOMBRE = { zoila: 'Zoila Tapia', maria: 'María Muñoz', juan: 'Juan Pérez', bruno: 'Bruno Díaz', ana: 'Ana Rojas', reemplazado: 'Pedro Reemplazado' };
const R = { uno: 'r1000000-0000-4000-8000-000000000001', coinciden: 'r2000000-0000-4000-8000-000000000002', discrepan: 'r3000000-0000-4000-8000-000000000003',
    tres: 'r4000000-0000-4000-8000-000000000004', ausentes: 'r5000000-0000-4000-8000-000000000005', reemplazo: 'r6000000-0000-4000-8000-000000000006',
    versiones: 'r7000000-0000-4000-8000-000000000007' };
const CLUB = { uno: 'CLUB UNO', coinciden: 'CLUB COINCIDEN', discrepan: 'CLUB DISCREPAN', tres: 'CLUB TRES', ausentes: 'CLUB AUSENTES', reemplazo: 'CLUB REEMPLAZO', versiones: 'CLUB VERSIONES' };

const base = { hora_inicio: '10:00', serie_campeones_2_vueltas: 'si', caseta_adecuada: 'si', hubo_faltas: 'no', hubo_ganado_fuera_peso: 'no', hubo_movimiento_rienda: 'no', observaciones_finales: '' };
let seqC = 0;
const cart = (rodeo, quien, datos, extra = {}) => ({ id: `c${String(9 - (++seqC % 9))}${String(seqC).padStart(7, '0')}-0000-4000-8000-000000000000`, rodeo_id: R[rodeo], usuario_pagado_id: U[quien],
    estado: 'enviada', es_actual: true, enviada_en: '2026-04-22T12:00:00Z', storage_path_pdf: `pdf/${quien}.pdf`, datos: { ...base, ...datos }, ...extra });
const asig = (rodeo, quien, extra = {}) => ({ id: `s-${rodeo}-${quien}`, rodeo_id: R[rodeo], usuario_pagado_id: U[quien], tipo_persona: 'jurado', estado: 'activo', estado_designacion: 'aceptado', nombre_importado: null, ...extra });

function datos() {
    seqC = 0;
    return {
        rodeos: Object.keys(R).map((k, i) => ({ id: R[k], club: CLUB[k], asociacion: 'ASOC', fecha: `2026-04-${String(10 + i).padStart(2, '0')}`, tipo_rodeo_nombre: 'Provincial', categoria_rodeo_nombre: 'A', observacion: null, estado: 'activo' })),
        usuarios_pagados: Object.keys(U).map(k => ({ id: U[k], nombre_completo: NOMBRE[k], tipo_persona: 'jurado', activo: true })),
        asignaciones: [
            asig('uno', 'juan'),
            asig('coinciden', 'juan'), asig('coinciden', 'maria'),
            asig('discrepan', 'maria'), asig('discrepan', 'juan'),
            asig('tres', 'zoila'), asig('tres', 'bruno'), asig('tres', 'ana'),
            asig('ausentes', 'juan'), asig('ausentes', 'maria'),
            asig('reemplazo', 'juan'), asig('reemplazo', 'reemplazado', { estado: 'anulado' }), asig('reemplazo', 'bruno', { estado_designacion: 'rechazado' }),
            asig('versiones', 'juan')
        ],
        cartillas_jurado: [
            cart('uno', 'juan', { hubo_faltas: 'si', descripcion_faltas: 'Falta única.', hora_inicio: '09:30' }, { storage_path_pdf: 'pdf/uno.pdf' }),
            cart('coinciden', 'maria', { caseta_adecuada: 'no' }), cart('coinciden', 'juan', { caseta_adecuada: 'no' }),
            // Caso real de producción: misma cartilla salvo "Faltas".
            cart('discrepan', 'maria', { hubo_faltas: 'si', descripcion_faltas: 'Jinete golpea el novillo.', hubo_ganado_fuera_peso: 'si', clasificacion_peso: 'Liviano',
                filas_ganado: [{ serie: 'Primera', cantidad: 2 }], observaciones_finales: 'Obs de María.' }, { enviada_en: '2026-04-27T12:00:00Z' }),
            cart('discrepan', 'juan', { hubo_faltas: 'no', observaciones_finales: 'Obs de Juan.' }),
            cart('tres', 'zoila', { hubo_faltas: 'si', descripcion_faltas: 'Falta según Zoila.', hora_inicio: '11:00', hubo_movimiento_rienda: 'si', registros_rienda: [{ nombre_socio: 'Socio Z', puntaje: '5' }] }),
            cart('tres', 'ana', { hubo_faltas: 'no', hora_inicio: '10:00' }),
            cart('tres', 'bruno', { hubo_faltas: null, hora_inicio: '10:00', hubo_movimiento_rienda: 'si', registros_rienda: [] }),
            cart('ausentes', 'juan', { serie_campeones_2_vueltas: null, hubo_faltas: 'si', descripcion_faltas: 'Falta de Juan.' }),
            cart('ausentes', 'maria', { serie_campeones_2_vueltas: null, hubo_faltas: undefined }),
            // Jurado reemplazado (asignación anulada) y jurado que rechazó: sus cartillas no son oficiales.
            cart('reemplazo', 'juan', { hubo_faltas: 'no' }),
            cart('reemplazo', 'reemplazado', { hubo_faltas: 'si', descripcion_faltas: 'No debe aparecer (reemplazado).' }),
            cart('reemplazo', 'bruno', { hubo_faltas: 'si', descripcion_faltas: 'No debe aparecer (rechazó).' }),
            // Versión 1 (histórica) con faltas; versión 2 vigente corregida sin faltas; un borrador y una reabierta de otro jurado.
            cart('versiones', 'juan', { hubo_faltas: 'si', descripcion_faltas: 'Versión 1 corregida.' }, { es_actual: false }),
            cart('versiones', 'juan', { hubo_faltas: 'no' }),
            cart('versiones', 'maria', { hubo_faltas: 'si', descripcion_faltas: 'Borrador.' }, { estado: 'borrador' }),
            cart('versiones', 'zoila', { hubo_faltas: 'si', descripcion_faltas: 'Reabierta.' }, { estado: 'reabierta' })
        ],
        evaluaciones: [], evaluacion_ciclos: [], evaluacion_casos: [], evaluacion_comentarios_jurado_ciclo: [],
        datos_monitor_rodeo: [], rodeo_notas_secundarias: [],
        temporadas: [{ id: 't1', nombre: '2026-2027', fecha_inicio: '2026-04-01', fecha_fin: '2027-03-31', activa: true }],
        historico_colleras_medicion: [], colleras_completas_snapshots: []
    };
}

function llamar(url, query = { fecha_desde: '2026-04-01', fecha_hasta: '2026-04-30' }) {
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
async function hoja(url, nombre, colClub) {
    const res = await llamar(url);
    expect(res.statusCode).toBe(200);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(res.buffer());
    const ws = wb.getWorksheet(nombre);
    const enc = ws.getRow(1).values;
    const iClub = enc.indexOf(colClub);
    const porClub = (club) => {
        for (let i = 2; i <= ws.rowCount; i++) {
            const v = ws.getRow(i).getCell(iClub).value;
            if (typeof v === 'string' && v.startsWith(club)) return ws.getRow(i);
        }
        throw new Error('sin fila ' + club);
    };
    return { celda: (club, col) => porClub(club).getCell(enc.indexOf(col)), enc };
}
async function pantalla() {
    const res = await llamar('/');
    expect(res.statusCode).toBe(200);
    return Object.fromEntries(res.cuerpo.data.map(f => [f.club, f]));
}

let DATOS;
beforeEach(() => { DATOS = datos(); mockEstado.cliente = crearPostgrestLimitado(DATOS); });

describe('Datos del reporte (obtenerDatos / pantalla)', () => {
    test('un solo jurado: igual que antes (valor simple, cartilla_id y fecha de envío)', async () => {
        const f = (await pantalla())[CLUB.uno];
        expect(f.cartilla_hubo_faltas).toBe('Sí');
        expect(f.cartilla_hora_inicio).toBe('09:30');
        expect(f.cartilla_caseta_adecuada).toBe('Sí');
        expect(f.cartilla_caseta_texto).toBe('Cumple');
        expect(f.cartilla_descripcion_faltas).toBe('Falta única.');
        expect(f.cartilla_id).toBe(DATOS.cartillas_jurado[0].id);
        expect(f.fecha_envio_cartilla).toBe('2026-04-22T12:00:00Z');
        expect(f.cartillas_oficiales).toHaveLength(1);
    });

    test('dos jurados que coinciden: el valor aparece una sola vez', async () => {
        const f = (await pantalla())[CLUB.coinciden];
        expect(f.cartilla_caseta_adecuada).toBe('No');
        expect(f.cartilla_caseta_texto).toBe('No cumple');
        expect(f.cartilla_hubo_faltas).toBe('No');
        expect(f.cartilla_alguna_caseta_no_cumple).toBe(true);
        // Con varias cartillas no se elige ninguna: botón por cartilla (orden por nombre).
        expect(f.cartilla_id).toBeNull();
        expect(f.cartilla_tiene_pdf).toBe(true);
        expect(f.cartillas_oficiales.map(o => o.jurado)).toEqual(['Juan Pérez', 'María Muñoz']);
    });

    test('dos jurados que discrepan (caso real de producción): ambas respuestas, identificadas, en orden por nombre', async () => {
        const f = (await pantalla())[CLUB.discrepan];
        expect(f.cartilla_hubo_faltas).toBe('No (Juan Pérez) / Sí (María Muñoz)');
        expect(f.cartilla_hubo_ganado_fuera_peso).toBe('No (Juan Pérez) / Sí (María Muñoz)');
        expect(f.cartilla_serie_campeones_2_vueltas).toBe('Sí');
        expect(f.cartilla_alguna_falta).toBe(true);
        expect(f.cartilla_algun_ganado_fuera_peso).toBe(true);
        expect(f.cartilla_descripcion_faltas).toBe('María Muñoz: Jinete golpea el novillo.');
        expect(f.cartilla_observaciones_finales).toBe('Juan Pérez: Obs de Juan. | María Muñoz: Obs de María.');
        expect(f.obs_jurado).toBe('Juan Pérez: Obs de Juan. | María Muñoz: Obs de María.');
        expect(f.cartilla_faltas_comentarios).toEqual([{ jurado: 'María Muñoz', comentario: 'Jinete golpea el novillo.' }]);
    });

    test('tres jurados: todas las respuestas; ausencia = "Sin respuesta", nunca "No"', async () => {
        const f = (await pantalla())[CLUB.tres];
        expect(f.cartilla_hubo_faltas).toBe('No (Ana Rojas) / Sin respuesta (Bruno Díaz) / Sí (Zoila Tapia)');
        expect(f.cartilla_hora_inicio).toBe('10:00 (Ana Rojas) / 10:00 (Bruno Díaz) / 11:00 (Zoila Tapia)');
        expect(f.cartilla_hubo_movimiento_rienda).toBe('No (Ana Rojas) / Sí (Bruno Díaz) / Sí (Zoila Tapia)');
        expect(f.cartilla_caseta_adecuada).toBe('Sí');
        expect(f.cartillas_oficiales.map(o => o.jurado)).toEqual(['Ana Rojas', 'Bruno Díaz', 'Zoila Tapia']);
    });

    test('respuestas ausentes: todas ausentes → sin valor ("—" en Excel); una ausente → rotulada', async () => {
        const f = (await pantalla())[CLUB.ausentes];
        expect(f.cartilla_serie_campeones_2_vueltas).toBeNull();
        expect(f.cartilla_hubo_faltas).toBe('Sí (Juan Pérez) / Sin respuesta (María Muñoz)');
        expect(f.cartilla_alguna_falta).toBe(true);
    });

    test('jurado reemplazado (asignación anulada) y jurado que rechazó: sus cartillas no son oficiales', async () => {
        const f = (await pantalla())[CLUB.reemplazo];
        expect(f.cartilla_hubo_faltas).toBe('No');
        expect(f.cartilla_alguna_falta).toBe(false);
        expect(f.cartilla_descripcion_faltas).toBeNull();
        expect(f.cartilla_faltas_comentarios).toEqual([]);
        expect(f.cartillas_oficiales.map(o => o.jurado)).toEqual(['Juan Pérez']);
    });

    test('cartilla corregida y reenviada: solo la versión vigente; borradores y reabiertas no son oficiales; sin duplicar', async () => {
        const f = (await pantalla())[CLUB.versiones];
        expect(f.cartilla_hubo_faltas).toBe('No');
        expect(f.cartilla_descripcion_faltas).toBeNull();
        expect(f.cartillas_oficiales).toHaveLength(1);
        expect(f.estado_cartilla).toBe('enviada');
    });

    test('independiente del orden de lectura de la base (cartillas y asignaciones invertidas o barajadas)', async () => {
        const normal = await pantalla();
        for (const reordenar of [(a) => [...a].reverse(), (a) => [...a].sort((x, y) => (x.datos?.hubo_faltas || x.id).localeCompare(y.datos?.hubo_faltas || y.id))]) {
            const D = datos();
            D.cartillas_jurado = reordenar(D.cartillas_jurado);
            D.asignaciones = [...D.asignaciones].reverse();
            mockEstado.cliente = crearPostgrestLimitado(D, {});
            const otro = await pantalla();
            for (const club of Object.values(CLUB)) {
                expect(otro[club].cartilla_hubo_faltas).toBe(normal[club].cartilla_hubo_faltas);
                expect(otro[club].cartilla_hora_inicio).toBe(normal[club].cartilla_hora_inicio);
                expect(otro[club].cartilla_observaciones_finales).toBe(normal[club].cartilla_observaciones_finales);
                expect(otro[club].cartillas_oficiales.map(o => o.id)).toEqual(normal[club].cartillas_oficiales.map(o => o.id));
            }
        }
    });
});

describe('Exportaciones Excel (columnas actuales, sin columnas nuevas)', () => {
    test('Directorio: Faltas y Caseta compuestas; rojo si ALGÚN jurado informó falta/caseta no cumple/ganado', async () => {
        const { celda, enc } = await hoja('/export-directorio', 'Reporte Deportivo', 'Club');
        expect(enc.filter(Boolean)).toHaveLength(15);
        const faltas = celda(CLUB.discrepan, 'Faltas Disciplinarias/Reglamentarias');
        expect(faltas.value).toBe('No (Juan Pérez) / Sí (María Muñoz)');
        expect(faltas.font?.color?.argb).toBeDefined();
        expect(celda(CLUB.discrepan, 'Ganado Fuera del Peso Reglamentario').font?.color?.argb).toBeDefined();
        expect(celda(CLUB.coinciden, 'Caseta Jurado').value).toBe('No cumple');
        expect(celda(CLUB.coinciden, 'Caseta Jurado').font?.color?.argb).toBeDefined();
        expect(celda(CLUB.reemplazo, 'Faltas Disciplinarias/Reglamentarias').value).toBe('No');
        expect(celda(CLUB.reemplazo, 'Faltas Disciplinarias/Reglamentarias').font?.color?.argb).toBeUndefined();
        expect(celda(CLUB.ausentes, 'Serie Campeones - 2 Vueltas').value).toBe('—');
    });

    test('Exportación general: valores compuestos y observaciones de todos los jurados', async () => {
        const { celda } = await hoja('/export', 'Reporte Deportivo', 'Club');
        expect(celda(CLUB.discrepan, 'Faltas Disciplinarias/Reglamentarias').value).toBe('No (Juan Pérez) / Sí (María Muñoz)');
        expect(celda(CLUB.discrepan, 'Observaciones de Jurado en Rodeo').value).toBe('Juan Pérez: Obs de Juan. | María Muñoz: Obs de María.');
        expect(celda(CLUB.uno, 'Faltas Disciplinarias/Reglamentarias').value).toBe('Sí');
    });

    test.each([['/export-detalle', 'Reporte Deportivo Detalle'], ['/export-fin-semana', 'Detalle']])('%s: descripción y detalles de TODAS las cartillas con "Sí", rotulados', async (url, nombre) => {
        const { celda } = await hoja(url, nombre, 'Club / Asociación');
        expect(celda(CLUB.discrepan, 'Faltas Disciplinarias/Reglamentarias').value).toBe('No (Juan Pérez) / Sí (María Muñoz)');
        expect(celda(CLUB.discrepan, 'Descripción de la Falta').value).toBe('María Muñoz: Jinete golpea el novillo.');
        expect(celda(CLUB.discrepan, 'Detalle Ganado Fuera de Peso').value).toBe('María Muñoz:\nClasificación: Liviano\nSerie: Primera — Cant: 2');
        expect(celda(CLUB.tres, 'Detalle Movimiento a la Rienda').value).toBe('Bruno Díaz:\nSí (sin registros)\nZoila Tapia:\nSocio Z — Puntaje: 5');
        expect(celda(CLUB.tres, 'Hora de Inicio').value).toBe('10:00 (Ana Rojas) / 10:00 (Bruno Díaz) / 11:00 (Zoila Tapia)');
        expect(celda(CLUB.uno, 'Descripción de la Falta').value).toBe('Falta única.');
        expect(celda(CLUB.reemplazo, 'Descripción de la Falta').value).toBe('—');
    });

    test('Fin de Semana: "Falta disciplinaria" conserva los comentarios de todos los jurados con falta', async () => {
        const { celda } = await hoja('/export-fin-semana', 'Reporte Fin de Semana', 'Club');
        expect(celda(CLUB.discrepan, 'Falta disciplinaria / reglamentaria').value).toBe('Jinete golpea el novillo.');
        expect(celda(CLUB.tres, 'Falta disciplinaria / reglamentaria').value).toBe('Falta según Zoila.');
        expect(celda(CLUB.ausentes, 'Falta disciplinaria / reglamentaria').value).toBe('Falta de Juan.');
        const reemp = celda(CLUB.reemplazo, 'Falta disciplinaria / reglamentaria').value;
        expect(reemp === null || reemp === '' || reemp === undefined).toBe(true);
    });
});

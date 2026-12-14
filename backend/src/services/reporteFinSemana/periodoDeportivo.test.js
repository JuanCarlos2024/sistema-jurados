// Corte deportivo del Reporte Fin de Semana: cierre del período informado y fecha equivalente.
const { resolverPeriodoDeportivo } = require('./periodoDeportivo');

describe('resolverPeriodoDeportivo', () => {
    test('EJEMPLO OBLIGATORIO: sábado 12 y domingo 13/12/2026 descargado el lunes 14 → corte 13/12/2026 y 14/12/2025', () => {
        const p = resolverPeriodoDeportivo({ fecha_desde: '2026-12-12', fecha_hasta: '2026-12-13', hoy: '2026-12-14' });
        expect(p).toMatchObject({ modo: 'PERIODO_SELECCIONADO', desde: '2026-12-12', corte: '2026-12-13', corteHistorico: '2025-12-14' });
        expect(new Date(p.corteHistorico + 'T00:00:00Z').getUTCDay()).toBe(0);   // domingo, mismo día de la semana
    });

    test('un feriado anterior (martes 08/12) no reemplaza el cierre del fin de semana seleccionado', () => {
        expect(resolverPeriodoDeportivo({ fecha_desde: '2026-12-05', fecha_hasta: '2026-12-13', hoy: '2026-12-14' }).corte).toBe('2026-12-13');
        expect(resolverPeriodoDeportivo({ fecha_desde: '2026-12-08', fecha_hasta: '2026-12-14', hoy: '2026-12-14' }).corte).toBe('2026-12-13');
    });

    test('rango que termina el lunes siguiente (no feriado): corta el domingo', () => {
        expect(resolverPeriodoDeportivo({ fecha_desde: '2026-12-12', fecha_hasta: '2026-12-14', hoy: '2026-12-15' }).corte).toBe('2026-12-13');
    });

    test('solo un feriado seleccionado: corte en esa jornada', () => {
        const p = resolverPeriodoDeportivo({ fecha_desde: '2026-12-08', fecha_hasta: '2026-12-08', hoy: '2026-12-14' });
        expect(p.corte).toBe('2026-12-08');
        expect(p.desde).toBe('2026-12-08');
    });

    test('sin período seleccionado: último fin de semana FINALIZADO', () => {
        expect(resolverPeriodoDeportivo({ hoy: '2026-12-14' })).toMatchObject({ modo: 'ULTIMO_FIN_DE_SEMANA_FINALIZADO', desde: '2026-12-12', corte: '2026-12-13' });
        // El domingo 13 el fin de semana aún no termina → el último finalizado es el feriado del martes 08/12
        expect(resolverPeriodoDeportivo({ hoy: '2026-12-13' })).toMatchObject({ desde: '2026-12-08', corte: '2026-12-08' });
        // Viernes feriado + fin de semana forman un solo bloque de rodeo (25–27/12/2026)
        expect(resolverPeriodoDeportivo({ hoy: '2026-12-28' })).toMatchObject({ desde: '2026-12-25', corte: '2026-12-27' });
    });

    test('período seleccionado aún no transcurrido: usa el último fin de semana finalizado e informa', () => {
        const p = resolverPeriodoDeportivo({ fecha_desde: '2026-12-19', fecha_hasta: '2026-12-20', hoy: '2026-12-14' });
        expect(p.corte).toBe('2026-12-13');
        expect(p.advertencia).toMatch(/todavía no tiene jornadas/);
    });

    test('nunca corta después de hoy (selección que incluye días futuros)', () => {
        expect(resolverPeriodoDeportivo({ fecha_desde: '2026-12-12', fecha_hasta: '2026-12-31', hoy: '2026-12-14' }).corte).toBe('2026-12-13');
    });

    test('fecha inválida → error 400 (no 500)', () => {
        expect(() => resolverPeriodoDeportivo({ fecha_desde: '2026-13-40', hoy: '2026-12-14' })).toThrow(expect.objectContaining({ status: 400 }));
    });
});

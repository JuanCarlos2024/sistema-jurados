// Conteo DEPORTIVO de fechas pendientes (Reporte Fin de Semana): fines de semana y feriados
// cuentan por separado (no se usa calcularBloqueRodeo). Funciones puras, sin base de datos.
const { calcularFechasPendientes, fechasDeportivasEntre, feriadosNacionalesConNombre, textoRangoFechas } = require('./fechasPendientes');
const { calcularBloqueRodeo } = require('../feriados');

const textos = (fechas) => fechas.map(f => f.texto);

describe('calcularFechasPendientes — validación al 14/12/2026 (temporada 2026-2027)', () => {
    const r = calcularFechasPendientes({ temporada: '2026-2027', hoy: '2026-12-14' });

    test('total general: 12 fechas pendientes', () => {
        expect(r.configurado).toBe(true);
        expect(r.total).toBe(12);
        expect(r.ultimoFinDeSemana.texto).toBe('20 y 21 de febrero de 2027');
    });

    test('desglose por mes exactamente como el ejemplo de validación', () => {
        expect(r.meses.map(m => [m.etiqueta, m.total])).toEqual([['DICIEMBRE 2026', 3], ['ENERO 2027', 6], ['FEBRERO 2027', 3]]);
        const [dic, ene, feb] = r.meses;
        expect(textos(dic.fechas)).toEqual(['19 y 20', '25 de diciembre, Navidad', '26 y 27']);
        expect(textos(ene.fechas)).toEqual(['1 de enero, Año Nuevo', '2 y 3', '9 y 10', '16 y 17', '23 y 24', '30 y 31']);
        expect(textos(feb.fechas)).toEqual(['6 y 7', '13 y 14', '20 y 21']);
        expect(textos(dic.feriados)).toEqual(['25 de diciembre, Navidad']);
        expect(textos(dic.finesDeSemana)).toEqual(['19 y 20', '26 y 27']);
    });

    test('las fechas ya transcurridas se excluyen (el feriado del martes 08/12 y el fin de semana 12–13 no cuentan)', () => {
        const todas = r.meses.flatMap(m => m.fechas).flatMap(f => f.dias);
        expect(todas).not.toContain('2026-12-08');
        expect(todas).not.toContain('2026-12-13');
    });

    test('disminuye automáticamente a medida que avanza la temporada', () => {
        expect(calcularFechasPendientes({ temporada: '2026-2027', hoy: '2026-12-21' }).total).toBe(11);   // pasó 19–20
        expect(calcularFechasPendientes({ temporada: '2026-2027', hoy: '2026-12-26' }).total).toBe(10);   // pasó Navidad (25), sigue 26–27
        expect(calcularFechasPendientes({ temporada: '2026-2027', hoy: '2027-01-02' }).total).toBe(8);    // 2–3 en curso (sábado): sigue pendiente
    });

    test('incluye el último fin de semana y después del cierre muestra cero', () => {
        expect(calcularFechasPendientes({ temporada: '2026-2027', hoy: '2027-02-20' }).total).toBe(1);
        expect(calcularFechasPendientes({ temporada: '2026-2027', hoy: '2027-02-21' }).total).toBe(1);
        const despues = calcularFechasPendientes({ temporada: '2026-2027', hoy: '2027-02-22' });
        expect(despues.total).toBe(0);
        expect(despues.meses).toEqual([]);
        expect(calcularFechasPendientes({ temporada: '2026-2027', hoy: '2027-06-01' }).total).toBe(0);
    });

    test('temporada sin configuración: no inventa fechas (total null, no 0)', () => {
        const x = calcularFechasPendientes({ temporada: '2027-2028', hoy: '2027-10-01' });
        expect(x.configurado).toBe(false);
        expect(x.total).toBeNull();
    });

    test('fecha de consulta inválida → error', () => {
        expect(() => calcularFechasPendientes({ temporada: '2026-2027', hoy: '14/12/2026' })).toThrow(/inválida/);
    });
});

describe('fechasDeportivasEntre — conteo independiente de feriados y fines de semana', () => {
    test('viernes feriado + sábado y domingo = 2 fechas (aunque calcularBloqueRodeo los agrupe en un bloque)', () => {
        const f = fechasDeportivasEntre('2026-12-21', '2026-12-27');
        expect(textos(f)).toEqual(['25 de diciembre, Navidad', '26 y 27']);
        const bloque = calcularBloqueRodeo('2026-12-25', 1);
        expect(bloque).toEqual({ inicio: '2026-12-25', fin: '2026-12-27' });   // un solo bloque de rodeo…
        expect(f).toHaveLength(2);                                             // …pero dos fechas deportivas
    });

    test('sábado y domingo + lunes feriado = 2 fechas (San Pedro y San Pablo 2027, trasladado al lunes 28/06)', () => {
        const f = fechasDeportivasEntre('2027-06-26', '2027-06-28');
        expect(textos(f)).toEqual(['26 y 27', '28 de junio, San Pedro y San Pablo']);
    });

    test('feriado de martes, miércoles o jueves = 1 fecha independiente', () => {
        expect(textos(fechasDeportivasEntre('2026-12-07', '2026-12-11'))).toEqual(['8 de diciembre, Inmaculada Concepción']);   // martes
        expect(textos(fechasDeportivasEntre('2026-07-13', '2026-07-17'))).toEqual(['16 de julio, Día de la Virgen del Carmen']); // jueves
    });

    test('feriado en sábado o domingo no duplica el conteo; fin de semana entre dos meses cuenta una vez, en el mes del sábado', () => {
        // 18/09/2026 viernes (feriado), 19/09 sábado (feriado) y 20/09 domingo → 2 fechas, no 3
        expect(textos(fechasDeportivasEntre('2026-09-14', '2026-09-20'))).toEqual(['18 de septiembre, Independencia Nacional', '19 y 20']);
        // 31/10/2026 sábado (Iglesias Evangélicas) y 01/11 domingo (Todos los Santos) → 1 fecha, asignada a octubre
        const f = fechasDeportivasEntre('2026-10-26', '2026-11-01');
        expect(f).toHaveLength(1);
        expect(f[0].texto).toBe('31 de octubre y 1 de noviembre');
        expect(f[0].mes).toBe('2026-10');
    });
});

describe('feriadosNacionalesConNombre — reutiliza calcularFeriadosChile y aplica traslados legales', () => {
    test('feriados aplicables a la temporada 2026-2027 (diciembre a febrero)', () => {
        const f26 = feriadosNacionalesConNombre(2026), f27 = feriadosNacionalesConNombre(2027);
        expect(f26.get('2026-12-08')).toBe('Inmaculada Concepción');
        expect(f26.get('2026-12-25')).toBe('Navidad');
        expect(f27.get('2027-01-01')).toBe('Año Nuevo');
        expect([...f27.keys()].filter(k => k.startsWith('2027-02'))).toEqual([]);   // febrero sin feriados
    });

    test('Semana Santa (Pascua) con nombre', () => {
        const f27 = feriadosNacionalesConNombre(2027);
        expect(f27.get('2027-03-26')).toBe('Viernes Santo');
        expect(f27.get('2027-03-27')).toBe('Sábado Santo');
    });

    test('traslados: Ley 19.668 (29/06 y 12/10), Ley 20.299 (31/10) y Ley 20.215 (17 o 20 de septiembre)', () => {
        const f27 = feriadosNacionalesConNombre(2027);
        expect(f27.has('2027-06-29')).toBe(false);
        expect(f27.get('2027-06-28')).toBe('San Pedro y San Pablo');            // martes → lunes de la misma semana
        expect(f27.get('2027-10-11')).toBe('Encuentro de Dos Mundos');          // martes 12 → lunes 11
        expect(feriadosNacionalesConNombre(2026).get('2026-10-12')).toBe('Encuentro de Dos Mundos');   // lunes: sin traslado
        expect(feriadosNacionalesConNombre(2028).get('2028-10-27')).toBe('Día de las Iglesias Evangélicas y Protestantes'); // martes 31 → viernes 27
        expect(feriadosNacionalesConNombre(2029).get('2029-09-17')).toBe('Feriado adicional de Fiestas Patrias');          // 18 martes
        expect(feriadosNacionalesConNombre(2030).get('2030-09-20')).toBe('Feriado adicional de Fiestas Patrias');          // 18 miércoles
    });
});

test('textoRangoFechas', () => {
    expect(textoRangoFechas('2027-03-03', '2027-03-07')).toBe('3 al 7 de marzo de 2027');
    expect(textoRangoFechas('2027-03-31', '2027-04-04')).toBe('31 de marzo al 4 de abril de 2027');
});

// Edición del nombre de un delegado de asociación — funciones puras de
// limpieza, validación y detección de posibles duplicados.
const {
    limpiarNombreDelegado, validarNombreDelegado, buscarPosiblesDuplicados, claveExactaNombre, LARGO_MAXIMO_NOMBRE_DELEGADO
} = require('./delegadosAsociacion');

describe('limpiarNombreDelegado', () => {
    test('elimina espacios innecesarios (externos, dobles, tabs, no separables)', () => {
        expect(limpiarNombreDelegado('  Juan   Pérez\tGonzález  ')).toBe('Juan Pérez González');
    });
    test('conserva mayúsculas y tildes; normaliza a NFC', () => {
        const descompuesto = 'José Nuñez'; // José Núñez en forma NFD
        expect(limpiarNombreDelegado(descompuesto)).toBe('José Nuñez'.replace('Nuñez', 'Nuñez'));
        expect(limpiarNombreDelegado(descompuesto)).toBe('José Nuñez'.normalize('NFC'));
        expect(limpiarNombreDelegado(descompuesto).length).toBe('José Nuñez'.length);
    });
    test('null/undefined → cadena vacía', () => {
        expect(limpiarNombreDelegado(undefined)).toBe('');
        expect(limpiarNombreDelegado(null)).toBe('');
    });
});

describe('validarNombreDelegado', () => {
    test.each([
        'Juan Pérez González',
        'María José Núñez Müller',         // compuesto, tildes, ñ, diéresis
        'Agüero Peña',
        "Patricio O'Higgins",
        'Patricio O’Higgins',
        'Ana-María Soto-Vera',
        'J. Ignacio Errázuriz',
        'ÑANCO ÑUÑEZ',
        'Ñuble'
    ])('acepta %p', (n) => {
        expect(validarNombreDelegado(n)).toEqual({ ok: true, nombre: n });
    });

    test('devuelve el nombre ya limpio', () => {
        expect(validarNombreDelegado('  Juan    Pérez ')).toEqual({ ok: true, nombre: 'Juan Pérez' });
    });

    test.each([
        ['vacío', ''],
        ['solo espacios', '    '],
        ['undefined', undefined],
        ['null', null]
    ])('rechaza nombre %s', (_n, v) => {
        const r = validarNombreDelegado(v);
        expect(r.ok).toBe(false);
        expect(r.error).toMatch(/obligatorio/);
    });

    test.each([
        ['dígitos', 'Juan Pérez 2'],
        ['símbolos HTML', '<b>Juan</b>'],
        ['arroba', 'juan@correo'],
        ['comienza con guion', '-Juan Pérez'],
        ['carácter de control', 'Juan\u0000Pérez']
    ])('rechaza %s', (_n, v) => {
        expect(validarNombreDelegado(v).ok).toBe(false);
    });

    test('rechaza menos de dos letras y largo excesivo', () => {
        expect(validarNombreDelegado('J').ok).toBe(false);
        expect(validarNombreDelegado('A'.repeat(LARGO_MAXIMO_NOMBRE_DELEGADO + 1)).error).toMatch(/120/);
        expect(validarNombreDelegado('A'.repeat(LARGO_MAXIMO_NOMBRE_DELEGADO)).ok).toBe(true);
    });

    test('la clave normalizada es la misma que usa el alta (claveExactaNombre)', () => {
        const { nombre } = validarNombreDelegado('  JUAN   Pérez ');
        expect(claveExactaNombre(nombre)).toBe('juan pérez');
    });
});

describe('buscarPosiblesDuplicados', () => {
    const otros = [
        { id: '1', nombre: 'Juan Pérez' },
        { id: '2', nombre: 'Maria Jose Nunez' },
        { id: '3', nombre: 'Pedro Rojas Fuentes' },
        { id: '4', nombre: 'Luis Díaz' },
        { id: '5', nombre: 'Juana Perello' }
    ];
    const motivos = (n) => Object.fromEntries(buscarPosiblesDuplicados(n, otros).map(d => [d.id, d.motivo]));

    test('IDENTICO: misma clave exacta (solo cambian mayúsculas/espacios)', () => {
        expect(motivos('JUAN PÉREZ')).toEqual({ 1: 'IDENTICO' });
    });
    test('VARIANTE: difiere solo en tildes/ñ/diéresis', () => {
        expect(motivos('María José Núñez')).toEqual({ 2: 'VARIANTE' });
        expect(motivos('Juan Perez')).toEqual({ 1: 'VARIANTE' });
    });
    test('NOMBRE_CONTENIDO: un nombre incompleto contenido en otro', () => {
        expect(motivos('Pedro Rojas')).toEqual({ 3: 'NOMBRE_CONTENIDO' });
        expect(motivos('Luis Díaz Mora')).toEqual({ 4: 'NOMBRE_CONTENIDO' });
    });
    test('sin falsos positivos por coincidencias parciales de una sola palabra', () => {
        expect(motivos('Pedro González')).toEqual({});
        expect(motivos('Juana Pérez')).toEqual({});
        expect(motivos('Luis')).toEqual({});
    });
    test('lista vacía o nula', () => {
        expect(buscarPosiblesDuplicados('Juan Pérez', [])).toEqual([]);
        expect(buscarPosiblesDuplicados('Juan Pérez', null)).toEqual([]);
    });
    test('conserva los datos del candidato y nunca fusiona (solo informa)', () => {
        const entrada = [{ id: '9', nombre: 'Ana Soto', activo: false }];
        const r = buscarPosiblesDuplicados('ana soto', entrada);
        expect(r).toEqual([{ id: '9', nombre: 'Ana Soto', activo: false, motivo: 'IDENTICO' }]);
        expect(entrada).toEqual([{ id: '9', nombre: 'Ana Soto', activo: false }]);
    });
});

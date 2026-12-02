// Incidente 2026-12-02 (reportes de períodos amplios): seleccionarPaginado
// recorre COMPLETA una consulta sin `.in()` cuyo volumen crece con el período
// (p. ej. asignaciones de un año), en vez de quedar cortada en silencio en el
// max_rows=1000 de la API. Fuente en memoria que imita PostgREST: filtros,
// orden, range, count=exact y corte silencioso por max_rows.
const { seleccionarPaginado, ErrorConsultaPorLotes, TAMANO_PAGINA } = require('./consultaPorLotes');

function crearFuente({ filas, maxRows = 1000, fallarEnLlamada = null, contarDeMas = 0, mutarEnLlamada = null }) {
    const llamadas = [];
    function construirConsulta(opcionesSelect) {
        const st = { filtros: [], orden: null, rango: null, contar: !!(opcionesSelect && opcionesSelect.count === 'exact') };
        const chain = {
            eq(col, v) { st.filtros.push(r => r[col] === v); return chain; },
            gte(col, v) { st.filtros.push(r => r[col] >= v); return chain; },
            order(col, opts) { st.orden = { col, asc: !(opts && opts.ascending === false) }; return chain; },
            range(a, b) { st.rango = [a, b]; return chain; },
            then(resolve, reject) {
                const n = llamadas.length + 1;
                llamadas.push({ orden: st.orden, rango: st.rango, contar: st.contar });
                if (mutarEnLlamada === n) mutarEnLlamada = null, filas.unshift({ id: '000-insertada', grupo: 'x' });
                if (fallarEnLlamada === n) return Promise.resolve({ data: null, error: { message: 'TypeError: fetch failed' } }).then(resolve, reject);
                let rows = filas.filter(r => st.filtros.every(f => f(r)));
                if (st.orden) rows = [...rows].sort((x, y) => String(x[st.orden.col]).localeCompare(String(y[st.orden.col])));
                const total = rows.length + contarDeMas;
                const [a, b] = st.rango || [0, Infinity];
                rows = rows.slice(a, Math.min(b + 1, a + maxRows)); // corte SILENCIOSO por max_rows
                return Promise.resolve({ data: rows, error: null, count: st.contar ? total : null }).then(resolve, reject);
            }
        };
        return chain;
    }
    return { construirConsulta, llamadas };
}
const id = (i) => `id-${String(i).padStart(6, '0')}`;
const generar = (n) => Array.from({ length: n }, (_, i) => ({ id: id(i), grupo: i % 2 ? 'a' : 'b', valor: i }));

describe('seleccionarPaginado', () => {
    test('sin paginar, la API cortaría en 1000 filas SIN error (lo que esta función evita)', async () => {
        const f = crearFuente({ filas: generar(2500) });
        const { data } = await f.construirConsulta();
        expect(data).toHaveLength(1000);
    });

    test.each([0, 1, 899, 900, 901, 1000, 1001, 2500, 4500])('%i filas → todas, sin duplicados, en orden determinista', async (n) => {
        const filas = generar(n);
        const f = crearFuente({ filas });
        const r = await seleccionarPaginado({ construirConsulta: (o) => f.construirConsulta(o), ordenarPor: 'id' });
        expect(r).toHaveLength(n);
        expect(new Set(r.map(x => x.id)).size).toBe(n);
        expect(r.map(x => x.id)).toEqual(filas.map(x => x.id).sort());
        expect(f.llamadas.length).toBe(Math.floor(n / TAMANO_PAGINA) + 1);
        expect(f.llamadas.every(l => l.orden && l.orden.col === 'id' && l.orden.asc)).toBe(true);
        expect(f.llamadas.filter(l => l.contar)).toHaveLength(1); // count=exact solo en la 1.ª página
    });

    test('conserva los filtros originales en cada página', async () => {
        const f = crearFuente({ filas: generar(3000) });
        const r = await seleccionarPaginado({ construirConsulta: (o) => f.construirConsulta(o).eq('grupo', 'a'), ordenarPor: 'id' });
        expect(r).toHaveLength(1500);
        expect(r.every(x => x.grupo === 'a')).toBe(true);
    });

    test('TRUNCAMIENTO: si la API corta por debajo de la página (max_rows=500), lanza en vez de devolver filas de menos', async () => {
        const f = crearFuente({ filas: generar(2000), maxRows: 500 });
        await expect(seleccionarPaginado({ construirConsulta: (o) => f.construirConsulta(o), ordenarPor: 'id' }))
            .rejects.toThrow(/Resultado incompleto: se recuperaron 500 de 2000/);
    });

    test('el total informado no cuadra con lo recuperado → error (nunca resultado parcial como si fuera completo)', async () => {
        const f = crearFuente({ filas: generar(1200), contarDeMas: 3 });
        await expect(seleccionarPaginado({ construirConsulta: (o) => f.construirConsulta(o), ordenarPor: 'id' }))
            .rejects.toThrow(/se recuperaron 1200 de 1203/);
    });

    test('datos insertados durante la lectura desplazan las páginas → fila repetida → error, sin duplicar', async () => {
        const f = crearFuente({ filas: generar(2000), mutarEnLlamada: 2 });
        await expect(seleccionarPaginado({ construirConsulta: (o) => f.construirConsulta(o), ordenarPor: 'id' }))
            .rejects.toThrow(/Los datos cambiaron durante la lectura paginada/);
    });

    test('error en una página intermedia → lanza ErrorConsultaPorLotes, sin resultados parciales', async () => {
        const f = crearFuente({ filas: generar(3000), fallarEnLlamada: 2 });
        const p = seleccionarPaginado({ construirConsulta: (o) => f.construirConsulta(o), ordenarPor: 'id' });
        await expect(p).rejects.toBeInstanceOf(ErrorConsultaPorLotes);
        const g = crearFuente({ filas: generar(3000), fallarEnLlamada: 3 });
        await expect(seleccionarPaginado({ construirConsulta: (o) => g.construirConsulta(o), ordenarPor: 'id' }))
            .rejects.toThrow(/fetch failed/);
    });

    test('la columna de orden debe estar en el select (si no, no se puede detectar duplicados) → error claro', async () => {
        const filas = generar(10).map(({ id: _x, ...resto }) => resto);
        const f = crearFuente({ filas });
        await expect(seleccionarPaginado({ construirConsulta: (o) => f.construirConsulta(o), ordenarPor: 'id' }))
            .rejects.toThrow(/debe incluirse en el select/);
    });

    test('parámetros inválidos', async () => {
        await expect(seleccionarPaginado({ construirConsulta: null, ordenarPor: 'id' })).rejects.toThrow(/construirConsulta/);
        await expect(seleccionarPaginado({ construirConsulta: () => null })).rejects.toThrow(/ordenarPor/);
        await expect(seleccionarPaginado({ construirConsulta: () => null, ordenarPor: 'id', tamanoPagina: 0 })).rejects.toThrow(/tamanoPagina/);
    });
});

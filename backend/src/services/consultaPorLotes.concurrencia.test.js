// Release 5 (rendimiento) — concurrencia acotada en consultaPorLotes.
// La concurrencia solo cambia CUÁNDO se piden los lotes, nunca QUÉ se
// devuelve: mismo contenido, mismo orden, mismo "todo o nada".
const { mapConcurrente, seleccionarPorLotes } = require('./consultaPorLotes');
const { crearPostgrestLimitado } = require('./__fixtures__/postgrestLimitado');

const esperar = (ms) => new Promise(r => setTimeout(r, ms));

describe('mapConcurrente', () => {
    test('resultados en el orden de entrada aunque terminen en otro orden', async () => {
        const r = await mapConcurrente([30, 5, 20, 1, 10], 3, async (ms, i) => { await esperar(ms); return i; });
        expect(r).toEqual([0, 1, 2, 3, 4]);
    });
    test('nunca más de `limite` tareas en curso', async () => {
        let enCurso = 0, max = 0;
        await mapConcurrente(Array.from({ length: 40 }, (_, i) => i), 4, async () => { enCurso++; max = Math.max(max, enCurso); await esperar(2); enCurso--; });
        expect(max).toBe(4);
    });
    test('ante un error: lo propaga y no inicia trabajo nuevo', async () => {
        let iniciadas = 0;
        await expect(mapConcurrente(Array.from({ length: 50 }, (_, i) => i), 2, async (i) => { iniciadas++; await esperar(1); if (i === 3) throw new Error('falló el lote 3'); }))
            .rejects.toThrow('falló el lote 3');
        expect(iniciadas).toBeLessThan(10);
    });
    test('lista vacía y límite inválido', async () => {
        await expect(mapConcurrente([], 4, async () => 1)).resolves.toEqual([]);
        await expect(mapConcurrente([1, 2], 0, async (x) => x * 2)).resolves.toEqual([2, 4]);
    });
});

describe('seleccionarPorLotes con concurrencia', () => {
    const N = 4000;
    const hijos = Array.from({ length: N * 3 }, (_, i) => ({ id: `h${String(i).padStart(6, '0')}`, padre: `p${String(i % N).padStart(5, '0')}` }));
    const padres = Array.from({ length: N }, (_, i) => `p${String(i).padStart(5, '0')}`);
    const leer = (cliente, concurrencia) => seleccionarPorLotes({
        construirConsulta: (opc) => cliente.from('hijos').select('id, padre', opc), columna: 'padre', ids: padres, ordenarPor: 'id', concurrencia
    });
    test('4.000 IDs y 12.000 filas: resultado idéntico (contenido y orden) con 1 y con 4 lotes en paralelo', async () => {
        const sec = await leer(crearPostgrestLimitado({ hijos }), 1);
        const cliente = crearPostgrestLimitado({ hijos });
        const par = await leer(cliente, 4);
        expect(par).toHaveLength(N * 3);
        expect(par.map(f => f.id)).toEqual(sec.map(f => f.id));
        expect(cliente.consultas.every(c => c.maxIn <= 150)).toBe(true);
    });
    test('fallo en un lote intermedio con concurrencia → error (nunca parcial)', async () => {
        let n = 0;
        const cliente = crearPostgrestLimitado({ hijos }, { fallarEn: () => ++n === 7 });
        await expect(leer(cliente, 4)).rejects.toThrow(/fetch failed/);
    });
    test('sin `concurrencia` el comportamiento es el anterior (en secuencia)', async () => {
        let enCurso = 0, max = 0;
        const base = crearPostgrestLimitado({ hijos });
        const cliente = { from: (t) => { const q = base.from(t); const then = q.then.bind(q); q.then = async (ok, ko) => { enCurso++; max = Math.max(max, enCurso); await esperar(1); enCurso--; return then(ok, ko); }; return q; } };
        await seleccionarPorLotes({ construirConsulta: (opc) => cliente.from('hijos').select('id, padre', opc), columna: 'padre', ids: padres.slice(0, 900), ordenarPor: 'id' });
        expect(max).toBe(1);
    });
});

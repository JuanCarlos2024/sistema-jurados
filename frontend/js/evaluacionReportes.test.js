// Reportes de Evaluación Técnica (frontend/admin/evaluacion-reportes.html y
// evaluacion-dashboard.html) — Release 4.
// Defectos preexistentes (desde la creación del módulo): la API responde un
// ARREGLO, pero las páginas leían `{ data }` (siempre undefined → "Sin
// resultados" aunque hubiera datos), y leían campos inexistentes (nombre,
// total_casos, respuestas_acepta…) → columnas en "—" o 0. Ejecuta el script
// REAL de cada página en un contexto vm con un DOM mínimo.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const UTILS = fs.readFileSync(path.join(__dirname, 'utils.js'), 'utf8').replace(/\r\n/g, '\n')
    .match(/function sanitizar\(str\) \{[\s\S]*?\n\}/)[0];

function cargarPagina(archivo, respuestaApi) {
    const html = fs.readFileSync(path.join(__dirname, '..', 'admin', archivo), 'utf8').replace(/\r\n/g, '\n');
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
    const elementos = {};
    const el = (id) => (elementos[id] = elementos[id] || { innerHTML: '', value: '', textContent: '', classList: { add() {}, remove() {} }, addEventListener() {} });
    const ctx = {
        document: { getElementById: el, querySelector: () => el('x'), querySelectorAll: () => [], addEventListener() {} },
        window: {}, URLSearchParams, console, Math, JSON, Promise, Array, Object, String, Number, Set, Map,
        api: { get: async () => respuestaApi, getUsuario: () => ({ nombre: 'Admin' }) }, protegerRuta() {},
        mostrarToast() {}, formatFecha: (f) => f, formatCLP: (n) => String(n), verificarSesion() {}, cargarMenu() {}, Chart: function () {}
    };
    vm.createContext(ctx);
    vm.runInContext(UTILS + '\n' + scripts[scripts.length - 1], ctx);
    return { ctx, el };
}

const EVALS = [{ id: 'E1', estado: 'publicado', nota_promedio: '5.50', casos_total: 4, casos_sin_descuento: 1, casos_faltas: 3, casos_derivados: 1, jurados_count: 2,
    tiempo_resolucion_dias: 3, rodeo: { club: 'CLUB UNO', asociacion: 'MAULE', fecha: '2026-11-07' } }];
const JURADOS = [{ asignacion_id: 'A1', usuario: { id: 'U1', nombre_completo: 'JUAN PEREZ', rut: '1-9', categoria: 'C' }, categoria_aplicada: 'B',
    rodeo: { club: 'CLUB UNO', asociacion: 'MAULE', fecha: '2026-11-07' }, nota: 6.2, puntaje_evaluacion: 30, calificacion_cualitativa: 'BIEN', fuente: 'evaluacion_tecnica',
    acepta_count: 2, rechaza_count: 1 }];

describe('evaluacion-reportes.html', () => {
    test('evaluaciones: la respuesta en arreglo se muestra (antes "Sin resultados") con los conteos reales', async () => {
        const { ctx, el } = cargarPagina('evaluacion-reportes.html', EVALS);
        const cont = el('resultado-evaluaciones');
        ctx.renderTablaEvaluaciones(ctx.listaApi(EVALS), cont);
        expect(cont.innerHTML).toContain('CLUB UNO');
        const celdas = [...cont.innerHTML.matchAll(/<td style="text-align:center;">(\d+)<\/td>/g)].map(m => m[1]);
        expect(celdas.slice(0, 5)).toEqual(['4', '1', '3', '1', '2']);
        expect(ctx.listaApi(EVALS)).toHaveLength(1);
        expect(ctx.listaApi({ data: EVALS })).toHaveLength(1);
    });
    test('jurados: nombre, categoría HISTÓRICA de la designación y respuestas acepta/rechaza reales', async () => {
        const { ctx, el } = cargarPagina('evaluacion-reportes.html', JURADOS);
        const cont = el('resultado-jurados');
        ctx.renderTablaJurados(ctx.listaApi(JURADOS), cont);
        expect(cont.innerHTML).toContain('JUAN PEREZ');
        expect(cont.innerHTML).toMatch(/<td>B<\/td>/);            // categoria_aplicada, no la actual (C)
        expect(cont.innerHTML).not.toMatch(/<td>C<\/td>/);
        const centro = [...cont.innerHTML.matchAll(/<td style="text-align:center;">(\d+)<\/td>/g)].map(m => m[1]);
        expect(centro.slice(-2)).toEqual(['2', '1']);
    });
});

describe('evaluacion-dashboard.html', () => {
    test('la carga acepta el arreglo de la API (antes `{ data }` → panel vacío)', async () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'admin', 'evaluacion-dashboard.html'), 'utf8');
        expect(src).toMatch(/Array\.isArray\(resp\) \? resp/);
        expect(src).not.toMatch(/const \{ data: evals \} = await api\.get/);
        expect(src).toMatch(/e\.casos_total \?\? e\.total_casos/);
        expect(src).toMatch(/e\.casos_faltas \?\? e\.faltas_confirmadas/);
    });
});

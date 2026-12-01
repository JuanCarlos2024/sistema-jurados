// Delegados de Asociación — botón "Editar" y modal de corrección de nombre
// (frontend/admin/delegados-asociacion.html). Ejecuta el script REAL de la
// página en un contexto vm con un DOM mínimo simulado (el proyecto no usa
// jsdom): verifica el orden de los botones, el contenido del modal, la
// validación previa, el flujo de posible duplicado y la actualización del
// listado sin recargar la página.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'admin', 'delegados-asociacion.html'), 'utf8').replace(/\r\n/g, '\n');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
const SCRIPT_PAGINA = scripts[scripts.length - 1].replace(/\ninit\(\);\s*$/, '\n');
// Solo la función sanitizar() REAL de utils.js (el archivo completo ejecuta
// lógica de sesión al cargarse).
const UTILS = fs.readFileSync(path.join(__dirname, 'utils.js'), 'utf8').replace(/\r\n/g, '\n')
    .match(/function sanitizar\(str\) \{[\s\S]*?\n\}/)[0];

function elementoFalso() {
    const clases = new Set();
    return {
        innerHTML: '', textContent: '', value: '', disabled: false,
        classList: { add: (c) => clases.add(c), remove: (c) => clases.delete(c), contains: (c) => clases.has(c), toggle() {} },
        focus() {}, select() {}
    };
}

function crearPagina({ delegados }) {
    const elementos = {};
    const document = {
        getElementById: (id) => (elementos[id] = elementos[id] || elementoFalso()),
        querySelector: () => elementoFalso(),
        createElement: () => elementoFalso(),
        body: { appendChild() {} }
    };
    const api = {
        getUsuario: () => ({ nombre: 'Admin', rol_evaluacion: null }),
        get: jest.fn(async () => ({ asociacion: { id: 'asoc-1', nombre: 'ÑUBLE' }, delegados: delegados() })),
        patch: jest.fn(),
        post: jest.fn(), deleteBody: jest.fn(), cerrarSesion() {}
    };
    const ctx = {
        document, api, console,
        history: { replaceState() {} },
        protegerRuta() {}, getQueryParams: () => ({}), mostrarSpinner() {},
        setTimeout, clearTimeout
    };
    vm.createContext(ctx);
    vm.runInContext(UTILS, ctx);
    ctx.mostrarToast = jest.fn();
    ctx.confirmar = jest.fn(async () => true);
    vm.runInContext(SCRIPT_PAGINA, ctx);
    const run = (code) => vm.runInContext(code, ctx);
    return { ctx, api, elementos, run };
}

function formFalso(nombre) {
    return { nombre: { value: nombre }, confirmar_posible_duplicado: { value: '' } };
}

const ACTIVO = { id: 'd1', nombre: 'Juan Perez', estado: 'activo', certificado: true, created_at: '2026-03-01T12:00:00Z' };
const SUSPENDIDO = { id: 'd2', nombre: 'Ana Soto', estado: 'suspendido', certificado: false, created_at: '2026-03-02T12:00:00Z' };

describe('Listado — botón Editar', () => {
    test('azul (btn-primario) con lápiz, ANTES de Suspender/Reactivar y Eliminar, en cada fila', async () => {
        const p = crearPagina({ delegados: () => [ACTIVO, SUSPENDIDO] });
        await p.run("cargarNomina('asoc-1')");
        const tabla = p.elementos['tabla-nomina'].innerHTML;
        const filas = tabla.split('<tr>').slice(2);
        expect(filas).toHaveLength(2);

        const [fActivo, fSuspendido] = filas;
        expect(fActivo).toMatch(/class="btn btn-pequeño btn-primario"[^>]*onclick="abrirModalEditar\('d1'\)">✎ Editar</);
        expect(fActivo.indexOf('Editar')).toBeLessThan(fActivo.indexOf('Suspender'));
        expect(fActivo.indexOf('Suspender')).toBeLessThan(fActivo.indexOf('Eliminar'));
        expect(fSuspendido.indexOf('Editar')).toBeLessThan(fSuspendido.indexOf('Reactivar'));
        expect(fSuspendido.indexOf('Reactivar')).toBeLessThan(fSuspendido.indexOf('Eliminar'));
    });
});

describe('Modal Editar', () => {
    test('muestra el nombre actual editable y asociación/estado/certificación solo como referencia', async () => {
        const p = crearPagina({ delegados: () => [SUSPENDIDO] });
        await p.run("cargarNomina('asoc-1')");
        p.run("abrirModalEditar('d2')");
        const modal = p.elementos['modal-contenido'].innerHTML;
        expect(p.elementos['modal-titulo'].textContent).toBe('Editar delegado');
        expect(modal).toMatch(/<input type="text" name="nombre"[^>]*value="Ana Soto"/);
        expect(modal).toContain('ÑUBLE');
        expect(modal).toContain('Suspendido');
        expect(modal).toContain('Pendiente de certificación');
        // Ningún control para modificar asociación, estado ni certificación.
        expect(modal).not.toMatch(/<select|type="checkbox"|name="asociacion_id"|name="certificado"|name="activo"/);
        expect(modal).toContain('>Cancelar</button>');
        expect(modal).toContain('>Guardar cambios</button>');
        expect(p.elementos['modal-overlay'].classList.contains('oculto')).toBe(false);
    });

    test('el nombre actual se escapa en el atributo value', async () => {
        const p = crearPagina({ delegados: () => [{ ...ACTIVO, nombre: 'X" onfocus="alert(1)' }] });
        await p.run("cargarNomina('asoc-1')");
        p.run("abrirModalEditar('d1')");
        expect(p.elementos['modal-contenido'].innerHTML).toContain('value="X&quot; onfocus=&quot;alert(1)"');
    });
});

describe('Guardar cambios', () => {
    async function preparar(delegados = [ACTIVO]) {
        let lista = delegados;
        const p = crearPagina({ delegados: () => lista });
        await p.run("cargarNomina('asoc-1')");
        p.run("abrirModalEditar('d1')");
        p.cambiarLista = (l) => { lista = l; };
        p.guardar = async (form) => {
            p.ctx.__form = form;
            await p.run("guardarEdicionDelegado({ preventDefault() {}, target: __form }, 'd1')");
        };
        return p;
    }

    test.each([['vacío', ''], ['solo espacios', '    ']])('nombre %s: muestra el error y no llama al backend', async (_n, valor) => {
        const p = await preparar();
        await p.guardar(formFalso(valor));
        expect(p.elementos['editar-advertencia'].innerHTML).toMatch(/obligatorio/);
        expect(p.api.patch).not.toHaveBeenCalled();
    });

    test('sin cambios (solo espacios extra): informa y no llama al backend', async () => {
        const p = await preparar();
        await p.guardar(formFalso('  Juan   Perez '));
        expect(p.elementos['editar-advertencia'].innerHTML).toMatch(/no cambió/);
        expect(p.api.patch).not.toHaveBeenCalled();
    });

    test('éxito: envía solo el nombre limpio, cierra el modal, confirma y refresca el listado sin recargar', async () => {
        const p = await preparar();
        p.api.patch.mockResolvedValue({ ok: true, nombre_anterior: 'Juan Perez', delegado: { ...ACTIVO, nombre: 'Juan Pérez González' } });
        p.cambiarLista([{ ...ACTIVO, nombre: 'Juan Pérez González' }]);
        const llamadasGetAntes = p.api.get.mock.calls.length;

        const form = formFalso('  Juan  Pérez   González ');
        await p.guardar(form);

        expect(form.nombre.value).toBe('Juan Pérez González');
        expect(p.api.patch).toHaveBeenCalledWith('/admin/delegados-asociacion/d1/nombre', { nombre: 'Juan Pérez González', confirmar_posible_duplicado: false });
        expect(p.elementos['modal-overlay'].classList.contains('oculto')).toBe(true);
        expect(p.ctx.mostrarToast).toHaveBeenCalledWith('Nombre actualizado: "Juan Perez" → "Juan Pérez González"', 'success', 5000);
        expect(p.api.get.mock.calls.length).toBe(llamadasGetAntes + 1);
        expect(p.elementos['tabla-nomina'].innerHTML).toContain('Juan Pérez González');
    });

    test('los nombres del mensaje de confirmación se escapan (mostrarToast usa innerHTML)', async () => {
        const p = await preparar();
        p.api.patch.mockResolvedValue({ ok: true, nombre_anterior: '<img src=x>', delegado: { ...ACTIVO, nombre: 'Juan Pérez' } });
        await p.guardar(formFalso('Juan Pérez'));
        expect(p.ctx.mostrarToast.mock.calls[0][0]).toContain('&lt;img src=x&gt;');
    });

    test('posible duplicado: muestra la advertencia y la lista; el segundo envío confirma explícitamente', async () => {
        const p = await preparar();
        const err = Object.assign(new Error('Existen delegados con un nombre parecido en esta asociación.'), {
            status: 409,
            data: { code: 'POSIBLE_DUPLICADO', posibles_duplicados: [{ id: 'd9', nombre: 'Juan Pérez Soto', estado: 'activo', motivo: 'NOMBRE_CONTENIDO' }] }
        });
        p.api.patch.mockRejectedValueOnce(err);
        const form = formFalso('Juan Pérez');
        await p.guardar(form);

        const caja = p.elementos['editar-advertencia'].innerHTML;
        expect(caja).toContain('alerta-advertencia');
        expect(caja).toContain('Juan Pérez Soto');
        expect(caja).toContain('no se fusionan');
        expect(form.confirmar_posible_duplicado.value).toBe('si');
        expect(p.elementos['btn-guardar-edicion'].textContent).toBe('Guardar de todas formas');
        expect(p.elementos['modal-overlay'].classList.contains('oculto')).toBe(false);

        p.api.patch.mockResolvedValueOnce({ ok: true, nombre_anterior: 'Juan Perez', delegado: { ...ACTIVO, nombre: 'Juan Pérez' } });
        await p.guardar(form);
        expect(p.api.patch).toHaveBeenLastCalledWith('/admin/delegados-asociacion/d1/nombre', { nombre: 'Juan Pérez', confirmar_posible_duplicado: true });
    });

    test('si se modifica el nombre tras la advertencia, la confirmación previa se descarta', async () => {
        const p = await preparar();
        const form = { ...formFalso('Juan Pérez') };
        form.confirmar_posible_duplicado.value = 'si';
        p.elementos['form-editar-delegado'] = form;
        p.ctx.document.getElementById('btn-guardar-edicion').textContent = 'Guardar de todas formas';
        p.ctx.document.getElementById('editar-advertencia').innerHTML = '<div>advertencia previa</div>';
        p.run('reiniciarAdvertenciaDuplicado()');
        expect(form.confirmar_posible_duplicado.value).toBe('');
        expect(p.elementos['btn-guardar-edicion'].textContent).toBe('Guardar cambios');
        expect(p.elementos['editar-advertencia'].innerHTML).toBe('');
    });

    test('duplicado idéntico: error en el modal, sin opción de confirmar', async () => {
        const p = await preparar();
        p.api.patch.mockRejectedValueOnce(Object.assign(new Error('Ya existe otro delegado con ese nombre en esta asociación.'), {
            data: { code: 'DUPLICADO', posibles_duplicados: [{ id: 'd2', nombre: 'Ana Soto', estado: 'suspendido', motivo: 'IDENTICO' }] }
        }));
        const form = formFalso('Ana Soto');
        await p.guardar(form);
        expect(p.elementos['editar-advertencia'].innerHTML).toContain('alerta-error');
        expect(p.elementos['editar-advertencia'].innerHTML).toContain('Ana Soto');
        expect(form.confirmar_posible_duplicado.value).toBe('');
    });

    test('error del servidor: se muestra en el modal (escapado) y el botón se rehabilita', async () => {
        const p = await preparar();
        p.api.patch.mockRejectedValueOnce(new Error('No tiene permisos <b>x</b>'));
        await p.guardar(formFalso('Juan Pérez'));
        expect(p.elementos['editar-advertencia'].innerHTML).toContain('No tiene permisos &lt;b&gt;x&lt;/b&gt;');
        expect(p.elementos['btn-guardar-edicion'].disabled).toBe(false);
    });
});

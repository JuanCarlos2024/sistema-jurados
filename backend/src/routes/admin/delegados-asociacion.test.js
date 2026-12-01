// Módulo administrativo de Delegados de Asociación — permisos (solo admin
// pleno), catálogo + conteos, nómina, alta sin duplicados, suspender/
// reactivar y eliminar. Verificación previa a publicación: Crear/Suspender/
// Reactivar/Eliminar ahora pasan por una RPC (migración 073) que hace la
// escritura + la auditoría en UNA transacción — estas pruebas verifican que
// la RUTA llama a la RPC correcta y traduce sus errores/éxitos bien; la
// prueba real de que la transacción es atómica (contra Postgres real, no un
// mock) vive en services/delegadosAsociacionEliminacionSegura.rpc.test.js.
jest.mock('../../config/supabase', () => ({ from: jest.fn(), rpc: jest.fn() }));

const supabase = require('../../config/supabase');
const router = require('./delegados-asociacion');

let respuestas;
function crearChain(tabla) {
    const chain = {};
    ['select', 'eq', 'ilike', 'order'].forEach(m => { chain[m] = () => chain; });
    chain.single = () => Promise.resolve(respuestas[tabla]?.single ?? { data: null, error: null });
    chain.maybeSingle = () => Promise.resolve(respuestas[tabla]?.maybeSingle ?? { data: null, error: null });
    chain.then = (resolve, reject) => Promise.resolve(respuestas[tabla]?.list ?? { data: [], error: null }).then(resolve, reject);
    return chain;
}

const ASOC_OSORNO = { id: 'asoc-osorno', nombre: 'OSORNO', activa: true, es_especial: false };
const ASOC_FEDERACION = { id: 'asoc-fed', nombre: 'FEDERACION DEL RODEO CHILENO', activa: true, es_especial: true };

beforeEach(() => {
    respuestas = {
        asociaciones: { list: { data: [ASOC_OSORNO], error: null }, maybeSingle: { data: ASOC_OSORNO, error: null } },
        delegados_asociacion: { list: { data: [], error: null }, maybeSingle: { data: null, error: null } },
        cartillas_delegado: { list: { data: [], error: null } },
        rodeos_delegado_institucional: { list: { data: [], error: null } }
    };
    supabase.from.mockReset();
    supabase.from.mockImplementation(tabla => crearChain(tabla));
    supabase.rpc.mockReset();
});

function crearResFake() {
    const res = {};
    res.statusCode = 200;
    res.status = jest.fn((c) => { res.statusCode = c; return res; });
    res.jsonBody = null;
    res.json = jest.fn((p) => { res.jsonBody = p; return res; });
    return res;
}
function llamar(router_, { metodo = 'GET', url = '/', body = {}, usuario = { id: 'admin-1', rol_evaluacion: null } } = {}) {
    return new Promise((resolve, reject) => {
        const req = { method: metodo, url, originalUrl: url, body: body || {}, params: {}, query: {}, usuario, ip: '127.0.0.1' };
        const res = crearResFake();
        const jsonOriginal = res.json;
        res.json = (p) => { jsonOriginal(p); resolve(res); return res; };
        router_(req, res, (err) => err ? reject(err) : resolve(res));
    });
}

describe('Permisos — solo administrador pleno en TODO el router (incluido GET)', () => {
    test.each(['director', 'analista', 'comision_tecnica', 'monitor', 'jefe_area', 'capacitador'])(
        'rol_evaluacion=%s -> 403 incluso para listar (GET /)',
        async (rol) => {
            const res = await llamar(router, { usuario: { id: 'x', rol_evaluacion: rol } });
            expect(res.statusCode).toBe(403);
        }
    );

    test('rol_evaluacion=analista -> 403 para crear (POST /)', async () => {
        const res = await llamar(router, { metodo: 'POST', body: { nombre: 'X', asociacion_id: 'asoc-osorno' }, usuario: { id: 'x', rol_evaluacion: 'analista' } });
        expect(res.statusCode).toBe(403);
        expect(supabase.rpc).not.toHaveBeenCalled();
    });

    test('admin pleno (rol_evaluacion=null) -> permitido', async () => {
        const res = await llamar(router);
        expect(res.statusCode).toBe(200);
    });
});

describe('Integración con admin/index.js — una cuenta institucional nunca llega a este router', () => {
    test('tipo=cuenta_institucional -> 403 por soloAdmin, antes de evaluar rol_evaluacion', async () => {
        const adminRouter = require('./index');
        const req = { method: 'GET', url: '/delegados-asociacion', originalUrl: '/delegados-asociacion', headers: {}, body: {}, params: {}, query: {} };
        const res = crearResFake();
        const jwt = require('jsonwebtoken');
        const token = jwt.sign({ id: 'cuenta-1', tipo: 'cuenta_institucional' }, process.env.JWT_SECRET || 'fallback_secret_change_in_prod');
        req.headers.authorization = 'Bearer ' + token;
        await new Promise((resolve) => {
            const jsonOriginal = res.json;
            res.json = (p) => { jsonOriginal(p); resolve(); return res; };
            adminRouter(req, res, () => resolve());
        });
        expect(res.statusCode).toBe(403);
    });
});

describe('GET / — catálogo oficial de asociaciones ordinarias + conteos', () => {
    test('excluye asociaciones especiales (Federación) por construcción del query (eq es_especial=false)', async () => {
        const res = await llamar(router);
        expect(res.statusCode).toBe(200);
        expect(res.jsonBody.asociaciones).toHaveLength(1);
        expect(res.jsonBody.asociaciones[0].nombre).toBe('OSORNO');
    });

    test('cuenta delegados activos y suspendidos por asociación', async () => {
        respuestas.delegados_asociacion.list = {
            data: [
                { asociacion_id: 'asoc-osorno', activo: true },
                { asociacion_id: 'asoc-osorno', activo: true },
                { asociacion_id: 'asoc-osorno', activo: false }
            ], error: null
        };
        const res = await llamar(router);
        expect(res.jsonBody.asociaciones[0]).toMatchObject({ delegados_activos: 2, delegados_suspendidos: 1, delegados_total: 3 });
    });

    test('asociación sin delegados aparece igual, con 0/0/0', async () => {
        const res = await llamar(router);
        expect(res.jsonBody.asociaciones[0]).toMatchObject({ delegados_activos: 0, delegados_suspendidos: 0, delegados_total: 0 });
    });

    // Gestión de acceso institucional (migración 078): primer join real
    // entre asociaciones y cuentas_institucionales desde este módulo.
    describe('cuenta_institucional (078) — estado de acceso por asociación', () => {
        test('sin ninguna cuenta institucional -> cuenta_institucional=null (nunca "sin_cuenta" inventado, se representa con null)', async () => {
            respuestas.cuentas_institucionales = { list: { data: [], error: null } };
            const res = await llamar(router);
            expect(res.jsonBody.asociaciones[0].cuenta_institucional).toBeNull();
        });

        test('con cuenta activa -> estado="activa", nunca expone password_hash (el SELECT ni lo pide)', async () => {
            respuestas.cuentas_institucionales = {
                list: { data: [{ id: 'cta-1', email: 'osorno@ferochi.com', asociacion_id: 'asoc-osorno', activo: true, ultimo_acceso_en: '2026-01-01T00:00:00Z' }], error: null }
            };
            const res = await llamar(router);
            expect(res.jsonBody.asociaciones[0].cuenta_institucional).toEqual({
                id: 'cta-1', email: 'osorno@ferochi.com', estado: 'activa', ultimo_acceso_en: '2026-01-01T00:00:00Z'
            });
            expect(JSON.stringify(res.jsonBody)).not.toContain('password_hash');
        });

        test('con cuenta suspendida -> estado="suspendida"', async () => {
            respuestas.cuentas_institucionales = {
                list: { data: [{ id: 'cta-1', email: 'osorno@ferochi.com', asociacion_id: 'asoc-osorno', activo: false, ultimo_acceso_en: null }], error: null }
            };
            const res = await llamar(router);
            expect(res.jsonBody.asociaciones[0].cuenta_institucional.estado).toBe('suspendida');
        });

        test('primer_login se expone en cuenta_institucional (igual criterio que comisiones-asociacion.js)', async () => {
            respuestas.cuentas_institucionales = {
                list: { data: [{ id: 'cta-1', email: 'osorno@ferochi.com', asociacion_id: 'asoc-osorno', activo: true, primer_login: true, ultimo_acceso_en: null }], error: null }
            };
            const res = await llamar(router);
            expect(res.jsonBody.asociaciones[0].cuenta_institucional.primer_login).toBe(true);
        });
    });

    // Auditoría de producción (Nov-2026): ARICA Y TARAPACA mostraba el correo
    // de Comisión en vez del de Delegado. Causa: el SELECT a
    // cuentas_institucionales no filtraba por rol_institucional, y el mapa
    // "una cuenta por asociación" se quedaba con la ÚLTIMA fila recorrida —
    // cuál de las dos "ganaba" dependía del orden en que Postgres devolviera
    // los resultados. Este bloque usa un mock que SÍ respeta el `.eq()`
    // sobre rol_institucional (a diferencia de `crearChain`, que ignora los
    // filtros y siempre devuelve la lista fija) para probar, con ambos
    // órdenes posibles, que el endpoint nunca devuelve la cuenta equivocada.
    describe('cuentas_institucionales — nunca mezcla rol_institucional (bug: Delegado tapado por Comisión)', () => {
        function crearChainCuentasPorRol(cuentas) {
            const chain = {};
            let filtroRol = null;
            chain.select = () => chain;
            chain.eq = (col, val) => { if (col === 'rol_institucional') filtroRol = val; return chain; };
            chain.then = (resolve) => {
                const data = filtroRol === null ? cuentas : cuentas.filter(c => c.rol_institucional === filtroRol);
                resolve({ data, error: null });
                return Promise.resolve();
            };
            return chain;
        }

        const CUENTA_DELEGADO = { id: 'cta-del-1', email: 'delegado-arica@ferochi.com', asociacion_id: 'asoc-osorno', activo: true, primer_login: false, ultimo_acceso_en: null, rol_institucional: 'delegado_asociacion' };
        const CUENTA_COMISION = { id: 'cta-com-1', email: 'comision-arica@ferochi.com', asociacion_id: 'asoc-osorno', activo: true, primer_login: false, ultimo_acceso_en: null, rol_institucional: 'comision_asociacion' };

        test('Comisión devuelta ANTES que Delegado por Supabase -> igual se expone la cuenta de Delegado', async () => {
            supabase.from.mockImplementation(tabla =>
                tabla === 'cuentas_institucionales' ? crearChainCuentasPorRol([CUENTA_COMISION, CUENTA_DELEGADO]) : crearChain(tabla)
            );
            const res = await llamar(router);
            expect(res.jsonBody.asociaciones[0].cuenta_institucional).toMatchObject({ id: 'cta-del-1', email: 'delegado-arica@ferochi.com' });
        });

        test('Delegado devuelto ANTES que Comisión por Supabase -> mismo resultado (no depende del orden)', async () => {
            supabase.from.mockImplementation(tabla =>
                tabla === 'cuentas_institucionales' ? crearChainCuentasPorRol([CUENTA_DELEGADO, CUENTA_COMISION]) : crearChain(tabla)
            );
            const res = await llamar(router);
            expect(res.jsonBody.asociaciones[0].cuenta_institucional).toMatchObject({ id: 'cta-del-1', email: 'delegado-arica@ferochi.com' });
        });
    });
});

describe('GET /:asociacionId — nómina completa (activos Y suspendidos)', () => {
    test('asociación inexistente -> 404', async () => {
        respuestas.asociaciones.maybeSingle = { data: null, error: null };
        const res = await llamar(router, { url: '/no-existe' });
        expect(res.statusCode).toBe(404);
    });

    test('incluye delegados suspendidos en la respuesta (nunca ocultos al admin)', async () => {
        respuestas.delegados_asociacion.list = {
            data: [{ id: 'd1', nombre: 'Ana', activo: true, certificado: true, created_at: 't1' },
                   { id: 'd2', nombre: 'Bruno', activo: false, certificado: false, created_at: 't2' }], error: null
        };
        const res = await llamar(router, { url: '/asoc-osorno' });
        expect(res.jsonBody.delegados).toHaveLength(2);
        expect(res.jsonBody.delegados.find(d => d.nombre === 'Bruno').estado).toBe('suspendido');
    });
});

describe('POST / — alta de delegado (vía crear_delegado_asociacion_con_auditoria)', () => {
    function crear(body) { return llamar(router, { metodo: 'POST', body }); }

    test('nombre vacío -> 400, nunca llama a la RPC', async () => {
        const res = await crear({ nombre: '   ', asociacion_id: 'asoc-osorno' });
        expect(res.statusCode).toBe(400);
        expect(supabase.rpc).not.toHaveBeenCalled();
    });

    test('sin asociacion_id -> 400', async () => {
        const res = await crear({ nombre: 'Ana Soto' });
        expect(res.statusCode).toBe(400);
    });

    test('asociación especial (Federación) -> 400, nunca llama a la RPC', async () => {
        respuestas.asociaciones.maybeSingle = { data: ASOC_FEDERACION, error: null };
        const res = await crear({ nombre: 'Ana Soto', asociacion_id: 'asoc-fed' });
        expect(res.statusCode).toBe(400);
        expect(supabase.rpc).not.toHaveBeenCalled();
    });

    test('nombre duplicado detectado en el pre-chequeo -> 409, nunca llega a llamar la RPC', async () => {
        respuestas.delegados_asociacion.maybeSingle = { data: { id: 'existente' }, error: null };
        const res = await crear({ nombre: 'Ana Soto', asociacion_id: 'asoc-osorno' });
        expect(res.statusCode).toBe(409);
        expect(res.jsonBody.code).toBe('DUPLICADO');
        expect(supabase.rpc).not.toHaveBeenCalled();
    });

    test('carrera concurrente: la RPC devuelve 23505 (UNIQUE) -> también se traduce a 409', async () => {
        supabase.rpc.mockResolvedValue({ data: null, error: { code: '23505', message: 'duplicate key' } });
        const res = await crear({ nombre: 'Ana Soto', asociacion_id: 'asoc-osorno' });
        expect(res.statusCode).toBe(409);
        expect(res.jsonBody.code).toBe('DUPLICADO');
    });

    test('creación exitosa -> 201, llama a crear_delegado_asociacion_con_auditoria con los parámetros correctos', async () => {
        supabase.rpc.mockResolvedValue({ data: { id: 'nuevo-1', nombre: 'Ana Soto', activo: true, certificado: false, created_at: 't' }, error: null });
        const res = await crear({ nombre: 'Ana Soto', asociacion_id: 'asoc-osorno' });
        expect(res.statusCode).toBe(201);
        expect(res.jsonBody.delegado.certificado).toBe(false);
        expect(supabase.rpc).toHaveBeenCalledWith('crear_delegado_asociacion_con_auditoria', expect.objectContaining({
            p_nombre: 'Ana Soto', p_asociacion_id: 'asoc-osorno', p_certificado: false, p_administrador_id: 'admin-1'
        }));
    });

    test('certificado=true solo cuando se confirma explícitamente', async () => {
        supabase.rpc.mockResolvedValue({ data: { id: 'nuevo-1', nombre: 'Ana Soto', activo: true, certificado: true, created_at: 't' }, error: null });
        const res = await crear({ nombre: 'Ana Soto', asociacion_id: 'asoc-osorno', certificado: true });
        expect(res.jsonBody.delegado.certificado).toBe(true);
    });

    test('fallo de auditoría (u otro fallo real dentro de la transacción) -> la ruta NUNCA reporta éxito ni 201', async () => {
        supabase.rpc.mockResolvedValue({ data: null, error: { message: 'FALLO_SIMULADO_AUDITORIA' } });
        const res = await crear({ nombre: 'Ana Soto', asociacion_id: 'asoc-osorno' });
        expect(res.statusCode).toBeGreaterThanOrEqual(400);
        expect(res.jsonBody.ok).not.toBe(true);
    });

    test('nunca toca cuentas_institucionales', async () => {
        supabase.rpc.mockResolvedValue({ data: { id: 'nuevo-1', nombre: 'Ana Soto', activo: true, certificado: false, created_at: 't' }, error: null });
        await crear({ nombre: 'Ana Soto', asociacion_id: 'asoc-osorno' });
        expect(supabase.from).not.toHaveBeenCalledWith('cuentas_institucionales');
        expect(supabase.rpc).not.toHaveBeenCalledWith(expect.stringContaining('institucional'), expect.anything());
    });
});

describe('PATCH /:id/suspender (vía suspender_delegado_asociacion_con_auditoria)', () => {
    function suspender(id = 'del-1') { return llamar(router, { metodo: 'PATCH', url: '/' + id + '/suspender' }); }

    test('delegado inexistente -> 404 (mapeado desde DELEGADO_NO_ENCONTRADO)', async () => {
        supabase.rpc.mockResolvedValue({ data: null, error: { message: 'DELEGADO_NO_ENCONTRADO' } });
        const res = await suspender();
        expect(res.statusCode).toBe(404);
    });

    test('ya suspendido -> 409 (mapeado desde DELEGADO_YA_SUSPENDIDO)', async () => {
        supabase.rpc.mockResolvedValue({ data: null, error: { message: 'DELEGADO_YA_SUSPENDIDO' } });
        const res = await suspender();
        expect(res.statusCode).toBe(409);
    });

    test('con cartillas/selecciones vinculadas: SE SUSPENDE igual (la RPC no las bloquea), e informa advertencias', async () => {
        respuestas.cartillas_delegado.list = { data: [{ id: 'c1' }], error: null };
        respuestas.rodeos_delegado_institucional.list = { data: [{ id: 'r1' }, { id: 'r2' }], error: null };
        supabase.rpc.mockResolvedValue({ data: { id: 'del-1', nombre: 'Ana Soto' }, error: null });
        const res = await suspender();
        expect(res.statusCode).toBe(200);
        expect(res.jsonBody.advertencias).toEqual({ cartillas_vinculadas: 1, rodeos_con_seleccion: 2 });
        // La descripción pasada a la RPC refleja las advertencias, para quedar en auditoria.
        expect(supabase.rpc).toHaveBeenCalledWith('suspender_delegado_asociacion_con_auditoria', expect.objectContaining({
            p_delegado_id: 'del-1', p_administrador_id: 'admin-1'
        }));
    });

    test('suspensión exitosa sin antecedentes -> advertencias en cero', async () => {
        supabase.rpc.mockResolvedValue({ data: { id: 'del-1', nombre: 'Ana Soto' }, error: null });
        const res = await suspender();
        expect(res.statusCode).toBe(200);
        expect(res.jsonBody.advertencias).toEqual({ cartillas_vinculadas: 0, rodeos_con_seleccion: 0 });
    });

    test('fallo de auditoría dentro de la transacción -> la ruta NUNCA reporta éxito', async () => {
        supabase.rpc.mockResolvedValue({ data: null, error: { message: 'FALLO_SIMULADO_AUDITORIA' } });
        const res = await suspender();
        expect(res.statusCode).toBeGreaterThanOrEqual(400);
        expect(res.jsonBody.ok).not.toBe(true);
    });
});

describe('PATCH /:id/reactivar (vía reactivar_delegado_asociacion_con_auditoria)', () => {
    function reactivar(id = 'del-1') { return llamar(router, { metodo: 'PATCH', url: '/' + id + '/reactivar' }); }

    test('delegado inexistente -> 404', async () => {
        supabase.rpc.mockResolvedValue({ data: null, error: { message: 'DELEGADO_NO_ENCONTRADO' } });
        const res = await reactivar();
        expect(res.statusCode).toBe(404);
    });

    test('ya activo -> 409', async () => {
        supabase.rpc.mockResolvedValue({ data: null, error: { message: 'DELEGADO_YA_ACTIVO' } });
        const res = await reactivar();
        expect(res.statusCode).toBe(409);
    });

    test('reactivación exitosa -> 200, refleja el certificado real devuelto por la RPC (nunca certifica solo)', async () => {
        supabase.rpc.mockResolvedValue({ data: { id: 'del-1', nombre: 'Ana Soto', certificado: false }, error: null });
        const res = await reactivar();
        expect(res.statusCode).toBe(200);
        expect(res.jsonBody.delegado.certificado).toBe(false);
        expect(supabase.rpc).toHaveBeenCalledWith('reactivar_delegado_asociacion_con_auditoria', expect.objectContaining({
            p_delegado_id: 'del-1', p_administrador_id: 'admin-1'
        }));
    });

    test('fallo de auditoría dentro de la transacción -> la ruta NUNCA reporta éxito', async () => {
        supabase.rpc.mockResolvedValue({ data: null, error: { message: 'FALLO_SIMULADO_AUDITORIA' } });
        const res = await reactivar();
        expect(res.statusCode).toBeGreaterThanOrEqual(400);
        expect(res.jsonBody.ok).not.toBe(true);
    });
});

describe('DELETE /:id (vía eliminar_delegado_asociacion_con_auditoria) — Caso A vs Caso B', () => {
    function eliminar(body = { confirmar: true }, id = 'del-1') {
        return llamar(router, { metodo: 'DELETE', url: '/' + id, body });
    }

    test('sin confirmar=true -> 400, nunca llama a la RPC', async () => {
        const res = await eliminar({});
        expect(res.statusCode).toBe(400);
        expect(supabase.rpc).not.toHaveBeenCalled();
    });

    test('delegado inexistente -> 404', async () => {
        supabase.rpc.mockResolvedValue({ data: null, error: { message: 'DELEGADO_NO_ENCONTRADO' } });
        const res = await eliminar();
        expect(res.statusCode).toBe(404);
    });

    test('Caso B: la RPC bloquea por cartilla existente (DELEGADO_TIENE_HISTORIAL) -> 409 con el mensaje exacto pedido', async () => {
        supabase.rpc.mockResolvedValue({ data: null, error: { message: 'DELEGADO_TIENE_HISTORIAL' } });
        const res = await eliminar();
        expect(res.statusCode).toBe(409);
        expect(res.jsonBody.error).toBe('Este delegado tiene antecedentes asociados a rodeos o cartillas. Para conservar el historial, puede suspenderlo, pero no eliminarlo definitivamente.');
        expect(res.jsonBody.code).toBe('TIENE_HISTORIAL');
    });

    test('Caso B: la RPC bloquea por responsable confirmado (mismo código DELEGADO_TIENE_HISTORIAL, aunque no haya cartilla) -> 409', async () => {
        supabase.rpc.mockResolvedValue({ data: null, error: { message: 'DELEGADO_TIENE_HISTORIAL' } });
        const res = await eliminar();
        expect(res.statusCode).toBe(409);
        expect(res.jsonBody.code).toBe('TIENE_HISTORIAL');
    });

    test('violación cruda de FK (23503, por si algo bypasea la RPC) también se traduce al mismo mensaje, nunca un 500 genérico', async () => {
        supabase.rpc.mockResolvedValue({ data: null, error: { code: '23503', message: 'foreign key violation' } });
        const res = await eliminar();
        expect(res.statusCode).toBe(409);
        expect(res.jsonBody.code).toBe('TIENE_HISTORIAL');
    });

    test('Caso A: sin referencias -> 200, eliminado=true', async () => {
        supabase.rpc.mockResolvedValue({ data: { id: 'del-1', nombre: 'Ana Soto' }, error: null });
        const res = await eliminar();
        expect(res.statusCode).toBe(200);
        expect(res.jsonBody).toMatchObject({ ok: true, eliminado: true });
        expect(supabase.rpc).toHaveBeenCalledWith('eliminar_delegado_asociacion_con_auditoria', expect.objectContaining({
            p_delegado_id: 'del-1', p_administrador_id: 'admin-1'
        }));
    });

    test('fallo de auditoría dentro de la transacción -> la ruta NUNCA reporta éxito ni elimina', async () => {
        supabase.rpc.mockResolvedValue({ data: null, error: { message: 'FALLO_SIMULADO_AUDITORIA' } });
        const res = await eliminar();
        expect(res.statusCode).toBeGreaterThanOrEqual(400);
        expect(res.jsonBody.ok).not.toBe(true);
        expect(res.jsonBody.eliminado).not.toBe(true);
    });
});

describe('PATCH /:id/nombre — corregir el nombre (vía editar_nombre_delegado_asociacion_con_auditoria, migración 108)', () => {
    const ACTUAL = { id: 'del-1', nombre: 'Juan Perez', asociacion_id: 'asoc-osorno' };
    function editar(body, usuario) {
        return llamar(router, { metodo: 'PATCH', url: '/del-1/nombre', body, ...(usuario ? { usuario } : {}) });
    }
    function filaRpc(nombre, extra = {}) {
        return { data: { id: 'del-1', nombre, activo: true, certificado: true, created_at: '2026-03-01T12:00:00Z', asociacion_id: 'asoc-osorno', ...extra }, error: null };
    }
    beforeEach(() => {
        respuestas.delegados_asociacion.maybeSingle = { data: ACTUAL, error: null };
        respuestas.delegados_asociacion.list = { data: [{ id: 'del-1', nombre: 'Juan Perez', activo: true }], error: null };
    });

    test('edición correcta: limpia espacios, llama a la RPC con el MISMO id y la clave normalizada', async () => {
        supabase.rpc.mockResolvedValue(filaRpc('Juan Pérez González'));
        const res = await editar({ nombre: '  Juan   Pérez  González ' });
        expect(res.statusCode).toBe(200);
        expect(supabase.rpc).toHaveBeenCalledTimes(1);
        expect(supabase.rpc).toHaveBeenCalledWith('editar_nombre_delegado_asociacion_con_auditoria', {
            p_delegado_id: 'del-1',
            p_nombre: 'Juan Pérez González',
            p_nombre_normalizado: 'juan pérez gonzález',
            p_administrador_id: 'admin-1'
        });
        expect(res.jsonBody).toEqual({
            ok: true,
            nombre_anterior: 'Juan Perez',
            delegado: { id: 'del-1', nombre: 'Juan Pérez González', estado: 'activo', certificado: true, created_at: '2026-03-01T12:00:00Z' },
            posibles_duplicados: []
        });
    });

    test('solo se envía el nombre: asociación/estado/certificación del body se ignoran', async () => {
        supabase.rpc.mockResolvedValue(filaRpc('Juan Pérez'));
        await editar({ nombre: 'Juan Pérez', asociacion_id: 'otra', activo: false, certificado: false });
        const params = supabase.rpc.mock.calls[0][1];
        expect(Object.keys(params).sort()).toEqual(['p_administrador_id', 'p_delegado_id', 'p_nombre', 'p_nombre_normalizado']);
    });

    test('la identidad del administrador sale de la sesión, nunca del body', async () => {
        supabase.rpc.mockResolvedValue(filaRpc('Juan Pérez'));
        await editar(
            { nombre: 'Juan Pérez', administrador_id: 'admin-falso', p_administrador_id: 'admin-falso', actor_id: 'admin-falso' },
            { id: 'admin-sesion', rol_evaluacion: null }
        );
        expect(supabase.rpc.mock.calls[0][1].p_administrador_id).toBe('admin-sesion');
    });

    test.each([
        ['vacío', ''],
        ['solo espacios', '   '],
        ['ausente', undefined],
        ['con dígitos', 'Juan 123'],
        ['con HTML', '<script>x</script>']
    ])('nombre %s -> 400 NOMBRE_INVALIDO, nunca llama a la RPC', async (_n, nombre) => {
        const res = await editar({ nombre });
        expect(res.statusCode).toBe(400);
        expect(res.jsonBody.code).toBe('NOMBRE_INVALIDO');
        expect(supabase.rpc).not.toHaveBeenCalled();
    });

    test('tildes, diéresis, ñ y apóstrofo se aceptan', async () => {
        supabase.rpc.mockResolvedValue(filaRpc("José Agüero O'Ñuñez"));
        const res = await editar({ nombre: "José Agüero O'Ñuñez" });
        expect(res.statusCode).toBe(200);
        expect(supabase.rpc.mock.calls[0][1].p_nombre).toBe("José Agüero O'Ñuñez");
    });

    test('sin cambios -> 400 SIN_CAMBIOS, nunca llama a la RPC', async () => {
        const res = await editar({ nombre: ' Juan  Perez ' });
        expect(res.statusCode).toBe(400);
        expect(res.jsonBody.code).toBe('SIN_CAMBIOS');
        expect(supabase.rpc).not.toHaveBeenCalled();
    });

    test('delegado inexistente -> 404', async () => {
        respuestas.delegados_asociacion.maybeSingle = { data: null, error: null };
        const res = await editar({ nombre: 'Otro Nombre' });
        expect(res.statusCode).toBe(404);
        expect(supabase.rpc).not.toHaveBeenCalled();
    });

    test('nombre IDÉNTICO a otro delegado de la asociación -> 409 DUPLICADO (aunque se confirme), nunca fusiona', async () => {
        respuestas.delegados_asociacion.list = { data: [
            { id: 'del-1', nombre: 'Juan Perez', activo: true },
            { id: 'del-2', nombre: 'Ana Soto', activo: false }
        ], error: null };
        const res = await editar({ nombre: 'ANA SOTO', confirmar_posible_duplicado: true });
        expect(res.statusCode).toBe(409);
        expect(res.jsonBody.code).toBe('DUPLICADO');
        expect(res.jsonBody.posibles_duplicados).toEqual([{ id: 'del-2', nombre: 'Ana Soto', estado: 'suspendido', motivo: 'IDENTICO' }]);
        expect(supabase.rpc).not.toHaveBeenCalled();
    });

    test('posible duplicado (nombre contenido en otro) -> 409 POSIBLE_DUPLICADO con la lista; no guarda', async () => {
        respuestas.delegados_asociacion.list = { data: [
            { id: 'del-1', nombre: 'Juan Perez', activo: true },
            { id: 'del-3', nombre: 'Juan Pérez Soto', activo: true }
        ], error: null };
        const res = await editar({ nombre: 'Juan Pérez' });
        expect(res.statusCode).toBe(409);
        expect(res.jsonBody.code).toBe('POSIBLE_DUPLICADO');
        expect(res.jsonBody.posibles_duplicados).toEqual([{ id: 'del-3', nombre: 'Juan Pérez Soto', estado: 'activo', motivo: 'NOMBRE_CONTENIDO' }]);
        expect(supabase.rpc).not.toHaveBeenCalled();
    });

    test('posible duplicado confirmado por el administrador -> guarda y devuelve la advertencia', async () => {
        respuestas.delegados_asociacion.list = { data: [
            { id: 'del-1', nombre: 'Juan Perez', activo: true },
            { id: 'del-3', nombre: 'Juan Pérez Soto', activo: true }
        ], error: null };
        supabase.rpc.mockResolvedValue(filaRpc('Juan Pérez'));
        const res = await editar({ nombre: 'Juan Pérez', confirmar_posible_duplicado: true });
        expect(res.statusCode).toBe(200);
        expect(res.jsonBody.posibles_duplicados).toHaveLength(1);
        expect(supabase.rpc).toHaveBeenCalledTimes(1);
    });

    test('el propio registro nunca cuenta como duplicado (cambio solo de tildes/mayúsculas)', async () => {
        supabase.rpc.mockResolvedValue(filaRpc('Juan Pérez'));
        const res = await editar({ nombre: 'Juan Pérez' });
        expect(res.statusCode).toBe(200);
        expect(res.jsonBody.posibles_duplicados).toEqual([]);
    });

    test('carrera: la RPC devuelve 23505 -> 409 DUPLICADO', async () => {
        supabase.rpc.mockResolvedValue({ data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } });
        const res = await editar({ nombre: 'Juan Pérez González' });
        expect(res.statusCode).toBe(409);
        expect(res.jsonBody.code).toBe('DUPLICADO');
    });

    test.each([
        ['DELEGADO_NO_ENCONTRADO', 404],
        ['NOMBRE_SIN_CAMBIOS', 400],
        ['NOMBRE_DELEGADO_INVALIDO', 400],
        ['ADMINISTRADOR_NO_VALIDO', 403]
    ])('error %s de la RPC -> %i', async (msg, status) => {
        supabase.rpc.mockResolvedValue({ data: null, error: { message: msg } });
        const res = await editar({ nombre: 'Juan Pérez González' });
        expect(res.statusCode).toBe(status);
    });

    test('fallo de auditoría dentro de la transacción -> la ruta NUNCA reporta éxito', async () => {
        supabase.rpc.mockResolvedValue({ data: null, error: { message: 'FALLO_SIMULADO_AUDITORIA' } });
        const res = await editar({ nombre: 'Juan Pérez González' });
        expect(res.statusCode).toBe(500);
        expect(res.jsonBody.ok).not.toBe(true);
    });

    test.each(['director', 'analista', 'comision_tecnica', 'monitor', 'jefe_area', 'capacitador'])(
        'rol_evaluacion=%s -> 403, nunca lee ni escribe', async (rol) => {
            const res = await editar({ nombre: 'Juan Pérez' }, { id: 'x', rol_evaluacion: rol });
            expect(res.statusCode).toBe(403);
            expect(supabase.from).not.toHaveBeenCalled();
            expect(supabase.rpc).not.toHaveBeenCalled();
        }
    );
});

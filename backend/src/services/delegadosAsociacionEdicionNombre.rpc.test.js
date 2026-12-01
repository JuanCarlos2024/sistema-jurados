// Migración 108 — editar_nombre_delegado_asociacion_con_auditoria contra un
// Postgres REAL (PGlite), con la cadena real de migraciones de la cartilla
// (037, 061–073, 092):
//   - edita el MISMO registro (mismo id) y solo nombre/nombre_normalizado/
//     updated_at; asociación, estado, certificación, created_at y
//     created_by quedan intactos;
//   - copia el nombre SOLO en las cartillas en borrador nunca enviadas del
//     mismo delegado (por id), con version+1/updated_at como únicos
//     metadatos técnicos; enviadas/oficiales/reabiertas, versiones
//     históricas, cartillas de otros delegados, rodeos, designaciones y
//     selecciones de rodeo no cambian;
//   - delegado + borradores + auditoría en UNA transacción: si falla la
//     auditoría o la actualización del borrador, no queda nada aplicado;
//   - la UNIQUE de la 062 rechaza un nombre idéntico sin aplicar nada;
//   - valida al administrador; solo service_role puede ejecutarla;
//   - instalarla no modifica datos existentes.
jest.setTimeout(120000);
const fs = require('fs');
const path = require('path');
const { crearDb } = require('./__fixtures__/pgliteCliente');
const { claveExactaNombre } = require('./delegadosAsociacion');

const MIGRACIONES_DIR = path.join(__dirname, '..', '..', '..', 'database', 'migrations');
const leer = (n) => fs.readFileSync(path.join(MIGRACIONES_DIR, n), 'utf8');
const ESQUEMA = fs.readFileSync(path.join(__dirname, '__fixtures__', 'esquemaCartillaInstitucional.sql'), 'utf8');

const MIGRACIONES = [
    '037_cartilla_delegado.sql',
    '061_cuentas_institucionales.sql', '062_delegados_asociacion.sql',
    '064_delegados_asociacion_certificado.sql', '065_cartillas_delegado_institucional.sql',
    '066_rpc_cartilla_institucional.sql', '067_control_transaccional_designacion_cartilla.sql',
    '068_seleccion_delegado_institucional_por_rodeo.sql', '069_responsable_unico_institucional.sql',
    '070_auditoria_transaccional_institucional.sql', '071_seguridad_tablas_rpc_institucionales.sql',
    '072_correccion_check_estado_cartilla_reenviada.sql',
    '073_eliminacion_segura_y_auditoria_transaccional_delegados_asociacion.sql',
    '092_reapertura_versionado_cartilla_delegado.sql'
];
const MIGRACION_108 = '108_editar_nombre_delegado_asociacion.sql';

let db;
let ADMIN_ID;
let huellaAntesDe108;
let huellaDespuesDe108;

// Huella de TODOS los datos de las tablas que la 108 podría tocar.
async function huellaDatos() {
    const tablas = ['delegados_asociacion', 'cartillas_delegado', 'cartillas_delegado_versiones', 'auditoria',
        'rodeos', 'asignaciones', 'rodeos_delegado_institucional'];
    const r = {};
    for (const t of tablas) {
        const { rows } = await db.query(`select coalesce(jsonb_agg(to_jsonb(x) order by x.id), '[]'::jsonb) as d from ${t} x`);
        r[t] = JSON.stringify(rows[0].d);
    }
    return r;
}

beforeAll(async () => {
    db = crearDb();
    await db.exec(ESQUEMA);
    for (const m of MIGRACIONES) await db.exec(leer(m));
    const { rows } = await db.query("insert into administradores (nombre_completo) values ('Admin de Prueba') returning id");
    ADMIN_ID = rows[0].id;

    // Datos previos a instalar la 108 (para verificar que instalarla no
    // modifica nada): un delegado con un borrador nunca enviado.
    const { rows: [a] } = await db.query("insert into asociaciones (nombre, nombre_normalizado) values ('PREVIA','previa') returning id");
    const { rows: [d] } = await db.query(
        "insert into delegados_asociacion (nombre, nombre_normalizado, asociacion_id, certificado) values ('Previo Uno','previo uno',$1,true) returning id", [a.id]);
    const { rows: [r] } = await db.query("insert into rodeos (club, asociacion, fecha) values ('Previo','PREVIA','2026-12-05') returning id");
    await db.query("insert into cartillas_delegado (rodeo_id, delegado_asociacion_id, delegado_nombre, estado, version) values ($1,$2,'Previo Uno','borrador',1)", [r.id, d.id]);

    huellaAntesDe108 = await huellaDatos();
    await db.exec(leer(MIGRACION_108));
    huellaDespuesDe108 = await huellaDatos();

    // Fixture (no es parte de ninguna migración): mismo GRANT por defecto de
    // la plataforma que reproduce la prueba de la 073.
    await db.exec(`GRANT ALL ON TABLE delegados_asociacion, auditoria, cartillas_delegado, cartillas_delegado_versiones, rodeos_delegado_institucional, asociaciones, administradores TO service_role;`);
    // Triggers de PRUEBA: fuerzan el fallo de la auditoría o de la
    // actualización del borrador cuando el nombre nuevo contiene un marcador.
    await db.exec(`
        CREATE OR REPLACE FUNCTION _fallar_auditoria_test() RETURNS TRIGGER AS $$
        BEGIN
            IF NEW.descripcion LIKE '%FORZARFALLOAUDITORIA%' THEN RAISE EXCEPTION 'FALLO_SIMULADO_AUDITORIA'; END IF;
            RETURN NEW;
        END; $$ LANGUAGE plpgsql;
        CREATE TRIGGER trg_fallar_auditoria_test BEFORE INSERT ON auditoria
            FOR EACH ROW EXECUTE FUNCTION _fallar_auditoria_test();
        CREATE OR REPLACE FUNCTION _fallar_borrador_test() RETURNS TRIGGER AS $$
        BEGIN
            IF NEW.delegado_nombre LIKE '%FORZARFALLOBORRADOR%' THEN RAISE EXCEPTION 'FALLO_SIMULADO_BORRADOR'; END IF;
            RETURN NEW;
        END; $$ LANGUAGE plpgsql;
        CREATE TRIGGER trg_fallar_borrador_test BEFORE UPDATE ON cartillas_delegado
            FOR EACH ROW EXECUTE FUNCTION _fallar_borrador_test();
    `);
});
afterAll(async () => { await db.close(); });

let seq = 0;
async function crearAsociacion() {
    seq++;
    const { rows } = await db.query(
        "insert into asociaciones (nombre, nombre_normalizado, activa) values ($1,$2,true) returning id",
        ['ASOC_' + seq, 'asoc_' + seq]
    );
    return rows[0].id;
}
async function crearDelegado(asociacionId, nombre, { activo = true, certificado = true } = {}) {
    const { rows } = await db.query(
        `insert into delegados_asociacion (nombre, nombre_normalizado, asociacion_id, certificado, activo, created_by, created_at)
         values ($1,$2,$3,$4,$5,$6,'2026-03-01T12:00:00Z') returning *`,
        [nombre, claveExactaNombre(nombre), asociacionId, certificado, activo, ADMIN_ID]
    );
    return rows[0];
}
async function crearRodeo() {
    seq++;
    const { rows } = await db.query("insert into rodeos (club, asociacion, fecha) values ($1,'X','2026-09-18') returning id", ['Club ' + seq]);
    return rows[0].id;
}
// Cartilla institucional (una por rodeo, índice único de la 065).
async function crearCartilla(delegado, campos = {}) {
    const rodeoId = await crearRodeo();
    const base = {
        rodeo_id: rodeoId, delegado_asociacion_id: delegado.id, delegado_nombre: delegado.nombre,
        estado: 'borrador', version: 3, respuestas_json: { pregunta_1: 'respuesta guardada' }, ...campos
    };
    const cols = Object.keys(base);
    const { rows } = await db.query(
        `insert into cartillas_delegado (${cols.join(',')}) values (${cols.map((_, i) => '$' + (i + 1)).join(',')}) returning *`,
        cols.map(c => base[c])
    );
    return rows[0];
}
async function crearVersionHistorica(cartilla, numero = 1) {
    const { rows } = await db.query(
        `insert into cartillas_delegado_versiones (cartilla_delegado_id, numero_version, estado_version, snapshot, enviada_en, enviada_por_tipo)
         values ($1,$2,'enviada',$3,'2026-10-01T12:00:00Z','cuenta_institucional') returning *`,
        [cartilla.id, numero, JSON.stringify({ delegado_nombre: cartilla.delegado_nombre, estado: 'enviada' })]
    );
    return rows[0];
}
const editar = (id, nombre, adminId = ADMIN_ID) => db.query(
    'select * from editar_nombre_delegado_asociacion_con_auditoria($1,$2,$3,$4)',
    [id, nombre, claveExactaNombre(nombre), adminId]
);
const leerDelegado = async (id) => (await db.query('select * from delegados_asociacion where id=$1', [id])).rows[0];
const leerCartilla = async (id) => (await db.query('select * from cartillas_delegado where id=$1', [id])).rows[0];
const eventos = async (id) => (await db.query(
    "select accion, actor_id, actor_tipo, datos_anteriores, datos_nuevos, descripcion, created_at from auditoria where tabla='delegados_asociacion' and registro_id=$1",
    [id]
)).rows;
// Compara dos filas de cartilla ignorando solo los campos indicados.
function sinCampos(fila, campos) {
    const copia = { ...fila };
    for (const c of campos) delete copia[c];
    return JSON.parse(JSON.stringify(copia));
}

describe('Instalación de la 108', () => {
    test('instalarla no modifica ningún dato existente (huella completa antes/después, incluido un borrador previo)', async () => {
        expect(huellaDespuesDe108).toEqual(huellaAntesDe108);
        expect(huellaAntesDe108.cartillas_delegado).toContain('Previo Uno');
    });

    test('el archivo de la 108 no contiene escrituras fuera de la función', () => {
        const sql = leer(MIGRACION_108).replace(/--.*$/gm, '');
        const fueraDeFuncion = sql.replace(/\$\$[\s\S]*?\$\$/g, '');
        expect(fueraDeFuncion).not.toMatch(/\b(UPDATE|INSERT|DELETE|TRUNCATE|ALTER\s+TABLE|DROP\s+TABLE)\b/i);
    });
});

describe('Delegado: mismo registro, solo el nombre (punto 7)', () => {
    test('corrige un nombre incompleto y conserva id, asociación, estado, certificación, fecha y creador', async () => {
        const asoc = await crearAsociacion();
        const antes = await crearDelegado(asoc, 'Juan Perez', { activo: false, certificado: true });

        const { rows } = await editar(antes.id, 'Juan Pérez González');
        const despues = await leerDelegado(antes.id);

        expect(rows[0].id).toBe(antes.id);
        expect(despues.nombre).toBe('Juan Pérez González');
        expect(despues.nombre_normalizado).toBe('juan pérez gonzález');
        expect(despues.asociacion_id).toBe(antes.asociacion_id);
        expect(despues.activo).toBe(false);
        expect(despues.certificado).toBe(true);
        expect(new Date(despues.created_at).toISOString()).toBe(new Date(antes.created_at).toISOString());
        expect(despues.created_by).toBe(antes.created_by);
        const { rows: todos } = await db.query('select id from delegados_asociacion where asociacion_id=$1', [asoc]);
        expect(todos).toHaveLength(1);
    });

    test('auditoría con nombre anterior, nuevo, administrador, fecha y cartillas actualizadas', async () => {
        const asoc = await crearAsociacion();
        const d = await crearDelegado(asoc, 'Maria Nunez');
        const borrador = await crearCartilla(d);
        await editar(d.id, 'María Núñez Müller');

        const ev = await eventos(d.id);
        expect(ev).toHaveLength(1);
        expect(ev[0].accion).toBe('editar_nombre');
        expect(ev[0].actor_id).toBe(ADMIN_ID);
        expect(ev[0].actor_tipo).toBe('administrador');
        expect(ev[0].datos_anteriores).toEqual({ nombre: 'Maria Nunez', asociacion_id: asoc });
        expect(ev[0].datos_nuevos).toEqual({
            nombre: 'María Núñez Müller', asociacion_id: asoc,
            cartillas_borrador_actualizadas: [{ cartilla_id: borrador.id, rodeo_id: borrador.rodeo_id, version_anterior: 3, version_nueva: 4 }]
        });
        expect(ev[0].descripcion).toContain('"Maria Nunez" → "María Núñez Müller" (1 cartilla(s) en borrador actualizada(s))');
        expect(Number.isNaN(new Date(ev[0].created_at).getTime())).toBe(false);
    });
});

describe('Cartillas en borrador (puntos 1–5)', () => {
    test('1. el borrador nunca enviado recibe el nombre; solo cambian delegado_nombre, version y updated_at', async () => {
        const asoc = await crearAsociacion();
        const d = await crearDelegado(asoc, 'Pedro Rojas');
        const antes = await crearCartilla(d);

        await editar(d.id, 'Pedro Rojas Fuentes');
        const despues = await leerCartilla(antes.id);

        expect(despues.delegado_nombre).toBe('Pedro Rojas Fuentes');
        expect(despues.version).toBe(antes.version + 1);
        expect(new Date(despues.updated_at).getTime()).toBeGreaterThanOrEqual(new Date(antes.updated_at).getTime());
        expect(sinCampos(despues, ['delegado_nombre', 'version', 'updated_at']))
            .toEqual(sinCampos(antes, ['delegado_nombre', 'version', 'updated_at']));
        expect(despues.estado).toBe('borrador');
        expect(despues.numero_version_actual).toBeNull();
        expect(despues.delegado_asociacion_id).toBe(d.id);
    });

    test('2. las cartillas de OTROS delegados no cambian, aunque tengan el mismo nombre', async () => {
        const a1 = await crearAsociacion();
        const a2 = await crearAsociacion();
        const d = await crearDelegado(a1, 'Rosa Vera');
        const homonimo = await crearDelegado(a2, 'Rosa Vera'); // mismo nombre, otra asociación
        const otro = await crearDelegado(a1, 'Luis Mora');
        const propia = await crearCartilla(d);
        const cHomonimo = await crearCartilla(homonimo);
        const cOtro = await crearCartilla(otro);

        await editar(d.id, 'Rosa Vera Soto');

        expect((await leerCartilla(propia.id)).delegado_nombre).toBe('Rosa Vera Soto');
        expect(sinCampos(await leerCartilla(cHomonimo.id), [])).toEqual(sinCampos(cHomonimo, []));
        expect(sinCampos(await leerCartilla(cOtro.id), [])).toEqual(sinCampos(cOtro, []));
        expect((await leerDelegado(homonimo.id)).nombre).toBe('Rosa Vera');
    });

    test.each(['enviada', 'reenviada', 'observada', 'aprobada', 'cerrada'])(
        '3. cartilla en estado oficial "%s": conserva el nombre original y todos sus campos', async (estado) => {
            const asoc = await crearAsociacion();
            const d = await crearDelegado(asoc, 'Carla Ruiz');
            const oficial = await crearCartilla(d, {
                estado, numero_version_actual: 1, enviada_en: '2026-10-01T12:00:00Z',
                ...(estado === 'reenviada' ? { reenviada_en: '2026-10-05T12:00:00Z' } : {})
            });
            const borrador = await crearCartilla(d);

            await editar(d.id, 'Carla Ruiz Paz');

            expect(sinCampos(await leerCartilla(oficial.id), [])).toEqual(sinCampos(oficial, []));
            expect((await leerCartilla(borrador.id)).delegado_nombre).toBe('Carla Ruiz Paz');
        }
    );

    test.each(['enviada', 'reenviada', 'observada', 'aprobada', 'cerrada', 'reabierta'])(
        '3b. estado "%s" SIN ningún otro antecedente (p. ej. cartilla anterior a la 092): el estado por sí solo la protege', async (estado) => {
            const asoc = await crearAsociacion();
            const d = await crearDelegado(asoc, 'Elena Campos');
            const c = await crearCartilla(d, { estado });
            await editar(d.id, 'Elena Campos Ríos');
            expect(sinCampos(await leerCartilla(c.id), [])).toEqual(sinCampos(c, []));
        }
    );

    test('4. las versiones históricas permanecen intactas', async () => {
        const asoc = await crearAsociacion();
        const d = await crearDelegado(asoc, 'Hugo Lagos');
        const enviada = await crearCartilla(d, { estado: 'enviada', numero_version_actual: 1, enviada_en: '2026-10-01T12:00:00Z' });
        const version = await crearVersionHistorica(enviada, 1);

        await editar(d.id, 'Hugo Lagos Pinto');

        const { rows } = await db.query('select * from cartillas_delegado_versiones where cartilla_delegado_id=$1', [enviada.id]);
        expect(rows).toHaveLength(1);
        expect(JSON.parse(JSON.stringify(rows[0]))).toEqual(JSON.parse(JSON.stringify(version)));
        expect(rows[0].snapshot.delegado_nombre).toBe('Hugo Lagos');
    });

    test('5. cartilla reabierta con antecedentes de envío: no se modifica', async () => {
        const asoc = await crearAsociacion();
        const d = await crearDelegado(asoc, 'Ines Paredes');
        const reabierta = await crearCartilla(d, {
            estado: 'reabierta', numero_version_actual: 1, enviada_en: '2026-10-01T12:00:00Z',
            reabierta_en: '2026-10-10T12:00:00Z', reabierta_por: ADMIN_ID, motivo_reapertura: 'corrección'
        });
        await crearVersionHistorica(reabierta, 1);

        await editar(d.id, 'Inés Paredes');

        expect(sinCampos(await leerCartilla(reabierta.id), [])).toEqual(sinCampos(reabierta, []));
    });

    test.each([
        ['con versión oficial registrada', { numero_version_actual: 1 }, false],
        ['con fecha de envío', { enviada_en: '2026-10-01T12:00:00Z' }, false],
        ['con fecha de reenvío', { reenviada_en: '2026-10-01T12:00:00Z' }, false],
        ['con fecha de reapertura', { reabierta_en: '2026-10-01T12:00:00Z' }, false],
        ['con una fila en el historial de versiones', {}, true]
    ])('5b. "borrador" con antecedentes (%s): no se modifica', async (_n, campos, conVersion) => {
        const asoc = await crearAsociacion();
        const d = await crearDelegado(asoc, 'Raul Vidal');
        const c = await crearCartilla(d, campos);
        if (conVersion) await crearVersionHistorica(c, 1);

        await editar(d.id, 'Raúl Vidal');

        expect(sinCampos(await leerCartilla(c.id), [])).toEqual(sinCampos(c, []));
        const ev = await eventos(d.id);
        expect(ev[0].datos_nuevos.cartillas_borrador_actualizadas).toEqual([]);
    });

    test('las cartillas de Delegado Rentado (sin delegado_asociacion_id) nunca coinciden', async () => {
        const asoc = await crearAsociacion();
        const d = await crearDelegado(asoc, 'Delegado Rentado');
        const rodeoId = await crearRodeo();
        const { rows: [u] } = await db.query("insert into usuarios_pagados (tipo_persona, nombre_completo) values ('delegado_rentado','Delegado Rentado') returning id");
        const { rows: [rentado] } = await db.query(
            "insert into cartillas_delegado (rodeo_id, delegado_id, delegado_nombre, estado) values ($1,$2,'Delegado Rentado','borrador') returning *",
            [rodeoId, u.id]
        );
        await editar(d.id, 'Delegado Rentado Uno');
        expect(sinCampos(await leerCartilla(rentado.id), [])).toEqual(sinCampos(rentado, []));
    });
});

describe('Atomicidad (punto 6)', () => {
    test('si falla la auditoría: ni delegado ni borrador cambian', async () => {
        const asoc = await crearAsociacion();
        const d = await crearDelegado(asoc, 'Carlos Muñoz');
        const borrador = await crearCartilla(d);
        await expect(editar(d.id, 'Carlos FORZARFALLOAUDITORIA')).rejects.toThrow(/FALLO_SIMULADO_AUDITORIA/);
        expect((await leerDelegado(d.id)).nombre).toBe('Carlos Muñoz');
        expect(sinCampos(await leerCartilla(borrador.id), [])).toEqual(sinCampos(borrador, []));
        expect(await eventos(d.id)).toHaveLength(0);
    });

    test('si falla la actualización del borrador: ni delegado cambia ni queda auditoría', async () => {
        const asoc = await crearAsociacion();
        const d = await crearDelegado(asoc, 'Pablo Soto');
        const borrador = await crearCartilla(d);
        await expect(editar(d.id, 'Pablo FORZARFALLOBORRADOR')).rejects.toThrow(/FALLO_SIMULADO_BORRADOR/);
        expect((await leerDelegado(d.id)).nombre).toBe('Pablo Soto');
        expect(sinCampos(await leerCartilla(borrador.id), [])).toEqual(sinCampos(borrador, []));
        expect(await eventos(d.id)).toHaveLength(0);
    });
});

describe('Rodeos, designaciones y selecciones (punto 8)', () => {
    test('no se modifican rodeos, asignaciones ni rodeos_delegado_institucional; la selección resuelve el nombre nuevo por id', async () => {
        const asoc = await crearAsociacion();
        const d = await crearDelegado(asoc, 'Tomas Reyes');
        const rodeoSel = await crearRodeo();
        await db.query('insert into rodeos_delegado_institucional (rodeo_id, delegado_asociacion_id) values ($1,$2)', [rodeoSel, d.id]);
        const { rows: [u] } = await db.query("insert into usuarios_pagados (tipo_persona, nombre_completo) values ('jurado','Jurado X') returning id");
        await db.query("insert into asignaciones (rodeo_id, usuario_pagado_id, tipo_persona) values ($1,$2,'jurado')", [rodeoSel, u.id]);

        const snap = async () => {
            const out = {};
            for (const t of ['rodeos', 'asignaciones', 'rodeos_delegado_institucional']) {
                const { rows } = await db.query(`select coalesce(jsonb_agg(to_jsonb(x) order by x.id), '[]'::jsonb) d from ${t} x`);
                out[t] = rows[0].d;
            }
            return JSON.stringify(out);
        };
        const antes = await snap();
        await editar(d.id, 'Tomás Reyes');
        expect(await snap()).toBe(antes);

        const { rows } = await db.query(
            'select da.nombre from rodeos_delegado_institucional r join delegados_asociacion da on da.id = r.delegado_asociacion_id where r.rodeo_id=$1',
            [rodeoSel]
        );
        expect(rows[0].nombre).toBe('Tomás Reyes');
    });
});

describe('Duplicados y validaciones (punto 9)', () => {
    test('nombre idéntico a otro delegado de la misma asociación → UNIQUE (23505); nada se aplica', async () => {
        const asoc = await crearAsociacion();
        await crearDelegado(asoc, 'Luis Díaz');
        const d = await crearDelegado(asoc, 'Luis Diaz Mora');
        const borrador = await crearCartilla(d);

        await expect(editar(d.id, 'LUIS díaz')).rejects.toThrow(/uq_delegados_asociacion_nombre_asoc/);
        expect((await leerDelegado(d.id)).nombre).toBe('Luis Diaz Mora');
        expect(sinCampos(await leerCartilla(borrador.id), [])).toEqual(sinCampos(borrador, []));
        expect(await eventos(d.id)).toHaveLength(0);
    });

    test('el mismo nombre en OTRA asociación sí se permite', async () => {
        const a1 = await crearAsociacion();
        const a2 = await crearAsociacion();
        await crearDelegado(a1, 'Rosa Vera');
        const d = await crearDelegado(a2, 'Rosa Ver');
        await expect(editar(d.id, 'Rosa Vera')).resolves.toBeDefined();
    });

    test('solo cambio de mayúsculas (misma clave normalizada) se permite y se audita', async () => {
        const asoc = await crearAsociacion();
        const d = await crearDelegado(asoc, 'ana soto');
        await editar(d.id, 'Ana Soto');
        expect((await leerDelegado(d.id)).nombre).toBe('Ana Soto');
        expect(await eventos(d.id)).toHaveLength(1);
    });

    test.each([
        ['vacío', ''],
        ['solo espacios', '   '],
        ['con espacios externos sin limpiar', ' Ana Soto '],
        ['de más de 120 caracteres', 'A'.repeat(121)]
    ])('nombre %s → NOMBRE_DELEGADO_INVALIDO', async (_n, nombre) => {
        const asoc = await crearAsociacion();
        const d = await crearDelegado(asoc, 'Valido Nombre');
        await expect(db.query(
            'select * from editar_nombre_delegado_asociacion_con_auditoria($1,$2,$3,$4)',
            [d.id, nombre, nombre.toLowerCase(), ADMIN_ID]
        )).rejects.toThrow(/NOMBRE_DELEGADO_INVALIDO/);
        expect((await leerDelegado(d.id)).nombre).toBe('Valido Nombre');
    });

    test('sin cambios → NOMBRE_SIN_CAMBIOS; inexistente → DELEGADO_NO_ENCONTRADO', async () => {
        const asoc = await crearAsociacion();
        const d = await crearDelegado(asoc, 'Igual Nombre');
        await expect(editar(d.id, 'Igual Nombre')).rejects.toThrow(/NOMBRE_SIN_CAMBIOS/);
        await expect(editar('00000000-0000-0000-0000-000000000001', 'Otro Nombre')).rejects.toThrow(/DELEGADO_NO_ENCONTRADO/);
        expect(await eventos(d.id)).toHaveLength(0);
    });

    test.each([
        ['nulo', null],
        ['inexistente', '00000000-0000-0000-0000-0000000000aa']
    ])('administrador %s → ADMINISTRADOR_NO_VALIDO, nada se aplica', async (_n, adminId) => {
        const asoc = await crearAsociacion();
        const d = await crearDelegado(asoc, 'Sin Admin');
        await expect(editar(d.id, 'Sin Admin Dos', adminId)).rejects.toThrow(/ADMINISTRADOR_NO_VALIDO/);
        expect((await leerDelegado(d.id)).nombre).toBe('Sin Admin');
    });
});

describe('Permisos', () => {
    test('anon/authenticated/PUBLIC no pueden ejecutarla; service_role sí', async () => {
        const { rows } = await db.query(`
            select r.rolname, has_function_privilege(r.rolname,
                'editar_nombre_delegado_asociacion_con_auditoria(uuid,text,text,uuid)', 'EXECUTE') as puede
            from pg_roles r where r.rolname in ('anon','authenticated','service_role') order by r.rolname`);
        const mapa = Object.fromEntries(rows.map(r => [r.rolname, r.puede]));
        expect(mapa).toEqual({ anon: false, authenticated: false, service_role: true });
        const { rows: acl } = await db.query(
            "select proacl::text acl, proconfig from pg_proc where proname='editar_nombre_delegado_asociacion_con_auditoria'");
        expect(acl[0].acl).not.toMatch(/(^|[{,])=X/); // sin EXECUTE para PUBLIC
        expect(acl[0].proconfig).toEqual(['search_path=public, pg_temp']);
    });
});

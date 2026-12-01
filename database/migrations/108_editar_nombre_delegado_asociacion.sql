-- ═════════════════════════════════════════════════════════════════════════
-- 108_editar_nombre_delegado_asociacion.sql
-- Módulo administrativo de Delegados de Asociación: botón "Editar" para
-- corregir el NOMBRE de un delegado ya registrado.
--
-- Depende de 062/064 (delegados_asociacion), 065 (cartillas_delegado.
-- delegado_asociacion_id/version), 072 (reenviada_en), 073 (patrón de
-- auditoría transaccional del módulo) y 092 (numero_version_actual,
-- reabierta_en y cartillas_delegado_versiones). Si alguna faltara, la
-- función falla al ejecutarse (columna/tabla inexistente) y no aplica nada.
--
-- POR QUÉ SE NECESITA UNA MIGRACIÓN
-- Desde la 073, toda escritura de este módulo (crear/suspender/reactivar/
-- eliminar) se hace junto a su registro de auditoría en UNA sola
-- transacción — "nunca se reporta éxito de una operación sin su evento de
-- auditoría". Un UPDATE directo desde Node seguido de un INSERT en auditoria
-- (dos llamadas HTTP independientes) reabriría el Riesgo 2 de la 073: el
-- nombre podría quedar cambiado sin registro del nombre anterior. Por eso la
-- edición se hace con una función nueva con el MISMO patrón.
--
-- QUÉ HACE editar_nombre_delegado_asociacion_con_auditoria()
--   1. Valida el nombre y que el administrador exista (su id lo entrega el
--      backend desde el JWT firmado de la sesión, nunca desde el body).
--   2. Bloquea la fila del delegado (FOR UPDATE) y actualiza SOLO nombre,
--      nombre_normalizado y updated_at, sobre el MISMO registro (mismo id).
--      Nunca toca asociacion_id, activo, certificado, created_at ni
--      created_by, ni rodeos_delegado_institucional (referencia por id).
--   3. Cartillas en BORRADOR que nunca fueron enviadas oficialmente: copia
--      el nombre corregido en su delegado_nombre. Se identifican SOLO por id
--      (delegado_asociacion_id = el delegado editado — nunca por nombre) y
--      deben cumplir TODAS estas condiciones:
--        - estado = 'borrador' (excluye enviada, reenviada, observada,
--          aprobada, cerrada y reabierta);
--        - numero_version_actual IS NULL (sin ninguna versión oficial);
--        - enviada_en, reenviada_en y reabierta_en IS NULL (sin envío,
--          reenvío ni reapertura registrados);
--        - sin filas en cartillas_delegado_versiones (historial inmutable).
--      Además de delegado_nombre solo cambian sus metadatos técnicos:
--      `version` (+1, control de concurrencia optimista de la 065 — así un
--      formulario abierto en el portal con el nombre anterior recibe el 409
--      VERSION_DESACTUALIZADA "recargue la cartilla", igual que tras el
--      cambio de delegado de la 102) y updated_at. Nunca estado, fechas
--      de envío, numero_version_actual, respuestas ni ningún otro campo.
--      Las versiones históricas (cartillas_delegado_versiones) nunca se
--      tocan. No hay actualización masiva: solo las cartillas del delegado
--      editado, y solo cuando un administrador edita su nombre.
--   4. Registra en auditoria (accion 'editar_nombre') el nombre anterior, el
--      nombre nuevo, el administrador (actor_id), la fecha (created_at de
--      auditoria) y la lista de cartillas en borrador actualizadas con su
--      versión anterior y nueva.
--   Todo en UNA transacción: si cualquier paso falla (auditoría, borrador,
--   UNIQUE), no queda aplicado nada.
--   - La UNIQUE (nombre_normalizado, asociacion_id) de la 062 sigue
--     aplicando: un nombre idéntico a otro delegado de la misma asociación
--     falla con 23505.
--   - Errores: NOMBRE_DELEGADO_INVALIDO, ADMINISTRADOR_NO_VALIDO,
--     DELEGADO_NO_ENCONTRADO, NOMBRE_SIN_CAMBIOS. La validación completa de
--     caracteres vive en Node (services/delegadosAsociacion.js); aquí se
--     repiten las reglas mínimas como defensa en profundidad.
--
-- AL INSTALARSE solo crea la función y sus permisos: no ejecuta ningún
-- UPDATE/INSERT/DELETE ni modifica tablas, columnas o datos existentes.
-- ═════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION editar_nombre_delegado_asociacion_con_auditoria(
    p_delegado_id UUID,
    p_nombre TEXT,
    p_nombre_normalizado TEXT,
    p_administrador_id UUID
) RETURNS delegados_asociacion AS $$
DECLARE
    v_actual delegados_asociacion;
    v_resultado delegados_asociacion;
    v_cartillas JSONB;
BEGIN
    IF p_nombre IS NULL OR btrim(p_nombre) = '' OR p_nombre <> btrim(p_nombre)
       OR length(p_nombre) > 120
       OR p_nombre_normalizado IS NULL OR btrim(p_nombre_normalizado) = '' THEN
        RAISE EXCEPTION 'NOMBRE_DELEGADO_INVALIDO';
    END IF;

    IF p_administrador_id IS NULL
       OR NOT EXISTS (SELECT 1 FROM administradores WHERE id = p_administrador_id) THEN
        RAISE EXCEPTION 'ADMINISTRADOR_NO_VALIDO';
    END IF;

    SELECT * INTO v_actual FROM delegados_asociacion WHERE id = p_delegado_id FOR UPDATE;
    IF v_actual IS NULL THEN
        RAISE EXCEPTION 'DELEGADO_NO_ENCONTRADO';
    END IF;

    IF v_actual.nombre = p_nombre THEN
        RAISE EXCEPTION 'NOMBRE_SIN_CAMBIOS';
    END IF;

    UPDATE delegados_asociacion
        SET nombre = p_nombre,
            nombre_normalizado = p_nombre_normalizado,
            updated_at = now()
        WHERE id = p_delegado_id
        RETURNING * INTO v_resultado;

    -- Paso 3: borradores nunca enviados del MISMO delegado (por id).
    WITH actualizadas AS (
        UPDATE cartillas_delegado c
            SET delegado_nombre = p_nombre,
                version = c.version + 1,
                updated_at = now()
            WHERE c.delegado_asociacion_id = p_delegado_id
              AND c.estado = 'borrador'
              AND c.numero_version_actual IS NULL
              AND c.enviada_en IS NULL
              AND c.reenviada_en IS NULL
              AND c.reabierta_en IS NULL
              AND NOT EXISTS (SELECT 1 FROM cartillas_delegado_versiones v WHERE v.cartilla_delegado_id = c.id)
              AND c.delegado_nombre IS DISTINCT FROM p_nombre
            RETURNING c.id, c.rodeo_id, c.version
    )
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
               'cartilla_id', id, 'rodeo_id', rodeo_id,
               'version_anterior', version - 1, 'version_nueva', version
           ) ORDER BY id), '[]'::jsonb)
      INTO v_cartillas
      FROM actualizadas;

    INSERT INTO auditoria (tabla, registro_id, accion, datos_anteriores, datos_nuevos, actor_id, actor_tipo, descripcion)
    VALUES ('delegados_asociacion', p_delegado_id::text, 'editar_nombre',
        jsonb_build_object('nombre', v_actual.nombre, 'asociacion_id', v_actual.asociacion_id),
        jsonb_build_object('nombre', p_nombre, 'asociacion_id', v_actual.asociacion_id,
                           'cartillas_borrador_actualizadas', v_cartillas),
        p_administrador_id::text, 'administrador',
        format('Corrección de nombre de delegado de asociación: "%s" → "%s" (%s cartilla(s) en borrador actualizada(s))',
               v_actual.nombre, p_nombre, jsonb_array_length(v_cartillas)));

    RETURN v_resultado;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION editar_nombre_delegado_asociacion_con_auditoria IS
    'Corrige el nombre de un delegado de asociación sobre el MISMO registro (mismo id), lo copia en sus cartillas en borrador nunca enviadas (solo por id; delegado_nombre + version/updated_at) y audita todo (nombre anterior/nuevo, administrador, fecha, cartillas) en una sola transacción. Nunca modifica asociación, estado, certificación, fecha de registro, cartillas enviadas/oficiales/reabiertas, versiones históricas ni selecciones de rodeo. Ver migración 108.';

-- Endurecimiento de privilegios (mismo criterio que 071/073, desde el
-- primer momento).
REVOKE ALL ON FUNCTION editar_nombre_delegado_asociacion_con_auditoria(UUID, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION editar_nombre_delegado_asociacion_con_auditoria(UUID, TEXT, TEXT, UUID) TO service_role;
ALTER FUNCTION editar_nombre_delegado_asociacion_con_auditoria(UUID, TEXT, TEXT, UUID) SET search_path = public, pg_temp;

-- Reversible (no deja datos que limpiar; los eventos de auditoría ya
-- registrados se conservan como historial):
--   DROP FUNCTION IF EXISTS editar_nombre_delegado_asociacion_con_auditoria(UUID, TEXT, TEXT, UUID);

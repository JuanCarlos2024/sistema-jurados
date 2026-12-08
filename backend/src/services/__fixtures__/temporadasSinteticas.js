// Datos sintéticos de varias temporadas (semilla fija, determinista).
// Extraído de release4.crecimiento.test.js (Release 5) para reutilizarlo
// con 1.000, 5.000 y 10.000 rodeos. Mismo código y misma semilla.
// ─── Datos: ~5 temporadas ──────────────────────────────────────────────────
function generar({ rodeos = 5000 } = {}) {
    let semilla = 777;
    const rnd = () => (semilla = (semilla * 1103515245 + 12345) % 2147483648) / 2147483648;
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    const uid = (p, i) => `${p}${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`.slice(0, 36);
    let seq = 0; const id = (p) => uid(p, ++seq);
    const T = { rodeos: [], asignaciones: [], usuarios_pagados: [], notas_rodeo: [], evaluaciones: [], evaluacion_casos: [], evaluacion_ciclos: [],
        evaluacion_respuestas_jurado: [], evaluacion_revisiones_comision: [], bonos_solicitados: [], administradores: [], rodeo_links: [], rodeo_notas_secundarias: [],
        rodeo_adjuntos: [], cartillas_jurado: [], cartillas_delegado: [], tipos_rodeo: [] };
    for (let i = 0; i < 4; i++) T.administradores.push({ id: uid('n', i), nombre_completo: `ANALISTA ${i}` });
    for (let i = 0; i < 120; i++) T.usuarios_pagados.push({ id: uid('j', i), nombre_completo: `JURADO ${String(i).padStart(3, '0')}`, codigo_interno: `J${i}`, rut: '',
        categoria: ['A', 'B', 'C'][i % 3], tipo_persona: i < 100 ? 'jurado' : 'delegado_rentado', activo: i % 11 !== 2 });
    const jur = T.usuarios_pagados.filter(u => u.tipo_persona === 'jurado'), del = T.usuarios_pagados.filter(u => u.tipo_persona !== 'jurado');
    const inicio = Date.UTC(2022, 3, 1);
    for (let i = 0; i < rodeos; i++) {
        const fecha = new Date(inicio + Math.floor(i * 0.35) * 86400000).toISOString().slice(0, 10);
        const r = { id: id('r'), club: pick(['CLUB NORTE', 'CLUB SUR', 'LOS ANDES', 'EL BOSQUE', 'PUREN', 'OSORNO']) + ' ' + (i % 97), asociacion: pick(['ÑUBLE', 'MAULE', 'TALCA', 'BIO BIO']),
            fecha, estado: rnd() < 0.03 ? 'anulado' : 'activo', tipo_rodeo_id: null, categoria_rodeo_id: null, temporada_id: null, origen: 'manual', duracion_dias: 1, tipo_rodeo_nombre: 'Provincial' };
        T.rodeos.push(r);
        const a = { id: id('a'), rodeo_id: r.id, usuario_pagado_id: pick(jur).id, tipo_persona: 'jurado', estado: rnd() < 0.04 ? 'anulado' : 'activo',
            estado_designacion: pick(['aceptado', 'aceptado', null, 'pendiente', 'rechazado']), publicado: rnd() < 0.97, nombre_importado: null, created_at: `${fecha}T10:00:00Z`, categoria_aplicada: 'B' };
        T.asignaciones.push(a);
        T.asignaciones.push({ id: id('a'), rodeo_id: r.id, usuario_pagado_id: pick(del).id, tipo_persona: 'delegado_rentado', estado: 'activo', estado_designacion: 'aceptado',
            publicado: true, nombre_importado: null, created_at: `${fecha}T11:00:00Z`, categoria_aplicada: 'DR' });
        if (rnd() < 0.7) T.notas_rodeo.push({ id: id('m'), asignacion_id: a.id, nota: Math.round((4 + rnd() * 3) * 10) / 10, fuente: 'evaluacion_tecnica' });
        if (rnd() < 0.4) T.bonos_solicitados.push({ id: id('b'), asignacion_id: a.id, usuario_pagado_id: a.usuario_pagado_id, estado: pick(['aprobado', 'pendiente', 'rechazado', 'modificado']),
            monto_solicitado: 50000, monto_aprobado: rnd() < 0.5 ? 35000 : null, distancia_declarada: 300, created_at: `${fecha}T12:00:00Z`, observacion_admin: null });
        if (rnd() < 0.8) {
            const ev = { id: id('e'), rodeo_id: r.id, estado: pick(['publicado', 'cerrado', 'en_proceso', 'borrador']), created_at: `${fecha}T13:${String(i % 60).padStart(2, '0')}:00Z`,
                analista_id: rnd() < 0.8 ? pick(T.administradores).id : null, nota_final: 5.5, resultados_alterados: rnd() < 0.3, anulada: rnd() < 0.02, es_historica_importacion: rnd() < 0.02,
                puntaje_final: 30, fecha_decision_jefe: null };
            T.evaluaciones.push(ev);
            const ci = { id: id('c'), evaluacion_id: ev.id, numero_ciclo: 1, estado: pick(['abierto', 'cerrado', 'en_revision']), fecha_limite_respuesta: null, notificacion_enviada_at: null };
            T.evaluacion_ciclos.push(ci);
            const nCasos = Math.floor(rnd() * 3);
            for (let k = 0; k < nCasos; k++) {
                const caso = { id: id('k'), evaluacion_id: ev.id, ciclo_id: ci.id, tipo_caso: pick(['reglamentaria', 'interpretativa', 'informativo']), estado: 'resuelto', decision_analista: null, anulado: false };
                T.evaluacion_casos.push(caso);
                if (rnd() < 0.15) T.evaluacion_respuestas_jurado.push({ id: id('q'), caso_id: caso.id, asignacion_id: a.id, decision: pick(['acepta', 'rechaza']) });
            }
        }
    }
    return T;
}
module.exports = { generar };

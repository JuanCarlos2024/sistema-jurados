// ═════════════════════════════════════════════════════════════════════════
// Período deportivo y CORTE de rodeos del Reporte Fin de Semana.
//
// El corte del acumulado de rodeos es el CIERRE del período deportivo
// informado (no la fecha de descarga):
//   · con filtros fecha_desde / fecha_hasta: el último día de rodeo
//     (sábado, domingo o feriado, feriados.js: esDiaRodeo) DENTRO del rango
//     seleccionado y no posterior a hoy. Así, el fin de semana 12–13/12/2026
//     descargado el lunes 14 corta el domingo 13; seleccionar solo el feriado
//     08/12 corta el 08/12; y un feriado anterior (08/12) nunca reemplaza el
//     cierre del fin de semana seleccionado (13/12).
//   · sin filtros de fecha: el último bloque de rodeo YA FINALIZADO
//     (calcularBloqueRodeo; su último día es anterior a hoy).
//   · si el rango seleccionado todavía no tiene ningún día de rodeo
//     transcurrido, se usa el último bloque finalizado y se informa.
// Corte histórico = desplazarFechaEquivalente(corte, 1): conserva el día de
// la semana (domingo 13/12/2026 → domingo 14/12/2025).
// Todas las fechas son días calendario de America/Santiago (YYYY-MM-DD).
// ═════════════════════════════════════════════════════════════════════════
const feriados = require('../feriados');
const F = require('../informeGestion/fechasEquivalentes');

const MAX_DIAS_BUSQUEDA = 60;

function ultimoDiaRodeo(desdeAtras, limiteInferior, esDia) {
    let d = desdeAtras;
    for (let i = 0; i < MAX_DIAS_BUSQUEDA && (!limiteInferior || d >= limiteInferior); i++) {
        if (esDia(d)) return d;
        d = F.addDays(d, -1);
    }
    return null;
}

function ultimoBloqueFinalizado(hoy, esDia, bloqueDe) {
    let desde = F.addDays(hoy, -1);
    for (let intento = 0; intento < 4; intento++) {
        const dia = ultimoDiaRodeo(desde, null, esDia);
        if (!dia) return null;
        const b = bloqueDe(dia, 1);
        if (b.fin < hoy) return b;
        desde = F.addDays(b.inicio, -1);
    }
    return null;
}

function resolverPeriodoDeportivo({ fecha_desde, fecha_hasta, hoy, deps = {} } = {}) {
    const esDia = deps.esDiaRodeo || feriados.esDiaRodeo;
    const bloqueDe = deps.calcularBloqueRodeo || feriados.calcularBloqueRodeo;
    if (!F.esISO(hoy)) throw new Error(`Fecha actual inválida: ${hoy}`);
    const desdeSel = fecha_desde ? String(fecha_desde).slice(0, 10) : null;
    const hastaSel = fecha_hasta ? String(fecha_hasta).slice(0, 10) : null;
    for (const [nombre, v] of [['fecha_desde', desdeSel], ['fecha_hasta', hastaSel]]) {
        if (v && !F.esISO(v)) {
            const e = new Error(`El filtro ${nombre} no es una fecha válida (${v}).`);
            e.status = 400;
            throw e;
        }
    }

    const conHistorico = (p) => ({ ...p, corteHistorico: F.desplazarFechaEquivalente(p.corte, 1) });

    if (desdeSel || hastaSel) {
        const tope = hastaSel && hastaSel < hoy ? hastaSel : hoy;
        const dia = ultimoDiaRodeo(tope, desdeSel, esDia);
        if (dia) {
            const desde = desdeSel || bloqueDe(dia, 1).inicio;
            return conHistorico({ modo: 'PERIODO_SELECCIONADO', desde, hasta: dia, corte: dia, seleccion: { desde: desdeSel, hasta: hastaSel }, advertencia: null });
        }
        const b = ultimoBloqueFinalizado(hoy, esDia, bloqueDe);
        if (!b) throw new Error('No fue posible determinar el último fin de semana deportivo finalizado.');
        return conHistorico({
            modo: 'ULTIMO_FIN_DE_SEMANA_FINALIZADO', desde: b.inicio, hasta: b.fin, corte: b.fin,
            seleccion: { desde: desdeSel, hasta: hastaSel },
            advertencia: 'El período seleccionado todavía no tiene jornadas de rodeo transcurridas; el acumulado usa el último fin de semana finalizado.'
        });
    }

    const b = ultimoBloqueFinalizado(hoy, esDia, bloqueDe);
    if (!b) throw new Error('No fue posible determinar el último fin de semana deportivo finalizado.');
    return conHistorico({ modo: 'ULTIMO_FIN_DE_SEMANA_FINALIZADO', desde: b.inicio, hasta: b.fin, corte: b.fin, seleccion: { desde: null, hasta: null }, advertencia: null });
}

module.exports = { resolverPeriodoDeportivo };

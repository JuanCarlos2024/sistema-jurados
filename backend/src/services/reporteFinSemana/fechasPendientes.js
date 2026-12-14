// ═════════════════════════════════════════════════════════════════════════
// Fechas deportivas PENDIENTES de la temporada regular (Reporte Fin de Semana).
//
// Conteo DEPORTIVO, distinto del "bloque de rodeo" de feriados.js
// (calcularBloqueRodeo agrupa fin de semana + feriados consecutivos en UN
// bloque; aquí cada uno cuenta por separado):
//   · sábado + domingo consecutivos = 1 fecha (asignada al mes del sábado);
//   · cada feriado nacional de lunes a viernes = 1 fecha adicional
//     (viernes feriado + fin de semana = 2 fechas; fin de semana + lunes
//     feriado = 2 fechas; martes/miércoles/jueves feriado = 1 fecha);
//   · un feriado en sábado o domingo no agrega fechas;
//   · se excluyen las fechas ya transcurridas: una fecha sigue pendiente
//     mientras su último día no haya terminado (último día >= hoy en Chile);
//   · se incluye el último fin de semana de la temporada regular
//     (calendarioTemporadas.js) y, después de él, hay 0 fechas pendientes.
//
// Feriados: se parte de calcularFeriadosChile() (feriados.js, sin
// modificarla, porque la usan las designaciones) y se aplican las reglas
// legales de traslado que esa función no contempla:
//   · Ley 19.668: San Pedro y San Pablo (29/06) y Encuentro de Dos Mundos
//     (12/10) se trasladan al lunes de la misma semana si caen martes,
//     miércoles o jueves, y al lunes siguiente si caen viernes;
//   · Ley 20.299: Iglesias Evangélicas (31/10) pasa al viernes 27/10 si cae
//     martes y al viernes 02/11 si cae miércoles;
//   · Ley 20.215: si el 18/09 cae martes, el lunes 17 es feriado; si cae
//     miércoles, el viernes 20 es feriado.
// Funciones PURAS: sin acceso a la base ni a la red.
// ═════════════════════════════════════════════════════════════════════════
const { calcularFeriadosChile, sumarDiasFecha } = require('../feriados');
const { calendarioDeTemporada } = require('./calendarioTemporadas');

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

const NOMBRES_FIJOS = {
    '01-01': 'Año Nuevo',
    '05-01': 'Día Nacional del Trabajo',
    '05-21': 'Día de las Glorias Navales',
    '06-21': 'Día Nacional de los Pueblos Indígenas',
    '06-29': 'San Pedro y San Pablo',
    '07-16': 'Día de la Virgen del Carmen',
    '08-15': 'Asunción de la Virgen',
    '09-18': 'Independencia Nacional',
    '09-19': 'Día de las Glorias del Ejército',
    '10-12': 'Encuentro de Dos Mundos',
    '10-31': 'Día de las Iglesias Evangélicas y Protestantes',
    '11-01': 'Día de Todos los Santos',
    '12-08': 'Inmaculada Concepción',
    '12-25': 'Navidad'
};

const pad = n => String(n).padStart(2, '0');
const diaSemana = iso => new Date(iso + 'T00:00:00Z').getUTCDay();   // 0 = domingo … 6 = sábado
const esISO = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;

// Traslado Ley 19.668 (al lunes de la semana si mar/mié/jue; al lunes siguiente si viernes).
function trasladoLey19668(iso) {
    const d = diaSemana(iso);
    if (d >= 2 && d <= 4) return sumarDiasFecha(iso, 1 - d);
    if (d === 5) return sumarDiasFecha(iso, 3);
    return iso;
}

// Feriados nacionales del año: Map ISO → nombre, ordenado cronológicamente.
function feriadosNacionalesConNombre(anio) {
    const base = [...calcularFeriadosChile(anio)].sort();
    const mapa = new Map();
    const moviles = base.filter(f => !NOMBRES_FIJOS[f.slice(5)]);   // Viernes Santo y Sábado Santo (Pascua)
    for (const f of base) {
        const nombre = NOMBRES_FIJOS[f.slice(5)]
            || (moviles.length === 2 ? (f === moviles[0] ? 'Viernes Santo' : 'Sábado Santo') : 'Feriado nacional');
        mapa.set(f, nombre);
    }
    const mover = (desde, hacia) => {
        if (desde === hacia || !mapa.has(desde)) return;
        const nombre = mapa.get(desde);
        mapa.delete(desde);
        mapa.set(hacia, nombre);
    };
    mover(`${anio}-06-29`, trasladoLey19668(`${anio}-06-29`));
    mover(`${anio}-10-12`, trasladoLey19668(`${anio}-10-12`));
    const dIglesias = diaSemana(`${anio}-10-31`);
    if (dIglesias === 2) mover(`${anio}-10-31`, `${anio}-10-27`);
    if (dIglesias === 3) mover(`${anio}-10-31`, `${anio}-11-02`);
    const d18 = diaSemana(`${anio}-09-18`);
    if (d18 === 2) mapa.set(`${anio}-09-17`, 'Feriado adicional de Fiestas Patrias');
    if (d18 === 3) mapa.set(`${anio}-09-20`, 'Feriado adicional de Fiestas Patrias');
    return new Map([...mapa.entries()].sort((a, b) => a[0].localeCompare(b[0])));
}

function textoDia(iso) { return `${Number(iso.slice(8, 10))} de ${MESES[Number(iso.slice(5, 7)) - 1]}`; }
function textoFinDeSemana(sabado, domingo) {
    if (sabado.slice(0, 7) === domingo.slice(0, 7)) return `${Number(sabado.slice(8, 10))} y ${Number(domingo.slice(8, 10))}`;
    return `${textoDia(sabado)} y ${textoDia(domingo)}`;
}
function etiquetaMes(anio, mes) { return `${MESES[mes - 1].toUpperCase()} ${anio}`; }

// Lista cronológica de fechas deportivas con algún día >= desde y todos <= hasta (hasta = domingo final).
function fechasDeportivasEntre(desde, hasta) {
    const fechas = [];
    if (desde > hasta) return fechas;
    // Fines de semana: el sábado puede ser el día anterior a `desde` (si hoy es domingo, ese fin de semana sigue en curso).
    let sab = sumarDiasFecha(desde, -1);
    while (diaSemana(sab) !== 6) sab = sumarDiasFecha(sab, 1);
    for (; sab <= hasta; sab = sumarDiasFecha(sab, 7)) {
        const dom = sumarDiasFecha(sab, 1);
        if (dom < desde || dom > hasta) continue;
        fechas.push({ tipo: 'fin_de_semana', dias: [sab, dom], orden: sab, mes: sab.slice(0, 7), texto: textoFinDeSemana(sab, dom) });
    }
    // Feriados nacionales de lunes a viernes (en sábado/domingo no duplican el conteo).
    const anioDesde = Number(desde.slice(0, 4)), anioHasta = Number(hasta.slice(0, 4));
    for (let anio = anioDesde; anio <= anioHasta; anio++) {
        for (const [f, nombre] of feriadosNacionalesConNombre(anio)) {
            if (f < desde || f > hasta) continue;
            const d = diaSemana(f);
            if (d === 0 || d === 6) continue;
            fechas.push({ tipo: 'feriado', dias: [f], orden: f, mes: f.slice(0, 7), nombre, texto: `${textoDia(f)}, ${nombre}` });
        }
    }
    return fechas.sort((a, b) => a.orden.localeCompare(b.orden) || a.tipo.localeCompare(b.tipo));
}

// Resultado listo para presentar. `hoy` = fecha de consulta en Chile (YYYY-MM-DD).
function calcularFechasPendientes({ temporada, hoy, calendario } = {}) {
    if (!esISO(hoy)) throw new Error(`Fecha de consulta inválida para el conteo de fechas pendientes: ${hoy}`);
    const cfg = calendarioDeTemporada(temporada, calendario);
    const ultimo = cfg && cfg.ultimoFinDeSemanaRegular;
    if (!ultimo || !esISO(ultimo.sabado) || !esISO(ultimo.domingo)) {
        return { configurado: false, temporada: temporada || null, hoy, ultimoFinDeSemana: null, meses: [], total: null };
    }
    const fechas = fechasDeportivasEntre(hoy, ultimo.domingo);
    const porMes = new Map();
    for (const f of fechas) {
        if (!porMes.has(f.mes)) {
            const [a, m] = f.mes.split('-').map(Number);
            porMes.set(f.mes, { mes: f.mes, etiqueta: etiquetaMes(a, m), finesDeSemana: [], feriados: [], fechas: [], total: 0 });
        }
        const g = porMes.get(f.mes);
        g.fechas.push(f);
        if (f.tipo === 'fin_de_semana') g.finesDeSemana.push(f); else g.feriados.push(f);
        g.total++;
    }
    const meses = [...porMes.values()].sort((a, b) => a.mes.localeCompare(b.mes));
    return {
        configurado: true,
        temporada,
        hoy,
        ultimoFinDeSemana: { ...ultimo, texto: `${textoFinDeSemana(ultimo.sabado, ultimo.domingo)} de ${MESES[Number(ultimo.domingo.slice(5, 7)) - 1]} de ${ultimo.domingo.slice(0, 4)}` },
        meses,
        total: fechas.length
    };
}

// '2027-03-03','2027-03-07' → '3 al 7 de marzo de 2027'; meses distintos → '31 de marzo al 4 de abril de 2027'.
function textoRangoFechas(desde, hasta) {
    const anio = hasta.slice(0, 4);
    if (desde === hasta) return `${textoDia(desde)} de ${anio}`;
    if (desde.slice(0, 7) === hasta.slice(0, 7)) return `${Number(desde.slice(8, 10))} al ${textoDia(hasta)} de ${anio}`;
    const anioDesde = desde.slice(0, 4) !== anio ? ` de ${desde.slice(0, 4)}` : '';
    return `${textoDia(desde)}${anioDesde} al ${textoDia(hasta)} de ${anio}`;
}

module.exports = { feriadosNacionalesConNombre, fechasDeportivasEntre, calcularFechasPendientes, textoRangoFechas, textoFinDeSemana, MESES };

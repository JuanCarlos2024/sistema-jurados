// ═════════════════════════════════════════════════════════════════════════
// Datos de temporada del Reporte Fin de Semana (hojas "Colleras completas" y
// "Gráficos de temporada").
//
// No define reglas nuevas: reutiliza las del Informe de Gestión Deportiva:
//   · serieRodeosAcumulados (series.js) — rodeos activos acumulados por cierre
//     de fin de semana vs historico_rodeos_temporada a fecha equivalente;
//   · serieCollerasAcumuladas (series.js) — mediciones históricas
//     CONFIRMADAS + snapshots + dato en vivo, alineadas por fecha equivalente;
//   · construirComparativaColleras (collerasComparativa.js) — comparativa
//     actual vs temporada anterior con la tolerancia de config.js;
//   · comparar (informe.js) — diferencia y variación % (1 decimal);
//   · exclusión de rodeos de prueba (rodeos.es_prueba, migración 058) y de
//     rodeos anulados (estado ≠ 'activo'); los programados posteriores al
//     corte no cuentan como realizados.
//
// Una sola lectura por fuente: el objeto `colleras` (fuente oficial en vivo)
// lo entrega la ruta y alimenta título, resumen, comparativa y gráficos.
// SOLO LECTURA: no registra snapshots ni escribe nada.
// Un error técnico se propaga (la ruta no genera el archivo); la ausencia
// real de datos se informa como "Sin dato histórico comparable".
// ═════════════════════════════════════════════════════════════════════════
const supabase = require('../../config/supabase');
const CONFIG = require('../informeGestion/config');
const F = require('../informeGestion/fechasEquivalentes');
const { resolverTemporada } = require('../informeGestion/cargaDatos');
const { serieRodeosAcumulados, serieCollerasAcumuladas } = require('../informeGestion/series');
const { construirComparativaColleras } = require('../informeGestion/collerasComparativa');
const { comparar } = require('../informeGestion/informe');
const { seleccionarPaginado } = require('../consultaPorLotes');

const TEMPORADAS_HISTORICAS_COLLERAS = 3;   // gráfico 3: actual + 3 anteriores disponibles

async function conPrefijo(prefijo, fn) {
    try { return await fn(); } catch (e) { throw new Error(`${prefijo}: ${e.message}`); }
}

// Lectura (solo SELECT) de todo lo necesario, una vez por fuente.
async function cargarDatosTemporada({ db = supabase, corte }) {
    const raw = await conPrefijo('temporadas', () => resolverTemporada(db, corte));
    if (!raw) return { T: null };
    const T = { id: raw.id, nombre: raw.nombre, inicio: raw.fecha_inicio, fin: raw.fecha_fin };
    const anteriores = [];
    for (let k = 1; k <= TEMPORADAS_HISTORICAS_COLLERAS; k++) {
        const n = F.temporadaAnterior(T.nombre, k);
        if (n) anteriores.push(n);
    }
    const anterior = anteriores[0] || null;

    // 4 consultas fijas (no crecen con los datos): Promise.all acotado.
    const [rodeos, historicoRodeos, historicoColleras, snapshotsColleras] = await Promise.all([
        conPrefijo('rodeos (acumulado de temporada)', () => seleccionarPaginado({
            construirConsulta: (opc) => db.from('rodeos').select('id, fecha, estado, es_prueba', opc)
                .gte('fecha', T.inicio).lte('fecha', T.fin),
            ordenarPor: 'id'
        })),
        anterior
            ? conPrefijo('historico_rodeos_temporada', () => seleccionarPaginado({
                construirConsulta: (opc) => db.from('historico_rodeos_temporada').select('id, temporada, fecha_rodeo', opc)
                    .eq('temporada', anterior),
                ordenarPor: 'id'
            }))
            : Promise.resolve([]),
        anteriores.length
            ? conPrefijo('historico_colleras_medicion', () => seleccionarPaginado({
                construirConsulta: (opc) => db.from('historico_colleras_medicion')
                    .select('id, temporada, fecha_medicion, total_colleras, fecha_confirmada', opc)
                    .in('temporada', anteriores),
                ordenarPor: 'id'
            }))
            : Promise.resolve([]),
        conPrefijo('colleras_completas_snapshots', () => seleccionarPaginado({
            construirConsulta: (opc) => db.from('colleras_completas_snapshots')
                .select('id, fecha_snapshot, total_colleras', opc)
                .eq('estado_fuente', 'OK').gte('fecha_snapshot', T.inicio),
            ordenarPor: 'id'
        }))
    ]);
    // Orden cronológico explícito (la paginación ordena por id, que no es cronológico).
    snapshotsColleras.sort((a, b) => String(a.fecha_snapshot).localeCompare(String(b.fecha_snapshot)) || String(a.id).localeCompare(String(b.id)));
    return { T, anterior, anteriores, rodeos, historicoRodeos, historicoColleras, snapshotsColleras };
}

function totalOficial(colleras) {
    const t = colleras && colleras.resumen ? colleras.resumen.totalCompletas : null;
    return typeof t === 'number' && Number.isFinite(t) ? t : null;
}

// PURA: arma todos los valores de las hojas 3 y 4 a partir de los datos cargados.
function construirDatosTemporada({ datos, colleras, periodo, ahora = new Date(), cfg = CONFIG }) {
    const fechaColleras = F.hoyChile(ahora);
    const total = totalOficial(colleras);
    const resumenZonas = colleras && colleras.resumen ? colleras.resumen : {};
    const zonas = ['zonaNorte', 'zonaCentro', 'zonaSur'].map(k => (typeof resumenZonas[k] === 'number' ? resumenZonas[k] : null));
    const sumaZonas = zonas.every(z => z !== null) ? zonas.reduce((a, b) => a + b, 0) : null;
    const resumenColleras = {
        total, fecha: fechaColleras,
        zonaNorte: zonas[0], zonaCentro: zonas[1], zonaSur: zonas[2],
        sumaZonas,
        diferenciaZonas: total !== null && sumaZonas !== null && sumaZonas !== total ? sumaZonas - total : null
    };

    const { T } = datos;
    if (!T) {
        return {
            T: null, periodo, resumenColleras,
            comparativaColleras: construirComparativaColleras({ colleras, ahora, T: null }, cfg),
            rodeos: null, series: null
        };
    }

    // Rodeos válidos: sin rodeos de prueba (anulados y programados se excluyen en serieRodeosAcumulados por estado y corte).
    const rodeosValidos = datos.rodeos.filter(r => r.es_prueba !== true);
    const hayHistRodeos = datos.anterior && datos.historicoRodeos.some(h => h.temporada === datos.anterior);
    const serieRodeos = serieRodeosAcumulados({
        rodeos: rodeosValidos, T, corte: periodo.corte,
        historicoRodeos: hayHistRodeos ? datos.historicoRodeos : null,
        referencia: hayHistRodeos ? datos.anterior : null, cfg
    });
    const puntosRodeos = serieRodeos.puntos.filter(p => p.fecha <= periodo.corte);
    const ultimo = puntosRodeos[puntosRodeos.length - 1] || null;
    const acumuladoActual = ultimo ? ultimo.actual : 0;
    const acumuladoHistorico = ultimo && hayHistRodeos ? ultimo.historico : null;
    const periodoDesde = periodo.desde > T.inicio ? periodo.desde : T.inicio;
    const rodeosPeriodo = rodeosValidos.filter(r => r.estado === cfg.RODEO_ACTIVO && r.fecha >= periodoDesde && r.fecha <= periodo.corte).length;

    // Colleras: mismo total oficial para la comparativa y el gráfico.
    const comparativaColleras = construirComparativaColleras({
        colleras, ahora, T, historicoColleras: datos.historicoColleras, snapshotsColleras: datos.snapshotsColleras
    }, cfg);
    const serieColleras = serieCollerasAcumuladas({
        T,
        historicoColleras: datos.historicoColleras.filter(m => datos.anteriores.includes(m.temporada)),
        snapshots: datos.snapshotsColleras,
        colleras: total !== null ? { estado: 'actual', total } : null,
        fechaColleras: total !== null ? fechaColleras : null,
        cfg
    });
    // Actual primero y luego de la más reciente a la más antigua; solo temporadas con puntos reales.
    const temporadasColleras = serieColleras.temporadas
        .filter(t => t.puntos.length > 0)
        .sort((a, b) => a.k - b.k);

    return {
        T, periodo, resumenColleras, comparativaColleras,
        rodeos: {
            temporadaAnterior: datos.anterior,
            historicoDisponible: !!hayHistRodeos,
            corte: periodo.corte,
            corteHistorico: periodo.corteHistorico,
            comparacion: comparar(acumuladoActual, acumuladoHistorico),
            rodeosPeriodo,
            periodoDesde
        },
        series: { rodeos: puntosRodeos, colleras: temporadasColleras }
    };
}

module.exports = { cargarDatosTemporada, construirDatosTemporada, TEMPORADAS_HISTORICAS_COLLERAS };

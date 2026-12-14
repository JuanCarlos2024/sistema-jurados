// ═════════════════════════════════════════════════════════════════════════
// Hojas 3 ("Colleras completas") y 4 ("Gráficos de temporada") del Reporte
// Fin de Semana. Escribe celdas con ExcelJS y devuelve la especificación de
// los 3 gráficos nativos (graficosOoxml.js), vinculados a las tablas de
// datos auxiliares que quedan debajo de los gráficos.
//
// Recibe datos YA calculados (datosTemporada.js, fechasPendientes.js,
// calendarioTemporadas.js): aquí no hay consultas ni reglas de negocio.
// Cantidades = enteros; variaciones = porcentaje con 1 decimal; fechas =
// número de serie de Excel con formato dd/mm/yyyy (sin desfase horario).
// ═════════════════════════════════════════════════════════════════════════
const F = require('../informeGestion/fechasEquivalentes');
const { serialExcel, ref, distribuirEtiquetas } = require('./graficosOoxml');
const { textoRangoFechas } = require('./fechasPendientes');
const { calendarioDeTemporada, anioCompetenciasNacionales } = require('./calendarioTemporadas');

const HOJA_GRAFICOS = 'Gráficos de temporada';
const NAVY = 'FF1E3A5F';
const AZUL_MUY_CLARO = 'FFEEF4FB';
const AZUL_TOTAL = 'FFD6E4F5';
const DORADO_NACIONAL = 'FFFCE9B8';
const GRIS_NOTA = 'FF595959';
const BORDE = { style: 'thin', color: { argb: 'FFD0D7E2' } };
const BORDES = { top: BORDE, bottom: BORDE, left: BORDE, right: BORDE };

const FMT_ENTERO = '#,##0';
const FMT_DIFERENCIA = '+#,##0;-#,##0;0';
const FMT_VARIACION = '+0.0 %;-0.0 %;0.0 %';
const FMT_FECHA = 'dd\\/mm\\/yyyy';   // barra literal: no depende del separador regional

const NOTA_PROVISIONAL = 'Información provisional al momento de la consulta. El total de colleras completas puede aumentar con la incorporación de resultados pendientes.';
const SIN_DATO_HISTORICO = 'Sin dato histórico comparable';

const fmtFecha = iso => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '—');
const relleno = argb => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });

// ── Utilidades de estilo ────────────────────────────────────────────────
function banda(ws, fila, desde, hasta, texto, { tamano = 12, alto = 24 } = {}) {
    if (hasta > desde) ws.mergeCells(fila, desde, fila, hasta);
    const c = ws.getCell(fila, desde);
    c.value = texto;
    c.font = { bold: true, size: tamano, color: { argb: 'FFFFFFFF' } };
    c.fill = relleno(NAVY);
    c.alignment = { horizontal: 'left', vertical: 'middle', indent: 1, wrapText: true };
    ws.getRow(fila).height = alto;
}
function encabezados(ws, fila, desde, textos, alto = 30) {
    textos.forEach((t, i) => {
        const c = ws.getCell(fila, desde + i);
        c.value = t;
        c.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        c.fill = relleno(NAVY);
        c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
        c.border = BORDES;
    });
    ws.getRow(fila).height = alto;
}
function filaDatos(ws, fila, desde, valores, { alterna = false, negrita = false, fondo = null, formatos = [], alto = null, alinear = [] } = {}) {
    valores.forEach((v, i) => {
        const c = ws.getCell(fila, desde + i);
        c.value = v;
        c.border = BORDES;
        c.fill = relleno(fondo || (alterna ? AZUL_MUY_CLARO : 'FFFFFFFF'));
        c.font = { bold: negrita || i === 0, color: { argb: negrita ? NAVY : 'FF262626' } };
        c.alignment = { vertical: 'middle', wrapText: true, horizontal: alinear[i] || (typeof v === 'number' ? 'center' : 'left'), indent: typeof v === 'number' ? 0 : 1 };
        if (formatos[i]) c.numFmt = formatos[i];
    });
    if (alto) ws.getRow(fila).height = alto;
}
function nota(ws, fila, desde, hasta, texto, { alto = 30, color = GRIS_NOTA, cursiva = true } = {}) {
    if (hasta > desde) ws.mergeCells(fila, desde, fila, hasta);
    const c = ws.getCell(fila, desde);
    c.value = texto;
    c.font = { italic: cursiva, size: 9, color: { argb: color } };
    c.alignment = { vertical: 'top', wrapText: true };
    ws.getRow(fila).height = alto;
}
const valorODash = v => (typeof v === 'number' && Number.isFinite(v) ? v : '—');
const lineas = (texto, ancho) => String(texto || '').split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / ancho)), 0);

function horaChile(ahora) {
    return new Intl.DateTimeFormat('es-CL', { timeZone: 'America/Santiago', hour: '2-digit', minute: '2-digit', hour12: false }).format(ahora);
}

// Texto explicativo de la medición histórica de colleras.
function textoMedicionHistorica(comp) {
    if (comp.disponible && comp.medicion_historica) {
        const exacta = comp.medicion_historica.fecha_medicion === comp.fecha_objetivo_historico;
        return exacta
            ? `Medición histórica disponible: ${fmtFecha(comp.medicion_historica.fecha_medicion)} (coincide con la fecha equivalente).`
            : `Medición histórica disponible: ${fmtFecha(comp.medicion_historica.fecha_medicion)} (fecha equivalente: ${fmtFecha(comp.fecha_objetivo_historico)}; ${Math.abs(comp.diferencia_dias)} día(s) de diferencia, dentro de la tolerancia de ±${comp.tolerancia_dias} días).`;
    }
    if (comp.fecha_objetivo_historico) {
        return `${SIN_DATO_HISTORICO}: no existe una medición confirmada de la temporada ${comp.temporada_anterior} dentro de ±${comp.tolerancia_dias} días de la fecha equivalente (${fmtFecha(comp.fecha_objetivo_historico)}).`;
    }
    return `${SIN_DATO_HISTORICO}.`;
}

// ═════════════════════════════════════════════════════════════════════════
// Hoja 3 — Colleras completas
// ═════════════════════════════════════════════════════════════════════════
function escribirHojaColleras(ws, { datos, fechasPendientes, ahora = new Date(), calendario }) {
    ws.columns = [{ width: 42 }, { width: 30 }, { width: 44 }, { width: 34 }];
    ws.views = [{ showGridLines: false }];
    const rc = datos.resumenColleras;
    const comp = datos.comparativaColleras;
    const fechaConsulta = fmtFecha(rc.fecha);

    // Título con el total oficial publicado por la fuente y la fecha real de consulta (Chile).
    banda(ws, 1, 1, 4, rc.total !== null
        ? `${rc.total} COLLERAS COMPLETAS AL ${fechaConsulta}`
        : `COLLERAS COMPLETAS AL ${fechaConsulta} — TOTAL OFICIAL NO PUBLICADO POR LA FUENTE`, { tamano: 14, alto: 32 });
    nota(ws, 2, 1, 4, `Fuente oficial de colleras completas consultada el ${fechaConsulta} a las ${horaChile(ahora)} (hora de Chile).`, { alto: 18, cursiva: false });

    // 2.1 Resumen actualizado
    let r = 4;
    banda(ws, r++, 1, 4, 'RESUMEN ACTUALIZADO');
    encabezados(ws, r++, 1, ['Indicador', 'Cantidad'], 22);
    filaDatos(ws, r++, 1, ['Total colleras completas', valorODash(rc.total)], { negrita: true, fondo: AZUL_TOTAL, formatos: [null, FMT_ENTERO], alto: 22 });
    filaDatos(ws, r++, 1, ['Zona Norte', valorODash(rc.zonaNorte)], { alterna: false, formatos: [null, FMT_ENTERO], alto: 20 });
    filaDatos(ws, r++, 1, ['Zona Centro', valorODash(rc.zonaCentro)], { alterna: true, formatos: [null, FMT_ENTERO], alto: 20 });
    filaDatos(ws, r++, 1, ['Zona Sur', valorODash(rc.zonaSur)], { alterna: false, formatos: [null, FMT_ENTERO], alto: 20 });
    if (rc.diferenciaZonas !== null) {
        nota(ws, r++, 1, 4, `Nota: la suma de las zonas (${rc.sumaZonas}) difiere del total oficial (${rc.total}) en ${rc.diferenciaZonas > 0 ? '+' : ''}${rc.diferenciaZonas}. Se informan ambos valores tal como los publica la fuente; el total oficial es el que se utiliza en todo el reporte.`, { alto: 28 });
    }
    nota(ws, r++, 1, 4, NOTA_PROVISIONAL, { alto: 28 });
    r++;

    // 2.2 Comparativa entre temporadas
    banda(ws, r++, 1, 4, 'COMPARATIVA ENTRE TEMPORADAS (A FECHA EQUIVALENTE)');
    encabezados(ws, r++, 1, ['Temporada', 'Colleras completas', 'Fecha efectiva de la medición', 'Origen'], 30);
    const histValor = comp.disponible ? comp.resumen.historico : SIN_DATO_HISTORICO;
    filaDatos(ws, r++, 1, [`Temporada ${comp.temporada_actual || '—'}`, valorODash(comp.resumen.actual ?? rc.total), rc.total !== null ? serialExcel(rc.fecha) : '—', 'Fuente oficial en vivo (provisional)'],
        { formatos: [null, FMT_ENTERO, FMT_FECHA], alto: 22, alinear: [null, 'center', 'center'] });
    filaDatos(ws, r++, 1, [`Temporada ${comp.temporada_anterior || '—'}`, histValor,
        comp.disponible && comp.medicion_historica ? serialExcel(comp.medicion_historica.fecha_medicion) : '—',
        comp.disponible ? 'Medición histórica confirmada' : '—'],
    { alterna: true, formatos: [null, FMT_ENTERO, FMT_FECHA], alto: 22, alinear: [null, 'center', 'center'] });
    filaDatos(ws, r++, 1, ['Diferencia', comp.resumen.disponible ? comp.resumen.diferencia : '—', '', ''], { formatos: [null, FMT_DIFERENCIA], alto: 20, alinear: [null, 'center'] });
    filaDatos(ws, r++, 1, ['Variación', comp.resumen.disponible && comp.resumen.variacion_pct !== null ? comp.resumen.variacion_pct / 100 : '—', '', ''],
        { alterna: true, formatos: [null, FMT_VARIACION], alto: 20, alinear: [null, 'center'] });
    nota(ws, r++, 1, 4, `Medición actual: ${rc.total !== null ? fechaConsulta : 'sin dato de la fuente'}. ${textoMedicionHistorica(comp)}`, { alto: 30 });
    r++;

    // 3. Fechas pendientes de la temporada
    banda(ws, r++, 1, 4, 'FECHAS PENDIENTES DE LA TEMPORADA');
    if (!fechasPendientes.configurado) {
        nota(ws, r++, 1, 4, fechasPendientes.temporada
            ? `El último fin de semana de la temporada regular ${fechasPendientes.temporada} no está configurado; no es posible calcular las fechas pendientes.`
            : 'No existe una temporada registrada para la fecha de corte; no es posible calcular las fechas pendientes.', { alto: 22, color: 'FF9C0006', cursiva: false });
    } else {
        nota(ws, r++, 1, 4, `Temporada regular ${fechasPendientes.temporada}: hasta el fin de semana del ${fechasPendientes.ultimoFinDeSemana.texto} (inclusive). Corte: ${fmtFecha(fechasPendientes.hoy)}. Cada sábado y domingo consecutivos cuentan como una fecha y cada feriado nacional de lunes a viernes como una fecha adicional.`, { alto: 30, cursiva: false });
        encabezados(ws, r++, 1, ['Mes y año', 'Fines de semana pendientes', 'Feriados nacionales', 'Fechas pendientes del mes'], 30);
        if (fechasPendientes.meses.length === 0) {
            filaDatos(ws, r++, 1, ['—', 'No quedan fines de semana pendientes', 'No quedan feriados pendientes', 0], { formatos: [null, null, null, FMT_ENTERO], alto: 20 });
        }
        fechasPendientes.meses.forEach((m, i) => {
            const fines = m.finesDeSemana.map(f => f.texto).join('\n') || '—';
            const fer = m.feriados.map(f => f.texto).join('\n') || '—';
            filaDatos(ws, r++, 1, [m.etiqueta, fines, fer, m.total], {
                alterna: i % 2 === 1, formatos: [null, null, null, FMT_ENTERO],
                alto: Math.max(20, 15 * Math.max(lineas(fines, 28), lineas(fer, 42)) + 4)
            });
            ws.getCell(r - 1, 1).alignment = { vertical: 'top', indent: 1 };
            ws.getCell(r - 1, 2).alignment = { vertical: 'top', wrapText: true, indent: 1 };
            ws.getCell(r - 1, 3).alignment = { vertical: 'top', wrapText: true, indent: 1 };
            ws.getCell(r - 1, 4).alignment = { vertical: 'top', horizontal: 'center' };
        });
        ws.mergeCells(r, 1, r, 3);
        filaDatos(ws, r, 1, ['TOTAL DE FECHAS PENDIENTES'], { negrita: true, fondo: AZUL_TOTAL });
        filaDatos(ws, r, 4, [fechasPendientes.total], { negrita: true, fondo: AZUL_TOTAL, formatos: [FMT_ENTERO], alinear: ['center'] });
        ws.getCell(r, 4).font = { bold: true, size: 12, color: { argb: NAVY } };
        ws.getRow(r).height = 24;
        r++;
    }
    r++;

    // 4. Clasificatorios y Campeonato Nacional (independiente del conteo anterior)
    const temporada = datos.T ? datos.T.nombre : null;
    const anio = anioCompetenciasNacionales(temporada, calendario);
    banda(ws, r++, 1, 4, `CLASIFICATORIOS Y CAMPEONATO NACIONAL DE RODEO${anio ? ' ' + anio : ''}`);
    const cal = calendarioDeTemporada(temporada, calendario);
    const competencias = cal && cal.competenciasNacionales ? cal.competenciasNacionales.competencias : null;
    if (!competencias || competencias.length === 0) {
        nota(ws, r++, 1, 4, 'Calendario pendiente de confirmación.', { alto: 22, cursiva: false, color: NAVY });
    } else {
        encabezados(ws, r++, 1, ['Competencia', 'Fechas', 'Sede'], 22);
        ws.mergeCells(r - 1, 3, r - 1, 4);
        competencias.forEach((c, i) => {
            const fila = r++;
            ws.mergeCells(fila, 3, fila, 4);
            filaDatos(ws, fila, 1, [c.competencia.toUpperCase(), textoRangoFechas(c.desde, c.hasta), c.sede], {
                alterna: !c.esNacional && i % 2 === 1, negrita: !!c.esNacional, fondo: c.esNacional ? DORADO_NACIONAL : null, alto: c.esNacional ? 26 : 22
            });
            ws.getCell(fila, 4).border = BORDES;
            if (c.esNacional) [1, 2, 3].forEach(col => { ws.getCell(fila, col).font = { bold: true, size: 11, color: { argb: NAVY } }; });
        });
        nota(ws, r++, 1, 4, 'Competencias posteriores a la temporada regular: no se incluyen en el conteo de fechas pendientes.', { alto: 18 });
    }
}

// ═════════════════════════════════════════════════════════════════════════
// Hoja 4 — Gráficos de temporada. Devuelve las especificaciones de gráficos.
// ═════════════════════════════════════════════════════════════════════════
const COLORES_COLLERAS = ['1F3A5F', '5B9BD5', '8497B0', 'A6A6A6'];
function techo(v) {
    if (!(v > 0)) return 10;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    const paso = v / p <= 2 ? p / 5 : v / p <= 5 ? p / 2 : p;
    return Math.ceil(v / paso) * paso;
}

function escribirHojaGraficos(ws, { datos, ahora = new Date() }) {
    ws.columns = [{ width: 44 }, { width: 20 }, { width: 22 }, { width: 22 }, { width: 13 }, { width: 30 }];
    ws.views = [{ showGridLines: false }];
    const T = datos.T;
    banda(ws, 1, 1, 6, `GRÁFICOS DE TEMPORADA${T ? ' ' + T.nombre : ''}`, { tamano: 14, alto: 32 });
    if (!T) {
        nota(ws, 3, 1, 6, 'No existe una temporada registrada que contenga la fecha de corte; no es posible construir los gráficos de temporada.', { alto: 24, color: 'FF9C0006', cursiva: false });
        return [];
    }
    const rod = datos.rodeos;
    const comp = datos.comparativaColleras;
    const rc = datos.resumenColleras;
    const anterior = rod.temporadaAnterior;
    nota(ws, 2, 1, 6, `Corte deportivo de rodeos: ${fmtFecha(rod.corte)} (temporada anterior a fecha equivalente: ${fmtFecha(rod.corteHistorico)}). Colleras completas consultadas el ${fmtFecha(rc.fecha)}.`, { alto: 18, cursiva: false });

    // 5.1 Resumen ejecutivo
    let r = 4;
    banda(ws, r++, 1, 6, 'RESUMEN EJECUTIVO');
    encabezados(ws, r++, 1, ['Indicador', `Temporada actual (${T.nombre})`, `Temporada anterior (${anterior || '—'})`, 'Diferencia', 'Variación', 'Fecha de corte'], 32);
    const cr = rod.comparacion;
    filaDatos(ws, r++, 1, ['Rodeos realizados acumulados', cr.actual, rod.historicoDisponible ? cr.historico : SIN_DATO_HISTORICO,
        cr.disponible ? cr.diferencia : '—', cr.disponible && cr.variacion_pct !== null ? cr.variacion_pct / 100 : '—',
        `${fmtFecha(rod.corte)} · ${rod.historicoDisponible ? fmtFecha(rod.corteHistorico) : '—'}`],
    { formatos: [null, FMT_ENTERO, FMT_ENTERO, FMT_DIFERENCIA, FMT_VARIACION], alto: 24, alinear: [null, 'center', 'center', 'center', 'center', 'center'] });
    const cc = comp.resumen;
    filaDatos(ws, r++, 1, ['Colleras completas acumuladas (provisional)', valorODash(rc.total), comp.disponible ? cc.historico : SIN_DATO_HISTORICO,
        cc.disponible ? cc.diferencia : '—', cc.disponible && cc.variacion_pct !== null ? cc.variacion_pct / 100 : '—',
        `${fmtFecha(rc.fecha)} · ${comp.disponible && comp.medicion_historica ? fmtFecha(comp.medicion_historica.fecha_medicion) : '—'}`],
    { alterna: true, formatos: [null, FMT_ENTERO, FMT_ENTERO, FMT_DIFERENCIA, FMT_VARIACION], alto: 24, alinear: [null, 'center', 'center', 'center', 'center', 'center'] });
    r++;
    const etiquetaPeriodo = rod.periodoDesde === rod.corte ? fmtFecha(rod.corte) : `${fmtFecha(rod.periodoDesde)} al ${fmtFecha(rod.corte)}`;
    filaDatos(ws, r, 1, [`Rodeos realizados en el fin de semana seleccionado (${etiquetaPeriodo})`, rod.rodeosPeriodo],
        { negrita: true, fondo: AZUL_TOTAL, formatos: [null, FMT_ENTERO], alto: 30, alinear: [null, 'center'] });
    ws.getCell(r, 2).font = { bold: true, size: 12, color: { argb: NAVY } };
    r += 2;
    const notas = [
        `Colleras completas: ${NOTA_PROVISIONAL} ${textoMedicionHistorica(comp)}`,
        `Rodeos realizados: rodeos activos desde el inicio de la temporada (${fmtFecha(T.inicio)}) hasta el corte, sin rodeos anulados, sin datos de prueba y sin rodeos programados posteriores al corte (mismos criterios del Informe de Gestión). La temporada anterior se mide a la fecha equivalente (mismo día de la semana).`
    ];
    if (!rod.historicoDisponible) notas.push(`Rodeos: ${SIN_DATO_HISTORICO} (no hay registros históricos de la temporada ${anterior || 'anterior'}).`);
    if (datos.periodo.advertencia) notas.push(datos.periodo.advertencia);
    for (const t of notas) nota(ws, r++, 1, 6, t, { alto: 30 });

    // ── Posiciones de gráficos (columna A, apilados) y datos auxiliares debajo ──
    const filaG1 = r + 1;                    // 0-based para el ancla = fila Excel - 1
    const G1 = { ancho: 640, alto: 340 }, G2 = { ancho: 980, alto: 400 }, G3 = { ancho: 980, alto: 430 };
    const filaG2 = filaG1 + Math.ceil(G1.alto / 20) + 2;
    const filaG3 = filaG2 + Math.ceil(G2.alto / 20) + 2;
    r = filaG3 + Math.ceil(G3.alto / 20) + 3;

    banda(ws, r++, 1, 6, 'DATOS DE LOS GRÁFICOS (se recalculan en cada descarga)');
    r++;
    // Tabla del gráfico 1
    nota(ws, r++, 1, 6, 'Gráfico 1 — Acumulado por temporada a fecha equivalente', { alto: 18, cursiva: false, color: NAVY });
    const filaEncG1 = r;
    encabezados(ws, r++, 1, ['Indicador', `Temporada ${T.nombre}`, `Temporada ${anterior || 'anterior'}`], 22);
    const g1Filas = [
        ['Rodeos realizados', cr.actual, rod.historicoDisponible ? cr.historico : null],
        ['Colleras completas', rc.total, comp.disponible ? cc.historico : null]
    ];
    g1Filas.forEach((f, i) => filaDatos(ws, r++, 1, f.map(v => (v === null ? '' : v)), { alterna: i % 2 === 1, formatos: [null, FMT_ENTERO, FMT_ENTERO] }));
    const graficos = [];
    const maxG1 = Math.max(...g1Filas.flatMap(f => [f[1], f[2]]).filter(v => typeof v === 'number'), 0);
    graficos.push({
        tipo: 'barras', nombre: 'Gráfico 1', titulo: 'ACUMULADO POR TEMPORADA A FECHA EQUIVALENTE',
        anclaje: { col: 0, fila: filaG1, ancho: G1.ancho, alto: G1.alto },
        categorias: { ref: ref(HOJA_GRAFICOS, 1, filaEncG1 + 1, 1, filaEncG1 + 2), valores: g1Filas.map(f => f[0]) },
        series: [
            { nombre: `Temporada ${T.nombre}`, nombreRef: ref(HOJA_GRAFICOS, 2, filaEncG1), ref: ref(HOJA_GRAFICOS, 2, filaEncG1 + 1, 2, filaEncG1 + 2), valores: g1Filas.map(f => f[1]), color: '1F3A5F' },
            { nombre: `Temporada ${anterior || 'anterior'}`, nombreRef: ref(HOJA_GRAFICOS, 3, filaEncG1), ref: ref(HOJA_GRAFICOS, 3, filaEncG1 + 1, 3, filaEncG1 + 2), valores: g1Filas.map(f => f[2]), color: '9DC3E6' }
        ],
        etiquetas: { sz: 1100, b: true, color: '8B0000' },
        ejeY: { max: techo(maxG1 * 1.15) }
    });
    r++;

    // Tabla del gráfico 2 (curva acumulativa de rodeos)
    nota(ws, r++, 1, 6, 'Gráfico 2 — Curva acumulativa de rodeos (cierre de cada fin de semana)', { alto: 18, cursiva: false, color: NAVY });
    const filaEncG2 = r;
    encabezados(ws, r++, 1, ['Fecha de cierre', `Temporada ${T.nombre}`, 'Fecha equivalente temporada anterior', `Temporada ${anterior || 'anterior'}`], 32);
    const puntos = datos.series.rodeos;
    puntos.forEach((p, i) => filaDatos(ws, r++, 1, [serialExcel(p.fecha), p.actual, p.fecha_historica ? serialExcel(p.fecha_historica) : '', rod.historicoDisponible ? p.historico : ''],
        { alterna: i % 2 === 1, formatos: [FMT_FECHA, FMT_ENTERO, FMT_FECHA, FMT_ENTERO], alinear: ['center', 'center', 'center', 'center'] }));
    if (puntos.length > 0) {
        const n = puntos.length, f1 = filaEncG2 + 1, f2 = filaEncG2 + n;
        const valoresAct = puntos.map(p => p.actual);
        const valoresHist = puntos.map(p => (rod.historicoDisponible ? p.historico : null));
        const maxY = techo(Math.max(...valoresAct, ...valoresHist.filter(v => v !== null), 0) * 1.1);
        const etiquetas = [{ clave: 'act', xFrac: 1, yFrac: 1 - valoresAct[n - 1] / maxY }];
        if (rod.historicoDisponible) etiquetas.push({ clave: 'hist', xFrac: 1, yFrac: 1 - valoresHist[n - 1] / maxY });
        const dy = distribuirEtiquetas(etiquetas);
        const series = [{ nombre: `Temporada ${T.nombre}`, nombreRef: ref(HOJA_GRAFICOS, 2, filaEncG2), ref: ref(HOJA_GRAFICOS, 2, f1, 2, f2), valores: valoresAct, color: '1F3A5F', ancho: 2.75, etiquetas: [{ idx: n - 1, dy: dy.get('act') }] }];
        if (rod.historicoDisponible) {
            series.push({ nombre: `Temporada ${anterior}`, nombreRef: ref(HOJA_GRAFICOS, 4, filaEncG2), ref: ref(HOJA_GRAFICOS, 4, f1, 4, f2), valores: valoresHist, color: '8497B0', ancho: 2.25, etiquetas: [{ idx: n - 1, dy: dy.get('hist') }] });
        }
        graficos.push({
            tipo: 'lineas', nombre: 'Gráfico 2', titulo: 'CURVA ACUMULATIVA DE RODEOS',
            anclaje: { col: 0, fila: filaG2, ancho: G2.ancho, alto: G2.alto },
            categorias: { ref: ref(HOJA_GRAFICOS, 1, f1, 1, f2), valores: puntos.map(p => serialExcel(p.fecha)) },
            series,
            ejeX: { min: serialExcel(puntos[0].fecha), max: serialExcel(puntos[n - 1].fecha) + 21, unidadDias: 14 },
            ejeY: { max: maxY }
        });
    }
    r++;

    // Tablas del gráfico 3 (colleras completas por temporada, alineadas por fecha equivalente)
    nota(ws, r++, 1, 6, 'Gráfico 3 — Colleras completas acumuladas por temporada (mediciones reales, alineadas por fecha equivalente)', { alto: 18, cursiva: false, color: NAVY });
    const temporadas = datos.series.colleras;
    const todasX = temporadas.flatMap(t => t.puntos.map(p => serialExcel(p.fecha_equivalente)));
    const todasY = temporadas.flatMap(t => t.puntos.map(p => p.valor));
    const seriesG3 = [];
    const bloques = [];
    temporadas.forEach((t, i) => {
        const filaNombre = r;
        ws.mergeCells(r, 1, r, 4);
        const c = ws.getCell(r, 1);
        c.value = `Temporada ${t.temporada}`;
        c.font = { bold: true, color: { argb: NAVY } };
        c.fill = relleno(AZUL_TOTAL);
        r++;
        encabezados(ws, r++, 1, ['Fecha equivalente (eje del gráfico)', 'Fecha real de la medición', 'Colleras completas', 'Origen'], 30);
        const f1 = r;
        t.puntos.forEach((p, j) => filaDatos(ws, r++, 1, [serialExcel(p.fecha_equivalente), serialExcel(p.fecha), p.valor,
            p.fuente === 'en_vivo' ? 'Fuente oficial en vivo' : p.fuente === 'snapshot' ? 'Registro del sistema' : 'Histórico confirmado'],
        { alterna: j % 2 === 1, formatos: [FMT_FECHA, FMT_FECHA, FMT_ENTERO], alinear: ['center', 'center', 'center'] }));
        const f2 = r - 1;
        bloques.push({ t, filaNombre, f1, f2, color: COLORES_COLLERAS[Math.min(i, COLORES_COLLERAS.length - 1)] });
        r++;
    });
    if (bloques.length > 0) {
        const minX = Math.min(...todasX) - 7, maxX = Math.max(...todasX) + 28;
        const maxY = techo(Math.max(...todasY, 0) * 1.1);
        const etiquetas = bloques.map(b => {
            const ult = b.t.puntos[b.t.puntos.length - 1];
            return { clave: b.t.temporada, xFrac: (serialExcel(ult.fecha_equivalente) - minX) / (maxX - minX), yFrac: 1 - ult.valor / maxY };
        });
        const dy = distribuirEtiquetas(etiquetas);
        for (const b of bloques) {
            seriesG3.push({
                nombre: `Temporada ${b.t.temporada}`, nombreRef: ref(HOJA_GRAFICOS, 1, b.filaNombre),
                xRef: ref(HOJA_GRAFICOS, 1, b.f1, 1, b.f2), x: b.t.puntos.map(p => serialExcel(p.fecha_equivalente)),
                yRef: ref(HOJA_GRAFICOS, 3, b.f1, 3, b.f2), y: b.t.puntos.map(p => p.valor),
                color: b.color, ancho: b.t.actual ? 3 : 2,
                etiquetas: [{ idx: b.t.puntos.length - 1, dy: dy.get(b.t.temporada) }]
            });
        }
        graficos.push({
            tipo: 'dispersion', nombre: 'Gráfico 3', titulo: 'COLLERAS COMPLETAS ACUMULADAS POR TEMPORADA',
            anclaje: { col: 0, fila: filaG3, ancho: G3.ancho, alto: G3.alto },
            series: seriesG3,
            ejeX: { min: minX, max: maxX, unidadDias: 14 },
            ejeY: { max: maxY }
        });
    } else {
        nota(ws, r++, 1, 6, 'Sin mediciones reales de colleras completas disponibles para graficar.', { alto: 18 });
    }
    return graficos;
}

module.exports = { escribirHojaColleras, escribirHojaGraficos, HOJA_GRAFICOS, NOTA_PROVISIONAL, SIN_DATO_HISTORICO };

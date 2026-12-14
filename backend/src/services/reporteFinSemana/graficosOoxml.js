// ═════════════════════════════════════════════════════════════════════════
// Gráficos NATIVOS y editables de Excel (DrawingML / OOXML) para ExcelJS.
//
// ExcelJS 4.4 no genera gráficos. Este módulo toma el .xlsx ya generado por
// ExcelJS (buffer) y le agrega, en la hoja indicada:
//   xl/charts/chartN.xml, xl/drawings/drawingN.xml (+ _rels), la relación
//   de la hoja hacia el dibujo, el elemento <drawing> de la hoja y los
//   Override de [Content_Types].xml.
// Cada serie se vincula a sus celdas (c:f) y además lleva la caché de
// valores (Excel muestra el gráfico sin recalcular y lo actualiza si se
// editan las celdas).
//
// Tipos soportados: 'barras' (columnas agrupadas), 'lineas' (eje de fechas)
// y 'dispersion' (series con fechas propias, p. ej. curvas alineadas por
// fecha equivalente). Etiquetas de datos por punto (idx) con desplazamiento
// manual opcional para evitar superposiciones.
// ═════════════════════════════════════════════════════════════════════════
const JSZip = require('jszip');

const NS_C = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_XDR = 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing';
const REL_DRAWING = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing';
const REL_CHART = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart';
const CT_DRAWING = 'application/vnd.openxmlformats-officedocument.drawing+xml';
const CT_CHART = 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml';
const EMU_PX = 9525;

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const fmtNum = v => String(Number(v.toPrecision(12)));

// Fecha ISO (YYYY-MM-DD) → número de serie de Excel (sistema 1900).
function serialExcel(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000);
}

// Referencia absoluta a un rango de una hoja: 'Hoja'!$B$3:$B$9
function letraColumna(n) { let s = ''; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; }
function ref(hoja, col1, fila1, col2 = col1, fila2 = fila1) {
    const h = `'${hoja.replace(/'/g, "''")}'`;
    const a = `$${letraColumna(col1)}$${fila1}`, b = `$${letraColumna(col2)}$${fila2}`;
    return a === b ? `${h}!${a}` : `${h}!${a}:${b}`;
}

// ── Fragmentos DrawingML ────────────────────────────────────────────────
const relleno = color => `<a:solidFill><a:srgbClr val="${color}"/></a:solidFill>`;
function txPr({ sz = 900, b = false, color = '404040' } = {}) {
    return `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="${sz}" b="${b ? 1 : 0}">${relleno(color)}</a:defRPr></a:pPr><a:endParaRPr lang="es-CL"/></a:p></c:txPr>`;
}
function titulo(texto) {
    return `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1200" b="1"/></a:pPr>`
        + `<a:r><a:rPr lang="es-CL" sz="1200" b="1">${relleno('1F3A5F')}</a:rPr><a:t>${esc(texto)}</a:t></a:r></a:p></c:rich></c:tx>`
        + `<c:overlay val="0"/></c:title>`;
}
function strRef(f, valores) {
    return `<c:strRef><c:f>${esc(f)}</c:f><c:strCache><c:ptCount val="${valores.length}"/>`
        + valores.map((v, i) => `<c:pt idx="${i}"><c:v>${esc(v)}</c:v></c:pt>`).join('') + `</c:strCache></c:strRef>`;
}
function numRef(f, valores, formato = 'General') {
    return `<c:numRef><c:f>${esc(f)}</c:f><c:numCache><c:formatCode>${esc(formato)}</c:formatCode><c:ptCount val="${valores.length}"/>`
        + valores.map((v, i) => (num(v) === null ? '' : `<c:pt idx="${i}"><c:v>${fmtNum(v)}</c:v></c:pt>`)).join('') + `</c:numCache></c:numRef>`;
}
const SIN_ETIQUETA = '<c:showLegendKey val="0"/><c:showVal val="0"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/>';
const CON_VALOR = '<c:showLegendKey val="0"/><c:showVal val="1"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/>';

// Etiquetas: `todas` (barras) o una lista de puntos [{ idx, dx, dy }]; el resto oculto.
function dLbls({ todas = false, puntos = [], posicion, estilo }) {
    const pos = posicion ? `<c:dLblPos val="${posicion}"/>` : '';
    if (todas) return `<c:dLbls><c:numFmt formatCode="#,##0" sourceLinked="0"/><c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>${txPr(estilo)}${pos}${CON_VALOR}</c:dLbls>`;
    const individuales = puntos.map(p => {
        const layout = (p.dx || p.dy)
            ? `<c:layout><c:manualLayout><c:x val="${fmtNum(p.dx || 0)}"/><c:y val="${fmtNum(p.dy || 0)}"/></c:manualLayout></c:layout>` : '';
        return `<c:dLbl><c:idx val="${p.idx}"/>${layout}<c:numFmt formatCode="#,##0" sourceLinked="0"/><c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>${txPr(estilo)}${pos}${CON_VALOR}</c:dLbl>`;
    }).join('');
    return `<c:dLbls>${individuales}${SIN_ETIQUETA}</c:dLbls>`;
}

const lineaEje = '<c:spPr><a:noFill/><a:ln w="9525">' + relleno('BFBFBF') + '</a:ln></c:spPr>';
const grilla = '<c:majorGridlines><c:spPr><a:ln w="6350">' + relleno('E7ECF2') + '</a:ln></c:spPr></c:majorGridlines>';
function escala({ min, max } = {}) {
    return `<c:scaling><c:orientation val="minMax"/>${num(max) !== null ? `<c:max val="${fmtNum(max)}"/>` : ''}${num(min) !== null ? `<c:min val="${fmtNum(min)}"/>` : ''}</c:scaling>`;
}
function ejeValores({ id, cruce, pos = 'l', min, max, formato = '#,##0', conGrilla = true, unidad, borrar = false }) {
    return `<c:valAx><c:axId val="${id}"/>${escala({ min, max })}<c:delete val="${borrar ? 1 : 0}"/><c:axPos val="${pos}"/>${conGrilla ? grilla : ''}`
        + `<c:numFmt formatCode="${esc(formato)}" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/>`
        + `${lineaEje}${txPr()}<c:crossAx val="${cruce}"/><c:crosses val="autoZero"/><c:crossBetween val="${pos === 'b' ? 'midCat' : 'between'}"/>`
        + `${num(unidad) !== null ? `<c:majorUnit val="${fmtNum(unidad)}"/>` : ''}</c:valAx>`;
}
function ejeCategorias({ id, cruce }) {
    return `<c:catAx><c:axId val="${id}"/>${escala()}<c:delete val="0"/><c:axPos val="b"/><c:numFmt formatCode="General" sourceLinked="0"/>`
        + `<c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/>${lineaEje}${txPr({ sz: 1000, b: true, color: '1F3A5F' })}`
        + `<c:crossAx val="${cruce}"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>`;
}
function ejeFechas({ id, cruce, min, max, formato = 'dd\\/mm', unidadDias }) {
    return `<c:dateAx><c:axId val="${id}"/>${escala({ min, max })}<c:delete val="0"/><c:axPos val="b"/><c:numFmt formatCode="${esc(formato)}" sourceLinked="0"/>`
        + `<c:majorTickMark val="out"/><c:minorTickMark val="none"/><c:tickLblPos val="low"/>${lineaEje}`
        + `<c:txPr><a:bodyPr rot="-2700000" vert="horz"/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="800">${relleno('404040')}</a:defRPr></a:pPr><a:endParaRPr lang="es-CL"/></a:p></c:txPr>`
        + `<c:crossAx val="${cruce}"/><c:crosses val="autoZero"/><c:auto val="0"/><c:lblOffset val="100"/><c:baseTimeUnit val="days"/>`
        + `${num(unidadDias) !== null ? `<c:majorUnit val="${unidadDias}"/><c:majorTimeUnit val="days"/>` : ''}</c:dateAx>`;
}
const leyenda = '<c:legend><c:legendPos val="b"/><c:overlay val="0"/>' + txPr({ sz: 900, color: '404040' }) + '</c:legend>';
function lineaSerie(color, ancho = 2.25) {
    return `<c:spPr><a:ln w="${Math.round(ancho * 12700)}" cap="rnd">${relleno(color)}<a:round/></a:ln></c:spPr>`
        + `<c:marker><c:symbol val="circle"/><c:size val="${ancho >= 2.5 ? 6 : 5}"/><c:spPr>${relleno(color)}<a:ln w="9525">${relleno(color)}</a:ln></c:spPr></c:marker>`;
}

function envolverGrafico(spec, cuerpo) {
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`
        + `<c:chartSpace xmlns:c="${NS_C}" xmlns:a="${NS_A}" xmlns:r="${NS_R}">`
        + `<c:date1904 val="0"/><c:lang val="es-CL"/><c:roundedCorners val="0"/>`
        + `<c:chart>${titulo(spec.titulo)}<c:autoTitleDeleted val="0"/><c:plotArea><c:layout/>${cuerpo}`
        + `<c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr></c:plotArea>${leyenda}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart>`
        + `<c:spPr>${relleno('FFFFFF')}<a:ln w="9525">${relleno('D9DEE6')}</a:ln></c:spPr>`
        + `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr><a:latin typeface="Calibri"/></a:defRPr></a:pPr><a:endParaRPr lang="es-CL"/></a:p></c:txPr>`
        + `</c:chartSpace>`;
}

function xmlBarras(spec) {
    const ser = spec.series.map((s, i) => `<c:ser><c:idx val="${i}"/><c:order val="${i}"/><c:tx>${strRef(s.nombreRef, [s.nombre])}</c:tx>`
        + `<c:spPr>${relleno(s.color)}</c:spPr><c:invertIfNegative val="0"/>`
        + dLbls({ todas: true, posicion: 'outEnd', estilo: spec.etiquetas })
        + `<c:cat>${strRef(spec.categorias.ref, spec.categorias.valores)}</c:cat><c:val>${numRef(s.ref, s.valores, '#,##0')}</c:val></c:ser>`).join('');
    return envolverGrafico(spec, `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>${ser}`
        + `<c:gapWidth val="80"/><c:overlap val="-5"/><c:axId val="5001"/><c:axId val="5002"/></c:barChart>`
        + ejeCategorias({ id: 5001, cruce: 5002 }) + ejeValores({ id: 5002, cruce: 5001, min: 0, max: spec.ejeY && spec.ejeY.max, conGrilla: true }));
}

function xmlLineas(spec) {
    const ser = spec.series.map((s, i) => `<c:ser><c:idx val="${i}"/><c:order val="${i}"/><c:tx>${strRef(s.nombreRef, [s.nombre])}</c:tx>`
        + lineaSerie(s.color, s.ancho)
        + dLbls({ puntos: s.etiquetas || [], posicion: 'r', estilo: { sz: 1000, b: true, color: s.colorEtiqueta || s.color } })
        + `<c:cat>${numRef(spec.categorias.ref, spec.categorias.valores, 'dd\\/mm\\/yyyy')}</c:cat><c:val>${numRef(s.ref, s.valores, '#,##0')}</c:val><c:smooth val="0"/></c:ser>`).join('');
    return envolverGrafico(spec, `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${ser}<c:marker val="1"/><c:axId val="6001"/><c:axId val="6002"/></c:lineChart>`
        + ejeFechas({ id: 6001, cruce: 6002, min: spec.ejeX && spec.ejeX.min, max: spec.ejeX && spec.ejeX.max, unidadDias: spec.ejeX && spec.ejeX.unidadDias })
        + ejeValores({ id: 6002, cruce: 6001, min: 0, max: spec.ejeY && spec.ejeY.max }));
}

function xmlDispersion(spec) {
    const ser = spec.series.map((s, i) => `<c:ser><c:idx val="${i}"/><c:order val="${i}"/><c:tx>${strRef(s.nombreRef, [s.nombre])}</c:tx>`
        + lineaSerie(s.color, s.ancho)
        + dLbls({ puntos: s.etiquetas || [], posicion: 'r', estilo: { sz: 1000, b: true, color: s.colorEtiqueta || s.color } })
        + `<c:xVal>${numRef(s.xRef, s.x, 'dd\\/mm\\/yyyy')}</c:xVal><c:yVal>${numRef(s.yRef, s.y, '#,##0')}</c:yVal><c:smooth val="0"/></c:ser>`).join('');
    return envolverGrafico(spec, `<c:scatterChart><c:scatterStyle val="lineMarker"/><c:varyColors val="0"/>${ser}<c:axId val="7001"/><c:axId val="7002"/></c:scatterChart>`
        + ejeValores({ id: 7001, cruce: 7002, pos: 'b', min: spec.ejeX.min, max: spec.ejeX.max, formato: 'dd\\/mm', conGrilla: false, unidad: spec.ejeX.unidadDias })
            .replace('<c:tickLblPos val="nextTo"/>', '<c:tickLblPos val="low"/>')
        + ejeValores({ id: 7002, cruce: 7001, min: 0, max: spec.ejeY && spec.ejeY.max }));
}

function xmlGrafico(spec) {
    if (spec.tipo === 'barras') return xmlBarras(spec);
    if (spec.tipo === 'lineas') return xmlLineas(spec);
    if (spec.tipo === 'dispersion') return xmlDispersion(spec);
    throw new Error(`Tipo de gráfico no soportado: ${spec.tipo}`);
}

// ── Distribución de etiquetas finales (evita superposiciones) ───────────
// etiquetas: [{ clave, xFrac (0..1 en el área de trazado), yFrac (0 = arriba, 1 = abajo) }]
// Devuelve Map clave → dy (fracción del alto del GRÁFICO, positiva hacia abajo).
function distribuirEtiquetas(etiquetas, { separacionMinima = 0.07, distanciaX = 0.12, altoPlot = 0.62 } = {}) {
    const res = new Map(etiquetas.map(e => [e.clave, 0]));
    const pendientes = [...etiquetas].sort((a, b) => a.xFrac - b.xFrac);
    const grupos = [];
    for (const e of pendientes) {
        const g = grupos.find(gr => gr.some(o => Math.abs(o.xFrac - e.xFrac) <= distanciaX));
        if (g) g.push(e); else grupos.push([e]);
    }
    for (const g of grupos) {
        if (g.length < 2) continue;
        const orden = [...g].sort((a, b) => a.yFrac - b.yFrac);
        const pos = orden.map(e => e.yFrac * altoPlot);
        for (let i = 1; i < pos.length; i++) if (pos[i] - pos[i - 1] < separacionMinima) pos[i] = pos[i - 1] + separacionMinima;
        // Recentrar el grupo sobre su posición original promedio.
        const desplazamiento = (orden.reduce((s, e) => s + e.yFrac * altoPlot, 0) - pos.reduce((s, p) => s + p, 0)) / pos.length;
        orden.forEach((e, i) => res.set(e.clave, Number((pos[i] + desplazamiento - e.yFrac * altoPlot).toFixed(4))));
    }
    return res;
}

// ── Inyección en el paquete .xlsx ───────────────────────────────────────
function rutaHoja(workbookXml, relsXml, nombreHoja) {
    const reHoja = /<sheet\b[^>]*>/g;
    let m;
    while ((m = reHoja.exec(workbookXml))) {
        const nombre = /\bname="([^"]*)"/.exec(m[0]);
        const rid = /\br:id="([^"]*)"/.exec(m[0]);
        const desesc = s => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
        if (nombre && rid && desesc(nombre[1]) === nombreHoja) {
            const rel = new RegExp(`<Relationship\\b[^>]*\\bId="${rid[1]}"[^>]*>`).exec(relsXml);
            const target = rel && /\bTarget="([^"]*)"/.exec(rel[0]);
            if (!target) break;
            const t = target[1].replace(/^\//, '');
            return t.startsWith('xl/') ? t : `xl/${t}`;
        }
    }
    throw new Error(`No se encontró la hoja "${nombreHoja}" en el libro generado.`);
}

function siguienteLibre(zip, prefijo, extension) {
    let n = 1;
    while (zip.file(`${prefijo}${n}${extension}`)) n++;
    return n;
}

function anclaXml(spec, idx, rid) {
    const a = spec.anclaje;
    return `<xdr:oneCellAnchor><xdr:from><xdr:col>${a.col}</xdr:col><xdr:colOff>${(a.offX || 0) * EMU_PX}</xdr:colOff><xdr:row>${a.fila}</xdr:row><xdr:rowOff>${(a.offY || 0) * EMU_PX}</xdr:rowOff></xdr:from>`
        + `<xdr:ext cx="${a.ancho * EMU_PX}" cy="${a.alto * EMU_PX}"/>`
        + `<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${idx + 2}" name="${esc(spec.nombre || `Gráfico ${idx + 1}`)}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>`
        + `<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="${NS_C}">`
        + `<c:chart xmlns:c="${NS_C}" r:id="${rid}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:oneCellAnchor>`;
}

// Orden de elementos de CT_Worksheet posteriores a <drawing> (el dibujo va antes del primero presente).
const POSTERIORES_A_DRAWING = ['legacyDrawing', 'legacyDrawingHF', 'drawingHF', 'picture', 'oleObjects', 'controls', 'webPublishItems', 'tableParts', 'extLst'];

async function inyectarGraficos(buffer, { hoja, graficos }) {
    if (!graficos || graficos.length === 0) return buffer;
    const zip = await JSZip.loadAsync(buffer);
    const leer = async (ruta) => {
        const f = zip.file(ruta);
        if (!f) throw new Error(`El libro generado no contiene ${ruta}.`);
        return f.async('string');
    };
    const rutaSheet = rutaHoja(await leer('xl/workbook.xml'), await leer('xl/_rels/workbook.xml.rels'), hoja);
    let sheetXml = await leer(rutaSheet);
    if (/<drawing\b/.test(sheetXml)) throw new Error(`La hoja "${hoja}" ya tiene un dibujo; no se pueden agregar los gráficos.`);

    const nDrawing = siguienteLibre(zip, 'xl/drawings/drawing', '.xml');
    let nChart = siguienteLibre(zip, 'xl/charts/chart', '.xml');
    const relsDrawing = [];
    const anclas = [];
    const overrides = [`<Override PartName="/xl/drawings/drawing${nDrawing}.xml" ContentType="${CT_DRAWING}"/>`];
    graficos.forEach((spec, i) => {
        const nombre = `chart${nChart++}.xml`;
        zip.file(`xl/charts/${nombre}`, xmlGrafico(spec));
        relsDrawing.push(`<Relationship Id="rId${i + 1}" Type="${REL_CHART}" Target="../charts/${nombre}"/>`);
        overrides.push(`<Override PartName="/xl/charts/${nombre}" ContentType="${CT_CHART}"/>`);
        anclas.push(anclaXml(spec, i, `rId${i + 1}`));
    });
    zip.file(`xl/drawings/drawing${nDrawing}.xml`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`
        + `<xdr:wsDr xmlns:xdr="${NS_XDR}" xmlns:a="${NS_A}" xmlns:r="${NS_R}">${anclas.join('')}</xdr:wsDr>`);
    zip.file(`xl/drawings/_rels/drawing${nDrawing}.xml.rels`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`
        + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relsDrawing.join('')}</Relationships>`);

    // Relación hoja → dibujo (se crea o se amplía el .rels de la hoja).
    const partes = rutaSheet.split('/');
    const rutaRelsHoja = `${partes.slice(0, -1).join('/')}/_rels/${partes[partes.length - 1]}.rels`;
    let relsHoja = zip.file(rutaRelsHoja) ? await leer(rutaRelsHoja)
        : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`;
    let nRel = 1;
    while (new RegExp(`\\bId="rId${nRel}"`).test(relsHoja)) nRel++;
    const ridDrawing = `rId${nRel}`;
    relsHoja = relsHoja.replace('</Relationships>', `<Relationship Id="${ridDrawing}" Type="${REL_DRAWING}" Target="../drawings/drawing${nDrawing}.xml"/></Relationships>`);
    zip.file(rutaRelsHoja, relsHoja);

    if (!/xmlns:r="/.test(sheetXml.slice(0, sheetXml.indexOf('>', sheetXml.indexOf('<worksheet')) + 1))) {
        sheetXml = sheetXml.replace(/<worksheet\b/, `<worksheet xmlns:r="${NS_R}"`);
    }
    const elemento = `<drawing r:id="${ridDrawing}"/>`;
    const posterior = POSTERIORES_A_DRAWING.map(t => sheetXml.indexOf(`<${t}`)).filter(i => i >= 0).sort((a, b) => a - b)[0];
    sheetXml = posterior !== undefined
        ? sheetXml.slice(0, posterior) + elemento + sheetXml.slice(posterior)
        : sheetXml.replace('</worksheet>', `${elemento}</worksheet>`);
    zip.file(rutaSheet, sheetXml);

    let ct = await leer('[Content_Types].xml');
    ct = ct.replace('</Types>', `${overrides.join('')}</Types>`);
    zip.file('[Content_Types].xml', ct);

    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

module.exports = { inyectarGraficos, xmlGrafico, distribuirEtiquetas, serialExcel, ref, letraColumna };

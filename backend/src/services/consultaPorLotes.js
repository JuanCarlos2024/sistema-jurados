// ═════════════════════════════════════════════════════════════════════════
// consultaPorLotes.js — consultas Supabase con filtro `.in(columna, ids)`
// sobre listas de IDs que CRECEN durante la temporada.
//
// Incidente 2026-11-25 (simulación de Propuesta de Designación): PostgREST
// devuelve la consulta completa en la cabecera `Content-Location`. Con ~390
// UUIDs en un `.in()`, las cabeceras de la RESPUESTA superan los 16 KB que
// acepta Node (UND_ERR_HEADERS_OVERFLOW) y la consulta falla con "TypeError:
// fetch failed", aunque Supabase la haya respondido 200. La solución es
// acotar el tamaño de cada consulta (lotes), NO ampliar el límite de
// cabeceras de Node ni los tiempos de espera.
//
// Garantías:
//   · IDs normalizados: sin null/undefined/'' y sin duplicados (se conserva
//     el orden de primera aparición).
//   · Lista vacía → [] sin ninguna consulta.
//   · Lotes de como máximo `tamanoLote` IDs (150 por defecto: ~5,6 KB de
//     URL, lejos del límite), consultados en SECUENCIA por defecto; con
//     `concurrencia` > 1 (Release 5) varios lotes en paralelo, acotados
//     además por el tope global del proceso (ver mapConcurrente).
//   · Paginación dentro de cada lote: dividir IDs no garantiza recuperar
//     todas las filas (una relación 1→N puede devolver más filas que IDs, y
//     PostgREST corta en `max_rows`). Cada lote se pide por páginas de
//     `tamanoPagina` (900, mismo tamaño que el resto del proyecto, por debajo
//     del max_rows=1000 de Supabase) hasta recibir una página incompleta.
//     `ordenarPor` (columna ÚNICA) hace la paginación determinista.
//   · Sin truncamiento silencioso: el límite efectivo de la API (max_rows)
//     se verificó en producción el 2026-11-25 = 1000 filas por respuesta
//     (pedir 5000 devuelve 1000). Si alguien lo bajara por debajo de 900,
//     una página recortada parecería "la última". Por eso la primera página
//     de cada lote pide count=exact y, al terminar el lote, se exige
//     filas recuperadas === total; si no, se lanza un error.
//   · Todo o nada: si falla cualquier lote o página se lanza un error y no
//     se devuelve ningún resultado parcial.
// ═════════════════════════════════════════════════════════════════════════

const TAMANO_LOTE_IDS = 150;
const TAMANO_PAGINA = 900;

function normalizarIds(ids) {
    const vistos = new Set();
    const salida = [];
    for (const id of (ids || [])) {
        if (id === null || id === undefined || id === '') continue;
        if (vistos.has(id)) continue;
        vistos.add(id);
        salida.push(id);
    }
    return salida;
}

function dividirEnLotes(ids, tamanoLote = TAMANO_LOTE_IDS) {
    if (!Number.isInteger(tamanoLote) || tamanoLote < 1) throw new Error('tamanoLote inválido');
    const lotes = [];
    for (let i = 0; i < ids.length; i += tamanoLote) lotes.push(ids.slice(i, i + tamanoLote));
    return lotes;
}

// ─── Tope GLOBAL de tareas paralelas (todo el proceso) ────────────────────
// Los límites de cada llamada (4 lotes, 12 personas…) son POR PETICIÓN: con
// varios usuarios a la vez la concurrencia se suma (20 peticiones × 25 =
// 500 consultas en curso contra la API). Este cupo, compartido por todas las
// peticiones del proceso, acota ese total. Cola FIFO: nadie queda postergado.
//   · Solo aplica a lecturas EN PARALELO (limite > 1); las secuenciales
//     funcionan exactamente igual que antes y nunca esperan cupo.
//   · Sin bloqueos mutuos: una tarea que ya tiene cupo y vuelve a usar
//     mapConcurrente (paralelismo anidado) NO pide otro cupo (AsyncLocalStorage).
//   · El cupo se libera siempre (finally), también ante errores.
const { AsyncLocalStorage } = require('async_hooks');
const LIMITE_GLOBAL_PARALELO = Math.max(1, parseInt(process.env.LIMITE_GLOBAL_CONSULTAS_PARALELAS, 10) || 24);
const conCupo = new AsyncLocalStorage();
const cupo = { libres: LIMITE_GLOBAL_PARALELO, cola: [], maxEnUso: 0 };
function adquirirCupo() {
    if (cupo.libres > 0) {
        cupo.libres--;
        cupo.maxEnUso = Math.max(cupo.maxEnUso, LIMITE_GLOBAL_PARALELO - cupo.libres);
        return Promise.resolve();
    }
    return new Promise((r) => cupo.cola.push(r));     // el cupo se traspasa al liberar
}
function liberarCupo() {
    const siguiente = cupo.cola.shift();
    if (siguiente) siguiente(); else cupo.libres++;
}
function estadoCupoGlobal() {
    return { limite: LIMITE_GLOBAL_PARALELO, enUso: LIMITE_GLOBAL_PARALELO - cupo.libres, enCola: cupo.cola.length, maxEnUso: cupo.maxEnUso };
}
function reiniciarMaxCupoGlobal() { cupo.maxEnUso = LIMITE_GLOBAL_PARALELO - cupo.libres; }

// Release 5 (rendimiento): ejecuta fn sobre items con a lo más `limite`
// promesas en curso y devuelve los resultados EN EL MISMO ORDEN de items.
// Ante el primer error deja de iniciar trabajo nuevo y lo propaga (todo o nada);
// las tareas que ya estaban en curso terminan (no quedan consultas sueltas)
// y sus resultados se descartan.
async function mapConcurrente(items, limite, fn) {
    const n = Math.max(1, Math.min(Number.isInteger(limite) ? limite : 1, items.length || 1));
    const usarCupo = n > 1 && !conCupo.getStore();
    const ejecutar = usarCupo
        ? async (item, i) => { await adquirirCupo(); try { return await conCupo.run(true, () => fn(item, i)); } finally { liberarCupo(); } }
        : fn;
    const resultados = new Array(items.length);
    let siguiente = 0, fallo = null;
    async function trabajador() {
        while (fallo === null && siguiente < items.length) {
            const i = siguiente++;
            try { resultados[i] = await ejecutar(items[i], i); }
            catch (e) { if (fallo === null) fallo = e; }
        }
    }
    await Promise.all(Array.from({ length: n }, trabajador));
    if (fallo !== null) throw fallo;
    return resultados;
}

class ErrorConsultaPorLotes extends Error {
    constructor(mensaje, { lote, totalLotes, offset }) {
        super(mensaje);
        this.name = 'ErrorConsultaPorLotes';
        this.lote = lote;
        this.totalLotes = totalLotes;
        this.offset = offset;
    }
}

// @param opciones.construirConsulta  (opcionesSelect) => query builder NUEVO
//        de Supabase, con from/select y TODOS los filtros originales
//        (eq/neq/...), sin `.in()` ni `.range()` — se agregan acá para cada
//        lote/página. DEBE pasar `opcionesSelect` como segundo argumento de
//        `.select(columnas, opcionesSelect)` (count=exact en la 1.ª página).
// @param opciones.columna            columna del filtro `.in()`.
// @param opciones.ids                lista de IDs (puede tener duplicados/vacíos).
// @param opciones.ordenarPor         columna única para paginación determinista (opcional).
// @returns Promise<Array> todas las filas de todos los lotes.
// @throws  ErrorConsultaPorLotes con el mensaje original de Supabase.
// @param opciones.concurrencia       lotes consultados en paralelo (Release 5;
//        por defecto 1 = en secuencia, comportamiento anterior). El resultado
//        se arma SIEMPRE en el orden de los lotes, sea cual sea la concurrencia.
async function seleccionarPorLotes({
    construirConsulta, columna, ids, ordenarPor = null,
    tamanoLote = TAMANO_LOTE_IDS, tamanoPagina = TAMANO_PAGINA, concurrencia = 1
}) {
    if (typeof construirConsulta !== 'function') throw new Error('construirConsulta debe ser una función');
    if (!columna) throw new Error('columna es requerida');
    if (!Number.isInteger(tamanoPagina) || tamanoPagina < 1) throw new Error('tamanoPagina inválido');

    const unicos = normalizarIds(ids);
    if (unicos.length === 0) return [];

    const lotes = dividirEnLotes(unicos, tamanoLote);
    // Release 4: con columna de orden única, una fila repetida entre páginas
    // (datos modificados durante la lectura) se informa como error — mismo
    // criterio que seleccionarPaginado; antes se devolvía duplicada.
    const claves = ordenarPor ? new Set() : null;
    const porLote = await mapConcurrente(lotes, concurrencia, async (_lote, i) => {
        const filas = [];
        let offset = 0;
        let totalEsperado = null;
        let recuperadas = 0;
        while (true) {
            // Primera página: count=exact (total del filtro, sin el corte de
            // max_rows) para detectar truncamiento silencioso al final del lote.
            let q = construirConsulta(offset === 0 ? { count: 'exact' } : undefined).in(columna, lotes[i]);
            if (ordenarPor) q = q.order(ordenarPor, { ascending: true });
            const { data, error, count } = await q.range(offset, offset + tamanoPagina - 1);
            if (error) {
                throw new ErrorConsultaPorLotes(error.message || String(error), { lote: i + 1, totalLotes: lotes.length, offset });
            }
            if (offset === 0 && typeof count === 'number') totalEsperado = count;
            const pagina = data || [];
            for (const f of pagina) {
                if (claves) {
                    const clave = f?.[ordenarPor];
                    if (clave !== undefined) {
                        if (claves.has(clave)) {
                            throw new ErrorConsultaPorLotes('Los datos cambiaron durante la lectura por lotes (fila repetida); intente nuevamente', { lote: i + 1, totalLotes: lotes.length, offset });
                        }
                        claves.add(clave);
                    }
                }
                filas.push(f);
            }
            recuperadas += pagina.length;
            if (pagina.length < tamanoPagina) break;
            offset += tamanoPagina;
        }
        // Defensa ante una futura baja de max_rows en la API de Supabase por
        // debajo de `tamanoPagina`: una página "incompleta" por recorte del
        // servidor cortaría el bucle sin error. Se compara con el total real.
        if (totalEsperado !== null && recuperadas !== totalEsperado) {
            throw new ErrorConsultaPorLotes(
                `Resultado incompleto: se recuperaron ${recuperadas} de ${totalEsperado} filas (posible límite de filas de la API menor a ${tamanoPagina})`,
                { lote: i + 1, totalLotes: lotes.length, offset }
            );
        }
        return filas;
    });
    return porLote.flat();
}

// ─── seleccionarPaginado — consulta SIN `.in()` cuyo volumen crece con el
// período (p. ej. asignaciones de un año). Sin paginar, PostgREST corta en
// max_rows (1000) y el resto se pierde SIN error. Mismas garantías que
// seleccionarPorLotes: páginas de `tamanoPagina`, orden determinista por una
// columna ÚNICA (obligatoria aquí: sin ella, las páginas pueden solaparse),
// count=exact en la primera página y verificación final (recuperadas ===
// total). Además, como el orden es por una clave única, si una página
// repite una clave ya recibida (datos insertados/borrados durante la
// lectura desplazaron las páginas) se lanza un error en vez de devolver
// filas duplicadas u omitidas.
// @param opciones.construirConsulta  (opcionesSelect) => query builder NUEVO
//        con from/select(columnas, opcionesSelect) y TODOS los filtros.
// @param opciones.ordenarPor         columna única (p. ej. 'id'), incluida en el select.
// @returns Promise<Array> todas las filas.
async function seleccionarPaginado({ construirConsulta, ordenarPor, tamanoPagina = TAMANO_PAGINA }) {
    if (typeof construirConsulta !== 'function') throw new Error('construirConsulta debe ser una función');
    if (!ordenarPor) throw new Error('ordenarPor (columna única) es requerido para paginar de forma determinista');
    if (!Number.isInteger(tamanoPagina) || tamanoPagina < 1) throw new Error('tamanoPagina inválido');

    const filas = [];
    const claves = new Set();
    let offset = 0;
    let totalEsperado = null;
    while (true) {
        const { data, error, count } = await construirConsulta(offset === 0 ? { count: 'exact' } : undefined)
            .order(ordenarPor, { ascending: true })
            .range(offset, offset + tamanoPagina - 1);
        if (error) {
            throw new ErrorConsultaPorLotes(error.message || String(error), { lote: 1, totalLotes: 1, offset });
        }
        if (offset === 0 && typeof count === 'number') totalEsperado = count;
        const pagina = data || [];
        for (const f of pagina) {
            const clave = f?.[ordenarPor];
            if (clave === undefined) {
                throw new ErrorConsultaPorLotes(`La columna de orden "${ordenarPor}" debe incluirse en el select`, { lote: 1, totalLotes: 1, offset });
            }
            if (claves.has(clave)) {
                throw new ErrorConsultaPorLotes('Los datos cambiaron durante la lectura paginada (fila repetida); intente nuevamente', { lote: 1, totalLotes: 1, offset });
            }
            claves.add(clave);
            filas.push(f);
        }
        if (pagina.length < tamanoPagina) break;
        offset += tamanoPagina;
    }
    if (totalEsperado !== null && filas.length !== totalEsperado) {
        throw new ErrorConsultaPorLotes(
            `Resultado incompleto: se recuperaron ${filas.length} de ${totalEsperado} filas (posible límite de filas de la API menor a ${tamanoPagina} o datos modificados durante la lectura)`,
            { lote: 1, totalLotes: 1, offset }
        );
    }
    return filas;
}

// ─── seleccionarPorCursor — paginación por clave (keyset), Release 4 ──────
// Alternativa a seleccionarPaginado para lecturas largas: en vez de
// `range(offset)` pide "las siguientes N filas con columna > último valor
// leído", ordenado por esa columna ÚNICA. Garantías:
//   · cada fila que exista durante TODA la lectura se lee exactamente una vez,
//     aunque se inserten o borren otras filas entre páginas (con offset, un
//     borrado desplaza las páginas y una fila puede quedar sin leer);
//   · sin repetidos por construcción (la clave avanza estrictamente);
//   · NO es una fotografía transaccional: una fila insertada o borrada
//     durante la lectura puede o no aparecer, y dos tablas leídas por
//     separado no comparten un mismo instante. Para cálculos que exijan
//     consistencia total corresponde una función SQL (RPC) en una sola
//     transacción.
//   · count=exact en la 1.ª consulta; si al terminar el total difiere, se
//     informa el error (posible límite de filas o datos modificados).
// Requisitos: `columna` única, comparable con `gt` (uuid/texto/número) e
// incluida en el select; construirConsulta(opc) sin .order/.range/.limit.
async function seleccionarPorCursor({ construirConsulta, columna = 'id', tamanoPagina = TAMANO_PAGINA }) {
    if (typeof construirConsulta !== 'function') throw new Error('construirConsulta debe ser una función');
    if (!Number.isInteger(tamanoPagina) || tamanoPagina < 1) throw new Error('tamanoPagina inválido');
    const filas = [];
    let ultimo = null;
    let totalEsperado = null;
    for (let pagina = 0; ; pagina++) {
        let q = construirConsulta(pagina === 0 ? { count: 'exact' } : undefined);
        if (ultimo !== null) q = q.gt(columna, ultimo);
        const { data, error, count } = await q.order(columna, { ascending: true }).limit(tamanoPagina);
        if (error) throw new ErrorConsultaPorLotes(error.message || String(error), { lote: 1, totalLotes: 1, offset: filas.length });
        if (pagina === 0 && typeof count === 'number') totalEsperado = count;
        const datos = data || [];
        for (const f of datos) {
            const clave = f?.[columna];
            if (clave === undefined) throw new ErrorConsultaPorLotes(`La columna de cursor "${columna}" debe incluirse en el select`, { lote: 1, totalLotes: 1, offset: filas.length });
            const avanza = (typeof clave === 'number' && typeof ultimo === 'number') ? clave > ultimo : String(clave) > String(ultimo);
            if (ultimo !== null && !avanza) {
                throw new ErrorConsultaPorLotes('El cursor no avanzó (orden inconsistente); intente nuevamente', { lote: 1, totalLotes: 1, offset: filas.length });
            }
            ultimo = clave;
            filas.push(f);
        }
        if (datos.length < tamanoPagina) break;
    }
    if (totalEsperado !== null && filas.length !== totalEsperado) {
        throw new ErrorConsultaPorLotes(
            `Resultado incompleto: se recuperaron ${filas.length} de ${totalEsperado} filas (posible límite de filas de la API menor a ${tamanoPagina} o datos modificados durante la lectura)`,
            { lote: 1, totalLotes: 1, offset: filas.length }
        );
    }
    return filas;
}

module.exports = {
    mapConcurrente, estadoCupoGlobal, reiniciarMaxCupoGlobal, LIMITE_GLOBAL_PARALELO,
    seleccionarPorLotes, seleccionarPaginado, seleccionarPorCursor, normalizarIds, dividirEnLotes, ErrorConsultaPorLotes,
    TAMANO_LOTE_IDS, TAMANO_PAGINA
};

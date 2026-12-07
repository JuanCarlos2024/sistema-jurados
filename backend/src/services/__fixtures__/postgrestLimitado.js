// PostgREST EN MEMORIA con los límites reales de producción (solo pruebas).
// Incidentes 2026-11-25 / 2026-12-02:
//   · un `.in()` de más de `maxIdsIn` IDs falla como en producción
//     ("TypeError: fetch failed": cabeceras > 16 KB en Node / URL > ~28 KB → 400);
//   · una respuesta nunca trae más de `maxRows` filas, SIN error (max_rows=1000);
//   · `neq` excluye NULL, igual que `col <> valor` en SQL;
//   · relaciones embebidas: `tabla!inner(...)` (filtra) y `tabla(...)` (left join)
//     para `rodeos` y `usuarios_pagados`;
//   · count=exact, single/maybeSingle y fallos inyectables por tabla/llamada.
// `%texto%` sin distinguir mayúsculas (como ILIKE).
function patronIlike(p) {
    const esc = String(p).split('%').map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    return new RegExp('^' + esc + '$', 'i');
}
// Divide "a.eq.1,b.in.(x,y)" por comas de primer nivel (no dentro de paréntesis).
function dividirOr(expr) {
    const partes = []; let prof = 0, act = '';
    for (const ch of String(expr)) {
        if (ch === '(') prof++;
        if (ch === ')') prof--;
        if (ch === ',' && prof === 0) { partes.push(act); act = ''; } else act += ch;
    }
    if (act) partes.push(act);
    return partes;
}

function crearPostgrestLimitado(tablas, { maxRows = 1000, maxIdsIn = 390, fallarEn = null } = {}) {
    const consultas = [];
    const indices = {};
    const porId = (t) => (indices[t] = indices[t] || new Map((tablas[t] || []).map(f => [f.id, f])));
    const EMBEBIBLES = { rodeos: 'rodeo_id', usuarios_pagados: 'usuario_pagado_id' };

    function from(tabla) {
        const st = { filtros: [], embeds: [], orden: [], rango: null, contar: false, overflow: false, maxIn: 0, unico: null };
        const valor = (fila, col) => {
            const [a, b] = col.split('.');
            return b !== undefined ? fila[a]?.[b] : fila[col];
        };
        const b = {
            select(cols, opts) {
                for (const [emb, fk] of Object.entries(EMBEBIBLES)) {
                    const m = new RegExp(emb + '(!inner)?\\(').exec(cols || '');
                    if (m) st.embeds.push({ emb, fk, inner: !!m[1] });
                }
                st.contar = !!(opts && opts.count === 'exact');
                return b;
            },
            eq(c, v) { st.filtros.push(f => valor(f, c) === v); return b; },
            neq(c, v) { st.filtros.push(f => { const x = valor(f, c); return x !== null && x !== undefined && x !== v; }); return b; },
            gte(c, v) { st.filtros.push(f => valor(f, c) >= v); return b; },
            gt(c, v) { st.filtros.push(f => valor(f, c) > v); return b; },
            lte(c, v) { st.filtros.push(f => valor(f, c) <= v); return b; },
            in(c, vals) {
                st.maxIn = Math.max(st.maxIn, vals.length);
                if (vals.length > maxIdsIn) st.overflow = true;
                const s = new Set(vals); st.filtros.push(f => s.has(valor(f, c))); return b;
            },
            // Release 3: filtros usados por los filtros de Rodeos. Las listas en
            // `not in` / `or(... in.(…))` cuentan para el límite como un `.in()`.
            is(c, v) { st.filtros.push(f => (valor(f, c) ?? null) === v); return b; },
            ilike(c, patron) { const re = patronIlike(patron); st.filtros.push(f => re.test(String(valor(f, c) ?? ''))); return b; },
            not(c, op, lista) {
                if (op !== 'in') throw new Error('fixture: not() solo soporta "in"');
                const vals = String(lista).replace(/^\(|\)$/g, '').split(',').filter(Boolean);
                st.maxIn = Math.max(st.maxIn, vals.length);
                if (vals.length > maxIdsIn) st.overflow = true;
                const s = new Set(vals); st.filtros.push(f => !s.has(valor(f, c))); return b;
            },
            or(expr) {
                const conds = dividirOr(expr).map(t => {
                    const m = /^([\w.]+)\.(eq|is|ilike|in)\.(.*)$/.exec(t);
                    if (!m) throw new Error('fixture: condición or() no soportada: ' + t);
                    const [, col, op, v] = m;
                    if (op === 'eq') return f => String(valor(f, col)) === v;
                    if (op === 'is') return f => (valor(f, col) ?? null) === (v === 'null' ? null : v);
                    if (op === 'ilike') { const re = patronIlike(v); return f => re.test(String(valor(f, col) ?? '')); }
                    const vals = v.replace(/^\(|\)$/g, '').split(',').filter(Boolean);
                    st.maxIn = Math.max(st.maxIn, vals.length);
                    if (vals.length > maxIdsIn) st.overflow = true;
                    const s = new Set(vals); return f => s.has(valor(f, col));
                });
                st.filtros.push(f => conds.some(fn => fn(f))); return b;
            },
            order(c, o) { st.orden.push({ c, asc: !(o && o.ascending === false) }); return b; },
            range(a, z) { st.rango = [a, z]; return b; },
            limit(n) { st.rango = [0, n - 1]; return b; },
            single() { st.unico = 'single'; return b; },
            maybeSingle() { st.unico = 'maybe'; return b; },
            then(resolve, reject) {
                const n = consultas.push({ tabla, maxIn: st.maxIn, rango: st.rango });
                const falla = (m) => Promise.resolve({ data: null, error: { message: m } }).then(resolve, reject);
                if (st.overflow) return falla('TypeError: fetch failed');
                if (fallarEn && fallarEn(tabla, n)) return falla('TypeError: fetch failed');
                let filas = (tablas[tabla] || []).map(f => {
                    const copia = { ...f };
                    for (const e of st.embeds) copia[e.emb] = porId(e.emb).get(f[e.fk]) || null;
                    return copia;
                });
                for (const e of st.embeds) if (e.inner) filas = filas.filter(f => f[e.emb]);
                filas = filas.filter(f => st.filtros.every(fn => fn(f)));
                if (st.orden.length) {
                    filas.sort((x, y) => {
                        for (const o of st.orden) {
                            const a = String(x[o.c] ?? ''), c = String(y[o.c] ?? '');
                            if (a !== c) return (a < c ? -1 : 1) * (o.asc ? 1 : -1);
                        }
                        return 0;
                    });
                }
                if (st.unico) {
                    if (filas.length > 1) return falla('JSON object requested, multiple (or no) rows returned');
                    if (!filas.length) return st.unico === 'maybe'
                        ? Promise.resolve({ data: null, error: null }).then(resolve, reject)
                        : Promise.resolve({ data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } }).then(resolve, reject);
                    return Promise.resolve({ data: filas[0], error: null }).then(resolve, reject);
                }
                const total = filas.length;
                const [a, z] = st.rango || [0, Infinity];
                filas = filas.slice(a, Math.min(z + 1, a + maxRows));           // corte SILENCIOSO por max_rows
                return Promise.resolve({ data: filas, error: null, count: st.contar ? total : null }).then(resolve, reject);
            }
        };
        return b;
    }
    return { from, consultas, rpc: () => Promise.resolve({ data: null, error: { message: 'rpc no disponible en el fixture' } }) };
}

module.exports = { crearPostgrestLimitado };

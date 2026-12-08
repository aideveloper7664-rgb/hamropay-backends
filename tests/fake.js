// Minimal in-memory Supabase stand-in for tests (async with tiny random delays so parallel requests interleave).
const tables = {};
const delay = () => new Promise((r) => setTimeout(r, Math.random() * 3));
function builder(name) {
  const q = { op: 'select', filters: [], patch: null, rows: null, single: false, orders: [], range: null, lim: null };
  const run = async () => {
    await delay();
    const t = (tables[name] = tables[name] || []);
    const match = (r) => q.filters.every(([k, v, kind]) => {
      const a = r[k];
      if (kind === 'gte') return String(a) >= String(v);
      if (kind === 'gt') return a != null && String(a) > String(v);
      if (kind === 'lt') return a != null && String(a) < String(v);
      if (kind === 'lte') return a != null && String(a) <= String(v);
      if (kind === 'in') return v.map(String).includes(String(a));
      if (kind === 'neq') return String(a) !== String(v);
      return String(a) === String(v);
    });
    if (q.op === 'select') {
      let d = t.filter(match).map((r) => ({ ...r }));
      for (const [col, asc] of [...q.orders].reverse()) d.sort((x, y) => (String(x[col]) < String(y[col]) ? -1 : String(x[col]) > String(y[col]) ? 1 : 0) * (asc ? 1 : -1));
      const total = d.length;
      if (q.range) d = d.slice(q.range[0], q.range[1] + 1); else if (q.lim != null) d = d.slice(0, q.lim);
      return { data: q.single ? d[0] || null : d, count: total, error: null };
    }
    if (q.op === 'update') { const hit = t.filter(match); hit.forEach((r) => Object.assign(r, q.patch)); return { data: q.single ? (hit[0] ? { ...hit[0] } : null) : hit.map((r) => ({ ...r })), error: null }; }
    if (q.op === 'upsert') {
      const out = q.rows.map((row) => { const ks = String(q.conflict || 'id').split(','); const ex = t.find((r) => ks.every((k) => r[k] === row[k])); if (ex) { Object.assign(ex, row); return { ...ex }; } const n = { ...row }; t.push(n); return { ...n }; });
      return { data: q.single ? out[0] : out, error: null };
    }
    if (q.op === 'insert') { const out = q.rows.map((r) => { const n = { id: Math.random().toString(36).slice(2), ...r }; t.push(n); return { ...n }; }); return { data: q.single ? out[0] : out, error: null }; }
    if (q.op === 'delete') { tables[name] = t.filter((r) => !match(r)); return { data: null, error: null }; }
  };
  const api = {
    select(c, o) { if (o && o.count) q.count = true; return api; }, eq(k, v) { q.filters.push([k, v]); return api; }, gte(k, v) { q.filters.push([k, v, 'gte']); return api; },
    in(k, v) { q.filters.push([k, v, 'in']); return api; }, neq(k, v) { q.filters.push([k, v, 'neq']); return api; }, lt(k, v) { q.filters.push([k, v, 'lt']); return api; }, lte(k, v) { q.filters.push([k, v, 'lte']); return api; }, gt(k, v) { q.filters.push([k, v, 'gt']); return api; }, is() { return api; },
    update(p) { q.op = 'update'; q.patch = p; return api; }, insert(r) { q.op = 'insert'; q.rows = Array.isArray(r) ? r : [r]; return api; },
    upsert(r, o) { q.op = 'upsert'; q.rows = Array.isArray(r) ? r : [r]; q.conflict = o && o.onConflict; return api; },
    delete() { q.op = 'delete'; return api; }, limit(n) { q.lim = n; return api; }, order(c, o) { q.orders.push([c, !(o && o.ascending === false)]); return api; }, range(a, b) { q.range = [a, b]; return api; },
    maybeSingle() { q.single = true; return api; }, single() { q.single = true; return api; },
    then(res, rej) { return run().then(res, rej); }
  };
  return api;
}
module.exports = { from: builder, tables, auth: {} };

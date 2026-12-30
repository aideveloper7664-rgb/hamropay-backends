// Database admin accounts + full-data admin API
//
//   POST /admin/auth/login            admin login (DB admin, bcrypt)         -> JWT (12h)
//   GET  /admin/auth/me
//   POST /admin/auth/change-password
//   GET/POST/PATCH /admin/admins      admin accounts manage
//   GET  /admin/data/tables           saari tables + row count
//   GET  /admin/data/:table           list (limit/offset/order/dir/filter/q)
//   GET/POST/PATCH/DELETE /admin/data/:table[/:id]   read / edit / delete
//   POST /admin/data/merchants/:id/reset-password
//
// Har write admin_audit_log me likhta hai. Secrets (password hash, Gmail app password,
// Paytm merchant key) kabhi response ya audit log me plain nahi aate.
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const supabase = require('../config/supabase');
const { dbAdminMiddleware } = require('../middleware/auth');

const router = express.Router();

// ---------- config ----------
// Jin tables ko admin padh/edit kar sakta hai. readonly = sirf padhna.
const TABLES = {
  merchants: {},
  wallets: {},
  hamro_credits: {},
  hamro_bonus: {},
  credit_transactions: {},
  transactions: {},
  withdrawals: {},
  orders: {},
  payment_links: {},
  checkout_sessions: {},
  cashier_accounts: {},
  settings: {},
  plans: {},
  plan_overrides: {},
  platform_settings: {},
  merchant_plans: {},
  merchant_webhooks: {},
  developer_settings: {},
  billing_orders: {},
  stores: {},
  store_products: {},
  store_orders: {},
  platform_account: {},
  promo_codes: {},
  promo_usage: {},
  referrals: {},
  admin_audit_log: { readonly: true }
};

// In columns ki value kabhi bahar nahi jaati, aur inhe generic API se likha nahi ja sakta
const SECRET_COLUMNS = ['password', 'gmail_app_password', 'paytm_merchant_key'];
const MASK = '••••••••';
const COL_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const MAX_LIMIT = 200;
const MIN_PASSWORD = 10;

// ---------- helpers ----------
const ok = (res, data, extra = {}) => res.json({ success: true, data, ...extra });
const fail = (res, code, message, extra = {}) => res.status(code).json({ success: false, message, ...extra });

const clientIp = (req) => (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim();

function maskRow(row) {
  if (!row || typeof row !== 'object') return row;
  const out = { ...row };
  for (const c of SECRET_COLUMNS) if (c in out && out[c] !== null && out[c] !== '') out[c] = MASK;
  return out;
}

function getTable(req, res) {
  const name = String(req.params.table || '');
  const cfg = Object.prototype.hasOwnProperty.call(TABLES, name) ? TABLES[name] : null;
  if (!cfg) { fail(res, 404, `Unknown table "${name}"`); return null; }
  return { name, ...cfg };
}

function pkOf(req) {
  const pk = String(req.query.pk || 'id');
  return COL_RE.test(pk) ? pk : null;
}

// Primary key khud pata karo: ?pk= diya ho to wahi, warna table ka "id" (na ho to merchant_id/key/code/name)
async function resolvePk(req, table) {
  if (req.query.pk) return pkOf(req);
  try {
    const { data } = await supabase.from(table).select('*').limit(1);
    const keys = data && data[0] ? Object.keys(data[0]) : [];
    if (!keys.length || keys.includes('id')) return 'id';
    return ['merchant_id', 'key', 'code', 'name'].find((k) => keys.includes(k)) || 'id';
  } catch { return 'id'; }
}

const same = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);

async function audit(req, action, table, rowId, before, after) {
  try {
    const { error } = await supabase.from('admin_audit_log').insert([{
      admin_id: req.admin.aid,
      admin_email: req.admin.email,
      action,
      table_name: table,
      row_id: rowId === undefined || rowId === null ? null : String(rowId),
      before_data: before ? maskRow(before) : null,
      after_data: after ? maskRow(after) : null,
      ip: clientIp(req)
    }]);
    if (error) throw error;
    return true;
  } catch (e) {
    console.error('[admin] audit log failed:', e && e.message);
    return false;
  }
}

// ---------- login rate limit (in-memory) ----------
const attempts = new Map();   // key -> { count, resetAt }
const MAX_ATTEMPTS = 5;
const WINDOW_MS = 15 * 60 * 1000;

function limited(key) {
  const a = attempts.get(key);
  if (!a) return false;
  if (Date.now() > a.resetAt) { attempts.delete(key); return false; }
  return a.count >= MAX_ATTEMPTS;
}
function recordFail(key) {
  const a = attempts.get(key);
  if (!a || Date.now() > a.resetAt) attempts.set(key, { count: 1, resetAt: Date.now() + WINDOW_MS });
  else a.count += 1;
  if (attempts.size > 2000) { for (const k of attempts.keys()) { attempts.delete(k); if (attempts.size < 1000) break; } }
}

const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);   // email na mile tab bhi same time lage

const signToken = (admin) => jwt.sign(
  { aid: admin.id, email: admin.email, role: 'admin' },
  process.env.JWT_SECRET,
  { expiresIn: '12h' }
);

const publicAdmin = (a) => ({
  id: a.id, email: a.email, name: a.name || null, is_active: a.is_active,
  last_login_at: a.last_login_at || null, created_at: a.created_at
});

const strongEnough = (p) => typeof p === 'string' && p.length >= MIN_PASSWORD && p.length <= 200;

// ======================= AUTH =======================
router.post('/auth/login', async (req, res) => {
  try {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    const password = String((req.body && req.body.password) || '');
    if (!email || !password) return fail(res, 400, 'Email and password required');

    const key = `${clientIp(req)}|${email}`;
    if (limited(key)) return fail(res, 429, 'Too many failed attempts. Try again in 15 minutes.');

    const { data: admin, error } = await supabase
      .from('admins').select('*').eq('email', email).maybeSingle();
    if (error) throw error;

    const valid = await bcrypt.compare(password, admin ? admin.password_hash : DUMMY_HASH);
    if (!admin || !valid || !admin.is_active) {
      recordFail(key);
      return fail(res, 401, 'Invalid admin credentials');
    }

    attempts.delete(key);
    await supabase.from('admins').update({ last_login_at: new Date().toISOString() }).eq('id', admin.id);
    return ok(res, { token: signToken(admin), admin: publicAdmin(admin) }, { message: 'Admin login successful' });
  } catch (err) {
    console.error('[admin/login]', err && err.message);
    return fail(res, 500, 'Login failed');
  }
});

router.get('/auth/me', dbAdminMiddleware, async (req, res) => {
  const { data: admin } = await supabase.from('admins').select('*').eq('id', req.admin.aid).maybeSingle();
  return ok(res, admin ? publicAdmin(admin) : null);
});

router.post('/auth/change-password', dbAdminMiddleware, async (req, res) => {
  try {
    const { current_password, new_password } = req.body || {};
    if (!strongEnough(new_password)) return fail(res, 400, `New password must be at least ${MIN_PASSWORD} characters`);
    const { data: admin } = await supabase.from('admins').select('*').eq('id', req.admin.aid).maybeSingle();
    if (!admin || !(await bcrypt.compare(String(current_password || ''), admin.password_hash))) {
      return fail(res, 401, 'Current password is incorrect');
    }
    const hash = await bcrypt.hash(new_password, 10);
    const { error } = await supabase.from('admins').update({ password_hash: hash }).eq('id', admin.id);
    if (error) throw error;
    await audit(req, 'admin_change_password', 'admins', admin.id, null, null);
    return ok(res, null, { message: 'Password changed' });
  } catch (err) {
    return fail(res, 500, err.message);
  }
});

// ======================= ADMIN ACCOUNTS =======================
router.get('/admins', dbAdminMiddleware, async (req, res) => {
  const { data, error } = await supabase.from('admins').select('*').order('created_at', { ascending: true });
  if (error) return fail(res, 500, error.message);
  return ok(res, (data || []).map(publicAdmin));
});

router.post('/admins', dbAdminMiddleware, async (req, res) => {
  try {
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    const name = req.body && req.body.name ? String(req.body.name).slice(0, 100) : null;
    const password = req.body && req.body.password;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(res, 400, 'Valid email required');
    if (!strongEnough(password)) return fail(res, 400, `Password must be at least ${MIN_PASSWORD} characters`);

    const { data: exists } = await supabase.from('admins').select('id').eq('email', email).maybeSingle();
    if (exists) return fail(res, 400, 'Admin with this email already exists');

    const { data, error } = await supabase.from('admins')
      .insert([{ email, name, password_hash: await bcrypt.hash(password, 10), is_active: true }]).select('*').single();
    if (error) throw error;
    await audit(req, 'admin_create', 'admins', data.id, null, { id: data.id, email, name });
    return ok(res, publicAdmin(data));
  } catch (err) {
    return fail(res, 500, err.message);
  }
});

router.patch('/admins/:id', dbAdminMiddleware, async (req, res) => {
  try {
    const patch = {};
    const b = req.body || {};
    if (b.name !== undefined) patch.name = b.name ? String(b.name).slice(0, 100) : null;
    if (b.is_active !== undefined) {
      if (req.params.id === req.admin.aid && b.is_active === false) return fail(res, 400, 'You cannot disable your own account');
      patch.is_active = !!b.is_active;
    }
    if (b.password !== undefined) {
      if (!strongEnough(b.password)) return fail(res, 400, `Password must be at least ${MIN_PASSWORD} characters`);
      patch.password_hash = await bcrypt.hash(b.password, 10);
    }
    if (!Object.keys(patch).length) return fail(res, 400, 'Nothing to update');

    const { data, error } = await supabase.from('admins').update(patch).eq('id', req.params.id).select('*').maybeSingle();
    if (error) throw error;
    if (!data) return fail(res, 404, 'Admin not found');
    await audit(req, 'admin_update', 'admins', data.id, null, { fields: Object.keys(patch).map((k) => (k === 'password_hash' ? 'password' : k)) });
    return ok(res, publicAdmin(data));
  } catch (err) {
    return fail(res, 500, err.message);
  }
});

// ======================= DATA =======================
router.get('/data/tables', dbAdminMiddleware, async (req, res) => {
  const names = Object.keys(TABLES);
  const counts = await Promise.all(names.map(async (t) => {
    const { count, error } = await supabase.from(t).select('*', { count: 'exact', head: true });
    return { table: t, readonly: !!TABLES[t].readonly, rows: error ? null : count, missing: !!error && isMissingErr(error) && error.code !== '42703', error: error ? error.message : undefined };
  }));
  return ok(res, counts);
});

const OPS = { eq: 'eq', neq: 'neq', gt: 'gt', gte: 'gte', lt: 'lt', lte: 'lte', like: 'like', ilike: 'ilike', is: 'is', in: 'in' };

function applyFilters(q, req) {
  const raw = [].concat(req.query.filter || []);
  for (const f of raw) {
    const m = String(f).match(/^([a-z_][a-z0-9_]*):([a-z]+):(.*)$/s);
    if (!m || !OPS[m[2]]) throw new Error(`Bad filter "${f}". Use column:op:value (ops: ${Object.keys(OPS).join(', ')})`);
    const [, col, op, val] = m;
    if (op === 'is') q = q.is(col, val === 'null' ? null : val === 'true');
    else if (op === 'in') q = q.in(col, val.split(',').filter(Boolean));
    else q = q[OPS[op]](col, val);
  }
  if (req.query.q) {
    const cols = String(req.query.search_cols || '').split(',').filter((c) => COL_RE.test(c));
    if (!cols.length) throw new Error('search_cols required with q (comma separated column names)');
    const term = String(req.query.q).replace(/[,()%*\\]/g, ' ').trim();
    if (term) q = q.or(cols.map((c) => `${c}.ilike.%${term}%`).join(','));
  }
  return q;
}

router.get('/data/:table', dbAdminMiddleware, async (req, res) => {
  const t = getTable(req, res); if (!t) return;
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), MAX_LIMIT);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const dir = String(req.query.dir || 'desc').toLowerCase() === 'asc';
    const order = req.query.order ? String(req.query.order) : 'created_at';
    if (!COL_RE.test(order)) return fail(res, 400, 'Bad order column');

    const run = (withOrder) => {
      let q = supabase.from(t.name).select('*', { count: 'exact' });
      q = applyFilters(q, req);
      if (withOrder) q = q.order(order, { ascending: dir });
      return q.range(offset, offset + limit - 1);
    };

    let { data, error, count } = await run(true);
    const colMissing = (e) => !!e && (e.code === '42703' || /column .* does not exist|Could not find the '.*' column/i.test(e.message || ''));
    if (colMissing(error)) ({ data, error, count } = await run(false));   // sort column (created_at) missing in this DB
    if (error && isMissingErr(error) && !colMissing(error)) {
      return ok(res, [], { total: 0, limit, offset, missing_table: true, warning: `Table "${t.name}" is not in your database. Health Check page → SQL se bana sakte ho.` });
    }
    if (colMissing(error)) return ok(res, [], { total: 0, limit, offset, warning: `Filter/column missing in "${t.name}": ${error.message}` });
    if (error) return fail(res, 400, error.message);
    return ok(res, (data || []).map(maskRow), { total: count, limit, offset });
  } catch (err) {
    return fail(res, 400, err.message);
  }
});

router.get('/data/:table/:id', dbAdminMiddleware, async (req, res) => {
  const t = getTable(req, res); if (!t) return;
  const pk = await resolvePk(req, t.name); if (!pk) return fail(res, 400, 'Bad pk');
  const { data, error } = await supabase.from(t.name).select('*').eq(pk, req.params.id).maybeSingle();
  if (error) return fail(res, 400, error.message);
  if (!data) return fail(res, 404, 'Row not found');
  return ok(res, maskRow(data));
});

function cleanBody(body, res, { forUpdate }) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) { fail(res, 400, 'JSON object body required'); return null; }
  const out = {};
  for (const [k, v] of Object.entries(body)) {
    if (!COL_RE.test(k)) { fail(res, 400, `Bad column name "${k}"`); return null; }
    if (SECRET_COLUMNS.includes(k)) {
      if (forUpdate && v === MASK) continue;   // panel poori row bhejta hai: masked value ignore (badli nahi)
      fail(res, 400, `"${k}" cannot be edited here${k === 'password' ? ' (use reset-password)' : ''}`); return null;
    }
    out[k] = v;
  }
  if (!Object.keys(out).length && !forUpdate) { fail(res, 400, 'No fields provided'); return null; }
  return out;
}

router.post('/data/:table', dbAdminMiddleware, async (req, res) => {
  const t = getTable(req, res); if (!t) return;
  if (t.readonly) return fail(res, 403, `"${t.name}" is read-only`);
  const row = cleanBody(req.body, res, { forUpdate: false }); if (!row) return;
  const { data, error } = await supabase.from(t.name).insert([row]).select('*').single();
  if (error) return fail(res, 400, error.message);
  const logged = await audit(req, 'insert', t.name, data && data.id, null, data);
  return ok(res, maskRow(data), logged ? {} : { audit_warning: 'Change saved but audit log failed (run the admin SQL).' });
});

router.patch('/data/:table/:id', dbAdminMiddleware, async (req, res) => {
  const t = getTable(req, res); if (!t) return;
  if (t.readonly) return fail(res, 403, `"${t.name}" is read-only`);
  const pk = await resolvePk(req, t.name); if (!pk) return fail(res, 400, 'Bad pk');
  const sent = cleanBody(req.body, res, { forUpdate: true }); if (!sent) return;

  const { data: before, error: e1 } = await supabase.from(t.name).select('*').eq(pk, req.params.id).maybeSingle();
  if (e1) return fail(res, 400, e1.message);
  if (!before) return fail(res, 404, 'Row not found');

  // Sirf asli badlav bhejo: id / jo value same hai wo skip (poori row bhejne par bhi chale)
  const patch = {};
  for (const [k, v] of Object.entries(sent)) {
    if (k === pk || k === 'id') continue;
    if (k in before && same(v, before[k])) continue;
    patch[k] = v;
  }
  if (!Object.keys(patch).length) return ok(res, maskRow(before), { message: 'No changes to save', changed: [] });

  const { data, error } = await supabase.from(t.name).update(patch).eq(pk, req.params.id).select('*').maybeSingle();
  if (error) return fail(res, 400, error.message);
  if (!data) return fail(res, 409, 'Update did not apply (row not found or blocked by database). Nothing was changed.');
  const logged = await audit(req, 'update', t.name, req.params.id, before, data);
  return ok(res, maskRow(data), { message: 'Saved', changed: Object.keys(patch), ...(logged ? {} : { audit_warning: 'Change saved but audit log failed (run the admin SQL).' }) });
});

// ---------- delete helpers ----------
const isMissingErr = (e) => !!e && (e.code === '42P01' || e.code === 'PGRST205' || e.code === '42703' || /does not exist|schema cache|Could not find/i.test(String(e.message || '')));
// Everything that belongs to a merchant (children first). Used by "delete with all related data".
const MERCHANT_CHILDREN = ['developer_settings', 'webhook_deliveries', 'merchant_webhooks', 'transactions', 'orders', 'store_orders', 'store_products', 'stores', 'checkout_sessions', 'payment_links',
  'cashier_accounts', 'credit_transactions', 'hamro_credits', 'hamro_bonus', 'wallets', 'withdrawals', 'billing_orders', 'promo_usage', 'referrals', 'merchant_plans',
  'daily_summaries', 'used_utrs', 'backup_notices', 'backup_snapshots', 'email_otps'];
// Rows in other tables that point at this row: cleared (set null / deleted) when the admin chooses "force".
const NULL_REFS = { plans: [['merchant_plans', 'plan_id']], orders: [['transactions', 'order_id']], payment_links: [['checkout_sessions', 'link_id']] };
const CHILD_REFS = { stores: [['store_products', 'store_id'], ['store_orders', 'store_id']] };

async function wipeBy(table, col, val) {
  const { error } = await supabase.from(table).delete().eq(col, val);
  if (error && !isMissingErr(error)) throw error;
}
async function nullBy(table, col, val) {
  const { error } = await supabase.from(table).update({ [col]: null }).eq(col, val);
  if (error && !isMissingErr(error)) throw error;
}
function niceDeleteError(error) {
  if (error && (error.code === '23503' || /foreign key|violates/i.test(error.message || ''))) {
    const m = String(error.message || '').match(/table "([^"]+)"/);
    return `Is row se jude hue data ke wajah se delete nahi ho paya${m ? ` (table: ${m[1]})` : ''}. "Force delete" se related rows bhi hat jayenge.`;
  }
  return error ? error.message : 'Delete failed';
}

async function deleteOne(t, pk, id, force) {
  if (force) {
    if (t.name === 'merchants') for (const c of MERCHANT_CHILDREN) await wipeBy(c, 'merchant_id', id);
    for (const [tb, col] of (NULL_REFS[t.name] || [])) await nullBy(tb, col, id);
    for (const [tb, col] of (CHILD_REFS[t.name] || [])) await wipeBy(tb, col, id);
  }
  return supabase.from(t.name).delete().eq(pk, id);
}

router.delete('/data/:table/:id', dbAdminMiddleware, async (req, res) => {
  const t = getTable(req, res); if (!t) return;
  if (t.readonly) return fail(res, 403, `"${t.name}" is read-only`);
  if (req.query.confirm !== 'yes') return fail(res, 400, 'Add ?confirm=yes to delete (this cannot be undone)');
  const pk = await resolvePk(req, t.name); if (!pk) return fail(res, 400, 'Bad pk');
  const force = req.query.force === 'yes' || req.query.cascade === 'yes';

  const { data: before, error: e1 } = await supabase.from(t.name).select('*').eq(pk, req.params.id).maybeSingle();
  if (e1) return fail(res, 400, e1.message);
  if (!before) return fail(res, 404, 'Row not found');

  try {
    const { error } = await deleteOne(t, pk, req.params.id, force);
    if (error) return fail(res, force ? 400 : 409, niceDeleteError(error), { can_force: !force, code: error.code });
  } catch (e) { return fail(res, 400, niceDeleteError(e), { can_force: !force }); }
  const logged = await audit(req, force ? 'delete_force' : 'delete', t.name, req.params.id, before, null);
  return ok(res, null, { message: 'Deleted', ...(logged ? {} : { audit_warning: 'Deleted but audit log failed (run the admin SQL).' }) });
});

// Many rows at once: { ids:[...], pk?:'id', force?:true }
router.post('/data/:table/bulk-delete', dbAdminMiddleware, async (req, res) => {
  const t = getTable(req, res); if (!t) return;
  if (t.readonly) return fail(res, 403, `"${t.name}" is read-only`);
  const b = req.body || {};
  const ids = Array.isArray(b.ids) ? b.ids.map(String).filter(Boolean).slice(0, 500) : [];
  if (!ids.length) return fail(res, 400, 'ids[] required (max 500)');
  if (b.confirm !== 'yes') return fail(res, 400, 'confirm:"yes" required');
  const pk = b.pk ? (COL_RE.test(String(b.pk)) ? String(b.pk) : null) : await resolvePk({ query: {} }, t.name);
  if (!pk) return fail(res, 400, 'Bad pk');
  let done = 0; const failed = [];
  for (const id of ids) {
    try {
      const { error } = await deleteOne(t, pk, id, !!b.force);
      if (error) failed.push({ id, message: niceDeleteError(error) }); else done += 1;
    } catch (e) { failed.push({ id, message: niceDeleteError(e) }); }
  }
  await audit(req, 'bulk_delete', t.name, null, { ids, force: !!b.force }, { deleted: done, failed: failed.length });
  return ok(res, { deleted: done, failed }, { message: `${done} deleted${failed.length ? `, ${failed.length} failed` : ''}` });
});

// Empty a whole table. Needs the exact table name as confirmation. { confirm:"<table>", force?:true }
router.post('/data/:table/clear', dbAdminMiddleware, async (req, res) => {
  const t = getTable(req, res); if (!t) return;
  if (t.readonly) return fail(res, 403, `"${t.name}" is read-only`);
  const b = req.body || {};
  if (b.confirm !== t.name) return fail(res, 400, `Type the table name "${t.name}" to confirm`);
  if (['merchants', 'settings', 'platform_settings', 'platform_account'].includes(t.name) && b.force !== true) return fail(res, 400, `"${t.name}" is sensitive: send force:true to really empty it`);
  const pk = await resolvePk({ query: {} }, t.name);
  let done = 0, firstErr = null;
  for (let guard = 0; guard < 400; guard++) {
    const { data, error } = await supabase.from(t.name).select(pk).limit(500);
    if (error) { firstErr = error; break; }
    if (!data || !data.length) break;
    let progressed = 0;
    for (const r of data) {
      const { error: de } = await deleteOne(t, pk, r[pk], !!b.force).catch((e) => ({ error: e }));
      if (de) { firstErr = firstErr || de; } else progressed += 1;
    }
    done += progressed;
    if (!progressed) break;
    if (data.length < 500 && progressed === data.length) break;
  }
  await audit(req, 'clear_table', t.name, null, null, { deleted: done });
  if (firstErr && !done) return fail(res, 409, niceDeleteError(firstErr), { can_force: !b.force });
  return ok(res, { deleted: done, error: firstErr ? niceDeleteError(firstErr) : null }, { message: `${done} rows deleted${firstErr ? ' (some rows could not be deleted: ' + niceDeleteError(firstErr) + ')' : ''}` });
});

// ---------- merchant actions ----------
// Give / change a plan properly: merchant_plans (what the app reads) + merchants (mirror), with an expiry.
router.post('/data/merchants/:id/plan', dbAdminMiddleware, async (req, res) => {
  try {
    const P = require('../services/plans.service');
    const b = req.body || {};
    const name = String(b.plan || '').toUpperCase();
    const plan = P.PLANS[name];
    if (!plan) return fail(res, 400, `Unknown plan. Use one of: ${P.ORDER.join(', ')}`);
    const { data: m } = await supabase.from('merchants').select('id,email').eq('id', req.params.id).maybeSingle();
    if (!m) return fail(res, 404, 'Merchant not found');
    const days = b.lifetime ? 36500 : Math.min(Math.max(parseInt(b.days, 10) || 30, 1), 36500);
    const expires = plan.price > 0 ? new Date(Date.now() + days * 864e5).toISOString() : null;
    const { data: before } = await supabase.from('merchant_plans').select('*').eq('merchant_id', m.id).maybeSingle();
    const fields = { plan_name: name, expires_at: expires, links_used: 0, withdrawals_used: 0, cycle_started_at: new Date().toISOString() };
    const { data: pr } = await supabase.from('plans').select('id').eq('name', name).maybeSingle();
    if (pr) fields.plan_id = pr.id;
    let error;
    if (before) ({ error } = await supabase.from('merchant_plans').update(fields).eq('merchant_id', m.id));
    else ({ error } = await supabase.from('merchant_plans').insert([{ merchant_id: m.id, ...fields }]));
    if (error) return fail(res, 400, error.message);
    const now = await P.getMerchantPlan(m.id);
    await audit(req, 'merchant_set_plan', 'merchant_plans', m.id, before, { plan: name, expires_at: expires, effective: now.plan.name });
    return ok(res, { plan: now.plan.name, expires_at: expires }, { message: `Plan set: ${now.plan.name}${expires ? ' till ' + expires.slice(0, 10) : ''}` });
  } catch (e) { return fail(res, 500, e.message); }
});

// Storage feature on/off for one merchant (OFF also prunes to the newest 50 right away)
router.post('/data/merchants/:id/storage', dbAdminMiddleware, async (req, res) => {
  try {
    const B = require('../services/backup.service');
    if (typeof (req.body || {}).enabled !== 'boolean') return fail(res, 400, 'enabled (true/false) required');
    await B.setStorageEnabled(req.params.id, req.body.enabled);
    await audit(req, 'merchant_storage', 'merchants', req.params.id, null, { storage_enabled: req.body.enabled });
    return ok(res, { storage_enabled: req.body.enabled }, { message: req.body.enabled ? 'Storage ON' : 'Storage OFF (older than last 50 removed)' });
  } catch (e) { return fail(res, 500, e.message); }
});

router.post('/data/merchants/:id/reset-password', dbAdminMiddleware, async (req, res) => {
  try {
    const { new_password } = req.body || {};
    if (typeof new_password !== 'string' || new_password.length < 8) return fail(res, 400, 'New password must be at least 8 characters');
    const { data: m } = await supabase.from('merchants').select('id, email').eq('id', req.params.id).maybeSingle();
    if (!m) return fail(res, 404, 'Merchant not found');
    const { error } = await supabase.from('merchants').update({ password: await bcrypt.hash(new_password, 10) }).eq('id', m.id);
    if (error) throw error;
    await audit(req, 'merchant_reset_password', 'merchants', m.id, null, { email: m.email });
    return ok(res, null, { message: 'Merchant password reset' });
  } catch (err) {
    return fail(res, 500, err.message);
  }
});

// ---------- Login as merchant (impersonation) ----------
// 1 ghante ka token; audit log me likhta hai. Frontend ka /impersonate.html isko localStorage me daal deta hai.
router.post('/data/merchants/:id/impersonate', dbAdminMiddleware, async (req, res) => {
  try {
    const { data: m } = await supabase.from('merchants').select('*').eq('id', req.params.id).maybeSingle();
    if (!m) return fail(res, 404, 'Merchant not found');
    if (m.is_active === false) return fail(res, 400, 'Merchant blocked hai - pehle unblock karo');
    const token = jwt.sign({ id: m.id, email: m.email, role: 'merchant', imp: req.admin.aid }, process.env.JWT_SECRET, { expiresIn: '1h' });
    await audit(req, 'merchant_impersonate', 'merchants', m.id, null, { email: m.email });
    const fe = String(process.env.FRONTEND_URL || 'https://hamro-pay-kilj.vercel.app').trim().replace(/\/+$/, '');
    return ok(res, {
      token, frontend_url: fe,
      merchant: { id: m.id, name: m.name, email: m.email, api_key: m.api_key, referral_code: m.referral_code, developer_api_key_generated: !!m.developer_api_key }
    }, { message: 'Impersonation token ready (1 hour)' });
  } catch (err) { return fail(res, 500, err.message); }
});

// ---------- Platform FamPay account (merchants yahin payment karte hain: plan / credits) ----------
router.get('/platform-account', dbAdminMiddleware, async (req, res) => {
  try {
    const { data } = await supabase.from('platform_account').select('*').eq('is_active', true).order('created_at', { ascending: false }).limit(1).maybeSingle();
    return ok(res, data ? maskRow(data) : null);
  } catch (err) { return fail(res, 500, err.message); }
});

// body: { upi_id, name?, gmail_email, gmail_app_password } (app password sirf badalna ho to bhejo). Gmail login asli me check hota hai.
router.put('/platform-account', dbAdminMiddleware, async (req, res) => {
  try {
    const b = req.body || {};
    const upi = String(b.upi_id || '').trim();
    const email = String(b.gmail_email || '').trim().toLowerCase();
    const pass = String(b.gmail_app_password || '').replace(/\s/g, '');
    if (!/^[A-Za-z0-9._-]{2,}@[A-Za-z0-9]{2,}$/.test(upi)) return fail(res, 400, 'Enter a valid UPI ID (like 9876543210@fam)');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(res, 400, 'Enter a valid Gmail address');
    const { data: cur } = await supabase.from('platform_account').select('*').eq('is_active', true).order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (!cur && pass.length < 8) return fail(res, 400, 'Gmail App Password required');
    const { encryptSecret, decryptAppPassword } = require('../services/checkout.service');
    const { verifyGmailLogin, friendlyError } = require('../services/history.service');
    const usePass = pass.length >= 8 ? pass : decryptAppPassword(cur.gmail_app_password);
    try { await verifyGmailLogin(email, usePass); } catch (e) { return fail(res, 400, (friendlyError(e) || {}).message || 'Gmail login failed. Check email and App Password.'); }
    const row = { upi_id: upi, name: String(b.name || 'HamroPay').trim().slice(0, 40), gmail_email: email, is_active: true, ...(pass.length >= 8 ? { gmail_app_password: encryptSecret(pass) } : {}) };
    let saved;
    if (cur) {
      const { data, error } = await supabase.from('platform_account').update(row).eq('id', cur.id).select().single();
      if (error) throw error; saved = data;
    } else {
      const { data, error } = await supabase.from('platform_account').insert([{ ...row, gmail_app_password: encryptSecret(pass) }]).select().single();
      if (error) throw error; saved = data;
    }
    await audit(req, 'platform_account_set', 'platform_account', saved.id, cur, saved);
    return ok(res, maskRow(saved), { message: 'Platform payment account saved' });
  } catch (err) { return fail(res, 500, err.message); }
});

// ---------- merchant overview (safe: a missing column / table never breaks the drawer) ----------
async function safeRows(table, col, val, limit = 20) {
  let q = supabase.from(table).select('*').eq(col, val).limit(limit);
  let { data, error } = await q.order('created_at', { ascending: false });
  if (error && (error.code === '42703' || /does not exist/i.test(error.message || ''))) ({ data, error } = await supabase.from(table).select('*').eq(col, val).limit(limit));
  if (error) return { rows: [], error: isMissingErr(error) ? 'table/column missing' : error.message };
  return { rows: (data || []).map(maskRow), error: null };
}
router.get('/data/merchants/:id/overview', dbAdminMiddleware, async (req, res) => {
  try {
    const P = require('../services/plans.service');
    const B = require('../services/backup.service');
    const id = req.params.id;
    const { data: m, error } = await supabase.from('merchants').select('*').eq('id', id).maybeSingle();
    if (error) return fail(res, 400, error.message);
    if (!m) return fail(res, 404, 'Merchant not found');
    const names = ['hamro_credits', 'hamro_bonus', 'credit_transactions', 'merchant_plans', 'transactions', 'orders', 'checkout_sessions', 'payment_links', 'cashier_accounts', 'stores', 'store_orders', 'merchant_webhooks', 'billing_orders', 'promo_usage'];
    const res2 = await Promise.all(names.map((n) => safeRows(n, 'merchant_id', id, n === 'credit_transactions' ? 30 : 15)));
    const out = {}; names.forEach((n, i) => { out[n] = res2[i]; });
    const eff = await P.getMerchantPlan(id).catch(() => null);
    let storage = null; try { storage = await B.storageEnabled(id, { fresh: true }); } catch (e) { /* ignore */ }
    const mp = out.merchant_plans.rows[0] || null;
    return ok(res, {
      merchant: maskRow(m), effective_plan: eff ? eff.plan.name : 'FREE', effective_commission: eff ? eff.plan.commission : null,
      plan_row: mp, plan_expired: !!(mp && mp.expires_at && new Date(mp.expires_at).getTime() <= Date.now()),
      credits: (out.hamro_credits.rows[0] || {}).balance ?? null, bonus: (out.hamro_bonus.rows[0] || {}).balance ?? null, storage_enabled: storage, sections: out
    });
  } catch (e) { return fail(res, 500, e.message); }
});

// Add / remove Hamro Credits (reason required, logged)
router.post('/data/merchants/:id/credits', dbAdminMiddleware, async (req, res) => {
  try {
    const amount = Number((req.body || {}).amount);
    const reason = String((req.body || {}).reason || '').trim();
    if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 1e6) return fail(res, 400, 'amount must be a non-zero number');
    if (reason.length < 3) return fail(res, 400, 'reason required');
    const { data: row, error } = await supabase.from('hamro_credits').select('*').eq('merchant_id', req.params.id).maybeSingle();
    if (error) return fail(res, 400, error.message);
    const cur = Number(row && row.balance) || 0;
    const next = Math.round((cur + amount) * 100) / 100;
    if (next < 0) return fail(res, 400, `Balance ${cur} se zyada nahi ghata sakte`);
    const q = row ? supabase.from('hamro_credits').update({ balance: next }).eq('merchant_id', req.params.id)
      : supabase.from('hamro_credits').insert([{ merchant_id: req.params.id, balance: next, total_spent: 0 }]);
    const w = await q; if (w.error) return fail(res, 400, w.error.message);
    await audit(req, 'credits_adjust', 'hamro_credits', req.params.id, { balance: cur }, { balance: next, amount, reason });
    return ok(res, { balance: next }, { message: `Credits ${cur} → ${next}` });
  } catch (e) { return fail(res, 500, e.message); }
});

// ---------- Health check: which tables / columns exist, with ready SQL ----------
const NEED_COLS = { merchants: ['id', 'created_at', 'storage_enabled'], merchant_plans: ['merchant_id', 'plan_name', 'expires_at', 'created_at'], hamro_credits: ['merchant_id', 'balance'],
  transactions: ['id', 'merchant_id', 'created_at'], orders: ['id', 'merchant_id', 'created_at'], payment_links: ['id', 'merchant_id', 'created_at'], checkout_sessions: ['id', 'merchant_id', 'created_at'],
  billing_orders: ['id', 'merchant_id', 'created_at'], credit_transactions: ['id', 'merchant_id', 'created_at'], cashier_accounts: ['id', 'merchant_id', 'created_at'],
  stores: ['id', 'merchant_id', 'created_at'], store_orders: ['id', 'merchant_id', 'created_at'], store_products: ['id', 'created_at'], merchant_webhooks: ['merchant_id'], promo_codes: ['code'] };
const COL_SQL = { created_at: 'timestamptz not null default now()', storage_enabled: 'boolean not null default false', plan_name: "text default 'FREE'", expires_at: 'timestamptz', balance: 'numeric not null default 0' };
router.get('/health', dbAdminMiddleware, async (req, res) => {
  const out = []; const sql = [];
  for (const t of Object.keys(TABLES)) {
    const c = await supabase.from(t).select('*', { count: 'exact', head: true });
    const row = { table: t, exists: !c.error, rows: c.error ? null : c.count, missing_cols: [], error: c.error ? c.error.message : null };
    if (!c.error) {
      for (const col of (NEED_COLS[t] || [])) {
        const r = await supabase.from(t).select(col).limit(1);
        if (r.error && (r.error.code === '42703' || /does not exist|Could not find/i.test(r.error.message || ''))) {
          row.missing_cols.push(col);
          if (COL_SQL[col]) sql.push(`alter table ${t} add column if not exists ${col} ${COL_SQL[col]};`);
        }
      }
    }
    out.push(row);
  }
  return ok(res, { tables: out, sql: sql.join('\n'), summary: { ok: out.filter((r) => r.exists && !r.missing_cols.length).length, missing_tables: out.filter((r) => !r.exists).length, missing_columns: out.filter((r) => r.missing_cols.length).length } });
});

// ---------- Analytics (dashboard) ----------
const IST = 330 * 60000;
const istDay = (d) => { const t = new Date(d).getTime(); return Number.isFinite(t) ? new Date(t + IST).toISOString().slice(0, 10) : null; };
const istHour = (d) => { const t = new Date(d).getTime(); return Number.isFinite(t) ? new Date(t + IST).getUTCHours() : 0; };
const r2n = (n) => Math.round((Number(n) || 0) * 100) / 100;
const cnt = async (table, f) => {
  let q = supabase.from(table).select('*', { count: 'exact', head: true });
  if (f) q = f(q);
  const { count, error } = await q;
  return error ? 0 : (count || 0);
};
async function pageAll(table, cols, f, cap = 20000) {
  const out = [];
  for (let off = 0; off < cap; off += 1000) {
    let q = supabase.from(table).select(cols);
    if (f) q = f(q);
    const { data, error } = await q.order('created_at', { ascending: false }).range(off, off + 999);
    if (error || !data) break;
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
}

router.get('/analytics', dbAdminMiddleware, async (req, res) => {
  try {
    const P = require('../services/plans.service');
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 7), 90);
    const now = Date.now();
    const since = new Date(now - days * 864e5).toISOString();
    const prevSince = new Date(now - 2 * days * 864e5).toISOString();
    const d1 = new Date(now - 864e5).toISOString(), d7 = new Date(now - 7 * 864e5).toISOString(), d30 = new Date(now - 30 * 864e5).toISOString();
    const todayStart = new Date(Math.floor((now + IST) / 864e5) * 864e5 - IST).toISOString();

    const [txns, sums, sessions, merchants, plansRows, billing, credits] = await Promise.all([
      pageAll('transactions', 'created_at,amount,commission,net_amount,merchant_id', (q) => q.gte('created_at', prevSince)),
      supabase.from('daily_summaries').select('merchant_id,day,txn_count,txn_amount,commission,payments_total,payments_paid').then((r) => (r.error ? [] : r.data || [])),
      pageAll('checkout_sessions', 'created_at,status,expires_at,pay_amount,is_test', (q) => q.gte('created_at', since), 20000),
      pageAll('merchants', 'id,name,email,business_name,is_active,created_at,storage_enabled', null, 20000).catch(() => []),
      supabase.from('merchant_plans').select('merchant_id,plan_name,expires_at').then((r) => (r.error ? [] : r.data || [])),
      pageAll('billing_orders', 'kind,plan_name,pay_amount,status,created_at', (q) => q.gte('created_at', prevSince), 5000),
      supabase.from('hamro_credits').select('balance,total_spent').then((r) => (r.error ? [] : r.data || []))
    ]);

    // totals (live rows + rows that were backed up / auto-removed earlier)
    const [txLive, ordersAll, ordersPaid, linksAll, storesAll, prodAll, sorderAll, cashiers, webhooksAll, snaps, pendingNow] = await Promise.all([
      cnt('transactions'), cnt('orders'), cnt('orders', (q) => q.in('status', ['success', 'paid'])), cnt('payment_links'), cnt('stores'), cnt('store_products'),
      cnt('store_orders'), cnt('cashier_accounts'), cnt('merchant_webhooks'), cnt('backup_snapshots'),
      cnt('checkout_sessions', (q) => q.eq('status', 'pending').gt('expires_at', new Date().toISOString()))
    ]);
    const archCount = sums.reduce((a, r) => a + Number(r.txn_count || 0), 0);
    const archAmount = sums.reduce((a, r) => a + Number(r.txn_amount || 0), 0);
    const archComm = sums.reduce((a, r) => a + Number(r.commission || 0), 0);
    const liveAgg = await pageAll('transactions', 'amount,commission', null, 100000);
    const liveAmount = liveAgg.reduce((a, r) => a + Number(r.amount || 0), 0);
    const liveComm = liveAgg.reduce((a, r) => a + Number(r.commission || 0), 0);

    // daily series (IST) for the window: live + archived
    const series = {};
    for (let i = days - 1; i >= 0; i--) series[istDay(now - i * 864e5)] = { day: istDay(now - i * 864e5), count: 0, amount: 0, commission: 0, attempts: 0, paid: 0 };
    const cur = txns.filter((t) => t.created_at >= since), prev = txns.filter((t) => t.created_at < since);
    cur.forEach((t) => { const x = series[istDay(t.created_at)]; if (x) { x.count += 1; x.amount += Number(t.amount || 0); x.commission += Number(t.commission || 0); } });
    sums.forEach((r) => { const x = series[r.day]; if (x && x.count === 0) { x.count += Number(r.txn_count || 0); x.amount += Number(r.txn_amount || 0); x.commission += Number(r.commission || 0); } });
    sessions.forEach((r) => { if (r.is_test) return; const x = series[istDay(r.created_at)]; if (x) { x.attempts += 1; if (r.status === 'paid') x.paid += 1; } });
    const daily = Object.values(series).map((x) => ({ ...x, amount: r2n(x.amount), commission: r2n(x.commission) }));

    const sum = (arr, k) => arr.reduce((a, r) => a + Number(r[k] || 0), 0);
    const curAmt = sum(cur, 'amount'), prevAmt = sum(prev, 'amount');
    const sumPeriod = (from) => { const rows = txns.filter((t) => t.created_at >= from); return { count: rows.length, amount: r2n(sum(rows, 'amount')), commission: r2n(sum(rows, 'commission')) }; };

    // hours (IST) and weekday
    const hours = Array(24).fill(0), wk = Array(7).fill(0);
    cur.forEach((t) => { hours[istHour(t.created_at)] += 1; const wt = new Date(t.created_at).getTime(); if (Number.isFinite(wt)) wk[new Date(wt + IST).getUTCDay()] += 1; });

    // checkout funnel
    const funnel = { paid: 0, pending: 0, expired: 0, failed: 0, cancelled: 0 };
    sessions.forEach((r) => {
      if (r.is_test) return;
      const k = r.status === 'pending' && new Date(r.expires_at).getTime() <= now ? 'expired' : r.status;
      funnel[k] = (funnel[k] || 0) + 1;
    });
    const attempts = Object.values(funnel).reduce((a, b) => a + b, 0);

    // top merchants
    const byM = {};
    cur.forEach((t) => { const o = byM[t.merchant_id] || (byM[t.merchant_id] = { merchant_id: t.merchant_id, count: 0, amount: 0, commission: 0 }); o.count += 1; o.amount += Number(t.amount || 0); o.commission += Number(t.commission || 0); });
    const mById = new Map(merchants.map((m) => [m.id, m]));
    const top = Object.values(byM).sort((a, b) => b.amount - a.amount).slice(0, 10).map((o) => { const m = mById.get(o.merchant_id) || {}; return { ...o, amount: r2n(o.amount), commission: r2n(o.commission), name: m.business_name || m.name || m.email || String(o.merchant_id).slice(0, 8), email: m.email || null }; });

    // plans
    const active = {}; let paidActive = 0;
    plansRows.forEach((r) => { const pl = P.PLANS[String(r.plan_name || '').toUpperCase()]; if (pl && pl.price > 0 && r.expires_at && new Date(r.expires_at).getTime() > now) { active[pl.name] = (active[pl.name] || 0) + 1; paidActive += 1; } });
    const planDist = P.ORDER.map((n) => ({ plan: n, price: P.PLANS[n].price, commission: P.PLANS[n].commission, users: n === 'FREE' ? Math.max(merchants.length - paidActive, 0) : (active[n] || 0) }));
    const paidB = billing.filter((b) => ['paid', 'success', 'completed'].includes(String(b.status)));
    const rev = (from) => r2n(paidB.filter((b) => b.created_at >= from).reduce((a, b) => a + Number(b.pay_amount || 0), 0));
    const revKind = (k) => r2n(paidB.filter((b) => b.created_at >= since && b.kind === k).reduce((a, b) => a + Number(b.pay_amount || 0), 0));

    // merchants growth
    const signups = {}; for (let i = days - 1; i >= 0; i--) signups[istDay(now - i * 864e5)] = 0;
    merchants.forEach((m) => { const k = istDay(m.created_at); if (k in signups) signups[k] += 1; });
    const withTxn = new Set(cur.map((t) => t.merchant_id));
    const storageOn = merchants.filter((m) => m.storage_enabled === true).length;

    const credBal = r2n(sum(credits, 'balance')), credSpent = r2n(sum(credits, 'total_spent'));
    const successRate = attempts ? Math.round((funnel.paid / attempts) * 1000) / 10 : 0;
    const avgTicket = cur.length ? r2n(curAmt / cur.length) : 0;

    return ok(res, {
      days,
      totals: {
        merchants: merchants.length, active_merchants: merchants.filter((m) => m.is_active !== false).length, blocked_merchants: merchants.filter((m) => m.is_active === false).length,
        transactions: txLive + archCount, volume: r2n(liveAmount + archAmount), commission: r2n(liveComm + archComm),
        archived_transactions: archCount, orders: ordersAll, orders_paid: ordersPaid, payment_links: linksAll, stores: storesAll, store_products: prodAll, store_orders: sorderAll,
        cashier_accounts: cashiers, webhooks: webhooksAll, backups: snaps, pending_payments_now: pendingNow,
        credits_balance: credBal, credits_spent: credSpent, paid_plan_users: paidActive, storage_on: storageOn
      },
      periods: { today: sumPeriod(todayStart), d7: sumPeriod(d7), d30: sumPeriod(d30), range: sumPeriod(since) },
      growth: { volume_pct: prevAmt ? Math.round(((curAmt - prevAmt) / prevAmt) * 1000) / 10 : null, count_pct: prev.length ? Math.round(((cur.length - prev.length) / prev.length) * 1000) / 10 : null },
      kpis: { success_rate: successRate, avg_ticket: avgTicket, attempts, active_sellers: withTxn.size, new_merchants_today: merchants.filter((m) => m.created_at >= d1).length, new_merchants_7d: merchants.filter((m) => m.created_at >= d7).length, new_merchants_30d: merchants.filter((m) => m.created_at >= d30).length },
      daily, hours, weekdays: wk, funnel, top_merchants: top, plans: planDist,
      revenue: { today: rev(todayStart), d7: rev(d7), d30: rev(d30), range: rev(since), plans: revKind('plan'), credits: revKind('credits') },
      signups: Object.entries(signups).map(([day, n]) => ({ day, n })),
      truncated: txns.length >= 20000
    });
  } catch (e) { return fail(res, 500, e.message); }
});

// Purane admin routes (/stats, /withdrawals, /merchants, /settings) bhi isi router se: index.js me mount alag ho ya na ho, 404 nahi aayega
try {
  const legacy = require('./admin');
  if (typeof legacy === 'function' && legacy !== router) router.use(legacy);   // admin.js galat file ho (circular) to skip, crash nahi
} catch (e) { console.error('[admin] legacy routes not loaded:', e.message); }

module.exports = router;

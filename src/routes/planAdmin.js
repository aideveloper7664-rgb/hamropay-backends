// Admin: edit plan price / limits without a code change.
//   GET    /admin/plans            all 7 plans as they are live right now (+ which fields are customised)
//   PUT    /admin/plans/:name      change some fields, e.g. { "price": 59, "commission": 3 }
//   DELETE /admin/plans/:name      go back to the built-in defaults
// Needs a database-admin login (same as the rest of the admin panel). Changes go live within seconds on this
// server and within ~60 seconds on any other running instance.
const express = require('express');
const supabase = require('../config/supabase');
const { dbAdminMiddleware } = require('../middleware/auth');
const P = require('../services/plans.service');

const router = express.Router();
const ok = (res, data, extra = {}) => res.json({ success: true, data, ...extra });
const fail = (res, code, message) => res.status(code).json({ success: false, message });

async function audit(req, action, name, before, after) {
  try {
    await supabase.from('admin_audit_log').insert([{
      admin_id: req.admin.aid, admin_email: req.admin.email, action, table_name: action.startsWith('setting') ? 'platform_settings' : 'plan_overrides',
      row_id: name, before_data: before || null, after_data: after || null,
      ip: (req.headers['x-forwarded-for'] || req.ip || '').toString().split(',')[0].trim()
    }]);
  } catch (e) { console.error('[plans] audit failed:', e && e.message); }
}

router.get('/plans', dbAdminMiddleware, async (req, res) => {
  const { data } = await supabase.from('plan_overrides').select('name, data');
  const custom = {};
  (data || []).forEach((r) => { custom[String(r.name).toUpperCase()] = r.data || {}; });
  return ok(res, P.ORDER.map((k) => ({ ...P.publicPlan(P.PLANS[k]), customised_fields: Object.keys(custom[k] || {}), defaults: P.DEFAULT_PLANS[k] })));
});

router.put('/plans/:name', dbAdminMiddleware, async (req, res) => {
  try {
    const name = String(req.params.name || '').toUpperCase();
    const chk = P.sanitizeOverride(name, req.body);
    if (!chk.ok) return fail(res, 400, chk.message);
    if (!Object.keys(chk.data).length) return fail(res, 400, 'Nothing to change');

    const { data: existing, error: e1 } = await supabase.from('plan_overrides').select('name, data').eq('name', name).maybeSingle();
    if (e1) return fail(res, 503, 'Plan editing is not set up yet. Run migrations/001_plans_and_billing.sql first.');
    const merged = { ...((existing && existing.data) || {}), ...chk.data };
    if (chk.data.accounts) merged.accounts = { ...(((existing && existing.data) || {}).accounts || {}), ...chk.data.accounts };

    const { error } = await supabase.from('plan_overrides')
      .upsert([{ name, data: merged, updated_at: new Date().toISOString(), updated_by: req.admin.email }], { onConflict: 'name' });
    if (error) return fail(res, 500, error.message);

    await audit(req, 'plan_update', name, existing && existing.data, merged);
    await P.refreshPlans();
    return ok(res, P.publicPlan(P.PLANS[name]), { message: `${name} plan updated` });
  } catch (err) {
    return fail(res, 500, err.message);
  }
});

router.delete('/plans/:name', dbAdminMiddleware, async (req, res) => {
  try {
    const name = String(req.params.name || '').toUpperCase();
    if (!P.DEFAULT_PLANS[name]) return fail(res, 404, 'Unknown plan');
    const { data: existing } = await supabase.from('plan_overrides').select('name, data').eq('name', name).maybeSingle();
    const { error } = await supabase.from('plan_overrides').delete().eq('name', name);
    if (error) return fail(res, 500, error.message);
    await audit(req, 'plan_reset', name, existing && existing.data, null);
    await P.refreshPlans();
    return ok(res, P.publicPlan(P.PLANS[name]), { message: `${name} plan reset to defaults` });
  } catch (err) {
    return fail(res, 500, err.message);
  }
});

// ---------------- platform settings (referral %, ...) ----------------
//   GET    /admin/settings            all editable settings with current value + default
//   PUT    /admin/settings/:key       { "value": 18 }     e.g. key = referral_cashback_percent
//   DELETE /admin/settings/:key       back to default
const Settings = require('../services/settings.service');

router.get('/settings', dbAdminMiddleware, async (req, res) => ok(res, await Settings.getAll()));

router.put('/settings/:key', dbAdminMiddleware, async (req, res) => {
  try {
    const key = String(req.params.key || '');
    const before = (await Settings.getAll()).find((s) => s.key === key);
    const r = await Settings.set(key, req.body && req.body.value, req.admin.email);
    if (!r.ok) return fail(res, 400, r.message);
    await audit(req, 'setting_update', key, before && before.value, r.value);
    return ok(res, { key, value: r.value }, { message: `${key} updated` });
  } catch (err) { return fail(res, 500, err.message); }
});

router.delete('/settings/:key', dbAdminMiddleware, async (req, res) => {
  try {
    const key = String(req.params.key || '');
    const before = (await Settings.getAll()).find((s) => s.key === key);
    const r = await Settings.reset(key);
    if (!r.ok) return fail(res, 400, r.message);
    await audit(req, 'setting_reset', key, before && before.value, null);
    return ok(res, { key }, { message: `${key} reset to default` });
  } catch (err) { return fail(res, 500, err.message); }
});

module.exports = router;

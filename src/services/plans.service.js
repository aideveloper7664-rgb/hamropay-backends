// HamroPay subscription plans: ek hi jagah (source of truth) jahan har plan ki limits likhi hain.
// Har enforcement point (links, API orders, webhooks, accounts, commission, branding) isi file se limit leta hai.
// null = unlimited.
const crypto = require('crypto');
const supabase = require('../config/supabase');
const { checkPublicUrl } = require('./safeurl');

const DAY = 24 * 60 * 60 * 1000;
const DURATION_DAYS = 30;

const DEFAULT_PLANS = {
  FREE: {
    backup_days: 3,
    store_products: 5, name: 'FREE',
    store_orders_per_month: 20, store_custom: false, price: 0, rank: 0,
    links_per_month: 50, link_expiry_days: 3, max_amount: 150, commission: 5,
    webhooks: 0, api_orders: false, api_docs: false, advanced_api: false,
    accounts: { fampay: 1, paytm_mid: 1, amazon: 1 },
    custom_pages: false, qr_theme: false, branding: false, multiple_pages: false
  },
  BASIC: {
    backup_days: 7,
    store_products: 25, name: 'BASIC',
    store_orders_per_month: 100, store_custom: true, price: 49, rank: 1,
    links_per_month: 250, link_expiry_days: 10, max_amount: 200, commission: 3.5,
    webhooks: 5, api_orders: true, api_docs: true, advanced_api: false,
    accounts: { fampay: 1, paytm_mid: 1, amazon: 1 },
    custom_pages: false, qr_theme: false, branding: false, multiple_pages: false
  },
  STARTER: {
    backup_days: 15,
    store_products: 100, name: 'STARTER',
    store_orders_per_month: 500, store_custom: true, price: 99, rank: 2,
    links_per_month: 1000, link_expiry_days: 30, max_amount: 500, commission: 3,
    webhooks: 10, api_orders: true, api_docs: true, advanced_api: false,
    accounts: { fampay: 1, paytm_mid: 1, amazon: 1 },
    custom_pages: false, qr_theme: false, branding: false, multiple_pages: false
  },
  GROWTH: {
    backup_days: 30,
    store_products: 300, name: 'GROWTH',
    store_orders_per_month: 2000, store_custom: true, price: 199, rank: 3,
    links_per_month: 3000, link_expiry_days: 45, max_amount: 1000, commission: 2.5,
    webhooks: 25, api_orders: true, api_docs: true, advanced_api: false,
    accounts: { fampay: 2, paytm_mid: 2, amazon: 2 },
    custom_pages: false, qr_theme: false, branding: false, multiple_pages: false
  },
  BUSINESS: {
    backup_days: 60,
    store_products: 1000, name: 'BUSINESS',
    store_orders_per_month: 10000, store_custom: true, price: 499, rank: 4,
    links_per_month: 10000, link_expiry_days: 90, max_amount: 5000, commission: 2,
    webhooks: 50, api_orders: true, api_docs: true, advanced_api: false,
    accounts: { fampay: 2, paytm_mid: 2, amazon: 2 },
    custom_pages: true, qr_theme: true, branding: false, multiple_pages: false
  },
  ADVANCE: {
    backup_days: 90,
    store_products: null, name: 'ADVANCE',
    store_orders_per_month: null, store_custom: true, price: 699, rank: 5,
    links_per_month: null, link_expiry_days: null, max_amount: 10000, commission: 1,
    webhooks: null, api_orders: true, api_docs: true, advanced_api: false,
    accounts: { fampay: 3, paytm_mid: 3, amazon: 3 },
    custom_pages: true, qr_theme: true, branding: true, multiple_pages: true
  },
  ELITE: {
    backup_days: 180,
    store_products: null, name: 'ELITE',
    store_orders_per_month: null, store_custom: true, price: 999, rank: 6,
    links_per_month: null, link_expiry_days: null, max_amount: null, commission: 0,
    webhooks: null, api_orders: true, api_docs: true, advanced_api: true,
    accounts: { fampay: 3, paytm_mid: 3, amazon: 3 },
    custom_pages: true, qr_theme: true, branding: true, multiple_pages: true
  }
};

// Live plans = built-in defaults + optional overrides saved by the admin in table `plan_overrides`
// (see migrations/001_plans_and_billing.sql). If the table is missing/empty, the defaults above are used.
// Objects are updated IN PLACE, so every `P.PLANS.X` reference elsewhere in the code stays valid.
const PLANS = JSON.parse(JSON.stringify(DEFAULT_PLANS));
const ORDER = Object.keys(PLANS);
const inr = (n) => '₹' + Number(n).toLocaleString('en-IN');
const lookup = (name) => PLANS[String(name || '').trim().toUpperCase()] || null;


// ---------- multi-month purchase (longer = cheaper per month) ----------
const DURATIONS = [
  { months: 1,  discount_percent: 0 },
  { months: 3,  discount_percent: 2 },
  { months: 6,  discount_percent: 5 },
  { months: 12, discount_percent: 12 },
  { months: 24, discount_percent: 25 }
];

// 30 days per month, but 12 / 24 months get a full 365 / 730 days (so a "1 year" plan is really a year).
const daysFor = (months) => (months === 12 ? 365 : months === 24 ? 730 : DURATION_DAYS * months);

// The ONLY place that decides what a multi-month purchase costs. Never trust an amount sent by the client.
// Returns null if `months` is not one of DURATIONS.
function priceFor(plan, months = 1) {
  const opt = DURATIONS.find((d) => d.months === Number(months));
  if (!opt || !plan || !(plan.price > 0)) return null;
  const base = Math.round(plan.price * opt.months * 100) / 100;
  const discount = Math.round(base * opt.discount_percent) / 100;
  return {
    months: opt.months,
    monthly_price: plan.price,
    base_price: base,
    discount_percent: opt.discount_percent,
    discount_amount: Math.round(discount * 100) / 100,
    final_price: Math.round((base - discount) * 100) / 100,
    duration_days: daysFor(opt.months)
  };
}

// ---------- admin-editable plans (overrides on top of DEFAULT_PLANS) ----------
const INT_OR_NULL = ['links_per_month', 'link_expiry_days', 'webhooks', 'store_products', 'store_orders_per_month', 'backup_days'];
const BOOLS = ['api_orders', 'api_docs', 'advanced_api', 'custom_pages', 'qr_theme', 'branding', 'multiple_pages', 'store_custom'];

// Checks an admin's partial plan edit. Returns { ok:true, data } (only known, valid keys) or { ok:false, message }.
function sanitizeOverride(name, input) {
  const key = String(name || '').toUpperCase();
  if (!DEFAULT_PLANS[key]) return { ok: false, message: `Unknown plan "${name}"` };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, message: 'Send an object of fields to change' };
  const out = {};
  const num = (v, min, max) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
  for (const [k, v] of Object.entries(input)) {
    if (k === 'price') {
      if (key === 'FREE' && v !== 0) return { ok: false, message: 'FREE plan price must stay 0' };
      if (key !== 'FREE' && !(num(v, 1, 1000000))) return { ok: false, message: 'price must be a number between 1 and 1000000' };
      out.price = v;
    } else if (k === 'commission') {
      if (!num(v, 0, 100)) return { ok: false, message: 'commission must be between 0 and 100' };
      out.commission = v;
    } else if (k === 'max_amount') {
      if (v !== null && !num(v, 1, 100000000)) return { ok: false, message: 'max_amount must be a number or null (unlimited)' };
      out.max_amount = v;
    } else if (INT_OR_NULL.includes(k)) {
      if (v !== null && !(Number.isInteger(v) && v >= 0 && v <= 100000000)) return { ok: false, message: `${k} must be a whole number or null (unlimited)` };
      out[k] = v;
    } else if (BOOLS.includes(k)) {
      if (typeof v !== 'boolean') return { ok: false, message: `${k} must be true or false` };
      out[k] = v;
    } else if (k === 'accounts') {
      if (!v || typeof v !== 'object') return { ok: false, message: 'accounts must be an object' };
      const acc = {};
      for (const t of ['fampay', 'paytm_mid', 'amazon']) {
        if (v[t] === undefined) continue;
        if (!(Number.isInteger(v[t]) && v[t] >= 0 && v[t] <= 20)) return { ok: false, message: `accounts.${t} must be a whole number 0-20` };
        acc[t] = v[t];
      }
      out.accounts = acc;
    } else {
      return { ok: false, message: `"${k}" cannot be changed here` };
    }
  }
  return { ok: true, data: out };
}

let overridesLoaded = false;
async function refreshPlans() {
  try {
    const { data, error } = await supabase.from('plan_overrides').select('name, data');
    if (error) throw error;
    for (const k of Object.keys(DEFAULT_PLANS)) {
      const row = (data || []).find((r) => String(r.name).toUpperCase() === k);
      const chk = row ? sanitizeOverride(k, row.data) : { ok: true, data: {} };
      const merged = { ...JSON.parse(JSON.stringify(DEFAULT_PLANS[k])), ...(chk.ok ? chk.data : {}) };
      if (chk.ok && chk.data.accounts) merged.accounts = { ...DEFAULT_PLANS[k].accounts, ...chk.data.accounts };
      merged.name = k; merged.rank = DEFAULT_PLANS[k].rank;
      if (k === 'FREE') merged.price = 0;
      Object.assign(PLANS[k], merged);
    }
    overridesLoaded = true;
  } catch (e) {
    // table not created yet (or DB hiccup): keep whatever we have (defaults) - never break the API
    if (!overridesLoaded) console.warn('[plans] using built-in plans:', e && e.message);
  }
}
function startPlanRefresh(everyMs = 60000) {
  refreshPlans();
  const t = setInterval(refreshPlans, everyMs);
  if (t.unref) t.unref();
}

class PlanError extends Error {
  constructor(message, code = 'PLAN_LIMIT', status = 403) { super(message); this.code = code; this.status = status; }
}

// Merchant ka asli (abhi chalu) plan. Expired / unknown (purana "Blaze") / row nahi -> FREE.
async function getMerchantPlan(merchantId) {
  const { data: row } = await supabase.from('merchant_plans').select('*').eq('merchant_id', merchantId).maybeSingle();
  let plan = lookup(row && row.plan_name);
  let expired = false;
  if (plan && plan.price > 0) {
    const exp = row.expires_at ? new Date(row.expires_at).getTime() : 0;
    if (!exp || exp <= Date.now()) { plan = null; expired = true; }
  }
  return { plan: plan || PLANS.FREE, expired, row: row || null, expires_at: plan && plan.price > 0 ? row.expires_at : null };
}

// ---------- simple checks (sab PlanError throw karte hain) ----------
function assertAmount(plan, amount, what = 'payment') {
  if (plan.max_amount !== null && Number(amount) > plan.max_amount) {
    throw new PlanError(`${plan.name} plan allows maximum ${inr(plan.max_amount)} per ${what}. Upgrade your plan to accept higher amounts.`, 'PLAN_AMOUNT_LIMIT');
  }
}

function assertApi(plan) {
  if (!plan.api_orders) {
    throw new PlanError(`API access is not included in the ${plan.name} plan. Upgrade to BASIC or higher.`, 'PLAN_API_DISABLED');
  }
}

function assertFeature(plan, feature, label, needed) {
  if (!plan[feature]) throw new PlanError(`${label} is not available in the ${plan.name} plan. Upgrade to ${needed} or higher.`, 'PLAN_FEATURE');
}

function accountLimit(plan, type) {
  return (plan.accounts && plan.accounts[type]) || 0;
}

function assertAccountType(plan, type, label) {
  if (accountLimit(plan, type) <= 0) {
    throw new PlanError(`${label || type} accounts cannot be connected on the ${plan.name} plan.`, 'PLAN_ACCOUNT_LIMIT');
  }
}

function assertAccountCount(plan, type, existingCount, label) {
  assertAccountType(plan, type, label);
  const lim = accountLimit(plan, type);
  if (existingCount >= lim) {
    throw new PlanError(`${plan.name} plan allows ${lim} ${label || type} account${lim > 1 ? 's' : ''}. Upgrade your plan to connect more.`, 'PLAN_ACCOUNT_LIMIT');
  }
}

function linkExpiryDate(plan) {
  return plan.link_expiry_days === null ? null : new Date(Date.now() + plan.link_expiry_days * DAY).toISOString();
}

function commissionPercent(plan) { return plan.commission; }

// ---------- monthly link counter (atomic-ish: optimistic update, 4 retries) ----------
async function reserveLink(merchantId, plan) {
  if (plan.links_per_month === null) return { reserved: false };
  for (let attempt = 0; attempt < 4; attempt++) {
    let { data: row } = await supabase.from('merchant_plans').select('*').eq('merchant_id', merchantId).maybeSingle();
    if (!row) {
      await supabase.from('merchant_plans').insert([{ merchant_id: merchantId, plan_name: plan.name, links_used: 0, cycle_started_at: new Date().toISOString() }]);
      ({ data: row } = await supabase.from('merchant_plans').select('*').eq('merchant_id', merchantId).maybeSingle());
      if (!row) break;
    }
    let used = Number(row.links_used) || 0;
    let cycleStart = new Date(row.cycle_started_at || row.created_at || Date.now()).getTime();
    let resetting = false;
    if (Date.now() - cycleStart >= DURATION_DAYS * DAY) { used = 0; resetting = true; }
    if (used >= plan.links_per_month) {
      throw new PlanError(`Monthly payment link limit reached (${plan.links_per_month}/month on ${plan.name}). Upgrade your plan or wait for the next cycle.`, 'PLAN_LINK_LIMIT');
    }
    const patch = { links_used: used + 1 };
    if (resetting) patch.cycle_started_at = new Date().toISOString();
    const { data: upd } = await supabase.from('merchant_plans').update(patch)
      .eq('merchant_id', merchantId).eq('links_used', Number(row.links_used) || 0).select();
    if (upd && upd.length) return { reserved: true, prev: Number(row.links_used) || 0, next: used + 1 };
  }
  throw new PlanError('Please try again in a moment.', 'PLAN_BUSY', 409);
}

async function releaseLink(merchantId, token) {
  if (!token || !token.reserved) return;
  await supabase.from('merchant_plans').update({ links_used: Math.max(0, token.next - 1) })
    .eq('merchant_id', merchantId).eq('links_used', token.next);
}

// ---------- webhooks: legacy merchants.webhook_url + merchant_webhooks table ----------
async function listWebhookUrls(merchant) {
  const urls = [];
  if (merchant.webhook_url) urls.push(merchant.webhook_url);
  const { data } = await supabase.from('merchant_webhooks').select('*').eq('merchant_id', merchant.id);
  (data || []).forEach((w) => { if (!urls.includes(w.url)) urls.push(w.url); });
  return { urls, rows: data || [] };
}

// ---- Webhook delivery: signed POST, logged in webhook_deliveries, failed ones retried (attempt 2 after 15s, attempt 3 after 90s) ----
const RETRY_AFTER_MS = [15000, 90000];
const signBody = (merchant, body) => crypto.createHmac('sha256', String(merchant.developer_api_key || merchant.api_key || '')).update(body).digest('hex');

function logDelivery(row) {
  try {
    Promise.resolve(supabase.from('webhook_deliveries').insert([row])).catch(() => {});   // table missing / DB hiccup must never break a payment
    if (Math.random() < 0.02) {                                                          // light cleanup: keep 14 days
      Promise.resolve(supabase.from('webhook_deliveries').delete().eq('merchant_id', row.merchant_id).lt('created_at', new Date(Date.now() - 14 * 864e5).toISOString())).catch(() => {});
    }
  } catch { /* ignore */ }
}

// One attempt. Returns { url, ok, status, ms, error }. Always logs. retry=true schedules the next attempt on failure.
async function deliverWebhook(merchant, url, payload, { attempt = 1, retry = false } = {}) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const t0 = Date.now();
  let out;
  try {
    const chk = await checkPublicUrl(url);
    if (!chk.ok) {
      out = { url, ok: false, status: null, ms: 0, error: `URL not allowed: ${chk.reason}` };
    } else {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-HamroPay-Signature': signBody(merchant, body) },
        body,
        redirect: 'manual',                       // never follow a redirect into an internal address
        signal: AbortSignal.timeout(10000)
      });
      const st = Number(r.status) || (r.ok ? 200 : 0);
      const good = st >= 200 && st < 300;
      out = { url, ok: good, status: st || null, ms: Date.now() - t0, error: good ? null : st >= 300 && st < 400 ? 'Redirects are not followed. Use the final URL.' : `Your server answered HTTP ${st}` };
    }
  } catch (e) {
    out = { url, ok: false, status: null, ms: Date.now() - t0, error: e && e.name === 'TimeoutError' ? 'No response within 10 seconds' : 'Could not reach your server' };
  }
  let parsed = null; try { parsed = JSON.parse(body); } catch { /* ignore */ }
  logDelivery({
    merchant_id: merchant.id, url, event: parsed && parsed.event ? String(parsed.event) : null, order_id: parsed && parsed.order_id ? String(parsed.order_id) : null,
    ok: out.ok, status_code: out.status, duration_ms: out.ms, error: out.error, attempt, payload: parsed || { raw: body.slice(0, 500) }
  });
  if (!out.ok && retry && attempt <= RETRY_AFTER_MS.length && !/not allowed/.test(out.error || '')) {
    const t = setTimeout(() => { deliverWebhook(merchant, url, body, { attempt: attempt + 1, retry: true }).catch(() => {}); }, RETRY_AFTER_MS[attempt - 1]);
    if (t.unref) t.unref();
  }
  return out;
}

// Payment event sab allowed webhooks par bhejo (plan limit se zyada kabhi nahi). Fire-and-forget.
async function getDevSettings(merchantId) {
  const d = { webhook_success: true, webhook_failed: false, allowed_ips: [] };
  try {
    const { data } = await supabase.from('developer_settings').select('*').eq('merchant_id', merchantId).maybeSingle();
    if (data) {
      if (data.webhook_success === false) d.webhook_success = false;
      if (data.webhook_failed === true) d.webhook_failed = true;
      if (Array.isArray(data.allowed_ips)) d.allowed_ips = data.allowed_ips;
    }
  } catch { /* table missing -> defaults */ }
  return d;
}

// Payment event allowed webhooks par bhejo (plan limit se zyada kabhi nahi). Fire-and-forget.
// Trigger toggles: payment.success (default ON) / payment.failed (default OFF); payment.test hamesha.
// Order ne "?switch=ID" se ek saved webhook chuna ho to sirf wahi use hota hai.
async function sendWebhooks(merchant, payload) {
  try {
    const { plan } = await getMerchantPlan(merchant.id);
    if (!plan.api_orders) return 0;               // FREE: webhooks band
    const ev = payload && payload.event;
    if (ev === 'payment.success' || ev === 'payment.failed') {
      const st = await getDevSettings(merchant.id);
      if (ev === 'payment.success' && !st.webhook_success) return 0;
      if (ev === 'payment.failed' && !st.webhook_failed) return 0;
    }
    let { urls, rows } = await listWebhookUrls(merchant);
    if (plan.webhooks !== null) urls = urls.slice(0, plan.webhooks);
    if (payload && payload.order_id) {
      try {
        const { data: sess } = await supabase.from('checkout_sessions').select('webhook_id').eq('session_id', String(payload.order_id)).maybeSingle();
        if (sess && sess.webhook_id) {
          const w = rows.find((r) => String(r.id) === String(sess.webhook_id));
          if (w && urls.includes(w.url)) urls = [w.url];
        }
      } catch { /* column missing -> normal routing */ }
    }
    const body = JSON.stringify(payload);
    // X-HamroPay-Signature = hex( HMAC-SHA256( merchant api key, raw request body ) )
    urls.forEach((u) => { deliverWebhook(merchant, u, body, { attempt: 1, retry: true }).catch(() => {}); });
    return urls.length;
  } catch { return 0; }
}

// Plan ke hisaab se checkout look: jo feature plan me nahi, uski settings ignore (downgrade ke baad bhi strict)
function effectiveBrandingMerchant(merchant, plan) {
  if (!merchant) return merchant;
  const m = { ...merchant };
  if (!plan.custom_pages && !plan.qr_theme) { m.checkout_theme = null; m.checkout_color = null; m.checkout_shape = null; m.checkout_font = null; m.checkout_layout = null; m.checkout_pattern = null; m.checkout_button = null; }
  if (!plan.branding) { m.checkout_brand_name = null; m.checkout_logo_url = null; m.checkout_footer = null; m.checkout_title = null; m.checkout_success_msg = null; m.checkout_support = null; }
  return m;
}

// Kya merchant ye plan kharid sakta hai? (chalu paid plan se sasta nahi)
async function checkCanBuy(merchantId, target) {
  if (!target || target.price <= 0) return { ok: false, message: 'FREE plan is the default plan. It starts automatically when a paid plan ends.' };
  const { plan: current, expires_at } = await getMerchantPlan(merchantId);
  if (current.price > 0 && target.rank < current.rank) {
    return { ok: false, message: `Your ${current.name} plan is active until ${new Date(expires_at).toLocaleDateString('en-IN')}. You can switch to ${target.name} after it ends.` };
  }
  return { ok: true, current, expires_at };
}

// Plan chalu karo (payment ho chuka). Same plan renew = baaki time + (30 x months) din, warna aaj se.
async function activatePlan(merchantId, target, months = 1) {
  const m = DURATIONS.some((d) => d.months === Number(months)) ? Number(months) : 1;
  const { plan: current, row, expires_at } = await getMerchantPlan(merchantId);
  let planRowId = null;
  const { data: pr } = await supabase.from('plans').select('id').eq('name', target.name).maybeSingle();
  if (pr) planRowId = pr.id;
  const base = current.name === target.name && expires_at && new Date(expires_at) > new Date() ? new Date(expires_at).getTime() : Date.now();
  const newExpiry = new Date(base + daysFor(m) * DAY).toISOString();
  const fields = { plan_name: target.name, expires_at: newExpiry, links_used: 0, withdrawals_used: 0, cycle_started_at: new Date().toISOString() };
  if (planRowId) fields.plan_id = planRowId;
  let error;
  if (row) ({ error } = await supabase.from('merchant_plans').update(fields).eq('merchant_id', merchantId));
  else ({ error } = await supabase.from('merchant_plans').insert([{ merchant_id: merchantId, ...fields }]));
  if (error) throw error;
  return { expires_at: newExpiry };
}

// PlanError ho to JSON response bhej do aur true return karo
function fail(res, err) {
  if (err instanceof PlanError) {
    res.status(err.status).json({ success: false, code: err.code, message: err.message });
    return true;
  }
  return false;
}

function publicPlan(p) {
  return { ...p, developer_portal: !!p.api_orders, accounts: { ...p.accounts }, duration_days: DURATION_DAYS };
}

module.exports = {
  PLANS, DEFAULT_PLANS, ORDER, DURATION_DAYS, DURATIONS, priceFor, sanitizeOverride, refreshPlans, startPlanRefresh, DAY, PlanError, lookup, getMerchantPlan,
  assertAmount, assertApi, assertFeature, assertAccountType, assertAccountCount, accountLimit,
  linkExpiryDate, commissionPercent, reserveLink, releaseLink,
  listWebhookUrls, getDevSettings, sendWebhooks, deliverWebhook, effectiveBrandingMerchant, publicPlan, fail, checkCanBuy, activatePlan
};

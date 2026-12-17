const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const supabase = require('../config/supabase');
const { authMiddleware } = require('../middleware/auth');
const { resolveBranding } = require('../services/themes');
const P = require('../services/plans.service');
const BK = require('../services/backup.service');
const { rateLimit, attemptLimiter } = require('../services/balance.service');
const ipKey = (req) => req.ip || 'x';
const limitPublicOrder = rateLimit({ name: 'dev-public-order', windowMs: 60000, max: 120, key: ipKey });
const limitPublicStatus = rateLimit({ name: 'dev-public-status', windowMs: 60000, max: 90, key: ipKey });
const limitPublicCancel = rateLimit({ name: 'dev-public-cancel', windowMs: 60000, max: 30, key: ipKey });
const limitPublicVerify = rateLimit({ name: 'dev-public-verify', windowMs: 60000, max: 12, key: ipKey });
const wrongUtr = attemptLimiter({ max: 8, windowMs: 15 * 60 * 1000 });   // guessing UTRs for one order
const limitTestAction = rateLimit({ name: 'dev-test-action', windowMs: 60000, max: 30, key: ipKey });
const limitCreateOrder = rateLimit({ name: 'dev-create-order', windowMs: 60000, max: 120, key: (req) => (req.merchant && req.merchant.id) || ipKey(req) });
const { MAX_PAISE_SLOTS, round2, buildUpiUri, getActiveCashier, evaluateSession, verifyManualUtr } = require('../services/checkout.service');

const ORDER_MINUTES = 15;                                         // developer order kitni der valid rahe
const MIN_AMOUNT = 1;
const MAX_AMOUNT = Number(process.env.MAX_ORDER_AMOUNT) || 5000;
const RATE_LIMIT = 60;                                            // requests
const RATE_WINDOW_MS = 15 * 60 * 1000;                            // per 15 minutes, per API key (key na ho to IP)
const frontendUrl = () => process.env.FRONTEND_URL || 'https://hamro-pay-kilj.vercel.app';

// ======================= helpers =======================
const hits = new Map();
function rateLimited(bucket) {
  const now = Date.now();
  if (hits.size > 5000) { for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k); }
  let e = hits.get(bucket);
  if (!e || e.resetAt <= now) { e = { count: 0, resetAt: now + RATE_WINDOW_MS }; hits.set(bucket, e); }
  e.count += 1;
  return e.count > RATE_LIMIT;
}

// Developer API auth: key body me "hamro_api" ya header "X-HamroAPI-Key" (purana "x-api-key" bhi chalega)
async function devAuth(req, res, next) {
  try {
    const key = (req.body && typeof req.body.hamro_api === 'string' && req.body.hamro_api) ||
                req.headers['x-hamroapi-key'] || req.headers['x-api-key'] || null;

    if (rateLimited(key ? 'k:' + key : 'ip:' + req.ip)) {
      return res.status(429).json({ success: false, message: 'Too many API requests. Please try again later.' });
    }
    if (!key) {
      return res.status(401).json({ success: false, message: 'Missing HamroAPI key. Pass it as "hamro_api" in the request body or an "X-HamroAPI-Key" header.' });
    }

    const { data: merchant } = await supabase.from('merchants').select('*').eq('developer_api_key', String(key)).maybeSingle();
    if (!merchant) return res.status(401).json({ success: false, message: 'Invalid HamroAPI key' });
    if (merchant.is_active === false) {
      return res.status(403).json({ success: false, message: 'This account has been suspended.', banned: true });
    }
    // PLAN: FREE (aur expired plan) me API access nahi
    const { plan } = await P.getMerchantPlan(merchant.id);
    if (!plan.api_orders) {
      return res.status(403).json({ success: false, code: 'PLAN_API_DISABLED', message: `API access is not included in the ${plan.name} plan. Upgrade to BASIC or higher.` });
    }
    const dev = await P.getDevSettings(merchant.id);
    if (dev.allowed_ips.length) {
      const ip = String(req.ip || '').replace(/^::ffff:/, '');
      if (!dev.allowed_ips.includes(ip)) {
        return res.status(403).json({ success: false, code: 'IP_NOT_ALLOWED', message: `Request from ${ip} is not in your IP whitelist.` });
      }
    }
    req.merchant = merchant;
    req.plan = plan;
    next();
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
}

function genOrderId() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const rand = Array.from(crypto.randomBytes(4)).map((b) => alphabet[b % alphabet.length]).join('');
  return 'HP' + Date.now() + rand;
}

function validateCreateOrder(body, cap = MAX_AMOUNT, planName = '') {
  const errors = [];
  const out = {};

  // amount: clean number (ya "499" jaisi clean string). "₹499" / "1,999" reject.
  let n = NaN;
  if (typeof body.amount === 'number') n = body.amount;
  else if (typeof body.amount === 'string' && /^\d+(\.\d{1,2})?$/.test(body.amount.trim())) n = Number(body.amount.trim());
  if (!Number.isFinite(n) || n < MIN_AMOUNT || n > cap) {
    errors.push({ field: 'amount', msg: cap === Infinity ? `Amount must be a plain number of at least ₹${MIN_AMOUNT}` : `Amount must be a plain number between ₹${MIN_AMOUNT} and ₹${cap.toLocaleString('en-IN')}${planName ? ` (${planName} plan limit)` : ''}` });
  } else if (round2(n) !== n) {
    errors.push({ field: 'amount', msg: 'Amount can have at most 2 decimal places' });
  } else out.amount = n;

  if (body.title !== undefined && body.title !== null && body.title !== '') {
    if (typeof body.title !== 'string' || body.title.length > 100) errors.push({ field: 'title', msg: 'Title must be a string of at most 100 characters' });
    else out.title = body.title.trim();
  }

  if (body.customer_mobile !== undefined && body.customer_mobile !== null && body.customer_mobile !== '') {
    if (typeof body.customer_mobile !== 'string' || !/^(?:\+?91|0)?[6-9]\d{9}$/.test(body.customer_mobile)) {
      errors.push({ field: 'customer_mobile', msg: 'Mobile must be exactly 10 digits (optionally prefixed with 91, +91 or 0), no spaces or symbols' });
    } else out.customerMobile = body.customer_mobile.replace(/^(?:\+?91|0)/, '');
  }

  if (body.redirect_url !== undefined && body.redirect_url !== null && body.redirect_url !== '') {
    let ok = false;
    try {
      const u = new URL(String(body.redirect_url));
      ok = ['http:', 'https:'].includes(u.protocol) && String(body.redirect_url).length <= 500;
    } catch { ok = false; }
    if (!ok) errors.push({ field: 'redirect_url', msg: 'redirect_url must be a valid http(s) URL (max 500 characters)' });
    else out.redirectUrl = String(body.redirect_url);
  }

  if (body.useEmbedded !== undefined && body.useEmbedded !== null) {
    if (typeof body.useEmbedded !== 'boolean') errors.push({ field: 'useEmbedded', msg: 'useEmbedded must be true or false' });
    else out.embedded = body.useEmbedded;
  }

  return { errors, value: out };
}

// Internal session status -> public API status (hamesha: pending | success | failed)
function toApiStatus(internal) {
  switch (internal) {
    case 'paid': return { status: 'success' };
    case 'pending': return { status: 'pending' };
    case 'expired': return { status: 'failed', reason: 'timeout' };
    case 'cancelled': return { status: 'failed', reason: 'cancelled' };
    case 'failed': return { status: 'failed', reason: 'processing_failed' };
    default: return { status: 'failed', reason: 'unavailable' };
  }
}

async function findApiOrder(orderId, merchantId = null) {
  let q = supabase.from('checkout_sessions').select('*').eq('session_id', String(orderId)).eq('kind', 'api');
  if (merchantId) q = q.eq('merchant_id', merchantId);
  const { data } = await q.maybeSingle();
  return data || null;
}

// ======================= DEVELOPER API =======================

// Create order
router.post('/create-order', devAuth, limitCreateOrder, async (req, res) => {
  try {
    const v = validateCreateOrder(req.body || {}, req.plan.max_amount === null ? Infinity : req.plan.max_amount, req.plan.name);
    if (v.errors.length) {
      return res.status(400).json({ success: false, message: 'Validation failed', errors: v.errors });
    }
    const { amount, title, customerMobile, redirectUrl, embedded } = v.value;
    const m = req.merchant;
    let switchId = (req.query && req.query.switch) || (req.body && req.body.switch) || null;
    if (switchId) {
      const { rows } = await P.listWebhookUrls(m);
      const w = rows.find((r) => String(r.id) === String(switchId));
      if (!w) return res.status(400).json({ success: false, message: 'Invalid switch webhook id' });
      switchId = w.id;
    }
    const isTest = m.mode === 'test';

    if (!isTest) {
      if (process.env.MAINTENANCE_MODE === 'true') {
        return res.status(503).json({ success: false, message: 'Payment system is under maintenance.' });
      }

      if (await BK.isBlocked(m.id)) return res.status(403).json(BK.BLOCKED_BODY);   // backup overdue: no NEW orders

      const cashier = await getActiveCashier(m.id);
      if (!cashier) {
        return res.status(400).json({ success: false, message: 'Please connect a FamPay, Amazon Pay or Paytm account first to accept payments' });
      }
      try { P.assertAccountType(req.plan, cashier.type, cashier.type); } catch (e) { if (P.fail(res, e)) return; throw e; }

      const { data: credit } = await supabase.from('hamro_credits').select('balance').eq('merchant_id', m.id).maybeSingle();
      if (req.plan.commission > 0 && (!credit || credit.balance <= 0)) {
        return res.status(400).json({ success: false, message: 'Insufficient Hamro Credits. Please purchase more credits.' });
      }

      // Expire ho chuke pending orders ke amount free karo
      await supabase.from('checkout_sessions').update({ status: 'expired' })
        .eq('merchant_id', m.id).eq('status', 'pending').lt('expires_at', new Date().toISOString());
    }

    const expiresAt = new Date(Date.now() + ORDER_MINUTES * 60 * 1000).toISOString();
    const orderId = genOrderId();
    const row = (payAmount) => ({
      session_id: orderId,
      merchant_id: m.id,
      link_id: null,
      kind: 'api',
      base_amount: amount,
      pay_amount: payAmount,
      status: 'pending',
      expires_at: expiresAt,
      title: title || 'Hamro Pay Payment',
      redirect_url: redirectUrl || null,
      customer_mobile: customerMobile || null,
      is_test: isTest,
      embedded: !!embedded,
      ...(switchId ? { webhook_id: switchId } : {})
    });

    let created = null;
    if (isTest) {
      // Test order: unique paise ki zarurat nahi, koi asli payment nahi hoti
      const { data, error } = await supabase.from('checkout_sessions').insert([row(amount)]).select().single();
      if (error) throw error;
      created = data;
    } else {
      for (let i = 0; i < MAX_PAISE_SLOTS; i++) {
        const { data, error } = await supabase.from('checkout_sessions').insert([row(round2(amount + i * 0.01))]).select().single();
        if (!error) { created = data; break; }
        if (error.code !== '23505') throw error;   // 23505 = ye amount abhi kisi aur pending order ke paas hai
      }
      if (!created) {
        return res.status(429).json({ success: false, message: 'Too many pending orders right now. Please try again in a few minutes.' });
      }
    }

    return res.status(201).json({
      success: true,
      message: 'Order created',
      data: {
        order_id: created.session_id,
        payment_url: `${frontendUrl()}/pay/${created.session_id}${embedded ? '?embedded=1' : ''}`,
        amount,
        pay_amount: Number(created.pay_amount),
        expires_at: created.expires_at,
        mode: isTest ? 'test' : 'live'
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Get order status (server-to-server verification)
router.get('/order-status/:orderId', devAuth, async (req, res) => {
  try {
    const s = await findApiOrder(req.params.orderId, req.merchant.id);
    if (!s) return res.status(404).json({ success: false, message: 'Order not found' });

    const r = await evaluateSession(s);
    const api = toApiStatus(r.status);

    return res.json({
      success: true,
      message: 'Status fetched',
      data: {
        order_id: s.session_id,
        status: api.status,
        ...(api.reason ? { reason: api.reason } : {}),
        amount: Number(s.base_amount),
        pay_amount: Number(s.pay_amount),
        ...(api.status === 'success' ? { utr: r.utr } : {}),
        mode: s.is_test ? 'test' : 'live'
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// redirect_url + ?hp_order=<order id>&hp_result=success|failed (the customer's browser is sent here after the result).
// hp_result can be faked by anyone who types the URL: merchants must still confirm with order-status from their server.
function withResult(url, orderId, status) {
  if (!url) return null;
  try {
    const u = new URL(url);
    u.searchParams.set('hp_order', orderId);
    // While pending there is no result yet (the pay page adds hp_result when it redirects); finished orders carry it
    if (status !== 'pending') u.searchParams.set('hp_result', status === 'paid' || status === 'success' ? 'success' : 'failed');
    return u.toString();
  } catch (e) { return url; }
}

// ======================= PUBLIC (customer pay page / widget) =======================

// Pay page ko order ki details
router.get('/public-order/:orderId', limitPublicOrder, async (req, res) => {
  try {
    const s = await findApiOrder(req.params.orderId);
    if (!s) return res.status(404).json({ success: false, message: 'Order not found' });

    let status = s.status;
    if (status === 'pending' && new Date(s.expires_at) <= new Date()) status = 'expired';

    const { data: merchant } = await supabase.from('merchants').select('*').eq('id', s.merchant_id).maybeSingle();

    const data = {
      order_id: s.session_id,
      title: s.title || 'Hamro Pay Payment',
      amount: Number(s.base_amount),
      pay_amount: Number(s.pay_amount),
      status,
      merchant_name: (merchant && merchant.name) || '',
      branding: resolveBranding(P.effectiveBrandingMerchant(merchant, (await P.getMerchantPlan(s.merchant_id)).plan)),
      is_test: !!s.is_test,
      embedded: !!s.embedded,
      expires_at: s.expires_at,
      server_time: new Date().toISOString(),
      redirect_url: withResult(s.redirect_url, s.session_id, status)
    };

    // UPI / QR sirf live aur pending order ke liye
    if (!s.is_test && status === 'pending') {
      const cashier = await getActiveCashier(s.merchant_id);
      if (!cashier) return res.status(409).json({ success: false, message: 'Merchant has no active payment account' });
      data.upi_id = cashier.upi_id;
      data.upi_uri = buildUpiUri(cashier, s.pay_amount, s.session_id);
      data.qr_code = `https://api.qrserver.com/v1/create-qr-code/?size=400x400&margin=0&data=${encodeURIComponent(data.upi_uri)}`;
    }

    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Page / widget har ~3 second me ye poochta hai (payment mile to backend khud confirm kar deta hai)
router.get('/public-order-status/:orderId', limitPublicStatus, async (req, res) => {
  try {
    const s = await findApiOrder(req.params.orderId);
    if (!s) return res.status(404).json({ success: false, message: 'Order not found' });

    const r = await evaluateSession(s);

    return res.json({
      success: true,
      data: {
        status: r.status,                       // pending | paid | expired | cancelled | failed | disabled
        order_id: s.session_id,
        amount: Number(s.base_amount),
        pay_amount: Number(s.pay_amount),
        expires_at: s.expires_at,
        server_time: new Date().toISOString(),
        utr: r.status === 'paid' ? r.utr : null,
        is_test: !!s.is_test,
        ...r.extra
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});


// Customer typed a UTR ("Already paid?"). Marked paid only if the payment really shows up (see verifyManualUtr).
router.post('/public-verify/:orderId', limitPublicVerify, async (req, res) => {
  try {
    const s = await findApiOrder(req.params.orderId);
    if (!s) return res.status(404).json({ success: false, message: 'Order not found' });
    const key = `${s.session_id}`;
    if (wrongUtr.blocked(key)) return res.status(429).json({ success: false, code: 'RATE_LIMIT', message: 'Too many wrong attempts. Please wait 15 minutes, or pay again using the QR shown.' });

    const r = await verifyManualUtr(s, req.body && req.body.utr);
    if (!r.ok) {
      if (r.code === 'UTR_NOT_FOUND') wrongUtr.fail(key);
      return res.status(r.status).json({ success: false, code: r.code, message: r.message });
    }
    wrongUtr.reset(key);
    return res.json({ success: true, message: 'Payment verified!', data: { status: 'paid', order_id: s.session_id, utr: r.result.utr, amount: Number(s.base_amount), pay_amount: Number(s.pay_amount) } });
  } catch (err) {
    return res.status(500).json({ success: false, message: 'Could not verify right now. Please try again.' });
  }
});

// payment.failed / cancelled event (merchant ne trigger ON kiya ho tabhi jaata hai)
async function emitFailed(s, reason) {
  try {
    const { data: m } = await supabase.from('merchants').select('*').eq('id', s.merchant_id).maybeSingle();
    if (!m) return;
    P.sendWebhooks(m, { event: 'payment.failed', order_id: s.session_id, link_id: null, utr: null, amount: Number(s.pay_amount || s.base_amount), reason, test: !!s.is_test });
  } catch { /* ignore */ }
}

// Customer "Cancel payment"
router.post('/public-cancel/:orderId', limitPublicCancel, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('checkout_sessions')
      .update({ status: 'cancelled' })
      .eq('session_id', String(req.params.orderId))
      .eq('kind', 'api')
      .eq('status', 'pending')
      .select()
      .maybeSingle();
    if (error) throw error;
    if (data) emitFailed(data, 'cancelled');
    return res.json({ success: true, data: { cancelled: !!data } });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Test mode simulator: Successfully / Failed / Cancelled (sirf test orders par, koi paisa nahi hilta)
router.post('/test-action/:orderId', limitTestAction, async (req, res) => {
  try {
    const action = req.body && req.body.action;
    if (!['success', 'failed', 'cancelled'].includes(action)) {
      return res.status(400).json({ success: false, message: "action must be 'success', 'failed' or 'cancelled'" });
    }

    const s = await findApiOrder(req.params.orderId);
    if (!s) return res.status(404).json({ success: false, message: 'Order not found' });
    if (!s.is_test) return res.status(403).json({ success: false, message: 'Simulator works on test-mode orders only' });
    if (s.status !== 'pending') return res.status(400).json({ success: false, message: 'This order is already completed' });
    if (new Date(s.expires_at) <= new Date()) return res.status(400).json({ success: false, message: 'This order has expired' });

    const patch = action === 'success'
      ? { status: 'paid', utr: 'TEST' + Date.now(), order_id: s.session_id, paid_at: new Date().toISOString() }
      : { status: action };

    const { data: updated } = await supabase
      .from('checkout_sessions')
      .update(patch)
      .eq('session_id', s.session_id)
      .eq('status', 'pending')
      .select()
      .maybeSingle();
    if (!updated) return res.status(400).json({ success: false, message: 'This order is already completed' });
    if (action !== 'success') emitFailed(updated, action);

    if (action === 'success') {
      const { data: merchant } = await supabase.from('merchants').select('id, webhook_url').eq('id', s.merchant_id).maybeSingle();
      if (merchant) {
        P.sendWebhooks(merchant, { event: 'payment.test', test: true, order_id: s.session_id, link_id: null, utr: patch.utr, amount: Number(s.base_amount) });
      }
    }

    return res.json({ success: true, data: { order_id: s.session_id, status: action === 'success' ? 'paid' : action } });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// ======================= MERCHANT DASHBOARD (x-api-key) =======================

// Developer portal sirf API wale plans ke liye (FREE me band): frontend ko 403 + PLAN_API_DISABLED milta hai -> "Upgrade" screen
async function portalGuard(req, res, next) {
  try {
    const { plan } = await P.getMerchantPlan(req.merchant.id);
    if (!plan.api_orders) {
      return res.status(403).json({ success: false, code: 'PLAN_API_DISABLED', message: `Developer portal is not included in the ${plan.name} plan. Upgrade to BASIC or higher.`, required_plan: 'BASIC' });
    }
    req.plan = plan;
    next();
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
}

// Get API token info. Developer API key tab tak nahi jab tak merchant khud "Generate" na kare (null).
router.get('/token', authMiddleware, portalGuard, async (req, res) => {
  try {
    return res.json({
      success: true,
      data: {
        api_key: req.merchant.developer_api_key || null,
        generated: !!req.merchant.developer_api_key,
        created_at: req.merchant.created_at,
        mode: req.merchant.mode || 'live'
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Generate (pehli baar) / Regenerate: purani key turant band. Sirf API wale plans (portalGuard).
async function generateKey(req, res) {
  try {
    const newKey = 'hmpay_' + uuidv4().replace(/-/g, '');
    const { error } = await supabase.from('merchants').update({ developer_api_key: newKey }).eq('id', req.merchant.id);
    if (error) throw error;
    return res.json({ success: true, data: { api_key: newKey, generated: true } });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
}
router.post('/token/generate', authMiddleware, portalGuard, generateKey);
router.post('/token/regenerate', authMiddleware, portalGuard, generateKey);

// ---------------- PAYMENT ROUTING (lives in the API section) ----------------
// Decides which connected account (FamPay / Paytm MID / Amazon Pay) customers pay into. It applies to API orders,
// payment links and store checkouts alike: only ONE account is active at a time.
//   GET /api/developer/routing           -> accounts + which one is active + what is connected
//   PUT /api/developer/routing           -> { cashier_id }  switch the active account
const maskUpi = (u) => { const s = String(u || ''); const [n, h] = s.split('@'); return h ? `${n.slice(0, 2)}${'*'.repeat(Math.max(2, n.length - 2))}@${h}` : s.slice(0, 2) + '***'; };
const TYPE_LABEL = { fampay: 'FamPay', amazon: 'Amazon Pay', paytm: 'Paytm', paytm_mid: 'Paytm' };

async function routingView(merchantId) {
  const { data } = await supabase.from('cashier_accounts')
    .select('id, type, upi_id, phone, is_active, created_at').eq('merchant_id', merchantId).order('created_at', { ascending: true });
  const { plan } = await P.getMerchantPlan(merchantId);
  const accounts = (data || []).map((a) => {
    let allowed = true;
    try { P.assertAccountType(plan, a.type, a.type); } catch { allowed = false; }
    return { id: a.id, type: a.type, label: TYPE_LABEL[a.type] || a.type, upi_id: maskUpi(a.upi_id), is_active: !!a.is_active, allowed_by_plan: allowed };
  });
  const connected = { fampay: false, paytm_mid: false, amazon: false };
  accounts.forEach((a) => { const k = a.type === 'paytm' ? 'paytm_mid' : a.type; if (k in connected) connected[k] = true; });
  const active = accounts.find((a) => a.is_active) || null;
  return { accounts, active_id: active ? active.id : null, active_type: active ? active.type : null, connected, plan: plan.name };
}

router.get('/routing', authMiddleware, async (req, res) => {
  try {
    const v = await routingView(req.merchant.id);
    return res.json({ success: true, data: { ...v, mode: req.merchant.mode || 'live' } });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

router.put('/routing', authMiddleware, rateLimit({ windowMs: 60000, max: 20 }), async (req, res) => {
  try {
    const id = req.body && req.body.cashier_id;
    if (!id || typeof id !== 'string' || id.length > 64) return res.status(400).json({ success: false, message: 'cashier_id required' });
    const { data: target } = await supabase.from('cashier_accounts').select('id, type').eq('id', id).eq('merchant_id', req.merchant.id).maybeSingle();
    if (!target) return res.status(404).json({ success: false, message: 'Account not found' });
    const { plan } = await P.getMerchantPlan(req.merchant.id);
    try { P.assertAccountType(plan, target.type, target.type); } catch (e) { if (P.fail(res, e)) return; throw e; }

    await supabase.from('cashier_accounts').update({ is_active: false }).eq('merchant_id', req.merchant.id);
    const { error } = await supabase.from('cashier_accounts').update({ is_active: true }).eq('id', id).eq('merchant_id', req.merchant.id);
    if (error) throw error;

    const v = await routingView(req.merchant.id);
    return res.json({ success: true, message: `Payments now go to ${TYPE_LABEL[target.type] || target.type}`, data: { ...v, mode: req.merchant.mode || 'live' } });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Set mode (live/test): account-wide, create-order aur sab developer orders par lagu
router.post('/mode', authMiddleware, portalGuard, async (req, res) => {
  try {
    const { mode } = req.body;

    if (!['live', 'test'].includes(mode)) {
      return res.status(400).json({ success: false, message: 'Mode must be live or test' });
    }

    const { error } = await supabase
      .from('merchants')
      .update({ mode })
      .eq('id', req.merchant.id);
    if (error) throw error;

    return res.json({ success: true, message: `Mode set to ${mode}`, data: { mode } });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Get webhooks
router.get('/webhooks', authMiddleware, async (req, res) => {
  try {
    const { plan } = await P.getMerchantPlan(req.merchant.id);
    const { urls, rows } = await P.listWebhookUrls(req.merchant);
    const st = await P.getDevSettings(req.merchant.id);
    const events = ['payment.success', 'payment.failed', 'payment.test'];
    return res.json({
      success: true,
      data: urls.map((url) => { const r = rows.find((x) => x.url === url); return { id: r ? r.id : null, label: r ? r.label || null : null, url, events }; }),
      triggers: { success: st.webhook_success, failed: st.webhook_failed },
      limit: plan.webhooks,
      enabled: plan.api_orders
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Add webhook (plan ki limit tak; same URL dobara add nahi hota)
router.post('/webhooks', authMiddleware, async (req, res) => {
  try {
    const { url } = req.body || {};
    const label = req.body && req.body.label ? String(req.body.label).slice(0, 40) : null;

    if (!url) {
      return res.status(400).json({ success: false, message: 'Webhook URL required' });
    }
    let ok = false;
    try { ok = ['http:', 'https:'].includes(new URL(String(url)).protocol) && String(url).length <= 500; } catch { ok = false; }
    if (!ok) {
      return res.status(400).json({ success: false, message: 'Webhook URL must be a valid http(s) URL' });
    }
    const safe = await require('../services/safeurl').checkPublicUrl(url);
    if (!safe.ok) {
      return res.status(400).json({ success: false, message: `Webhook URL not allowed: ${safe.reason}` });
    }

    const { plan } = await P.getMerchantPlan(req.merchant.id);
    if (!plan.api_orders || plan.webhooks === 0) {
      return res.status(403).json({ success: false, code: 'PLAN_WEBHOOK_LIMIT', message: `Webhooks are not included in the ${plan.name} plan. Upgrade to BASIC or higher.` });
    }
    const { urls } = await P.listWebhookUrls(req.merchant);
    if (urls.includes(String(url))) {
      return res.status(400).json({ success: false, message: 'This webhook URL is already added' });
    }
    if (plan.webhooks !== null && urls.length >= plan.webhooks) {
      return res.status(403).json({ success: false, code: 'PLAN_WEBHOOK_LIMIT', message: `${plan.name} plan allows ${plan.webhooks} webhook${plan.webhooks > 1 ? 's' : ''}. Upgrade your plan or remove one.` });
    }

    const { error } = await supabase.from('merchant_webhooks').insert([{ merchant_id: req.merchant.id, url: String(url), ...(label ? { label } : {}) }]);
    if (error) throw error;

    return res.json({ success: true, message: 'Webhook added', total: urls.length + 1, limit: plan.webhooks });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Test webhook: sends a signed sample "payment.test" event to a saved webhook URL (or all) and reports what the server answered.
router.post('/webhooks/test', authMiddleware, rateLimit({ windowMs: 60000, max: 10 }), async (req, res) => {
  try {
    const { plan } = await P.getMerchantPlan(req.merchant.id);
    if (!plan.api_orders || plan.webhooks === 0) {
      return res.status(403).json({ success: false, code: 'PLAN_WEBHOOK_LIMIT', message: `Webhooks are not included in the ${plan.name} plan.` });
    }
    let { urls } = await P.listWebhookUrls(req.merchant);
    if (plan.webhooks !== null) urls = urls.slice(0, plan.webhooks);
    const want = req.body && req.body.url ? String(req.body.url) : null;
    if (want) urls = urls.filter((u) => u === want);
    if (!urls.length) return res.status(400).json({ success: false, message: want ? 'Save this webhook URL first, then test it.' : 'No webhook URL saved yet.' });

    const sample = { event: 'payment.test', test: true, order_id: 'HPTEST' + Date.now().toString(36).toUpperCase(), link_id: null, utr: '000000000000', amount: 1, message: 'This is a test event from HamroPay' };
    const results = await Promise.all(urls.map((u) => P.deliverWebhook(req.merchant, u, sample, { attempt: 1, retry: false })));
    return res.json({ success: true, data: results });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Recent delivery attempts (newest first) so the merchant can see what their server answered.
router.get('/webhooks/deliveries', authMiddleware, async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 100);
    const { data, error } = await supabase.from('webhook_deliveries').select('*').eq('merchant_id', req.merchant.id).order('created_at', { ascending: false }).limit(limit);
    if (error) return res.json({ success: true, data: [], note: 'Delivery log is not set up yet' });
    return res.json({ success: true, data: data || [] });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Send one logged event again (only to a URL that is still saved)
router.post('/webhooks/deliveries/:id/resend', authMiddleware, rateLimit({ windowMs: 60000, max: 20 }), async (req, res) => {
  try {
    const { data: row } = await supabase.from('webhook_deliveries').select('*').eq('id', req.params.id).eq('merchant_id', req.merchant.id).maybeSingle();
    if (!row) return res.status(404).json({ success: false, message: 'Delivery not found' });
    const { urls } = await P.listWebhookUrls(req.merchant);
    if (!urls.includes(row.url)) return res.status(400).json({ success: false, message: 'This webhook URL is no longer saved' });
    const result = await P.deliverWebhook(req.merchant, row.url, row.payload || {}, { attempt: 1, retry: false });
    return res.json({ success: true, data: result });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Delete webhook: body/query "url" se ek, kuch na do to sab hata do
router.delete('/webhooks', authMiddleware, async (req, res) => {
  try {
    const url = (req.body && req.body.url) || req.query.url || null;
    if (url) {
      await supabase.from('merchant_webhooks').delete().eq('merchant_id', req.merchant.id).eq('url', String(url));
      if (req.merchant.webhook_url === String(url)) {
        await supabase.from('merchants').update({ webhook_url: null }).eq('id', req.merchant.id);
      }
    } else {
      await supabase.from('merchant_webhooks').delete().eq('merchant_id', req.merchant.id);
      await supabase.from('merchants').update({ webhook_url: null }).eq('id', req.merchant.id);
    }
    return res.json({ success: true, message: 'Webhook removed' });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// ---- Webhook triggers (payment.success default ON, payment.failed default OFF) ----
router.get('/settings', authMiddleware, async (req, res) => {
  const st = await P.getDevSettings(req.merchant.id);
  const ips = (process.env.GATEWAY_IPS || '').split(',').map((x) => x.trim()).filter(Boolean);
  return res.json({ success: true, data: { webhook_success: st.webhook_success, webhook_failed: st.webhook_failed, allowed_ips: st.allowed_ips, gateway_ips: ips, your_ip: String(req.ip || '').replace(/^::ffff:/, '') } });
});

router.put('/settings', authMiddleware, async (req, res) => {
  try {
    const b = req.body || {};
    const patch = { merchant_id: req.merchant.id };
    if (typeof b.webhook_success === 'boolean') patch.webhook_success = b.webhook_success;
    if (typeof b.webhook_failed === 'boolean') patch.webhook_failed = b.webhook_failed;
    if (b.allowed_ips !== undefined) {
      const net = require('net');
      const list = Array.isArray(b.allowed_ips) ? b.allowed_ips.map((x) => String(x).trim()).filter(Boolean) : null;
      if (!list || list.length > 10 || list.some((x) => !net.isIP(x))) {
        return res.status(400).json({ success: false, message: 'allowed_ips must be up to 10 valid IPv4/IPv6 addresses' });
      }
      patch.allowed_ips = [...new Set(list)];
    }
    const { error } = await supabase.from('developer_settings').upsert([patch], { onConflict: 'merchant_id' });
    if (error) return res.status(500).json({ success: false, message: 'Settings table missing. Run migration 014.' });
    const st = await P.getDevSettings(req.merchant.id);
    return res.json({ success: true, data: st });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Get API orders (saare statuses: pending / success / failed)
router.get('/orders', authMiddleware, portalGuard, async (req, res) => {
  try {
    // ?limit=1..200 (default 50). The list is only the latest rows: the REAL totals come from `stats` (exact counts),
    // so the dashboard number keeps growing past 50 orders.
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
    const count = (extra) => {
      let q = supabase.from('checkout_sessions').select('id', { count: 'exact', head: true }).eq('merchant_id', req.merchant.id).eq('kind', 'api');
      if (extra) q = extra(q);
      return q;
    };
    const [listRes, totalRes, paidRes, pendRes] = await Promise.all([
      supabase.from('checkout_sessions').select('*').eq('merchant_id', req.merchant.id).eq('kind', 'api').order('created_at', { ascending: false }).limit(limit),
      count(),
      count((q) => q.eq('status', 'paid')),
      count((q) => q.eq('status', 'pending').gt('expires_at', new Date().toISOString()))
    ]);
    const { data } = listRes;
    const error = listRes.error;
    if (error) throw error;
    const stats = {
      total: totalRes.count ?? (data || []).length,
      success: paidRes.count ?? 0,
      pending: pendRes.count ?? 0
    };
    stats.failed = Math.max(stats.total - stats.success - stats.pending, 0);

    const now = Date.now();
    const orders = (data || []).map((s) => {
      const internal = s.status === 'pending' && new Date(s.expires_at).getTime() <= now ? 'expired' : s.status;
      const api = toApiStatus(internal);
      return {
        id: s.id,
        order_id: s.session_id,
        title: s.title,
        amount: Number(s.base_amount),
        pay_amount: Number(s.pay_amount),
        status: api.status,
        reason: api.reason || null,
        utr: s.utr || null,
        mode: s.is_test ? 'test' : 'live',
        created_at: s.created_at
      };
    });

    return res.json({ success: true, data: orders, stats });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;

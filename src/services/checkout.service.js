const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const supabase = require('../config/supabase');
const { getFamPayHistory } = require('./history.service');
const paytmService = require('./paytm.service');

// Gmail (IMAP) se payment detect karne wale providers. Naya provider = yahan add karo + history.service me parser.
const GMAIL_PROVIDERS = ['fampay', 'amazon'];   // Paytm Gmail se nahi, sirf MID (type 'paytm_mid')

const SESSION_MINUTES = 8;      // payment-link checkout kitni der valid rahe
const MAX_PAISE_SLOTS = 50;     // ek merchant ke max itne parallel pending checkouts (x.00 ... x.49)
const { round2, changeBalance } = require('./balance.service');
const { utrUsed } = require('./utr');

// ---- helpers ----
function decryptAppPassword(encrypted) {
  const key = process.env.ENCRYPTION_KEY.padEnd(32, '0').slice(0, 32);
  const [ivHex, data] = encrypted.split(':');
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, Buffer.from(ivHex, 'hex'));
  let out = decipher.update(data, 'hex', 'utf8');
  out += decipher.final('utf8');
  return out;
}

// App password / Paytm merchant key jaise secrets DB me encrypted rakhne ke liye (decryptAppPassword se wapas)
function encryptSecret(plain) {
  const key = process.env.ENCRYPTION_KEY.padEnd(32, '0').slice(0, 32);
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  let enc = cipher.update(String(plain), 'utf8', 'hex');
  enc += cipher.final('hex');
  return iv.toString('hex') + ':' + enc;
}

// Customer ko dikhane wala UPI link. Paytm MID account me tr=<session_id> jaata hai (wahi Paytm ORDERID banta hai).
function buildUpiUri(cashier, amount, sessionId) {
  let uri = `upi://pay?pa=${cashier.upi_id}&pn=Payment&am=${Number(amount).toFixed(2)}&cu=INR`;
  if (cashier.type === 'paytm_mid' && sessionId) uri += `&tr=${encodeURIComponent(sessionId)}`;
  return uri;
}

async function getActiveCashier(merchantId) {
  const { data } = await supabase
    .from('cashier_accounts')
    .select('*')
    .eq('merchant_id', merchantId)
    .eq('is_active', true)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return data || null;
}

// Payment confirm hone ke baad sab kuch yahin hota hai.
const P = require('./plans.service');

// Payment-link payment: link diya hota hai. Developer API order: link = null, orderCode = 'HP...'
async function settlePayment({ link = null, merchant, payAmount, utr, messageId, orderCode = null }) {
  const { plan: merchantPlan } = await P.getMerchantPlan(merchant.id);
  const commissionPercent = P.commissionPercent(merchantPlan);   // plan se (ELITE = 0%)
  // Paisa seedha merchant ke apne UPI me aata hai (Hamro Cash / wallet nahi). Isliye merchant ko poora payAmount milta hai.
  // Commission alag se Hamro Credits se kati jaati hai.
  const commission = round2((payAmount * commissionPercent) / 100);
  const netAmount = round2(payAmount);

  const { data: credit } = await supabase
    .from('hamro_credits')
    .select('balance, total_spent')
    .eq('merchant_id', merchant.id)
    .single();

  if (commission > 0 && (!credit || credit.balance < commission)) {
    return { ok: false, status: 400, message: 'Insufficient Hamro Credits. Please purchase more credits.' };
  }

  const orderId = orderCode || ('ORD_' + uuidv4().replace(/-/g, '').toUpperCase().slice(0, 16));

  const { data: order } = await supabase
    .from('orders')
    .insert([{
      merchant_id: merchant.id,
      order_id: orderId,
      amount: payAmount,
      status: 'success',
      utr,
      expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString()
    }])
    .select()
    .single();

  const { error: txnError } = await supabase.from('transactions').insert([{
    order_id: order.id,
    merchant_id: merchant.id,
    amount: payAmount,
    commission,
    net_amount: netAmount,
    utr,
    gmail_message_id: messageId || null
  }]);

  if (txnError) {
    await supabase.from('orders').delete().eq('order_id', orderId);
    return { ok: false, status: 400, message: 'UTR already used' };
  }

  // Take the commission from Hamro Credits atomically (two payments at once can't both spend the same credits).
  // If credits ran out in the meantime, the payment record is undone and the caller gets the usual error.
  if (commission > 0) {
    const taken = await changeBalance('hamro_credits', merchant.id, -commission, {
      extra: (row) => ({ total_spent: round2((Number(row.total_spent) || 0) + commission) })
    });
    if (!taken.ok) {
      await supabase.from('transactions').delete().eq('order_id', order.id);
      await supabase.from('orders').delete().eq('order_id', orderId);
      return { ok: false, status: 400, message: 'Insufficient Hamro Credits. Please purchase more credits.' };
    }

    await supabase.from('credit_transactions').insert([{
      merchant_id: merchant.id,
      type: 'deduct',
      amount: commission,
      order_id: orderId,
      note: link ? `Commission for link ${link.link_id}` : `Commission for order ${orderId}`
    }]);
  }

  if (link) {
    // Counters are updated with compare-and-set (re-read + retry), so two payments at the same moment both count
    // and the "usage limit" of a link can't be overshot by stale numbers.
    for (let i = 0; i < 6; i++) {
      const { data: cur } = await supabase.from('payment_links').select('total_collected, total_orders').eq('link_id', link.link_id).maybeSingle();
      if (!cur) break;
      const { data: upd } = await supabase.from('payment_links').update({
        total_collected: round2((Number(cur.total_collected) || 0) + payAmount),
        total_orders: (Number(cur.total_orders) || 0) + 1
      }).eq('link_id', link.link_id).eq('total_orders', cur.total_orders).select();
      if (upd && upd.length) break;
    }
  }

  P.sendWebhooks(merchant, {
    event: 'payment.success',
    order_id: orderId,
    link_id: link ? link.link_id : null,
    utr,
    amount: payAmount,
    net_amount: netAmount,
    commission
  });

  return { ok: true, data: { order_id: orderId, utr, amount: payAmount, net_amount: netAmount, commission } };
}

// Paid mila: session ko atomic claim karo, phir settle (commission, order, webhook). Gmail aur Paytm MID dono yahin aate hain.
async function claimAndSettle({ s, link, merchant, reference, messageId }) {
  const { data: claimed } = await supabase
    .from('checkout_sessions')
    .update({ status: 'paid', utr: reference, paid_at: new Date().toISOString() })
    .eq('session_id', s.session_id)
    .eq('status', 'pending')
    .select()
    .maybeSingle();

  if (!claimed) {
    const { data: fresh } = await supabase.from('checkout_sessions').select('*').eq('session_id', s.session_id).maybeSingle();
    return fresh
      ? { status: fresh.status, utr: fresh.utr || null, order_id: fresh.order_id || null, extra: {} }
      : { status: s.status, utr: s.utr || null, order_id: s.order_id || null, extra: {} };
  }

  const result = await settlePayment({
    link,
    merchant,
    payAmount: Number(s.pay_amount),
    utr: reference,
    messageId: messageId || null,
    orderCode: s.link_id ? null : s.session_id   // developer order: order_id wahi rahe (HP...)
  });

  if (!result.ok) {
    await supabase.from('checkout_sessions').update({ status: 'failed' }).eq('session_id', s.session_id);
    await supabase.from('checkout_sessions').update({ fail_reason: result.message }).eq('session_id', s.session_id); // column na ho to chup-chaap skip
    return { status: 'failed', utr: reference, order_id: null, extra: { message: result.message } };
  }

  await supabase.from('checkout_sessions').update({ order_id: result.data.order_id }).eq('session_id', s.session_id);
  return { status: 'paid', utr: reference, order_id: result.data.order_id, extra: {} };
}

// Paytm MID account: session_id = Paytm ORDERID. Paytm ke official status API se TXN_SUCCESS + amount match.
async function evaluatePaytmMid(s, cashier, link, merchant, done) {
  if (!cashier.paytm_mid || !cashier.paytm_merchant_key) return done('pending', { auto_detect: false });

  let r;
  try {
    r = await paytmService.getOrderStatus(cashier.paytm_mid, decryptAppPassword(cashier.paytm_merchant_key), s.session_id);
  } catch (e) {
    console.error('[auto-detect] paytm error:', e && e.message);
    return done('pending', { auto_detect: false, scan_error: true });
  }
  if (!paytmService.isPaid(r, s.session_id, Number(s.pay_amount))) return done('pending', { auto_detect: true });

  const reference = r.bankTxnId || r.txnId;
  const used = await utrUsed(reference);
  if (used) return done('pending', { auto_detect: true });   // ye UTR pehle hi kisi order me use ho chuka

  return claimAndSettle({ s, link, merchant, reference, messageId: null });
}

// Ek checkout session (payment-link ya developer order) ko check karo:
// expiry, link disabled, Gmail me payment mili ya nahi. Mile to atomic claim + settle.
// Return: { status, utr, order_id, extra }   status: pending | paid | expired | cancelled | disabled | failed
async function evaluateSession(s) {
  const done = (status, extra = {}) => ({ status, utr: s.utr || null, order_id: s.order_id || null, extra });

  if (s.status !== 'pending') return done(s.status, s.status === 'failed' && s.fail_reason ? { message: s.fail_reason } : {});

  if (new Date(s.expires_at) <= new Date()) {
    await supabase.from('checkout_sessions').update({ status: 'expired' }).eq('session_id', s.session_id).eq('status', 'pending');
    return done('expired');
  }

  // Test order me asli payment nahi hoti (simulator se hi complete hota hai)
  if (s.is_test) return done('pending', { test_mode: true });

  let link = null;
  let merchant = null;
  if (s.link_id) {
    const { data } = await supabase
      .from('payment_links')
      .select('*, merchants(*)')
      .eq('link_id', s.link_id)
      .maybeSingle();
    if (!data || data.status !== 'active') return done('disabled');
    link = data;
    merchant = data.merchants;
  } else {
    const { data } = await supabase.from('merchants').select('*').eq('id', s.merchant_id).maybeSingle();
    merchant = data;
  }
  if (!merchant) return done('pending', { auto_detect: false });

  const cashier = await getActiveCashier(s.merchant_id);
  if (cashier && cashier.type === 'paytm_mid') {
    return evaluatePaytmMid(s, cashier, link, merchant, done);
  }
  if (!cashier || !GMAIL_PROVIDERS.includes(cashier.type) || !cashier.gmail_app_password) {
    return done('pending', { auto_detect: false }); // Gmail se detect nahi ho sakta (account Gmail ke saath connect nahi)
  }

  let scan;
  try {
    scan = await getFamPayHistory(`${s.merchant_id}:${cashier.id}:auto`, {
      email: cashier.gmail_email,
      appPassword: decryptAppPassword(cashier.gmail_app_password),
      days: 2,
      limit: 20,
      ttlMs: 5000,
      provider: cashier.type
    });
  } catch (e) {
    console.error('[auto-detect] gmail error:', e && e.message);
    return done('pending', { auto_detect: false, scan_error: true });
  }

  const minTs = new Date(s.created_at).getTime() - 2 * 60 * 1000;
  const candidates = scan.transactions.filter((t) =>
    t.reference &&
    Math.abs(t.amount - Number(s.pay_amount)) < 0.005 &&
    (t.mail_date || t.date) && new Date(t.mail_date || t.date).getTime() >= minTs   // email header Date (UTC) se: body ke minute-precision time par bharosa nahi
  );

  for (const t of candidates) {
    if (await utrUsed(t.reference)) continue;
    return claimAndSettle({ s, link, merchant, reference: t.reference, messageId: t.message_id });
  }

  return done('pending', { auto_detect: true });
}


// Customer typed a UTR ("already paid?"). Money must really be there: the payment email (or Paytm record) has to show
// this exact UTR, this exact amount, and be newer than the order. A typed UTR alone never marks anything paid.
// Return: { ok:true, result } | { ok:false, status(http), message, code? }
async function verifyManualUtr(s, rawUtr) {
  const utr = String(rawUtr || '').trim();
  const fail = (status, message, code) => ({ ok: false, status, message, code });
  if (!/^[A-Za-z0-9]{6,30}$/.test(utr)) return fail(400, 'Please enter a valid UTR (6 to 30 letters or digits).');
  if (s.status === 'paid') return { ok: true, result: { status: 'paid', utr: s.utr || utr, order_id: s.order_id || null, extra: {} } };
  if (s.status !== 'pending') return fail(409, `This order is ${s.status}.`, 'ORDER_' + String(s.status).toUpperCase());
  if (new Date(s.expires_at) <= new Date()) {
    await supabase.from('checkout_sessions').update({ status: 'expired' }).eq('session_id', s.session_id).eq('status', 'pending');
    return fail(410, 'This order has expired.', 'ORDER_EXPIRED');
  }
  if (s.is_test) return fail(400, 'Test orders are completed from the test simulator.');

  let link = null;
  let merchant = null;
  if (s.link_id) {
    const { data } = await supabase.from('payment_links').select('*, merchants(*)').eq('link_id', s.link_id).maybeSingle();
    if (!data || data.status !== 'active') return fail(403, 'This payment link is disabled.', 'LINK_DISABLED');
    link = data; merchant = data.merchants;
  } else {
    const { data } = await supabase.from('merchants').select('*').eq('id', s.merchant_id).maybeSingle();
    merchant = data;
  }
  if (!merchant) return fail(404, 'Merchant not found.');

  if (await utrUsed(utr)) return fail(400, 'This UTR was already used for another payment.');

  const amount = Number(s.pay_amount);
  const cashier = await getActiveCashier(s.merchant_id);
  let verified = null;

  if (cashier && cashier.type === 'paytm_mid') {
    let r;
    try { r = await paytmService.getOrderStatus(cashier.paytm_mid, decryptAppPassword(cashier.paytm_merchant_key), s.session_id); }
    catch (e) { console.error('[manual-utr] paytm error:', e && e.message); return fail(502, 'Could not reach the payment provider right now. Please try again in a moment.'); }
    if (paytmService.isPaid(r, s.session_id, amount) && [r.bankTxnId, r.txnId].includes(utr)) verified = { messageId: null };
  } else if (cashier && GMAIL_PROVIDERS.includes(cashier.type) && cashier.gmail_app_password) {
    let scan;
    try {
      scan = await getFamPayHistory(`${s.merchant_id}:${cashier.id}:manual`, {
        email: cashier.gmail_email, appPassword: decryptAppPassword(cashier.gmail_app_password), days: 7, limit: 50, ttlMs: 3000, provider: cashier.type
      });
    } catch (e) { console.error('[manual-utr] gmail error:', e && e.message); return fail(502, 'Could not check the payment right now. Please try again in a moment.'); }
    const minTs = new Date(s.created_at).getTime() - 2 * 60 * 1000;
    const hit = scan.transactions.find((t) =>
      (t.reference === utr || t.alt_reference === utr) &&
      Math.abs(t.amount - amount) < 0.005 &&
      (t.mail_date || t.date) && new Date(t.mail_date || t.date).getTime() >= minTs);
    if (hit) verified = { messageId: hit.message_id };
  } else {
    const gmailService = require('./gmail.service');
    verified = await gmailService.verifyUTR(utr, amount);
  }

  if (!verified) return fail(400, `Payment of Rs. ${amount.toFixed(2)} with this UTR was not found yet. Check the UTR and that you paid the exact amount.`, 'UTR_NOT_FOUND');

  const result = await claimAndSettle({ s, link, merchant, reference: utr, messageId: verified.messageId });
  if (result.status !== 'paid') return fail(409, (result.extra && result.extra.message) || `This order is ${result.status}.`, 'ORDER_' + String(result.status).toUpperCase());
  return { ok: true, result };
}

module.exports = {
  verifyManualUtr, GMAIL_PROVIDERS, SESSION_MINUTES, MAX_PAISE_SLOTS, round2,
  decryptAppPassword, encryptSecret, buildUpiUri, getActiveCashier, settlePayment, evaluateSession,
  getFamPayHistory
};

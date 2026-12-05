const express = require('express');
const router = express.Router();
const supabase = require('../config/supabase');
const { authMiddleware } = require('../middleware/auth');
const { adminMiddleware } = require('../middleware/auth');
const { parseAmount, changeBalance, rateLimit } = require('../services/balance.service');

// Apply promo code
// Claims are done in a safe order: (1) record this merchant's use, (2) take one slot from the usage limit
// (compare-and-set), (3) give the bonus. If a later step fails the earlier steps are undone, so a code can't be
// over-used or used twice by parallel requests.
router.post('/apply', authMiddleware, rateLimit({ windowMs: 60000, max: 10 }), async (req, res) => {
  try {
    const code = String((req.body && req.body.code) || '').trim().toUpperCase();

    if (!code || code.length > 40) {
      return res.status(400).json({ success: false, message: 'Promo code required' });
    }

    // Get promo code
    const { data: promo, error } = await supabase
      .from('promo_codes')
      .select('*')
      .eq('code', code)
      .eq('is_active', true)
      .maybeSingle();

    if (error || !promo) {
      return res.status(404).json({ success: false, message: 'Invalid promo code' });
    }

    // Check expiry
    if (promo.expires_at && new Date() > new Date(promo.expires_at)) {
      return res.status(400).json({ success: false, message: 'Promo code expired' });
    }

    const value = parseAmount(Number(promo.value), { min: 0.01, max: 1000000 });
    if (value === null) {
      return res.status(400).json({ success: false, message: 'This promo code is not valid right now' });
    }

    // Check if merchant already used this code
    const { data: alreadyUsed } = await supabase
      .from('promo_usage')
      .select('id')
      .eq('promo_id', promo.id)
      .eq('merchant_id', req.merchant.id)
      .limit(1)
      .maybeSingle();

    if (alreadyUsed) {
      return res.status(400).json({ success: false, message: 'You have already used this promo code' });
    }

    // (1) record the use first (a unique key on promo_id+merchant_id, if present, blocks parallel double use)
    const { data: usage, error: usageErr } = await supabase.from('promo_usage').insert([{
      promo_id: promo.id,
      merchant_id: req.merchant.id
    }]).select().maybeSingle();
    if (usageErr || !usage) {
      const dup = usageErr && usageErr.code === '23505';
      return res.status(dup ? 400 : 500).json({ success: false, message: dup ? 'You have already used this promo code' : 'Could not apply the code. Try again.' });
    }
    const undoUsage = () => supabase.from('promo_usage').delete().eq('id', usage.id);

    // (2) take one slot from the usage limit (compare-and-set on used_count)
    let slotTaken = false;
    let limitReached = false;
    for (let i = 0; i < 6 && !slotTaken && !limitReached; i++) {
      const { data: fresh } = await supabase.from('promo_codes').select('used_count, usage_limit').eq('id', promo.id).maybeSingle();
      if (!fresh) break;
      const used = Number(fresh.used_count) || 0;
      if (Number(fresh.usage_limit) !== -1 && used >= Number(fresh.usage_limit)) { limitReached = true; break; }
      const { data: upd } = await supabase.from('promo_codes').update({ used_count: used + 1 })
        .eq('id', promo.id).eq('used_count', fresh.used_count).select();
      if (upd && upd.length) slotTaken = true;
    }
    if (!slotTaken) {
      await undoUsage();
      return limitReached
        ? res.status(400).json({ success: false, message: 'Promo code usage limit reached' })
        : res.status(409).json({ success: false, message: 'Please try again in a moment.' });
    }

    // (3) give the bonus
    const add = await changeBalance('hamro_bonus', req.merchant.id, value, { create: true });
    if (!add.ok) {
      await undoUsage();
      const { data: cur } = await supabase.from('promo_codes').select('used_count').eq('id', promo.id).maybeSingle();
      if (cur) await supabase.from('promo_codes').update({ used_count: Math.max(0, (Number(cur.used_count) || 1) - 1) }).eq('id', promo.id);
      return res.status(500).json({ success: false, message: 'Could not apply the code. Try again.' });
    }

    return res.json({
      success: true,
      message: `Promo code applied! ₹${value} added to Hamro Bonus`,
      data: { value, type: promo.type }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Get bonus balance
router.get('/bonus', authMiddleware, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('hamro_bonus')
      .select('*')
      .eq('merchant_id', req.merchant.id)
      .single();

    if (error && error.code === 'PGRST116') {
      return res.json({ success: true, data: { balance: 0 } });
    }

    if (error) throw error;
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Move money between two balances safely: take from the source first (atomic), then add to Hamro Credit.
// If adding fails the source is refunded. `amount` must be a real number (a text amount used to turn into
// "20" + "5" = "205" credits).
async function convertToCredit(req, res, { fromTable, label }) {
  try {
    const amount = parseAmount(req.body && req.body.amount, { min: 0.01, max: 1000000 });
    if (amount === null) {
      return res.status(400).json({ success: false, message: 'Valid amount required' });
    }

    const taken = await changeBalance(fromTable, req.merchant.id, -amount);
    if (!taken.ok) {
      if (taken.reason === 'INSUFFICIENT' || taken.reason === 'NO_ROW') {
        return res.status(400).json({ success: false, message: `Insufficient ${label} balance` });
      }
      return res.status(409).json({ success: false, message: 'Please try again in a moment.' });
    }

    const added = await changeBalance('hamro_credits', req.merchant.id, amount, { create: true, startBalance: 0 });
    if (!added.ok) {
      await changeBalance(fromTable, req.merchant.id, amount);   // give it back
      return res.status(500).json({ success: false, message: 'Could not convert. Your balance was not changed.' });
    }

    await supabase.from('credit_transactions').insert([{
      merchant_id: req.merchant.id,
      type: 'purchase',
      amount,
      note: `Converted ₹${amount} from ${label} to Hamro Credit`
    }]);

    return res.json({
      success: true,
      message: `₹${amount} converted from ${label} to Hamro Credit`,
      data: { converted: amount }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
}

// Convert Hamro Bonus to Hamro Credit
router.post('/bonus/convert-to-credit', authMiddleware, rateLimit({ windowMs: 60000, max: 15 }),
  (req, res) => convertToCredit(req, res, { fromTable: 'hamro_bonus', label: 'Hamro Bonus' }));

// Hamro Cash was removed (payments go straight to the merchant's UPI), so converting it is no longer possible.
router.post('/cash/convert-to-credit', authMiddleware, (req, res) => {
  return res.status(410).json({ success: false, code: 'ENDPOINT_RETIRED', message: 'Hamro Cash is no longer used.' });
});

// Admin — create promo code
router.post('/admin/create', adminMiddleware, async (req, res) => {
  try {
    const { code, type, usage_limit, expires_at } = req.body || {};
    const value = parseAmount(Number(req.body && req.body.value), { min: 0.01, max: 100000 });

    if (!code || !type || value === null) {
      return res.status(400).json({ success: false, message: 'code, type and a valid positive value required' });
    }
    const limit = usage_limit === undefined || usage_limit === null || usage_limit === '' ? 1 : Number(usage_limit);
    if (!Number.isInteger(limit) || (limit !== -1 && limit < 1)) {
      return res.status(400).json({ success: false, message: 'usage_limit must be -1 (unlimited) or a whole number of 1 or more' });
    }

    const { data, error } = await supabase
      .from('promo_codes')
      .insert([{
        code: String(code).trim().toUpperCase(),
        type,
        value,
        usage_limit: limit,
        expires_at: expires_at || null
      }])
      .select()
      .single();

    if (error) {
      if (error.code === '23505') {
        return res.status(400).json({ success: false, message: 'Promo code already exists' });
      }
      throw error;
    }

    return res.json({ success: true, message: 'Promo code created', data });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Admin — list promo codes
router.get('/admin/list', adminMiddleware, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('promo_codes')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) throw error;
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Admin — toggle promo code
router.patch('/admin/:id/toggle', adminMiddleware, async (req, res) => {
  try {
    const { data: promo } = await supabase
      .from('promo_codes')
      .select('is_active')
      .eq('id', req.params.id)
      .maybeSingle();
    if (!promo) return res.status(404).json({ success: false, message: 'Promo code not found' });

    await supabase
      .from('promo_codes')
      .update({ is_active: !promo.is_active })
      .eq('id', req.params.id);

    return res.json({ success: true, message: 'Promo code updated' });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
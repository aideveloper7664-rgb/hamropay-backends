const express = require('express');
const router = express.Router();
const supabase = require('../config/supabase');
const { authMiddleware } = require('../middleware/auth');
const { adminMiddleware } = require('../middleware/auth');
const { parseAmount, changeBalance, round2 } = require('../services/balance.service');

// Get credit balance
router.get('/balance', authMiddleware, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('hamro_credits')
      .select('*')
      .eq('merchant_id', req.merchant.id)
      .single();

    if (error && error.code === 'PGRST116') {
      const { data: newCredit } = await supabase
        .from('hamro_credits')
        .insert([{ merchant_id: req.merchant.id, balance: 20 }])
        .select()
        .single();
      return res.json({ success: true, data: newCredit });
    }

    if (error) throw error;
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Old UTR-based purchase endpoint is retired. It trusted a client-sent amount and was not tied to an order,
// so it could be abused. Credits are now bought only through POST /api/billing/checkout {kind:'credits'}.
router.post('/purchase', authMiddleware, (req, res) => {
  return res.status(410).json({
    success: false,
    code: 'ENDPOINT_RETIRED',
    message: "This endpoint is no longer available. Use POST /api/billing/checkout with { kind: 'credits', amount } instead."
  });
});

// Get credit history
router.get('/history', authMiddleware, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('credit_transactions')
      .select('*')
      .eq('merchant_id', req.merchant.id)
      .order('created_at', { ascending: false })
      .limit(50);

    if (error) throw error;
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Admin — manually add credits
router.post('/admin/add', adminMiddleware, async (req, res) => {
  try {
    const { merchant_id, note } = req.body || {};
    const amount = parseAmount(req.body && req.body.amount, { min: 0.01, max: 1000000 });

    if (!merchant_id || amount === null) {
      return res.status(400).json({ success: false, message: 'merchant_id and a valid positive amount required' });
    }

    const r = await changeBalance('hamro_credits', merchant_id, amount, { create: true });
    if (!r.ok) return res.status(500).json({ success: false, message: 'Could not add credits. Try again.' });

    await supabase
      .from('credit_transactions')
      .insert([{
        merchant_id,
        type: 'purchase',
        amount,
        note: note ? String(note).slice(0, 200) : `Admin added ${amount} credits`
      }]);

    return res.json({ success: true, message: `${amount} credits added`, data: { new_balance: r.balance } });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Deduct credits (internal use). Safe against two requests spending the same balance.
const deductCredits = async (merchant_id, amount, order_id, note) => {
  const amt = parseAmount(amount, { min: 0.01, max: 10000000 });
  if (amt === null) throw new Error('Invalid amount');

  const r = await changeBalance('hamro_credits', merchant_id, -amt, {
    extra: (row) => ({ total_spent: round2((Number(row.total_spent) || 0) + amt) })
  });
  if (!r.ok) throw new Error('Insufficient Hamro Credits');

  await supabase
    .from('credit_transactions')
    .insert([{
      merchant_id,
      type: 'deduct',
      amount: amt,
      order_id,
      note: note || `Commission deducted`
    }]);
};

module.exports = router;
module.exports.deductCredits = deductCredits;
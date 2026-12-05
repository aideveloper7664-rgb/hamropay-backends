const express = require('express');
const router = express.Router();
const supabase = require('../config/supabase');
const { authMiddleware } = require('../middleware/auth');
const PL = require('../services/plans.service');
const { checkPlanLimits } = require('./plans');
const { parseAmount, changeBalance, rateLimit } = require('../services/balance.service');

// Get Wallet Balance
router.get('/balance', authMiddleware, async (req, res) => {
  try {
    const { data: wallet, error } = await supabase
      .from('wallets')
      .select('*')
      .eq('merchant_id', req.merchant.id)
      .single();

    if (error) throw error;

    // Get plan info (purana/unknown naam jaise "Blaze" ya expired plan -> FREE)
    const { data: merchantPlan } = await supabase
      .from('merchant_plans')
      .select('*, plans(*)')
      .eq('merchant_id', req.merchant.id)
      .maybeSingle();
    const effPlan = await PL.getMerchantPlan(req.merchant.id);

    return res.json({
      success: true,
      data: {
        balance: wallet.balance || 0,
        total_earned: wallet.total_earned || 0,
        wallet_limit: merchantPlan?.plans?.wallet_limit || 500,
        plan_name: effPlan.plan.name,
        plan_expires_at: effPlan.expires_at
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Get Transactions
router.get('/transactions', authMiddleware, async (req, res) => {
  try {
    const { data: transactions, error } = await supabase
      .from('transactions')
      .select('*')
      .eq('merchant_id', req.merchant.id)
      .order('created_at', { ascending: false })
      .limit(50);

    if (error) throw error;
    return res.json({ success: true, data: transactions });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Withdraw Request
// Order of operations matters: money is taken from the wallet FIRST (atomic compare-and-set), and only then
// is the request saved. If saving fails the money is put back. This stops two parallel requests from
// withdrawing the same balance twice.
router.post('/withdraw', authMiddleware, rateLimit({ windowMs: 60000, max: 10 }), async (req, res) => {
  try {
    const b = req.body || {};
    const amount = parseAmount(b.amount, { min: 1, max: 1000000 });
    const method = b.method === undefined || b.method === null || b.method === '' ? 'upi' : String(b.method);

    if (amount === null) {
      return res.status(400).json({ success: false, message: 'Enter a valid amount (up to 2 decimals)' });
    }
    if (!['upi', 'bank'].includes(method)) {
      return res.status(400).json({ success: false, message: 'Method must be upi or bank' });
    }

    let details;
    if (method === 'upi') {
      const upi = String(b.upi_id || '').trim();
      if (!/^[\w.\-]{2,64}@[A-Za-z0-9]{2,32}$/.test(upi)) {
        return res.status(400).json({ success: false, message: 'Enter a valid UPI ID (like name@bank)' });
      }
      details = { upi_id: upi, bank_name: null, account_number: null, ifsc_code: null, account_holder: null };
    } else {
      const bank_name = String(b.bank_name || '').trim().slice(0, 80);
      const account_number = String(b.account_number || '').trim();
      const ifsc_code = String(b.ifsc_code || '').trim().toUpperCase();
      const account_holder = String(b.account_holder || '').trim().slice(0, 80);
      if (!bank_name || !account_holder) {
        return res.status(400).json({ success: false, message: 'All bank details required' });
      }
      if (!/^\d{6,20}$/.test(account_number)) {
        return res.status(400).json({ success: false, message: 'Enter a valid account number' });
      }
      if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc_code)) {
        return res.status(400).json({ success: false, message: 'Enter a valid IFSC code' });
      }
      details = { upi_id: null, bank_name, account_number, ifsc_code, account_holder };
    }

    // Check plan withdrawal limits
    const limitCheck = await checkPlanLimits(req.merchant.id, 'withdraw');
    if (!limitCheck.allowed) {
      return res.status(400).json({ success: false, message: limitCheck.message });
    }

    // Get settings for min withdrawal
    const { data: settings } = await supabase
      .from('settings')
      .select('min_withdrawal')
      .limit(1)
      .maybeSingle();

    const minWithdrawal = Number(settings && settings.min_withdrawal) || 100;

    if (amount < minWithdrawal) {
      return res.status(400).json({
        success: false,
        message: `Minimum withdrawal amount is ₹${minWithdrawal}`
      });
    }

    // 1) take the money (fails cleanly if balance is not enough, even with parallel requests)
    const taken = await changeBalance('wallets', req.merchant.id, -amount);
    if (!taken.ok) {
      if (taken.reason === 'INSUFFICIENT') return res.status(400).json({ success: false, message: 'Insufficient balance' });
      if (taken.reason === 'BUSY') return res.status(409).json({ success: false, message: 'Please try again in a moment.' });
      return res.status(400).json({ success: false, message: 'Wallet not found' });
    }

    // 2) save the request; if that fails give the money back
    const { data: withdrawal, error } = await supabase
      .from('withdrawals')
      .insert([{ merchant_id: req.merchant.id, amount, method, ...details, status: 'pending' }])
      .select()
      .single();

    if (error || !withdrawal) {
      await changeBalance('wallets', req.merchant.id, amount);
      console.error('[withdraw] insert failed, refunded:', error && error.message);
      return res.status(500).json({ success: false, message: 'Could not submit the withdrawal. Your balance was not changed.' });
    }

    return res.json({
      success: true,
      message: 'Withdrawal request submitted',
      data: {
        withdrawal_id: withdrawal.id,
        amount,
        method,
        status: 'pending'
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Get Withdrawal History
router.get('/withdrawals', authMiddleware, async (req, res) => {
  try {
    const { data: withdrawals, error } = await supabase
      .from('withdrawals')
      .select('*')
      .eq('merchant_id', req.merchant.id)
      .order('created_at', { ascending: false });

    if (error) throw error;
    return res.json({ success: true, data: withdrawals });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Payment History: har checkout (pending / timeout / cancelled / failed / success) + purani confirmed payments
// ?limit=100 (1-200)  ?before=<ISO created_at>  (agla page: response ka next_before)
router.get('/payments', authMiddleware, async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 200);
    let before = null;
    if (req.query.before) {
      before = new Date(String(req.query.before));
      if (isNaN(before.getTime())) {
        return res.status(400).json({ success: false, message: 'Invalid before date' });
      }
    }

    let sq = supabase.from('checkout_sessions').select('*')
      .eq('merchant_id', req.merchant.id)
      .eq('is_test', false)            // test-mode orders history me nahi dikhte
      .order('created_at', { ascending: false })
      .limit(limit + 1);
    let tq = supabase.from('transactions').select('*')
      .eq('merchant_id', req.merchant.id)
      .order('created_at', { ascending: false })
      .limit(limit + 1);
    if (before) {
      sq = sq.lt('created_at', before.toISOString());
      tq = tq.lt('created_at', before.toISOString());
    }

    const [sRes, tRes] = await Promise.all([sq, tq]);
    if (sRes.error) throw sRes.error;
    if (tRes.error) throw tRes.error;
    const sessions = sRes.data || [];
    const txns = tRes.data || [];

    // Link titles
    const linkIds = [...new Set(sessions.map((x) => x.link_id).filter(Boolean))];
    const titles = {};
    if (linkIds.length) {
      const { data: links } = await supabase
        .from('payment_links').select('link_id, title')
        .eq('merchant_id', req.merchant.id).in('link_id', linkIds);
      (links || []).forEach((l) => { titles[l.link_id] = l.title; });
    }

    // transactions.order_id = orders.id (uuid): readable ORD_ code chahiye
    const orderUuids = [...new Set(txns.map((t) => t.order_id).filter(Boolean))];
    const orderCodes = {};
    if (orderUuids.length) {
      const { data: orders } = await supabase
        .from('orders').select('id, order_id')
        .eq('merchant_id', req.merchant.id).in('id', orderUuids);
      (orders || []).forEach((o) => { orderCodes[o.id] = o.order_id; });
    }

    const txnByUtr = new Map(txns.filter((t) => t.utr).map((t) => [t.utr, t]));
    const sessionUtrs = new Set(sessions.filter((x) => x.utr).map((x) => x.utr));
    const now = Date.now();

    const rows = sessions.map((x) => {
      let status;
      if (x.status === 'paid') status = 'success';
      else if (x.status === 'expired') status = 'timeout';
      else if (x.status === 'pending') status = new Date(x.expires_at).getTime() <= now ? 'timeout' : 'pending';
      else status = x.status; // cancelled | failed
      const t = x.status === 'paid' ? txnByUtr.get(x.utr) : null;
      return {
        id: x.id,
        order_id: x.order_id || x.session_id,
        link_id: x.link_id,
        link_title: titles[x.link_id] || x.title || null,
        amount: Number(x.pay_amount),
        net_amount: t ? Number(t.net_amount) : null,
        commission: t ? Number(t.commission) : null,
        status,
        utr: x.utr || null,
        created_at: x.created_at,
        paid_at: x.paid_at || null,
        source: 'checkout'
      };
    });

    // Session ke bina hui confirmed payments (purani / developer API)
    for (const t of txns) {
      if (t.utr && sessionUtrs.has(t.utr)) continue;
      rows.push({
        id: t.id,
        order_id: orderCodes[t.order_id] || null,
        link_id: null,
        link_title: null,
        amount: Number(t.amount),
        net_amount: Number(t.net_amount),
        commission: Number(t.commission),
        status: 'success',
        utr: t.utr || null,
        created_at: t.created_at,
        paid_at: t.created_at,
        source: 'manual'
      });
    }

    rows.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    const hasMore = rows.length > limit || sessions.length > limit || txns.length > limit;
    const page = rows.slice(0, limit);

    return res.json({
      success: true,
      data: {
        payments: page,
        has_more: hasMore,
        next_before: page.length ? page[page.length - 1].created_at : null
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
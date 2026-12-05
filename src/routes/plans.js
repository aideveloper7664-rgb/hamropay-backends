const express = require('express');
const router = express.Router();
const supabase = require('../config/supabase');
const { authMiddleware } = require('../middleware/auth');
const P = require('../services/plans.service');
const { changeBalance, rateLimit } = require('../services/balance.service');

// Public: 7 plans ki poori list (pricing page)
router.get('/', (req, res) => {
  return res.json({ success: true, data: P.ORDER.map((k) => P.publicPlan(P.PLANS[k])) });
});

// Public: duration options + discount (for the "choose duration" step). Optional ?plan=BASIC adds the price of each option.
router.get('/durations', (req, res) => {
  const plan = req.query.plan ? P.lookup(req.query.plan) : null;
  const data = P.DURATIONS.map((d) => (plan && plan.price > 0 ? P.priceFor(plan, d.months) : { ...d }));
  return res.json({ success: true, data });
});

// Merchant: abhi ka plan + is cycle ka usage
router.get('/current', authMiddleware, async (req, res) => {
  try {
    const { plan, expired, row, expires_at } = await P.getMerchantPlan(req.merchant.id);
    const { urls } = await P.listWebhookUrls(req.merchant);
    const { data: accts } = await supabase.from('cashier_accounts').select('type').eq('merchant_id', req.merchant.id);
    const used = { fampay: 0, paytm_mid: 0, amazon: 0 };
    (accts || []).forEach((a) => { if (used[a.type] !== undefined) used[a.type] += 1; });
    return res.json({
      success: true,
      data: {
        plan: P.publicPlan(plan),
        expires_at,
        expired_recently: expired,
        usage: {
          links_used: row ? Number(row.links_used) || 0 : 0,
          links_limit: plan.links_per_month,
          webhooks_used: urls.length,
          webhooks_limit: plan.webhooks,
          accounts_used: used
        }
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Upgrade / renew via Hamro Cash (wallet balance). Sab plans 30 din ke.
router.post('/upgrade', authMiddleware, rateLimit({ windowMs: 60000, max: 10 }), async (req, res) => {
  try {
    const key = String((req.body && (req.body.plan_id || req.body.plan || req.body.plan_name)) || '').trim();
    if (!key) return res.status(400).json({ success: false, message: 'plan_id required' });

    // plan_id = plan ka naam (BASIC...) ya plans table ki UUID
    let target = P.lookup(key);
    if (!target) {
      const { data: byId } = await supabase.from('plans').select('id, name').eq('id', key).maybeSingle();
      if (byId) target = P.lookup(byId.name);
    }
    if (!target) return res.status(404).json({ success: false, message: 'Plan not found' });

    const can = await P.checkCanBuy(req.merchant.id, target);
    if (!can.ok) return res.status(400).json({ success: false, message: can.message });

    // price comes from plan + months (never from the client)
    const rawMonths = req.body && req.body.months;
    const months = rawMonths === undefined || rawMonths === null || rawMonths === '' ? 1 : Number(rawMonths);
    const pricing = P.priceFor(target, months);
    if (!pricing) return res.status(400).json({ success: false, message: 'Invalid duration. Choose 1, 3, 6, 12 or 24 months.' });

    // Take the money atomically (fails cleanly if the balance is not enough or changed in between)
    const taken = await changeBalance('wallets', req.merchant.id, -pricing.final_price);
    if (!taken.ok) {
      if (taken.reason === 'INSUFFICIENT' || taken.reason === 'NO_ROW') {
        return res.status(400).json({ success: false, message: `Insufficient Hamro Cash. Need ₹${pricing.final_price}, have ₹${taken.balance || 0}` });
      }
      return res.status(409).json({ success: false, message: 'Balance changed, please try again.' });
    }

    let activated;
    try {
      activated = await P.activatePlan(req.merchant.id, target, pricing.months);
    } catch (e) {
      // Plan could not be set -> give the money back
      await changeBalance('wallets', req.merchant.id, pricing.final_price);
      return res.status(500).json({ success: false, message: 'Could not activate the plan. Your Hamro Cash was not charged.' });
    }
    const newExpiry = activated.expires_at;

    return res.json({
      success: true,
      message: `${target.name} plan activated for ${pricing.duration_days} days!`,
      data: { plan_name: target.name, expires_at: newExpiry, charged: pricing.final_price, months: pricing.months, discount_percent: pricing.discount_percent }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Purana helper (wallet.js use karta hai): withdraw limit + link limit check
const checkPlanLimits = async (merchant_id, action) => {
  try {
    if (action === 'create_link') {
      const { plan, row } = await P.getMerchantPlan(merchant_id);
      if (plan.links_per_month !== null && row && Number(row.links_used) >= plan.links_per_month) {
        return { allowed: false, message: `Payment link limit reached (${plan.links_per_month}/month). Upgrade your plan.` };
      }
      return { allowed: true, plan };
    }
    if (action === 'withdraw') {
      const { data: mp } = await supabase.from('merchant_plans').select('*, plans(*)').eq('merchant_id', merchant_id).maybeSingle();
      const weeklyLimit = mp && mp.plans && mp.plans.withdrawal_per_week !== undefined && mp.plans.withdrawal_per_week !== null ? mp.plans.withdrawal_per_week : -1;
      if (weeklyLimit !== -1) {
        const weekStart = new Date();
        weekStart.setDate(weekStart.getDate() - weekStart.getDay());
        const { data: weekly } = await supabase.from('withdrawals').select('id').eq('merchant_id', merchant_id).gte('created_at', weekStart.toISOString());
        if (weekly && weekly.length >= weeklyLimit) {
          return { allowed: false, message: `Weekly withdrawal limit reached (${weeklyLimit}/week). Upgrade your plan.` };
        }
      }
    }
    return { allowed: true };
  } catch {
    return { allowed: true };
  }
};

module.exports = router;
module.exports.checkPlanLimits = checkPlanLimits;

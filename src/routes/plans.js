const express = require('express');
const router = express.Router();
const supabase = require('../config/supabase');
const { authMiddleware } = require('../middleware/auth');
const P = require('../services/plans.service');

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

// Paying with Hamro Cash was removed (there is no cash balance any more).
// Plans are bought with UPI: POST /api/billing/checkout { kind: 'plan', plan, months }.
router.post('/upgrade', authMiddleware, (req, res) => {
  return res.status(410).json({
    success: false,
    code: 'ENDPOINT_RETIRED',
    message: "Hamro Cash is no longer used. Buy a plan with UPI: POST /api/billing/checkout with { kind: 'plan', plan, months }."
  });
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

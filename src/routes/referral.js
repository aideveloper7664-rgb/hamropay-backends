const express = require('express');
const router = express.Router();
const supabase = require('../config/supabase');
const { authMiddleware } = require('../middleware/auth');
const { round2, changeBalance } = require('../services/balance.service');

const Settings = require('../services/settings.service');   // referral % lives in the DB (admin can edit), default 18

// Get referral info
router.get('/info', authMiddleware, async (req, res) => {
  try {
    const { data: merchant } = await supabase
      .from('merchants')
      .select('referral_code')
      .eq('id', req.merchant.id)
      .single();

    const { data: referrals } = await supabase
      .from('referrals')
      .select('*, merchants!referred_id(name, email, created_at)')
      .eq('referrer_id', req.merchant.id);

    const totalEarnings = referrals?.reduce((sum, r) => sum + (r.cashback_amount || 0), 0) || 0;
    const totalReferrals = referrals?.length || 0;
    const successfulReferrals = referrals?.filter(r => r.status === 'completed').length || 0;

    return res.json({
      success: true,
      data: {
        referral_code: merchant.referral_code,
        referral_url: `${process.env.FRONTEND_URL}/register?ref=${merchant.referral_code}`,
        cashback_percent: await Settings.get('referral_cashback_percent'),
        total_referrals: totalReferrals,
        successful_referrals: successfulReferrals,
        total_earnings: totalEarnings,
        referrals: referrals || []
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Process referral cashback (called after the referred merchant's first credit purchase).
// The referral row is claimed first (pending -> completed), so the cashback can only ever be paid once.
const processReferralCashback = async (merchant_id, purchase_amount) => {
  try {
    const { data: merchant } = await supabase
      .from('merchants')
      .select('referred_by')
      .eq('id', merchant_id)
      .maybeSingle();

    if (!merchant || !merchant.referred_by) return;

    const base = Number(purchase_amount);
    if (!Number.isFinite(base) || base <= 0) return;

    const percent = await Settings.get('referral_cashback_percent');
    const cashback = round2(base * percent / 100);
    if (cashback <= 0) return;

    // Claim the pending referral (atomic: only one request can flip it)
    const { data: claimed } = await supabase
      .from('referrals')
      .update({ status: 'completed', cashback_amount: cashback })
      .eq('referrer_id', merchant.referred_by)
      .eq('referred_id', merchant_id)
      .eq('status', 'pending')
      .select();

    if (!claimed || !claimed.length) return;

    const added = await changeBalance('hamro_credits', merchant.referred_by, cashback, { create: true });
    if (!added.ok) {
      // could not pay -> put the referral back so it can be retried
      await supabase.from('referrals').update({ status: 'pending', cashback_amount: 0 }).eq('id', claimed[0].id);
      return;
    }

    await supabase.from('credit_transactions').insert([{
      merchant_id: merchant.referred_by,
      type: 'purchase',
      amount: cashback,
      note: `${percent}% referral cashback from referred merchant's first credit purchase`
    }]);
  } catch (err) {
    console.error('Referral cashback error:', err.message);
  }
};

// Called right after a NEW merchant is created: links them to the referrer (by referral code) and creates the
// pending referral row. Never throws - a bad/unknown code simply means "no referral".
const registerReferral = async (newMerchantId, referralCode) => {
  try {
    const code = String(referralCode || '').trim().toUpperCase();
    if (!code || code.length > 30) return false;
    const { data: referrer } = await supabase
      .from('merchants').select('id, is_active').eq('referral_code', code).maybeSingle();
    if (!referrer || referrer.is_active === false || referrer.id === newMerchantId) return false;
    await supabase.from('merchants').update({ referred_by: referrer.id }).eq('id', newMerchantId);
    await supabase.from('referrals').insert([{ referrer_id: referrer.id, referred_id: newMerchantId, status: 'pending', cashback_amount: 0 }]);
    // optional welcome bonus for the new merchant (admin sets the amount; 0 = off)
    const bonus = await Settings.get('referral_signup_bonus');
    if (bonus > 0) await changeBalance('hamro_bonus', newMerchantId, bonus, { create: true });
    return true;
  } catch (err) {
    console.error('Register referral error:', err.message);
    return false;
  }
};

module.exports = router;
module.exports.processReferralCashback = processReferralCashback;
module.exports.registerReferral = registerReferral;
const express = require('express');
const router = express.Router();
const { v4: uuidv4 } = require('uuid');
const supabase = require('../config/supabase');
const { authMiddleware } = require('../middleware/auth');
const P = require('../services/plans.service');
const { parseAmount, changeBalance, round2, rateLimit } = require('../services/balance.service');

// Create Order
router.post('/create', authMiddleware, async (req, res) => {
  try {
    const { customer_name, customer_email } = req.body || {};
    const amount = parseAmount(req.body && req.body.amount, { min: 1, max: 1000000 });

    if (amount === null) {
      return res.status(400).json({ success: false, message: 'Valid amount required' });
    }

    // Check if merchant has active cashier
    const { data: cashier } = await supabase
      .from('cashier_accounts')
      .select('id, upi_id, type')
      .eq('merchant_id', req.merchant.id)
      .eq('is_active', true)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!cashier) {
      return res.status(400).json({
        success: false,
        message: 'Please connect FamPay or Paytm account first'
      });
    }

    // Check Hamro Credit balance
    const { data: credit } = await supabase
      .from('hamro_credits')
      .select('balance')
      .eq('merchant_id', req.merchant.id)
      .single();

    if (!credit || credit.balance <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Insufficient Hamro Credits. Please purchase more credits.'
      });
    }

    const orderId = 'ORD_' + uuidv4().replace(/-/g, '').toUpperCase().slice(0, 16);

    const { data: order, error } = await supabase
      .from('orders')
      .insert([{
        merchant_id: req.merchant.id,
        order_id: orderId,
        amount,
        customer_name,
        customer_email,
        status: 'pending',
        expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString()
      }])
      .select()
      .single();

    if (error) throw error;

    // Get settings for fallback
    const { data: settings } = await supabase
      .from('settings')
      .select('fampay_upi, fampay_qr')
      .single();

    return res.status(201).json({
      success: true,
      message: 'Order created',
      data: {
        order_id: orderId,
        amount,
        upi_id: cashier.upi_id,
        cashier_type: cashier.type,
        qr_code: `https://api.qrserver.com/v1/create-qr-code/?size=400x400&margin=0&data=upi://pay?pa=${cashier.upi_id}&pn=Payment&am=${amount}&cu=INR`,
        expires_at: order.expires_at,
        payment_url: `${process.env.FRONTEND_URL || ''}/pay/${orderId}`
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Verify UTR
router.post('/verify', authMiddleware, rateLimit({ windowMs: 60000, max: 20 }), async (req, res) => {
  try {
    const { order_id, utr } = req.body;

    if (!order_id || !utr) {
      return res.status(400).json({ success: false, message: 'order_id and utr required' });
    }

    // Check order exists
    const { data: order, error: orderError } = await supabase
      .from('orders')
      .select('*')
      .eq('order_id', order_id)
      .eq('merchant_id', req.merchant.id)
      .single();

    if (orderError || !order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    if (order.status === 'success') {
      return res.status(400).json({ success: false, message: 'Order already paid' });
    }

    if (new Date() > new Date(order.expires_at)) {
      await supabase.from('orders').update({ status: 'expired' }).eq('order_id', order_id);
      return res.status(400).json({ success: false, message: 'Order expired' });
    }

    // Check UTR already used
    const { data: existingTxn } = await supabase
      .from('transactions')
      .select('id')
      .eq('utr', utr)
      .single();

    if (existingTxn) {
      return res.status(400).json({ success: false, message: 'UTR already used' });
    }

    // Check merchant cashier
    const { data: cashier } = await supabase
      .from('cashier_accounts')
      .select('*')
      .eq('merchant_id', req.merchant.id)
      .eq('is_active', true)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    // Verify UTR
    let verified = null;

    if (cashier && cashier.type === 'paytm_mid') {
      return res.status(400).json({ success: false, message: 'Paytm MID payments are verified automatically from the checkout page.' });
    }

    if (cashier && cashier.type === 'amazon' && cashier.gmail_app_password) {
      // Amazon Pay: history service (provider filter ke saath) se exact UTR + amount match
      const { getFamPayHistory } = require('../services/history.service');
      const { decryptAppPassword } = require('../services/checkout.service');
      let scan;
      try {
        scan = await getFamPayHistory(`${cashier.merchant_id}:${cashier.id}:order`, {
          email: cashier.gmail_email,
          appPassword: decryptAppPassword(cashier.gmail_app_password),
          days: 7,
          limit: 50,
          ttlMs: 3000,
          provider: cashier.type
        });
      } catch (e) {
        console.error('[order/verify] amazon gmail error:', e && e.message);
        return res.status(502).json({ success: false, message: 'Could not read payment emails right now. Please try again in a moment.' });
      }
      const hit = scan.transactions.find((t) =>
        (t.reference === utr || t.alt_reference === utr) &&
        Math.abs(t.amount - Number(order.amount)) < 0.005
      );
      verified = hit ? { messageId: hit.message_id } : null;
    } else if (cashier && cashier.type === 'fampay' && cashier.gmail_app_password) {
      // Decrypt app password
      const crypto = require('crypto');
      const key = process.env.ENCRYPTION_KEY.padEnd(32, '0').slice(0, 32);
      const [ivHex, encrypted] = cashier.gmail_app_password.split(':');
      const iv = Buffer.from(ivHex, 'hex');
      const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
      let decrypted = decipher.update(encrypted, 'hex', 'utf8');
      decrypted += decipher.final('utf8');

      const gmailService = require('../services/gmail.service');
      verified = await gmailService.verifyUTRWithCredentials(
        utr, order.amount, cashier.gmail_email, decrypted
      );
    } else {
      // Fallback to admin Gmail
      const gmailService = require('../services/gmail.service');
      verified = await gmailService.verifyUTR(utr, order.amount);
    }

    if (!verified) {
      return res.status(400).json({ success: false, message: 'Payment not found. Check UTR and try again.' });
    }

    // Commission (taken from Hamro Credits)
    const { plan: mPlan } = await P.getMerchantPlan(req.merchant.id);
    const commissionPercent = P.commissionPercent(mPlan);
    const orderAmount = Number(order.amount);
    const commission = round2((orderAmount * commissionPercent) / 100);
    const netAmount = round2(orderAmount - commission);

    // Save transaction first (UTR is unique, so a UTR can only ever settle one order)
    const { error: txnError } = await supabase
      .from('transactions')
      .insert([{
        order_id: order.id,
        merchant_id: req.merchant.id,
        amount: orderAmount,
        commission,
        net_amount: netAmount,
        utr,
        gmail_message_id: verified.messageId
      }]);

    if (txnError) {
      const dup = txnError.code === '23505';
      return res.status(400).json({ success: false, message: dup ? 'UTR already used' : 'Could not record the payment. Try again.' });
    }

    // Take the commission from Hamro Credits atomically. If credits ran out meanwhile, undo the record.
    if (commission > 0) {
      const taken = await changeBalance('hamro_credits', req.merchant.id, -commission, {
        extra: (row) => ({ total_spent: round2((Number(row.total_spent) || 0) + commission) })
      });
      if (!taken.ok) {
        await supabase.from('transactions').delete().eq('utr', utr).eq('merchant_id', req.merchant.id);
        return res.status(400).json({
          success: false,
          message: 'Insufficient Hamro Credits to process payment. Please purchase more credits.'
        });
      }
      await supabase.from('credit_transactions').insert([{
        merchant_id: req.merchant.id,
        type: 'deduct',
        amount: commission,
        order_id: order_id,
        note: `Commission deducted for order ${order_id}`
      }]);
    }

    // Mark order paid. (Only still-pending orders, so a parallel request can't pay it twice.)
    await supabase
      .from('orders')
      .update({ status: 'success', utr })
      .eq('order_id', order_id)
      .eq('merchant_id', req.merchant.id)
      .eq('status', 'pending');

    // NOTE: the customer paid the merchant's OWN UPI account directly, so nothing is added to the Hamro Cash wallet.
    // (The old code also added net amount to the wallet, which let a merchant withdraw money Hamro Pay never held.)

    // Fire webhooks (plan ki limit tak)
    P.sendWebhooks(req.merchant, {
      event: 'payment.success',
      order_id,
      utr,
      amount: order.amount,
      net_amount: netAmount,
      commission
    });

    return res.json({
      success: true,
      message: 'Payment verified successfully',
      data: {
        order_id,
        utr,
        amount: order.amount,
        net_amount: netAmount,
        commission
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Check Order Status
router.get('/status/:order_id', async (req, res) => {
  try {
    const { data: order, error } = await supabase
      .from('orders')
      .select('*, merchants(name)')
      .eq('order_id', req.params.order_id)
      .single();

    if (error || !order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // Get merchant cashier
    const { data: cashier } = await supabase
      .from('cashier_accounts')
      .select('upi_id, type')
      .eq('merchant_id', order.merchant_id)
      .eq('is_active', true)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!cashier) {
      return res.status(409).json({ success: false, message: 'Merchant has no active payment account' });
    }

    return res.json({
      success: true,
      data: {
        order_id: order.order_id,
        amount: order.amount,
        status: order.status,
        expires_at: order.expires_at,
        merchant_name: order.merchants?.name || '',
        upi_id: cashier.upi_id,
        cashier_type: cashier.type,
        qr_code: `https://api.qrserver.com/v1/create-qr-code/?size=400x400&margin=0&data=${encodeURIComponent(`upi://pay?pa=${cashier.upi_id}&pn=Payment&am=${order.amount}&cu=INR`)}`
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

module.exports = router;
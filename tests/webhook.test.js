const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { boot, seed } = require('./helpers');

test('webhook is signed with the developer API key (HMAC-SHA256 of the raw body)', async () => {
  const T = await boot(); seed(T.fake);
  T.fake.tables.merchants[0].developer_api_key = 'hmpay_secret';
  T.fake.tables.merchant_webhooks = [{ id: 'w1', merchant_id: 'm1', url: 'https://8.8.8.8/hook' }];
  const P = require('../src/services/plans.service');
  const orig = { fetch: global.fetch };
  let seen = null;
  
  global.fetch = async (url, opt) => { if (String(url).startsWith('https://8.8.8.8')) { seen = { url, opt }; return { ok: true }; } return orig.fetch(url, opt); };
  try {
    await P.sendWebhooks(T.fake.tables.merchants[0], { event: 'payment.success', order_id: 'HP1', amount: 100 });
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(seen, 'webhook was sent');
    const expected = crypto.createHmac('sha256', 'hmpay_secret').update(seen.opt.body).digest('hex');
    assert.strictEqual(seen.opt.headers['X-HamroPay-Signature'], expected);
    assert.strictEqual(typeof seen.opt.headers['X-HamroPay-Signature'], 'string');
  } finally { global.fetch = orig.fetch; T.server.close(); }
});

test('redirect_url gets hp_order / hp_result on public-order (finished) and only hp_order while pending', async () => {
  const T = await boot(); seed(T.fake);
  const mk = (id, status) => ({ id, session_id: id, merchant_id: 'm1', status, base_amount: 100, pay_amount: 100, title: 'T', is_test: true, embedded: true, redirect_url: 'https://shop.example/back?x=1', expires_at: new Date(Date.now() + 600000).toISOString(), kind: 'api' });
  T.fake.tables.checkout_sessions = [mk('HPa', 'pending'), mk('HPb', 'paid'), mk('HPc', 'failed')];
  const get = async (id) => (await T.call('GET', '/api/developer/public-order/' + id)).j;
  try {
    const a = await get('HPa'), b = await get('HPb'), c = await get('HPc');
    assert.ok(a.success, JSON.stringify(a));
    const q = (j) => new URL(j.data.redirect_url).searchParams;
    assert.strictEqual(q(a).get('hp_order'), 'HPa'); assert.strictEqual(q(a).get('hp_result'), null);
    assert.strictEqual(q(b).get('hp_result'), 'success'); assert.strictEqual(q(c).get('hp_result'), 'failed');
    assert.strictEqual(q(b).get('x'), '1');
  } finally { T.server.close(); }
});

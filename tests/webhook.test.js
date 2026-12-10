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

test('webhook test endpoint: signed sample event, reports status; only saved URLs', async () => {
  const T = await boot(); seed(T.fake, 'BASIC');
  T.fake.tables.merchants[0].developer_api_key = 'hmpay_secret';
  T.fake.tables.merchant_webhooks = [{ id: 'w1', merchant_id: 'm1', url: 'https://8.8.8.8/hook' }];
  const orig = global.fetch; let seen = null;
  global.fetch = async (url, opt) => { if (String(url).startsWith('https://8.8.8.8')) { seen = { url, opt }; return { ok: true, status: 200 }; } return orig(url, opt); };
  try {
    let r = await T.call('POST', '/api/developer/webhooks/test', {}, T.M);
    assert.strictEqual(r.s, 200, JSON.stringify(r.j));
    assert.strictEqual(r.j.data[0].ok, true); assert.strictEqual(r.j.data[0].status, 200);
    assert.strictEqual(JSON.parse(seen.opt.body).event, 'payment.test');
    assert.strictEqual(seen.opt.headers['X-HamroPay-Signature'], crypto.createHmac('sha256', 'hmpay_secret').update(seen.opt.body).digest('hex'));
    r = await T.call('POST', '/api/developer/webhooks/test', { url: 'https://8.8.4.4/other' }, T.M);
    assert.strictEqual(r.s, 400);
  } finally { global.fetch = orig; T.server.close(); }
});

test('webhook deliveries are logged (ok and failed), listed, and can be resent', async () => {
  const T = await boot(); seed(T.fake, 'BASIC');
  T.fake.tables.merchants[0].developer_api_key = 'k';
  T.fake.tables.merchant_webhooks = [{ id: 'w1', merchant_id: 'm1', url: 'https://8.8.8.8/hook' }];
  const P = require('../src/services/plans.service');
  const orig = global.fetch; let status = 500; let calls = 0;
  global.fetch = async (url, opt) => { if (String(url).startsWith('https://8.8.8.8')) { calls++; return { ok: status < 300, status }; } return orig(url, opt); };
  try {
    await P.sendWebhooks(T.fake.tables.merchants[0], { event: 'payment.success', order_id: 'HP9', amount: 50 });
    await new Promise((r) => setTimeout(r, 80));
    let r = await T.call('GET', '/api/developer/webhooks/deliveries', null, T.M);
    assert.strictEqual(r.s, 200); assert.strictEqual(r.j.data.length, 1);
    assert.strictEqual(r.j.data[0].ok, false); assert.strictEqual(r.j.data[0].status_code, 500); assert.strictEqual(r.j.data[0].order_id, 'HP9'); assert.strictEqual(r.j.data[0].attempt, 1);
    status = 200;
    const id = r.j.data[0].id || (T.fake.tables.webhook_deliveries[0].id = 'd1');
    r = await T.call('POST', `/api/developer/webhooks/deliveries/${id}/resend`, {}, T.M);
    assert.strictEqual(r.s, 200, JSON.stringify(r.j)); assert.strictEqual(r.j.data.ok, true);
    await new Promise((x) => setTimeout(x, 40));
    assert.strictEqual(T.fake.tables.webhook_deliveries.length, 2);
    // removed URL cannot be resent to
    T.fake.tables.merchant_webhooks = [];
    r = await T.call('POST', `/api/developer/webhooks/deliveries/${id}/resend`, {}, T.M);
    assert.strictEqual(r.s, 400);
  } finally { global.fetch = orig; T.server.close(); }
});

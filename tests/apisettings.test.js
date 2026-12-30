const test = require('node:test');
const assert = require('node:assert');
const { boot, seed } = require('./helpers');

test('webhook triggers + switch routing + IP whitelist', async () => {
  const T = await boot(); seed(T.fake, 'BASIC');
  T.fake.tables.merchants[0].developer_api_key = 'k';
  T.fake.tables.merchant_webhooks = [{ id: 'w1', merchant_id: 'm1', url: 'https://8.8.8.8/a' }, { id: 'w2', merchant_id: 'm1', url: 'https://8.8.4.4/b' }];
  T.fake.tables.developer_settings = T.fake.tables.developer_settings || [];
  const P = require('../src/services/plans.service');
  const orig = global.fetch; const hits = [];
  global.fetch = async (url, opt) => { if (/^https:\/\/8\.8\./.test(String(url))) { hits.push(String(url)); return { ok: true, status: 200 }; } return orig(url, opt); };
  const wait = () => new Promise((r) => setTimeout(r, 60));
  try {
    const m = T.fake.tables.merchants[0];
    // defaults: success ON (both urls), failed OFF
    await P.sendWebhooks(m, { event: 'payment.success', order_id: 'X1' }); await wait();
    assert.strictEqual(hits.length, 2); hits.length = 0;
    await P.sendWebhooks(m, { event: 'payment.failed', order_id: 'X1' }); await wait();
    assert.strictEqual(hits.length, 0);
    // enable failed via API
    let r = await T.call('PUT', '/api/developer/settings', { webhook_failed: true, webhook_success: false }, T.M);
    assert.strictEqual(r.s, 200, JSON.stringify(r.j));
    await P.sendWebhooks(m, { event: 'payment.failed', order_id: 'X1' }); await wait();
    assert.strictEqual(hits.length, 2); hits.length = 0;
    await P.sendWebhooks(m, { event: 'payment.success', order_id: 'X1' }); await wait();
    assert.strictEqual(hits.length, 0);
    await T.call('PUT', '/api/developer/settings', { webhook_success: true }, T.M);
    // switch routing
    T.fake.tables.checkout_sessions = [{ id: 's', session_id: 'HPS', merchant_id: 'm1', webhook_id: 'w2' }];
    await P.sendWebhooks(m, { event: 'payment.success', order_id: 'HPS' }); await wait();
    assert.deepStrictEqual(hits, ['https://8.8.4.4/b']); hits.length = 0;
    // webhooks list has ids + triggers
    r = await T.call('GET', '/api/developer/webhooks', null, T.M);
    assert.strictEqual(r.j.data[0].id, 'w1'); assert.strictEqual(r.j.triggers.success, true);
    // IP validation + enforcement
    r = await T.call('PUT', '/api/developer/settings', { allowed_ips: ['nope'] }, T.M);
    assert.strictEqual(r.s, 400);
    r = await T.call('PUT', '/api/developer/settings', { allowed_ips: ['9.9.9.9'] }, T.M);
    assert.strictEqual(r.s, 200);
    r = await T.call('POST', '/api/developer/create-order', { hamro_api: 'k', amount: 10 });
    assert.strictEqual(r.s, 403); assert.strictEqual(r.j.code, 'IP_NOT_ALLOWED');
    await T.call('PUT', '/api/developer/settings', { allowed_ips: [] }, T.M);
    r = await T.call('POST', '/api/developer/create-order?switch=nope', { hamro_api: 'k', amount: 10 });
    assert.strictEqual(r.s, 400);
  } finally { global.fetch = orig; T.server.close(); }
});

test('admin login-as-merchant gives 1h merchant token and blocks blocked merchants', async () => {
  const T = await boot(); seed(T.fake, 'BASIC');
  const jwt = require('jsonwebtoken');
  try {
  const r = await T.call('POST', '/admin/data/merchants/m1/impersonate', {}, T.ADMIN);
  assert.equal(r.s, 200);
  const d = jwt.verify(r.j.data.token, 'testsecret');
  assert.equal(d.id, 'm1'); assert.equal(d.role, 'merchant'); assert.equal(d.imp, 'adm1');
  assert.ok(d.exp - d.iat <= 3600);
  T.fake.tables.merchants[0].is_active = false;
  const b = await T.call('POST', '/admin/data/merchants/m1/impersonate', {}, T.ADMIN);
  assert.equal(b.s, 400);
  assert.equal((await T.call('POST', '/admin/data/merchants/nope/impersonate', {}, T.ADMIN)).s, 404);
  } finally { T.server.close(); }
});

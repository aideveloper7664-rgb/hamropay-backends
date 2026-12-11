const test = require('node:test');
const assert = require('node:assert');
const { boot, seed, root } = require('./helpers');
let T;
test.before(async () => { T = await boot(); });
test.after(() => T.server.close());
test.beforeEach(() => seed(T.fake));

test('security headers + JSON 404 + bad JSON', async () => {
  const r = await T.call('GET', '/');
  assert.strictEqual(r.h.get('x-content-type-options'), 'nosniff'); assert.strictEqual(r.h.get('x-powered-by'), null);
  assert.strictEqual((await T.call('GET', '/nope')).s, 404);
  const bad = await fetch(`http://127.0.0.1:${T.server.address().port}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{oops' });
  assert.strictEqual(bad.status, 400);
});

test('parseAmount and changeBalance (no double spend)', async () => {
  const B = require(root + 'services/balance.service.js');
  for (const bad of ['abc', '1e9', -5, 0, NaN, '5.123', null, {}, []]) assert.strictEqual(B.parseAmount(bad), null);
  assert.strictEqual(B.parseAmount('5.25'), 5.25);
  T.fake.tables.hamro_credits = [{ merchant_id: 'm1', balance: 100 }];
  const res = await Promise.all(Array.from({ length: 20 }, () => B.changeBalance('hamro_credits', 'm1', -30)));
  assert.strictEqual(res.filter((x) => x.ok).length, 3); assert.strictEqual(T.fake.tables.hamro_credits[0].balance, 10);
});

test('retired cash endpoints answer 410', async () => {
  assert.strictEqual((await T.call('POST', '/api/credits/purchase', { amount: 5 }, T.M)).s, 410);
  assert.strictEqual((await T.call('POST', '/wallet/withdraw', { amount: 5 }, T.M)).s, 410);
});

test('plan durations pricing', async () => {
  const r = await T.call('GET', '/api/plans/durations?plan=BASIC');
  assert.strictEqual(r.s, 200); assert.strictEqual(r.j.data.length, 5); assert.strictEqual(r.j.data[4].final_price, 882);
});

test('admin can edit referral % and it is validated', async () => {
  let r = await T.call('PUT', '/admin/settings/referral_cashback_percent', { value: 20 }, T.ADMIN);
  assert.strictEqual(r.s, 200);
  r = await T.call('GET', '/api/referral/info', null, T.M);
  assert.strictEqual(r.j.data.cashback_percent, 20);
  for (const bad of [-1, 101, 'abc', 12.345]) assert.strictEqual((await T.call('PUT', '/admin/settings/referral_cashback_percent', { value: bad }, T.ADMIN)).s, 400);
  assert.strictEqual((await T.call('PUT', '/admin/settings/nope', { value: 1 }, T.ADMIN)).s, 400);
  assert.strictEqual((await T.call('PUT', '/admin/settings/referral_cashback_percent', { value: 5 }, T.M)).s, 401);
  r = await T.call('DELETE', '/admin/settings/referral_cashback_percent', null, T.ADMIN);
  r = await T.call('GET', '/api/referral/info', null, T.M);
  assert.strictEqual(r.j.data.cashback_percent, 18);
});

test('payment link options: redirect, usage limit, plan expiry limits', async () => {
  const mk = (extra) => T.call('POST', '/api/payment-link/create', { title: 'T', amount: 100, ...extra }, T.M);
  let r = await mk({ redirect_url: 'https://shop.example/thanks', usage_limit: 5, expiry_days: 7 });
  assert.strictEqual(r.s, 201, JSON.stringify(r.j)); assert.strictEqual(r.j.data.usage_limit, 5); assert.strictEqual(r.j.data.redirect_url, 'https://shop.example/thanks');
  assert.strictEqual((await mk({ redirect_url: 'javascript:alert(1)' })).s, 400);
  assert.strictEqual((await mk({ usage_limit: 0 })).s, 400);
  assert.strictEqual((await mk({ expiry_days: 99999 })).s, 400);
  // BASIC plan cannot make never-expiring links
  T.fake.tables.merchant_plans[0].plan_name = 'BASIC';
  r = await mk({ expiry_days: 'never' }); assert.strictEqual(r.s, 403); assert.strictEqual(r.j.code, 'PLAN_LINK_EXPIRY');
});

test('developer routing: list, switch, other merchant blocked', async () => {
  let r = await T.call('GET', '/api/developer/routing', null, T.M);
  assert.strictEqual(r.s, 200); assert.strictEqual(r.j.data.active_id, 'c1'); assert.ok(!JSON.stringify(r.j).includes('shop@fam'));
  r = await T.call('PUT', '/api/developer/routing', { cashier_id: 'c2' }, T.M);
  assert.strictEqual(r.s, 200); assert.strictEqual(r.j.data.active_id, 'c2');
  assert.strictEqual(T.fake.tables.cashier_accounts.filter((a) => a.is_active).length, 1);
  T.fake.tables.cashier_accounts.push({ id: 'x9', merchant_id: 'other', type: 'fampay', upi_id: 'o@o', is_active: true });
  assert.strictEqual((await T.call('PUT', '/api/developer/routing', { cashier_id: 'x9' }, T.M)).s, 404);
});

test('store: design needs plan, limits reported', async () => {
  T.fake.tables.merchant_plans[0].plan_name = 'FREE';
  let r = await T.call('PUT', '/api/store/customize', { theme: 'dark' }, T.M);
  assert.ok([400, 403].includes(r.s));
  r = await T.call('GET', '/api/store', null, T.M);
  assert.strictEqual(r.s, 200); assert.ok('orders_limit' in r.j.usage); assert.strictEqual(r.j.limits.can_customize, false);
});

test('rate limiter and UTR attempt limiter', async () => {
  const B = require(root + 'services/balance.service.js');
  const lim = B.attemptLimiter({ max: 3, windowMs: 1000 });
  for (let i = 0; i < 3; i++) lim.fail('k');
  assert.ok(lim.blocked('k')); lim.reset('k'); assert.ok(!lim.blocked('k'));
  const mw = B.rateLimit({ name: 't', max: 2, windowMs: 1000, key: () => 'ip' });
  const codes = []; const res = () => ({ status(c) { codes.push(c); return { json() {} }; } });
  for (let i = 0; i < 3; i++) mw({}, res(), () => codes.push(200));
  assert.deepStrictEqual(codes, [200, 200, 429]);
});

test('GET /api/developer/orders: stats.total is the real count (not capped at 50 rows)', async () => {
  const { boot, seed } = require('./helpers');
  const T2 = await boot(); seed(T2.fake);
  const now = Date.now();
  T2.fake.tables.checkout_sessions = Array.from({ length: 60 }, (_, i) => ({
    id: 'r' + i, session_id: 'HPX' + i, merchant_id: 'm1', kind: 'api', base_amount: 10, pay_amount: 10,
    status: i < 20 ? 'paid' : 'pending', expires_at: new Date(now + 600000).toISOString(), created_at: new Date(now - i * 1000).toISOString(), is_test: false
  }));
  const r = await T2.call('GET', '/api/developer/orders', null, T2.M);
  assert.strictEqual(r.s, 200, JSON.stringify(r.j));
  assert.strictEqual(r.j.stats.total, 60);
  assert.strictEqual(r.j.stats.success, 20);
  assert.strictEqual(r.j.stats.pending, 40);
  const r2 = await T2.call('GET', '/api/developer/orders?limit=200', null, T2.M);
  assert.strictEqual(r2.j.data.length, 60);
  T2.server.close();
});

test('otpEmail: branded html for every purpose', () => {
  const { otpEmail } = require('../src/services/mail.service');
  for (const purpose of ['signup', 'login', 'reset', 'backup_clear']) {
    const m = otpEmail('123456', { purpose, minutes: 10 });
    assert.ok(m.html.includes('email-logo.png') && m.html.includes('>1<') && m.html.includes('10 minutes'));
    assert.ok(m.subject.includes('123456') && m.text.includes('123456'));
  }
});

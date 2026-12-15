const test = require('node:test');
const assert = require('node:assert');
const jwt = require('jsonwebtoken');
const { boot, seed } = require('./helpers');

const iso = (mins) => new Date(Date.now() - mins * 60000).toISOString();
const A = { Authorization: 'Bearer ' + jwt.sign({ role: 'admin', email: 'a@x', aid: 'adm1' }, 'testsecret') };
let ctx;
test.after(() => { if (ctx) ctx.server.close(); });

test('storage OFF keeps newest 50, totals + UTRs survive; ON keeps everything', async () => {
  ctx = await boot();
  seed(ctx.fake, 'FREE');
  const B = require('../src/services/backup.service');
  const t = ctx.fake.tables;
  t.merchants[0].storage_enabled = false;
  t.transactions = Array.from({ length: 80 }, (_, i) => ({ id: 't' + i, merchant_id: 'm1', utr: 'UTR' + i, amount: 10, commission: 1, net_amount: 9, created_at: iso(i + 1) }));
  t.checkout_sessions = []; t.orders = []; t.store_orders = []; t.daily_summaries = []; t.used_utrs = [];
  await B.pruneAll();
  assert.equal(t.transactions.filter((x) => x.merchant_id === 'm1').length, 50);
  assert.ok(t.transactions.some((x) => x.id === 't0') && !t.transactions.some((x) => x.id === 't79'));
  const sumCount = t.daily_summaries.reduce((a, r) => a + r.txn_count, 0);
  const sumAmt = t.daily_summaries.reduce((a, r) => a + Number(r.txn_amount), 0);
  assert.equal(sumCount, 30); assert.equal(sumAmt, 300);
  assert.equal(t.used_utrs.length, 30);
  // state: no warnings / blocking while storage is off
  const st = await B.backupState('m1', { fresh: true });
  assert.equal(st.phase, 'ok'); assert.equal(st.storage_enabled, false);

  // merchant turns storage ON via API -> nothing more is deleted
  const m = ctx.M;
  const r = await ctx.call('POST', '/api/backup/storage', { enabled: true }, m);
  assert.equal(r.s, 200);
  t.transactions.push(...Array.from({ length: 20 }, (_, i) => ({ id: 'n' + i, merchant_id: 'm1', utr: 'N' + i, amount: 1, commission: 0, net_amount: 1, created_at: iso(0.1) })));
  await B.pruneAll();
  assert.equal(t.transactions.filter((x) => x.merchant_id === 'm1').length, 70);
});

test('junk: never-paid checkouts and orders go after 24h, recent ones stay', async () => {
  const B = require('../src/services/backup.service');
  const t = ctx.fake.tables;
  t.checkout_sessions = [
    { id: 'a', merchant_id: 'm1', status: 'expired', created_at: iso(60 * 25), pay_amount: 5 },
    { id: 'b', merchant_id: 'm1', status: 'expired', created_at: iso(60 * 2), pay_amount: 5 },
    { id: 'c', merchant_id: 'm1', status: 'paid', created_at: iso(60 * 48), pay_amount: 5 }
  ];
  t.orders = [{ id: 'o1', merchant_id: 'm1', status: 'expired', created_at: iso(60 * 30) }, { id: 'o2', merchant_id: 'm1', status: 'success', created_at: iso(60 * 30) }];
  await B.cleanupJunk();
  assert.deepEqual(t.checkout_sessions.map((x) => x.id).sort(), ['b', 'c']);
  assert.deepEqual(t.orders.map((x) => x.id), ['o2']);
});

test('admin: set plan works for the app, bulk delete, clear table, analytics', async () => {
  const { call, fake } = ctx;
  const t = fake.tables;
  t.admins = [{ id: 'adm1', email: 'a@x', is_active: true }];
  t.merchant_plans = [{ merchant_id: 'm1', plan_name: 'ELITE', links_used: 0 }];   // the old bug: plan name without expiry
  const P = require('../src/services/plans.service');
  assert.equal((await P.getMerchantPlan('m1')).plan.name, 'FREE');
  let r = await call('POST', '/admin/data/merchants/m1/plan', { plan: 'ELITE', days: 30 }, A);
  assert.equal(r.s, 200);
  assert.equal((await P.getMerchantPlan('m1')).plan.name, 'ELITE');
  assert.equal(t.merchants[0].plan_name, undefined);   // no copy is written to the merchants row anymore
  r = await call('POST', '/admin/data/merchants/m1/plan', { plan: 'ULTRA' }, A);
  assert.equal(r.s, 400);

  t.promo_codes = [{ id: 'p1', code: 'A' }, { id: 'p2', code: 'B' }, { id: 'p3', code: 'C' }];
  r = await call('POST', '/admin/data/promo_codes/bulk-delete', { ids: ['p1', 'p2'], confirm: 'yes', pk: 'id' }, A);
  assert.equal(r.s, 200); assert.equal(r.j.data.deleted, 2);
  r = await call('POST', '/admin/data/promo_codes/clear', { confirm: 'wrong' }, A);
  assert.equal(r.s, 400);
  r = await call('POST', '/admin/data/promo_codes/clear', { confirm: 'promo_codes' }, A);
  assert.equal(r.s, 200); assert.equal(t.promo_codes.length, 0);
  r = await call('POST', '/admin/data/merchants/clear', { confirm: 'merchants' }, A);
  assert.equal(r.s, 400);   // sensitive table needs force

  t.transactions = [{ id: 'x1', merchant_id: 'm1', amount: 100, commission: 2, net_amount: 98, created_at: iso(5) }];
  t.daily_summaries = [{ merchant_id: 'm1', day: '2020-01-01', txn_count: 7, txn_amount: 700, commission: 14 }];
  r = await call('GET', '/admin/analytics?days=30', null, A);
  assert.equal(r.s, 200);
  assert.equal(r.j.data.totals.transactions, 8);
  assert.equal(r.j.data.totals.volume, 800);
  assert.equal(r.j.data.totals.commission, 16);
  assert.equal(r.j.data.daily.length, 30);
  assert.ok(r.j.data.plans.find((p) => p.plan === 'ELITE').users === 1);
});

test('admin: merchant overview is safe, credits adjust, health check, missing column tolerated', async () => {
  const { call, fake } = ctx;
  const t = fake.tables;
  t.hamro_credits = [{ merchant_id: 'm1', balance: 20, total_spent: 0 }];
  t.merchants[0].plan_name = 'ELITE';
  t.merchant_plans = [{ merchant_id: 'm1', plan_name: 'BASIC', expires_at: null }];
  let r = await call('GET', '/admin/data/merchants/m1/overview', null, A);
  assert.equal(r.s, 200);
  assert.equal(r.j.data.effective_plan, 'FREE');
  assert.equal(r.j.data.credits, 20);
  assert.ok(r.j.data.sections.transactions);
  r = await call('POST', '/admin/data/merchants/m1/credits', { amount: -5, reason: 'test' }, A);
  assert.equal(r.s, 200); assert.equal(t.hamro_credits[0].balance, 15);
  r = await call('POST', '/admin/data/merchants/m1/credits', { amount: -500, reason: 'test' }, A);
  assert.equal(r.s, 400);
  r = await call('POST', '/admin/data/merchants/m1/credits', { amount: 5 }, A);
  assert.equal(r.s, 400);
  r = await call('GET', '/admin/health', null, A);
  assert.equal(r.s, 200); assert.ok(Array.isArray(r.j.data.tables)); assert.ok(r.j.data.summary);
  r = await call('GET', '/admin/data/transactions?order=created_at&filter=merchant_id:eq:m1', null, A);
  assert.equal(r.s, 200);
});

const test = require('node:test');
const assert = require('node:assert');
const { boot, seed } = require('./helpers');

const iso = (daysAgo, extra = 0) => new Date(Date.now() - daysAgo * 864e5 - extra).toISOString();
let ctx;
test.after(() => { if (ctx) ctx.server.close(); });
async function setup(plan = 'FREE') {
  ctx = ctx || await boot();
  seed(ctx.fake, plan);
  const t = ctx.fake.tables;
  t.checkout_sessions = [
    { id: 's1', merchant_id: 'm1', session_id: 'S1', status: 'paid', pay_amount: 100, created_at: iso(10), expires_at: iso(10), utr: 'U1', kind: 'api' },
    { id: 's2', merchant_id: 'm1', session_id: 'S2', status: 'expired', pay_amount: 50, created_at: iso(9), expires_at: iso(9), kind: 'api' },
    { id: 's3', merchant_id: 'm1', session_id: 'S3', status: 'pending', pay_amount: 70, created_at: iso(0, 1000), expires_at: new Date(Date.now() + 600000).toISOString(), kind: 'api' },
    { id: 's4', merchant_id: 'other', session_id: 'S4', status: 'paid', pay_amount: 9, created_at: iso(10), expires_at: iso(10), utr: 'U9', kind: 'api' }
  ];
  t.transactions = [
    { id: 't1', merchant_id: 'm1', utr: 'U1', amount: 100, commission: 5, net_amount: 95, created_at: iso(10) },
    { id: 't2', merchant_id: 'other', utr: 'U9', amount: 9, commission: 1, net_amount: 8, created_at: iso(10) }
  ];
  t.orders = []; t.store_orders = []; t.payment_links = [];
  return ctx;
}

test('GET /api/backup/status: plan retention + counts', async () => {
  const { call, M } = await setup('FREE');
  const r = await call('GET', '/api/backup/status', null, M);
  assert.equal(r.s, 200);
  assert.equal(r.j.data.retention_days, 3);
  assert.equal(r.j.data.rows.transactions.count, 1);
  assert.equal(r.j.data.due, true);
  const b = await call('GET', '/api/backup/status', null, M);
  assert.equal(b.j.data.retention_days, 3);
});

test('clear is refused until the zip was downloaded, and needs confirm', async () => {
  const { call, M, fake } = await setup();
  const s = await call('POST', '/api/backup/snapshots', {}, M);
  assert.equal(s.s, 201);
  const id = s.j.data.id;
  assert.equal(s.j.data.counts.payments, 2);   // live pending payment is not part of it
  assert.equal((await call('POST', `/api/backup/snapshots/${id}/clear`, {}, M)).s, 400);
  const c = await call('POST', `/api/backup/snapshots/${id}/clear`, { confirm: true }, M);
  assert.equal(c.s, 409); assert.equal(c.j.code, 'NOT_DOWNLOADED');
  assert.equal(fake.tables.checkout_sessions.length, 4);
});

test('download gives a zip with PDFs+CSV, clear deletes only that merchant\'s old finished rows, keeps summaries and UTRs', async () => {
  const { call, M, fake, server } = await setup();
  const s = await call('POST', '/api/backup/snapshots', {}, M);
  const id = s.j.data.id;
  const base = `http://127.0.0.1:${server.address().port}`;
  const r = await fetch(`${base}/api/backup/snapshots/${id}/download`, { method: 'POST', headers: { ...M, 'Content-Type': 'application/json' } });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /zip/);
  const buf = Buffer.from(await r.arrayBuffer());
  assert.equal(buf.slice(0, 2).toString(), 'PK');
  const text = buf.toString('latin1');
  assert.ok(text.includes('00_Overview.pdf') && text.includes('payments') && text.includes('.csv'));
  await new Promise((r2) => setTimeout(r2, 100));
  assert.ok(fake.tables.backup_snapshots[0].downloaded_at);

  const c = await call('POST', `/api/backup/snapshots/${id}/clear`, { confirm: true }, M);
  assert.equal(c.s, 200);
  const left = fake.tables.checkout_sessions.map((x) => x.id).sort();
  assert.deepEqual(left, ['s3', 's4']);                    // live pending + other merchant stay
  assert.deepEqual(fake.tables.transactions.map((x) => x.id), ['t2']);
  assert.ok(fake.tables.used_utrs.find((u) => u.utr === 'U1'));
  const sum = fake.tables.daily_summaries;
  assert.equal(sum.reduce((a, d) => a + d.payments_total, 0), 2);
  assert.equal(sum.reduce((a, d) => a + d.txn_amount, 0), 100);
  assert.equal((await call('POST', `/api/backup/snapshots/${id}/clear`, { confirm: true }, M)).s, 409);   // only once
});

test('rows newer than the snapshot are never deleted', async () => {
  const { call, M, fake, server } = await setup();
  const s = await call('POST', '/api/backup/snapshots', {}, M);
  const id = s.j.data.id;
  await fetch(`http://127.0.0.1:${server.address().port}/api/backup/snapshots/${id}/download`, { method: 'POST', headers: M }).then((r) => r.arrayBuffer());
  await new Promise((r) => setTimeout(r, 100));
  fake.tables.checkout_sessions.push({ id: 'new1', merchant_id: 'm1', session_id: 'N', status: 'paid', pay_amount: 5, created_at: new Date(Date.now() + 5000).toISOString(), expires_at: iso(0), kind: 'api' });
  await call('POST', `/api/backup/snapshots/${id}/clear`, { confirm: true }, M);
  assert.ok(fake.tables.checkout_sessions.find((x) => x.id === 'new1'));
});

test('a UTR of a deleted transaction can still not be reused', async () => {
  const { fake } = await setup();
  fake.tables.used_utrs = [{ utr: 'OLD1', merchant_id: 'm1' }];
  const { utrUsed } = require('../src/services/utr');
  assert.equal(await utrUsed('OLD1'), true);
  assert.equal(await utrUsed('NEW1'), false);
});

test('nightly junk cleanup removes old never-paid checkouts only, and keeps counts', async () => {
  const { fake } = await setup();
  fake.tables.checkout_sessions.push(
    { id: 'j1', merchant_id: 'm1', session_id: 'J1', status: 'expired', pay_amount: 10, created_at: iso(8), expires_at: iso(8), kind: 'api' },
    { id: 'j2', merchant_id: 'm1', session_id: 'J2', status: 'cancelled', pay_amount: 10, created_at: iso(2), expires_at: iso(2), kind: 'api' },
    { id: 'j3', merchant_id: 'm1', session_id: 'J3', status: 'paid', pay_amount: 10, created_at: iso(30), expires_at: iso(30), kind: 'api' }
  );
  const out = await require('../src/services/backup.service').cleanupJunk();
  assert.equal(out.sessions, 2);   // j1 and s2 (9 days old)
  const ids = fake.tables.checkout_sessions.map((x) => x.id);
  assert.ok(!ids.includes('j1') && !ids.includes('s2'));
  assert.ok(ids.includes('j2') && ids.includes('j3') && ids.includes('s1'));
  assert.equal(fake.tables.daily_summaries.reduce((a, d) => a + d.payments_total, 0), 2);
});

test('store orders of the current month are kept (monthly limit is counted from them)', async () => {
  const { call, M, fake, server } = await setup();
  const now = new Date();
  fake.tables.store_orders = [
    { id: 'o1', merchant_id: 'm1', order_code: 'A', status: 'paid', total: 10, created_at: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 1)).toISOString() },
    { id: 'o2', merchant_id: 'm1', order_code: 'B', status: 'paid', total: 10, created_at: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 5)).toISOString() }
  ];
  const s = await call('POST', '/api/backup/snapshots', {}, M);
  const id = s.j.data.id;
  await fetch(`http://127.0.0.1:${server.address().port}/api/backup/snapshots/${id}/download`, { method: 'POST', headers: M }).then((r) => r.arrayBuffer());
  await new Promise((r) => setTimeout(r, 100));
  await call('POST', `/api/backup/snapshots/${id}/clear`, { confirm: true }, M);
  assert.deepEqual(fake.tables.store_orders.map((x) => x.id), ['o1']);
});

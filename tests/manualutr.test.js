const test = require('node:test');
const assert = require('node:assert');
const { boot, seed, root } = require('./helpers');

// pretend inbox: tests fill this list
let inbox = [];
const H = require(root + 'services/history.service');
H.getFamPayHistory = async () => ({ transactions: inbox });

let ctx;
test.after(() => { if (ctx) ctx.server.close(); });
async function setup() {
  ctx = ctx || await boot();
  seed(ctx.fake, 'ADVANCE');
  const { encryptSecret } = require(root + 'services/checkout.service');
  const c = ctx.fake.tables.cashier_accounts[0];
  c.gmail_email = 'shop@gmail.com'; c.gmail_app_password = encryptSecret('apppass');
  ctx.fake.tables.checkout_sessions = []; ctx.fake.tables.transactions = [];
  inbox = [];
  return ctx;
}
const order = (fake, id, extra = {}) => {
  fake.tables.checkout_sessions.push({ id: 'row_' + id, merchant_id: 'm1', session_id: id, kind: 'api', status: 'pending', base_amount: 100, pay_amount: 100.03,
    created_at: new Date(Date.now() - 60000).toISOString(), expires_at: new Date(Date.now() + 600000).toISOString(), title: 't', ...extra });
};
const mail = (utr, amount, minsAgo = 0) => ({ reference: utr, alt_reference: null, amount, message_id: 'mid' + utr, mail_date: new Date(Date.now() - minsAgo * 60000).toISOString() });

test('typed UTR that is not in the payment emails is refused (nothing marked paid)', async () => {
  const { call, fake } = await setup(); order(fake, 'HP1');
  const r = await call('POST', '/api/developer/public-verify/HP1', { utr: '412345678901' });
  assert.equal(r.s, 400); assert.equal(r.j.code, 'UTR_NOT_FOUND');
  assert.equal(fake.tables.checkout_sessions[0].status, 'pending');
});

test('right UTR but wrong amount, or an old email from before the order: refused', async () => {
  const { call, fake } = await setup(); order(fake, 'HP2');
  inbox = [mail('412345678902', 50)];
  assert.equal((await call('POST', '/api/developer/public-verify/HP2', { utr: '412345678902' })).s, 400);
  inbox = [mail('412345678902', 100.03, 30)];   // paid 30 minutes ago, order is 1 minute old
  assert.equal((await call('POST', '/api/developer/public-verify/HP2', { utr: '412345678902' })).s, 400);
  assert.equal(fake.tables.checkout_sessions[0].status, 'pending');
});

test('real payment email with the same UTR and amount: order becomes paid, once', async () => {
  const { call, fake } = await setup(); order(fake, 'HP3');
  inbox = [mail('412345678903', 100.03)];
  const r = await call('POST', '/api/developer/public-verify/HP3', { utr: '412345678903' });
  assert.equal(r.s, 200, JSON.stringify(r.j)); assert.equal(r.j.data.status, 'paid');
  assert.equal(fake.tables.checkout_sessions[0].status, 'paid');
  assert.equal(fake.tables.transactions.length, 1);
  // same UTR cannot pay a second order
  order(fake, 'HP4');
  const r2 = await call('POST', '/api/developer/public-verify/HP4', { utr: '412345678903' });
  assert.equal(r2.s, 400);
  assert.equal(fake.tables.checkout_sessions.find((x) => x.session_id === 'HP4').status, 'pending');
});

test('expired order and test order cannot be verified; many wrong tries get blocked', async () => {
  const { call, fake } = await setup();
  order(fake, 'HP5', { expires_at: new Date(Date.now() - 1000).toISOString() });
  assert.equal((await call('POST', '/api/developer/public-verify/HP5', { utr: '412345678905' })).s, 410);
  order(fake, 'HP6', { is_test: true });
  assert.equal((await call('POST', '/api/developer/public-verify/HP6', { utr: '412345678906' })).s, 400);
  order(fake, 'HP7');
  let last;
  for (let i = 0; i < 9; i++) last = await call('POST', '/api/developer/public-verify/HP7', { utr: '41234567890' + (i % 10) });
  assert.equal(last.s, 429);
});

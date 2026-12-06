// Loads the app with the fake database. Usage: const { app, fake, call } = await boot();
process.env.JWT_SECRET = 'testsecret'; process.env.ENCRYPTION_KEY = 'k'.repeat(32);
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost'; process.env.SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || 'x';
const path = require('path');
const root = path.join(__dirname, '..', 'src') + path.sep;
const fake = require('./fake');
require.cache[require.resolve(root + 'config/supabase.js')] = { id: 'x', filename: 'x', loaded: true, exports: fake };
const jwt = require('jsonwebtoken');

async function boot() {
  const app = require(root + 'index.js');
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body, headers = {}) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { s: r.status, j: await r.json().catch(() => ({})), h: r.headers };
  };
  return { fake, call, server, root, M: { 'x-api-key': 'KEY1' }, ADMIN: { Authorization: 'Bearer ' + jwt.sign({ role: 'admin', email: 'a@x', aid: 'adm1' }, 'testsecret') } };
}
function seed(fake, plan = 'ADVANCE') {
  Object.keys(fake.tables).forEach((k) => delete fake.tables[k]);
  fake.tables.merchants = [{ id: 'm1', api_key: 'KEY1', is_active: true, name: 'A', email: 'a@a.com' }];
  fake.tables.admins = [{ id: 'adm1', email: 'a@x', is_active: true }];
  fake.tables.hamro_credits = [{ merchant_id: 'm1', balance: 100, total_spent: 0 }];
  fake.tables.hamro_bonus = [{ merchant_id: 'm1', balance: 0 }];
  fake.tables.merchant_plans = [{ merchant_id: 'm1', plan_name: plan, links_used: 0, expires_at: new Date(Date.now() + 30 * 864e5).toISOString() }];
  fake.tables.cashier_accounts = [
    { id: 'c1', merchant_id: 'm1', type: 'fampay', upi_id: 'shop@fam', is_active: true, created_at: '2026-01-01' },
    { id: 'c2', merchant_id: 'm1', type: 'amazon', upi_id: 'shop@apl', is_active: false, created_at: '2026-01-02' }
  ];
}
module.exports = { boot, seed, root };

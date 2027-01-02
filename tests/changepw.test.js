const test = require('node:test'); const assert = require('node:assert/strict');
const { boot, seed } = require('./helpers');
const bcrypt = require('bcryptjs');

test('merchant change-password: needs correct current password', async () => {
  const T = await boot(); seed(T.fake, 'BASIC');
  T.fake.tables.merchants[0].password = bcrypt.hashSync('oldpass123', 4);
  try {
    const bad = await T.call('POST', '/auth/change-password', { current_password: 'wrong', new_password: 'newpass123', confirm_password: 'newpass123' }, T.M);
    assert.equal(bad.s, 401);
    const mism = await T.call('POST', '/auth/change-password', { current_password: 'oldpass123', new_password: 'newpass123', confirm_password: 'zzz' }, T.M);
    assert.equal(mism.s, 400);
    const same = await T.call('POST', '/auth/change-password', { current_password: 'oldpass123', new_password: 'oldpass123', confirm_password: 'oldpass123' }, T.M);
    assert.equal(same.s, 400);
    const ok = await T.call('POST', '/auth/change-password', { current_password: 'oldpass123', new_password: 'newpass123', confirm_password: 'newpass123' }, T.M);
    assert.equal(ok.s, 200);
    assert.ok(bcrypt.compareSync('newpass123', T.fake.tables.merchants[0].password));
  } finally { T.server.close(); }
});

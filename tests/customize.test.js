const test = require('node:test'); const assert = require('node:assert');
const { boot, seed } = require('./helpers');
let T; test.before(async () => { T = await boot(); });
test.after(() => T.server.close());

test('themes catalog has 30 themes + layouts/patterns/buttons', async () => {
  seed(T.fake);
  const r = await T.call('GET', '/api/customize/themes');
  assert.strictEqual(r.s, 200);
  assert.ok(r.j.data.themes.length >= 30);
  assert.ok(r.j.data.layouts.length === 3 && r.j.data.patterns.length === 5 && r.j.data.buttons.length === 4);
});
test('save + resolve new options', async () => {
  seed(T.fake);
  let r = await T.call('PUT', '/api/customize', { theme: 'zenith', layout: 'split', pattern: 'dots', button: 'glow', title: 'Pay <b>Now</b>', success_msg: 'Thanks!', support: 'help@x.com' }, T.M);
  assert.strictEqual(r.s, 200, JSON.stringify(r.j));
  const b = r.j.data.branding;
  assert.strictEqual(b.layout, 'split'); assert.strictEqual(b.button, 'glow');
  assert.strictEqual(b.title, 'Pay bNow/b'); assert.ok(b.vars['--hp-pattern'].includes('radial'));
});
test('invalid values rejected', async () => {
  seed(T.fake);
  const r = await T.call('PUT', '/api/customize', { layout: 'nope', button: 'x' }, T.M);
  assert.strictEqual(r.s, 400); assert.strictEqual(r.j.errors.length, 2);
});
test('preview + reset', async () => {
  seed(T.fake);
  let r = await T.call('POST', '/api/customize/preview', { theme: 'lava', pattern: 'grid', support: 'hi' }, T.M);
  assert.strictEqual(r.j.data.branding.pattern, 'grid');
  r = await T.call('POST', '/api/customize/reset', {}, T.M);
  assert.strictEqual(r.s, 200); assert.strictEqual(r.j.data.settings.layout, 'classic');
});

test('templates: catalog has 21 templates + default, all free', async () => {
  seed(T.fake);
  const r = await T.call('GET', '/api/customize/themes');
  const t = r.j.data.templates;
  assert.strictEqual(t.length, 22);
  assert.ok(t.every((x) => x.free === true));
  assert.ok(t.some((x) => x.id === 'default') && t.some((x) => x.id === 'vault-obsidian-gold'));
});
test('templates: FREE plan can save a template (no plan gate)', async () => {
  seed(T.fake, 'FREE');
  let r = await T.call('PUT', '/api/customize', { template: 'wallet-card-cyber-neon' }, T.M);
  assert.strictEqual(r.s, 200, JSON.stringify(r.j));
  assert.strictEqual(r.j.data.settings.template, 'wallet-card-cyber-neon');
  assert.strictEqual(r.j.data.branding.template, 'wallet-card-cyber-neon');
  r = await T.call('GET', '/api/customize', undefined, T.M);
  assert.strictEqual(r.j.data.access.templates, true);
  assert.strictEqual(r.j.data.branding.template, 'wallet-card-cyber-neon');
});
test('templates: unknown rejected, preview + reset work', async () => {
  seed(T.fake);
  let r = await T.call('PUT', '/api/customize', { template: 'nope' }, T.M);
  assert.strictEqual(r.s, 400);
  r = await T.call('POST', '/api/customize/preview', { template: 'orbit-ring-editorial-ink' }, T.M);
  assert.strictEqual(r.j.data.branding.template, 'orbit-ring-editorial-ink');
  await T.call('PUT', '/api/customize', { template: 'bento-grid-neo-brutal' }, T.M);
  r = await T.call('POST', '/api/customize/reset', {}, T.M);
  assert.strictEqual(r.j.data.settings.template, 'default');
});

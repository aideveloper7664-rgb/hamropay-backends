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
  assert.strictEqual(t.length, 42);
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

test('scopes: order and link keep separate looks and templates', async () => {
  seed(T.fake, 'BUSINESS');
  let r = await T.call('PUT', '/api/customize?scope=link', { template: 'ticket-stub-arctic-white', theme: 'lava' }, T.M);
  assert.strictEqual(r.s, 200, JSON.stringify(r.j));
  assert.strictEqual(r.j.data.scope, 'link'); assert.strictEqual(r.j.data.settings.template, 'ticket-stub-arctic-white');
  r = await T.call('PUT', '/api/customize', { template: 'wallet-card-cyber-neon', theme: 'midnight' }, T.M);
  assert.strictEqual(r.s, 200);
  r = await T.call('GET', '/api/customize?scope=link', null, T.M);
  assert.strictEqual(r.j.data.settings.template, 'ticket-stub-arctic-white'); assert.strictEqual(r.j.data.settings.theme, 'lava');
  r = await T.call('GET', '/api/customize', null, T.M);
  assert.strictEqual(r.j.data.settings.template, 'wallet-card-cyber-neon'); assert.strictEqual(r.j.data.settings.theme, 'midnight');
});
test('scopes: templates cannot cross over', async () => {
  seed(T.fake, 'BUSINESS');
  let r = await T.call('PUT', '/api/customize?scope=link', { template: 'wallet-card-cyber-neon' }, T.M);
  assert.strictEqual(r.s, 400);
  r = await T.call('PUT', '/api/customize', { template: 'ticket-stub-arctic-white' }, T.M);
  assert.strictEqual(r.s, 400);
  r = await T.call('GET', '/api/customize/themes?scope=link');
  assert.strictEqual(r.j.data.templates.length, 21);   // 20 + default
  r = await T.call('GET', '/api/customize/themes?scope=order');
  assert.strictEqual(r.j.data.templates.length, 22);   // 21 + default
});
test('scopes: link reset leaves order look alone; preview uses scope', async () => {
  seed(T.fake, 'BUSINESS');
  await T.call('PUT', '/api/customize', { theme: 'midnight' }, T.M);
  await T.call('PUT', '/api/customize?scope=link', { theme: 'lava' }, T.M);
  let r = await T.call('POST', '/api/customize/reset?scope=link', {}, T.M);
  assert.strictEqual(r.s, 200); assert.strictEqual(r.j.data.settings.theme, 'default');
  r = await T.call('GET', '/api/customize', null, T.M);
  assert.strictEqual(r.j.data.settings.theme, 'midnight');
  r = await T.call('POST', '/api/customize/preview?scope=link', { template: 'dock-plum-wine' }, T.M);
  assert.strictEqual(r.j.data.branding.template, 'dock-plum-wine');
  r = await T.call('POST', '/api/customize/preview', { template: 'dock-plum-wine' }, T.M);
  assert.strictEqual(r.j.data.branding.template, 'default');
});

const test = require('node:test');
const assert = require('node:assert');
const { boot } = require('./helpers');

test('support: admin config, public config, chat', async () => {
  const { call, server, fake } = await boot();
  fake.tables.admins = [{ id: 'adm1', email: 'a@x', is_active: true }];
  try {
    // admin env-token (no aid) is refused, db admin ok
    const bad = await call('GET', '/admin/support');
    assert.equal(bad.s, 401);

    const dbAdmin = require('jsonwebtoken').sign({ role: 'admin', email: 'a@x', aid: 'adm1' }, 'testsecret');
    const A = { Authorization: 'Bearer ' + dbAdmin };
    const g = await call('GET', '/admin/support', null, A);
    assert.equal(g.s, 200);
    assert.equal(g.j.data.agents.length, 2);
    assert.equal(g.j.data.links.length, 4);

    // nothing enabled yet -> public config has links but no agents
    let pc = await call('GET', '/api/support/config');
    assert.equal(pc.j.agents.length, 0);
    assert.ok(pc.j.links.length >= 1);

    // can't enable without key
    let r = await call('PUT', '/admin/support', { agents: [{ id: 'x', enabled: true, provider: 'openai', model: 'm' }] }, A);
    assert.equal(r.s, 400);
    // bad link url
    r = await call('PUT', '/admin/support', { links: [{ label: 'X', url: 'javascript:alert(1)' }] }, A);
    assert.equal(r.s, 400);
    // http base url refused
    r = await call('PUT', '/admin/support', { agents: [{ id: 'x', enabled: true, provider: 'openai', model: 'm', api_key: 'sk-secret-1234', base_url: 'http://evil.local/v1' }] }, A);
    assert.equal(r.s, 400);

    r = await call('PUT', '/admin/support', {
      links: [{ label: 'WhatsApp', url: 'https://wa.me/977123', icon: 'whatsapp', desc: 'hi' }, { label: 'Off', url: 'https://x.com', enabled: false }],
      agents: [{ id: 'x', name: 'HamroPay X', enabled: true, provider: 'anthropic', model: 'claude-x', api_key: 'sk-secret-1234', system_prompt: 'Be nice' }]
    }, A);
    assert.equal(r.s, 200, JSON.stringify(r.j));

    pc = await call('GET', '/api/support/config');
    assert.deepEqual(pc.j.links.map((l) => l.label), ['WhatsApp']);
    assert.deepEqual(pc.j.agents.map((a) => a.id), ['x']);
    assert.ok(!JSON.stringify(pc.j).includes('sk-secret'));
    const g2 = await call('GET', '/admin/support', null, A);
    assert.ok(!JSON.stringify(g2.j).includes('sk-secret-1234'));
    assert.equal(g2.j.data.agents[0].key_hint, '••••1234');

    // admin panel hamesha X aur Y dono bhejta hai: band Y (default openai) save ko nahi rokna chahiye
    r = await call('PUT', '/admin/support', { agents: [
      { id: 'x', enabled: true, provider: 'anthropic', model: 'claude-x', api_key: 'sk-secret-1234' },
      { id: 'y', enabled: false, provider: 'openai', model: '', base_url: 'https://api.openai.com/v1', api_key: '' }] }, A);
    assert.equal(r.s, 200, JSON.stringify(r.j));
    const g3 = await call('GET', '/admin/support', null, A);
    assert.equal(g3.j.data.agents[0].provider, 'anthropic');
    assert.equal(g3.j.data.agents[0].has_key, true);

    // update without key keeps the key
    await call('PUT', '/admin/support', { agents: [{ id: 'x', enabled: true, provider: 'anthropic', model: 'claude-y' }] }, A);

    // chat: mock Anthropic
    const real = global.fetch; let seen;
    global.fetch = async (u, o) => {
      if (String(u).includes('api.anthropic.com')) { seen = { u, o }; return { ok: true, json: async () => ({ content: [{ text: 'Hello from AI' }] }) }; }
      return real(u, o);
    };
    try {
      const c = await call('POST', '/api/support/chat', { agent: 'x', messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(c.j.reply, 'Hello from AI');
      assert.equal(seen.o.headers['x-api-key'], 'sk-secret-1234');
      assert.equal(JSON.parse(seen.o.body).model, 'claude-y');
      const no = await call('POST', '/api/support/chat', { agent: 'y', messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(no.s, 404);
      const empty = await call('POST', '/api/support/chat', { agent: 'x', messages: [{ role: 'assistant', content: 'hi' }] });
      assert.equal(empty.s, 400);
    } finally { global.fetch = real; }

    // chat page served
    const page = await fetch(`http://127.0.0.1:${server.address().port}/support-chat?agent=x`);
    assert.equal(page.status, 200);
  } finally { server.close(); }
});

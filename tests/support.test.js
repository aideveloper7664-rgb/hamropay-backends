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
    assert.equal(g2.j.data.agents[0].keys[0].key_hint, '••••1234');

    // admin panel hamesha X aur Y dono bhejta hai: band Y (default openai) save ko nahi rokna chahiye
    r = await call('PUT', '/admin/support', { agents: [
      { id: 'x', enabled: true, provider: 'anthropic', model: 'claude-x', api_key: 'sk-secret-1234' },
      { id: 'y', enabled: false, provider: 'openai', model: '', base_url: 'https://api.openai.com/v1', api_key: '' }] }, A);
    assert.equal(r.s, 200, JSON.stringify(r.j));
    const g3 = await call('GET', '/admin/support', null, A);
    assert.equal(g3.j.data.agents[0].keys[0].provider, 'anthropic');
    assert.equal(g3.j.data.agents[0].keys[0].has_key, true);

    // known providers (Groq...) DNS check ke bina save ho jate hain
    r = await call('PUT', '/admin/support', { agents: [{ id: 'y', enabled: true, provider: 'openai', model: 'llama-3.3-70b-versatile', base_url: 'https://api.groq.com/openai/v1', api_key: 'gsk_test' }] }, A);
    assert.equal(r.s, 200, JSON.stringify(r.j));
    await call('PUT', '/admin/support', { agents: [{ id: 'y', enabled: false, provider: 'openai', model: '' }] }, A);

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
      global.fetch = async (u, o) => (String(u).includes('api.anthropic.com') ? { ok: false, status: 401, json: async () => ({ error: { message: 'invalid x-api-key' } }) } : real(u, o));
      const bad = await call('POST', '/api/support/chat', { agent: 'x', messages: [{ role: 'user', content: 'hi' }] });
      assert.equal(bad.s, 502); assert.equal(bad.j.code, 'auth');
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

test('support: GEMINI_API_KEY env is the default key (never stored, never exposed)', async () => {
  process.env.GEMINI_API_KEY = 'AIzaEnvDefaultKey1234';
  delete require.cache[require.resolve('../src/routes/support')];
  const { call, server, fake } = await boot();
  fake.tables.admins = [{ id: 'adm1', email: 'a@x', is_active: true }];
  fake.tables.support_config = [];
  const real = global.fetch; let seen;
  try {
    const A = { Authorization: 'Bearer ' + require('jsonwebtoken').sign({ role: 'admin', email: 'a@x', aid: 'adm1' }, 'testsecret') };
    const pc = await call('GET', '/api/support/config');
    assert.deepEqual(pc.j.agents.map((a) => a.id), ['x']);        // X default ON, Y off
    assert.ok(!JSON.stringify(pc.j).includes('AIzaEnv'));
    global.fetch = async (u, o) => (String(u).includes('generativelanguage') ? (seen = { u, o }, { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: 'hi' }] } }] }) }) : real(u, o));
    const c = await call('POST', '/api/support/chat', { agent: 'x', messages: [{ role: 'user', content: 'hello' }] });
    assert.equal(c.j.reply, 'hi', JSON.stringify(c.j));
    assert.equal(seen.o.headers['x-goog-api-key'], 'AIzaEnvDefaultKey1234');
    assert.ok(String(seen.u).includes('gemini-3.5-flash-lite'));
    const g = await call('GET', '/admin/support', null, A);
    assert.equal(g.j.data.env_default, true);
    assert.equal(g.j.data.agents[0].keys.length, 0);
    assert.ok(!JSON.stringify(g.j).includes('AIzaEnv'));
    // saving other fields must not copy env key into DB
    await call('PUT', '/admin/support', { agents: [{ id: 'x', enabled: true, provider: 'gemini', model: 'gemini-3.8-flash', name: 'HamroPay X' }] }, A);
    const rows = JSON.stringify(fake.tables.support_config || []);
    assert.ok(!rows.includes('AIzaEnv'));
  } finally { global.fetch = real; server.close(); delete process.env.GEMINI_API_KEY; delete require.cache[require.resolve('../src/routes/support')]; }
});

test('support: multi-key failover, identity prompt, needs_human marker', async () => {
  const { call, server, fake } = await boot();
  fake.tables.admins = [{ id: 'adm1', email: 'a@x', is_active: true }];
  fake.tables.support_config = [];
  const A = { Authorization: 'Bearer ' + require('jsonwebtoken').sign({ role: 'admin', email: 'a@x', aid: 'adm1' }, 'testsecret') };
  const real = global.fetch; const calls = [];
  try {
    const r = await call('PUT', '/admin/support', { agents: [{ id: 'x', name: 'HamroPay X', enabled: true, keys: [
      { id: 'ka', label: 'Gemini A', provider: 'gemini', model: 'gm', api_key: 'KEY-A' },
      { id: 'kb', label: 'Groq B', provider: 'openai', base_url: 'https://api.groq.com/openai/v1', model: 'gm2', api_key: 'KEY-B' }] }] }, A);
    assert.equal(r.s, 200, JSON.stringify(r.j));
    global.fetch = async (u, o) => {
      if (String(u).includes('generativelanguage')) { calls.push('A'); return { ok: false, status: 429, json: async () => ({ error: { message: 'Quota exceeded' } }) }; }
      if (String(u).includes('api.groq.com')) { calls.push('B'); seenBody = JSON.parse(o.body); return { ok: true, json: async () => ({ choices: [{ message: { content: 'Mujhe ye nahi pata.\n[[SUPPORT]]' } }] }) }; }
      return real(u, o);
    };
    var seenBody;
    const c = await call('POST', '/api/support/chat', { agent: 'x', messages: [{ role: 'user', content: 'mera refund kab aayega' }] });
    assert.equal(c.s, 200, JSON.stringify(c.j));
    assert.deepEqual(calls, ['A', 'B']);                        // A fail -> B
    assert.equal(c.j.needs_human, true);
    assert.ok(!c.j.reply.includes('[[SUPPORT]]'));
    const sys = seenBody.messages[0].content;
    assert.ok(sys.includes('HamroPay X') && /NEVER reveal/.test(sys) && /same language/.test(sys));
    assert.ok(sys.includes('BASIC') && sys.includes('NO withdrawals'));
    // A ab cooldown me: agli baar seedha B
    calls.length = 0;
    await call('POST', '/api/support/chat', { agent: 'x', messages: [{ role: 'user', content: 'hi' }] });
    assert.deepEqual(calls, ['B']);
    // admin GET: keys masked
    const g = await call('GET', '/admin/support', null, A);
    assert.ok(!JSON.stringify(g.j).includes('KEY-A'));
    assert.equal(g.j.data.agents[0].keys.length, 2);
    // key bina naya key bheje edit: purani key bani rahe
    await call('PUT', '/admin/support', { agents: [{ id: 'x', enabled: true, keys: [{ id: 'ka', label: 'Gemini A', provider: 'gemini', model: 'gm-new' }, { id: 'kb', label: 'Groq B', provider: 'openai', base_url: 'https://api.groq.com/openai/v1', model: 'gm2' }] }] }, A);
    const rows = JSON.stringify(fake.tables.support_config);
    assert.ok(rows.includes('KEY-A') && rows.includes('gm-new'));
  } finally { global.fetch = real; server.close(); }
});

// Support: links (Telegram/WhatsApp...) + AI agents ("HamroPay X" / "HamroPay Y"), sab admin panel se.
//   Public : GET  /api/support/config        -> links + agents (API key kabhi nahi)
//            POST /api/support/chat          -> { agent, messages:[{role,content}] } -> { reply }
//   Admin  : GET/PUT /admin/support          -> poori config (API key masked), key sirf tab badalti hai jab naya bheja ho
// AI key table `support_config` me rehti hai (migrations/010) aur browser ko kabhi nahi jaati.
const express = require('express');
const supabase = require('../config/supabase');
const { dbAdminMiddleware } = require('../middleware/auth');
const { rateLimit } = require('../services/balance.service');
const { checkPublicUrl } = require('../services/safeurl');
const { buildSystemPrompt } = require('../services/support.knowledge');

const pub = express.Router();
const adm = express.Router();

const ICONS = ['telegram', 'whatsapp', 'instagram', 'youtube', 'email', 'phone', 'facebook', 'link'];
const PROVIDERS = ['openai', 'anthropic', 'gemini'];   // openai = koi bhi OpenAI-compatible (OpenAI, Groq, OpenRouter, DeepSeek, Together...)
const MAX_KEYS = 10;
const OLD_DEFAULT_PROMPT = 'You are a friendly support assistant for HamroPay, a UPI payment gateway for merchants (payment links, order API, Hamro Credits, withdrawals, webhooks). Answer briefly and clearly. Reply in the language the user writes in (English, Hindi or Hinglish). If you are not sure, or the issue needs account access, ask the user to contact the human support team. Never ask for passwords, OTPs or API keys.';

// Render env GEMINI_API_KEY = default Gemini key (DB me key na ho to / aakhri backup ke taur par use hoti hai; repo me kabhi nahi likhte)
const envGemini = () => (process.env.GEMINI_API_KEY || '').trim();
const defaultGeminiModel = () => (process.env.GEMINI_DEFAULT_MODEL || 'gemini-3.5-flash-lite').trim();

const DEFAULT_LINKS = [
  { id: 'telegram', label: 'Telegram', desc: 'Join our channel for updates & live chat', icon: 'telegram', url: 'https://t.me/hamropay_support', enabled: true },
  { id: 'instagram', label: 'Instagram', desc: 'DM us — we reply fast', icon: 'instagram', url: 'https://instagram.com/hamropay', enabled: true },
  { id: 'youtube', label: 'YouTube', desc: 'Tutorials & product videos', icon: 'youtube', url: 'https://youtube.com/hamropay', enabled: true },
  { id: 'whatsapp', label: 'WhatsApp', desc: 'Message us directly on WhatsApp', icon: 'whatsapp', url: 'https://wa.me/9779800000000', enabled: true }
];
const defaultAgents = () => [
  { id: 'x', name: 'HamroPay X', tagline: 'Payments, links & API help', enabled: !!envGemini(), keys: [], system_prompt: '' },
  { id: 'y', name: 'HamroPay Y', tagline: 'Credits, plans & account help', enabled: false, keys: [], system_prompt: '' }
];

const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const rid = () => Math.random().toString(36).slice(2, 8);

async function load(key, fallback) {
  try {
    const { data, error } = await supabase.from('support_config').select('value').eq('key', key).maybeSingle();
    if (error) throw error;
    if (data && Array.isArray(data.value)) return data.value;
  } catch (e) { /* table missing -> defaults */ }
  return fallback;
}
async function save(key, value) {
  const { error } = await supabase.from('support_config').upsert([{ key, value, updated_at: new Date().toISOString() }], { onConflict: 'key' });
  if (error) throw error;
}

// purana format (agent.provider/model/api_key) -> keys list
function normalizeAgent(def, raw) {
  const r = raw || {};
  let keys = Array.isArray(r.keys) ? r.keys : [];
  if (!Array.isArray(r.keys) && r.api_key) {
    keys = [{ id: 'k1', label: 'Key 1', provider: r.provider || 'openai', base_url: r.base_url || '', model: r.model || '', api_key: r.api_key, enabled: true }];
  }
  keys = keys.map((k, i) => ({
    id: k.id || 'k' + (i + 1), label: k.label || 'Key ' + (i + 1), provider: PROVIDERS.includes(k.provider) ? k.provider : 'openai',
    base_url: k.base_url || '', model: k.model || '', api_key: k.api_key || '', enabled: k.enabled !== false
  }));
  const extra = r.system_prompt && r.system_prompt !== OLD_DEFAULT_PROMPT ? r.system_prompt : '';
  return { id: def.id, name: r.name || def.name, tagline: r.tagline != null ? r.tagline : def.tagline, enabled: r.enabled != null ? !!r.enabled : def.enabled, keys, system_prompt: extra };
}
const getRawAgents = async () => {
  const saved = await load('agents', null);
  return defaultAgents().map((d) => normalizeAgent(d, (saved || []).find((a) => a.id === d.id)));
};
// chat/public ke liye: usable keys + (agar env key hai to) aakhri backup
const usableKeys = (a) => {
  const ks = a.keys.filter((k) => k.enabled && k.api_key && k.model);
  const env = envGemini();
  if (env && !ks.some((k) => k.api_key === env)) ks.push({ id: 'env', label: 'Server default (Gemini)', provider: 'gemini', base_url: '', model: defaultGeminiModel(), api_key: env, enabled: true, from_env: true });
  return ks;
};
const getAgents = async () => (await getRawAgents()).map((a) => ({ ...a, usable: usableKeys(a) }));
const getLinks = () => load('links', DEFAULT_LINKS);

const KNOWN_HOSTS = ['api.openai.com', 'api.groq.com', 'openrouter.ai', 'api.deepseek.com', 'api.cerebras.ai', 'api.mistral.ai', 'api.together.xyz', 'api.x.ai'];
const isKnownHost = (u) => { try { const x = new URL(u); return x.protocol === 'https:' && KNOWN_HOSTS.includes(x.hostname); } catch { return false; } };
const safeUrl = (u) => /^(https?:\/\/|mailto:|tel:)/i.test(u);

// ---------------- public ----------------
pub.get('/config', rateLimit({ name: 'support-config', windowMs: 60000, max: 60, key: (r) => r.ip }), async (req, res) => {
  const [links, agents] = await Promise.all([getLinks(), getAgents()]);
  res.set('Cache-Control', 'no-store');
  res.json({
    success: true,
    links: links.filter((l) => l.enabled !== false && l.url).map(({ id, label, desc, icon, url }) => ({ id, label, desc, icon, url })),
    agents: agents.filter((a) => a.enabled && a.usable.length).map(({ id, name, tagline }) => ({ id, name, tagline }))
  });
});

async function callAI(key, system, messages) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  try {
    let res, j;
    if (key.provider === 'anthropic') {
      res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST', signal: ctl.signal,
        headers: { 'x-api-key': key.api_key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: key.model, max_tokens: 800, system, messages })
      });
      j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error && j.error.message || 'HTTP ' + res.status);
      return ((j.content || []).map((c) => c.text || '').join('')).trim();
    }
    if (key.provider === 'gemini') {
      res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(key.model)}:generateContent`, {
        method: 'POST', signal: ctl.signal,
        headers: { 'x-goog-api-key': key.api_key, 'content-type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
          generationConfig: { maxOutputTokens: 800 }
        })
      });
      j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error && j.error.message || 'HTTP ' + res.status);
      return (((j.candidates || [])[0] || {}).content || { parts: [] }).parts.map((p) => p.text || '').join('').trim();
    }
    const base = String(key.base_url || 'https://api.openai.com/v1').replace(/\/+$/, '');
    res = await fetch(base + '/chat/completions', {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: 'Bearer ' + key.api_key, 'content-type': 'application/json' },
      body: JSON.stringify({ model: key.model, max_tokens: 800, messages: [{ role: 'system', content: system }, ...messages] })
    });
    j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error && (j.error.message || j.error) || 'HTTP ' + res.status);
    return String(((j.choices || [])[0] || {}).message && j.choices[0].message.content || '').trim();
  } finally { clearTimeout(timer); }
}

const classify = (raw) => (/api key|unauthor|unauthenticated|permission|forbidden|invalid.*key|\b40[13]\b/i.test(raw) ? 'auth'
  : /not found|no such model|does not exist|not supported|\b404\b/i.test(raw) ? 'model'
  : /quota|rate.?limit|exhaust|too many|resource|overload|\b429\b|\b503\b/i.test(raw) ? 'quota' : 'other');
const COOL = { quota: 90 * 1000, auth: 15 * 60 * 1000, model: 15 * 60 * 1000, other: 30 * 1000 };
const cool = new Map();   // "agent:keyid" -> ban-until (ms). Limit/error wali key kuch der skip hoti hai, phir wapas try hoti hai.

// Keys ko order me try karta hai; fail ho to agli key (alag provider bhi ho sakta hai)
async function askWithFailover(agent, messages, siteUrl) {
  const system = buildSystemPrompt({ name: agent.name, extra: agent.system_prompt, siteUrl });
  const now = Date.now();
  const healthy = agent.usable.filter((k) => (cool.get(agent.id + ':' + k.id) || 0) <= now);
  const resting = agent.usable.filter((k) => (cool.get(agent.id + ':' + k.id) || 0) > now)
    .sort((a, b) => cool.get(agent.id + ':' + a.id) - cool.get(agent.id + ':' + b.id));
  let lastCode = 'other';
  for (const k of [...healthy, ...resting].slice(0, 5)) {
    try {
      const reply = await callAI(k, system, messages);
      if (!reply) throw new Error('empty reply');
      cool.delete(agent.id + ':' + k.id);
      return reply;
    } catch (e) {
      const raw = String(e && e.name === 'AbortError' ? 'timeout' : (e && e.message || e));
      lastCode = classify(raw);
      cool.set(agent.id + ':' + k.id, Date.now() + COOL[lastCode]);
      console.error('[support-chat]', agent.id, k.id, k.provider, k.model, lastCode, raw.slice(0, 300));
    }
  }
  const err = new Error('all keys failed'); err.code = lastCode; throw err;
}

const MARK = /\s*\[\[SUPPORT\]\]\s*/g;

pub.post('/chat',
  rateLimit({ name: 'support-chat-min', windowMs: 60000, max: 12, key: (r) => r.ip }),
  rateLimit({ name: 'support-chat-day', windowMs: 24 * 3600 * 1000, max: 150, key: (r) => r.ip }),
  async (req, res) => {
    const agents = await getAgents();
    const agent = agents.find((a) => a.id === String(req.body && req.body.agent || ''));
    if (!agent || !agent.enabled || !agent.usable.length) {
      return res.status(404).json({ success: false, message: 'This assistant is not available right now.' });
    }
    // sirf user/assistant, chhote messages, aakhri 12
    let msgs = (Array.isArray(req.body.messages) ? req.body.messages : [])
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 1500) })).slice(-12);
    while (msgs.length && msgs[0].role !== 'user') msgs.shift();
    if (!msgs.length || msgs[msgs.length - 1].role !== 'user') return res.status(400).json({ success: false, message: 'Type a message first.' });
    try {
      const raw = await askWithFailover(agent, msgs, process.env.FRONTEND_URL);
      const needsHuman = /\[\[SUPPORT\]\]/.test(raw);
      const reply = raw.replace(MARK, '\n').trim().slice(0, 4000);
      return res.json({ success: true, reply: reply || 'Please contact our support team.', needs_human: needsHuman || !reply });
    } catch (e) {
      const code = e.code || 'other';
      const msg = { auth: 'The assistant is not set up correctly yet. Please use another support channel.',
        model: 'The assistant is not set up correctly yet. Please use another support channel.',
        quota: 'The assistant is very busy right now. Please try again in a minute.',
        other: 'The assistant could not answer right now. Please try again or use another support channel.' }[code];
      return res.status(502).json({ success: false, code, needs_human: code !== 'quota', message: msg });
    }
  });

// ---------------- admin ----------------
const mask = (k) => (k ? '••••' + String(k).slice(-4) : '');

adm.get('/', dbAdminMiddleware, async (req, res) => {
  const [links, agents] = await Promise.all([getLinks(), getRawAgents()]);
  res.json({
    success: true,
    data: {
      links, icons: ICONS, providers: PROVIDERS, env_default: !!envGemini(),
      agents: agents.map((a) => ({
        ...a, keys: a.keys.map((k) => ({ id: k.id, label: k.label, provider: k.provider, base_url: k.base_url, model: k.model, enabled: k.enabled, has_key: !!k.api_key, key_hint: mask(k.api_key) }))
      }))
    }
  });
});

adm.put('/', dbAdminMiddleware, async (req, res) => {
  try {
    const body = req.body || {};
    if (body.links !== undefined) {
      if (!Array.isArray(body.links) || body.links.length > 12) return res.status(400).json({ success: false, message: 'Max 12 links' });
      const links = [];
      for (const l of body.links) {
        const url = str(l.url, 300), label = str(l.label, 40);
        if (!label) return res.status(400).json({ success: false, message: 'Every link needs a name' });
        if (!safeUrl(url)) return res.status(400).json({ success: false, message: `"${label}": URL must start with https://, mailto: or tel:` });
        links.push({ id: str(l.id, 30) || 'l' + rid(), label, desc: str(l.desc, 90), icon: ICONS.includes(l.icon) ? l.icon : 'link', url, enabled: l.enabled !== false });
      }
      await save('links', links);
    }
    if (body.agents !== undefined) {
      if (!Array.isArray(body.agents)) return res.status(400).json({ success: false, message: 'agents must be a list' });
      const old = await getRawAgents();
      const out = [];
      for (const d of defaultAgents()) {
        const a = body.agents.find((x) => x && x.id === d.id), prev = old.find((x) => x.id === d.id);
        if (!a) { out.push(prev); continue; }
        // purana body (provider/api_key agent par) bhi chalta hai
        let incoming = Array.isArray(a.keys) ? a.keys : ((a.api_key || a.provider || a.model) ? [{ id: (prev.keys[0] && prev.keys[0].id) || 'k1', label: 'Key 1', provider: a.provider, base_url: a.base_url, model: a.model, api_key: a.api_key, clear_key: a.clear_key, enabled: true }] : prev.keys);
        if (incoming.length > MAX_KEYS) return res.status(400).json({ success: false, message: `${d.name}: max ${MAX_KEYS} keys` });
        const keys = [];
        for (const k of incoming) {
          const id = str(k.id, 20) || 'k' + rid();
          const before = prev.keys.find((x) => x.id === id);
          const provider = PROVIDERS.includes(k.provider) ? k.provider : 'openai';
          let base_url = provider === 'openai' ? str(k.base_url, 200).replace(/\/+$/, '') || 'https://api.openai.com/v1' : '';
          const api_key = k.clear_key ? '' : (str(k.api_key, 300) || (before ? before.api_key : ''));
          const model = str(k.model, 100);
          const enabled = k.enabled !== false;
          const label = str(k.label, 40) || 'Key ' + (keys.length + 1);
          if (enabled && provider === 'openai') {
            const s = isKnownHost(base_url) ? { ok: true } : /^https:\/\//i.test(base_url) ? await checkPublicUrl(base_url) : { ok: false, reason: 'must start with https://' };
            if (!s.ok) return res.status(400).json({ success: false, message: `${d.name} / ${label}: Base URL not allowed (${s.reason})` });
          }
          if (enabled && a.enabled && api_key && !model) return res.status(400).json({ success: false, message: `${d.name} / ${label}: model name is required` });
          keys.push({ id, label, provider, base_url, model, api_key, enabled });
        }
        const enabled = !!a.enabled;
        if (enabled && !keys.some((k) => k.enabled && k.api_key) && !envGemini()) return res.status(400).json({ success: false, message: `${d.name}: add at least one API key before turning it on` });
        out.push({ id: d.id, name: str(a.name, 40) || d.name, tagline: str(a.tagline, 80), enabled, keys, system_prompt: str(a.system_prompt, 4000) });
      }
      await save('agents', out);
    }
    return res.json({ success: true, message: 'Support settings saved' });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Could not save (run migrations/010_support.sql?)' });
  }
});

// Test: ek saved key (key_id) ya pura failover chain test
adm.post('/test', dbAdminMiddleware, rateLimit({ name: 'support-test', windowMs: 60000, max: 15, key: (r) => r.ip }), async (req, res) => {
  const agent = (await getAgents()).find((a) => a.id === String(req.body && req.body.agent || ''));
  if (!agent || !agent.usable.length) return res.status(400).json({ success: false, message: 'Save an API key first' });
  const keyId = req.body && req.body.key_id;
  const key = keyId ? agent.keys.find((k) => k.id === keyId) : null;
  if (keyId && (!key || !key.api_key)) return res.status(400).json({ success: false, message: 'Save this key first, then test' });
  try {
    const reply = await callAI(key || agent.usable[0], 'You are a test bot. Reply in one short line.', [{ role: 'user', content: 'Say hi.' }]);
    return res.json({ success: true, message: 'Working', data: { reply: reply.slice(0, 300) } });
  } catch (e) {
    return res.status(502).json({ success: false, message: 'AI error: ' + String(e && e.message || e).slice(0, 200) });
  }
});

module.exports = { pub, adm };

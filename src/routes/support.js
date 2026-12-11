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

const pub = express.Router();
const adm = express.Router();

const ICONS = ['telegram', 'whatsapp', 'instagram', 'youtube', 'email', 'phone', 'facebook', 'link'];
const PROVIDERS = ['openai', 'anthropic', 'gemini'];   // openai = koi bhi OpenAI-compatible (OpenAI, Groq, OpenRouter, DeepSeek, Together...)
const DEFAULT_PROMPT = 'You are a friendly support assistant for HamroPay, a UPI payment gateway for merchants (payment links, order API, Hamro Credits, withdrawals, webhooks). Answer briefly and clearly. Reply in the language the user writes in (English, Hindi or Hinglish). If you are not sure, or the issue needs account access, ask the user to contact the human support team. Never ask for passwords, OTPs or API keys.';

// Render env GEMINI_API_KEY = default Gemini key (DB me key na ho to yahi use hoti hai; repo me kabhi nahi likhte)
const envGemini = () => (process.env.GEMINI_API_KEY || '').trim();
const defaultGeminiModel = () => (process.env.GEMINI_DEFAULT_MODEL || 'gemini-3.5-flash-lite').trim();

const DEFAULT_LINKS = [
  { id: 'telegram', label: 'Telegram', desc: 'Join our channel for updates & live chat', icon: 'telegram', url: 'https://t.me/hamropay_support', enabled: true },
  { id: 'instagram', label: 'Instagram', desc: 'DM us — we reply fast', icon: 'instagram', url: 'https://instagram.com/hamropay', enabled: true },
  { id: 'youtube', label: 'YouTube', desc: 'Tutorials & product videos', icon: 'youtube', url: 'https://youtube.com/hamropay', enabled: true },
  { id: 'whatsapp', label: 'WhatsApp', desc: 'Message us directly on WhatsApp', icon: 'whatsapp', url: 'https://wa.me/9779800000000', enabled: true }
];
const defaultAgents = () => [
  { id: 'x', name: 'HamroPay X', tagline: 'Payments, links & API help', enabled: !!envGemini(), provider: 'gemini', base_url: '', model: defaultGeminiModel(), api_key: '', system_prompt: DEFAULT_PROMPT },
  { id: 'y', name: 'HamroPay Y', tagline: 'Credits, withdrawals & account help', enabled: false, provider: 'gemini', base_url: '', model: defaultGeminiModel(), api_key: '', system_prompt: DEFAULT_PROMPT }
];

const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n);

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
// raw = jo DB me save hai (admin save isi pe chalta hai); getAgents = raw + env default key (chat/test/public ke liye)
const getRawAgents = async () => {
  const saved = await load('agents', null);
  // x aur y hamesha maujood rahen
  return defaultAgents().map((d) => ({ ...d, ...((saved || []).find((a) => a.id === d.id) || {}) }));
};
const getAgents = async () => (await getRawAgents()).map((a) => (
  !a.api_key && a.provider === 'gemini' && envGemini() ? { ...a, api_key: envGemini(), key_from_env: true } : a
));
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
    agents: agents.filter((a) => a.enabled && a.api_key).map(({ id, name, tagline }) => ({ id, name, tagline }))
  });
});

async function callAI(agent, messages) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 28000);
  const sys = agent.system_prompt || DEFAULT_PROMPT;
  try {
    let res, j;
    if (agent.provider === 'anthropic') {
      res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST', signal: ctl.signal,
        headers: { 'x-api-key': agent.api_key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: agent.model, max_tokens: 700, system: sys, messages })
      });
      j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error && j.error.message || 'HTTP ' + res.status);
      return ((j.content || []).map((c) => c.text || '').join('')).trim();
    }
    if (agent.provider === 'gemini') {
      res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(agent.model)}:generateContent`, {
        method: 'POST', signal: ctl.signal,
        headers: { 'x-goog-api-key': agent.api_key, 'content-type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: sys }] },
          contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
          generationConfig: { maxOutputTokens: 700 }
        })
      });
      j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error && j.error.message || 'HTTP ' + res.status);
      return (((j.candidates || [])[0] || {}).content || { parts: [] }).parts.map((p) => p.text || '').join('').trim();
    }
    const base = String(agent.base_url || 'https://api.openai.com/v1').replace(/\/+$/, '');
    res = await fetch(base + '/chat/completions', {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: 'Bearer ' + agent.api_key, 'content-type': 'application/json' },
      body: JSON.stringify({ model: agent.model, max_tokens: 700, messages: [{ role: 'system', content: sys }, ...messages] })
    });
    j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error && (j.error.message || j.error) || 'HTTP ' + res.status);
    return String(((j.choices || [])[0] || {}).message && j.choices[0].message.content || '').trim();
  } finally { clearTimeout(timer); }
}

pub.post('/chat',
  rateLimit({ name: 'support-chat-min', windowMs: 60000, max: 12, key: (r) => r.ip }),
  rateLimit({ name: 'support-chat-day', windowMs: 24 * 3600 * 1000, max: 150, key: (r) => r.ip }),
  async (req, res) => {
    const agents = await getAgents();
    const agent = agents.find((a) => a.id === String(req.body && req.body.agent || ''));
    if (!agent || !agent.enabled || !agent.api_key || !agent.model) {
      return res.status(404).json({ success: false, message: 'This assistant is not available right now.' });
    }
    // sirf user/assistant, chhote messages, aakhri 12
    let msgs = (Array.isArray(req.body.messages) ? req.body.messages : [])
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 1500) })).slice(-12);
    while (msgs.length && msgs[0].role !== 'user') msgs.shift();
    if (!msgs.length || msgs[msgs.length - 1].role !== 'user') return res.status(400).json({ success: false, message: 'Type a message first.' });
    try {
      const reply = await callAI(agent, msgs);
      if (!reply) throw new Error('empty');
      return res.json({ success: true, reply: reply.slice(0, 4000) });
    } catch (e) {
      console.error('[support-chat]', agent.id, agent.provider, String(e.message).slice(0, 200));
      return res.status(502).json({ success: false, message: 'The assistant could not answer right now. Please try again or use another support channel.' });
    }
  });

// ---------------- admin ----------------
const mask = (k) => (k ? '••••' + String(k).slice(-4) : '');

adm.get('/', dbAdminMiddleware, async (req, res) => {
  const [links, agents] = await Promise.all([getLinks(), getAgents()]);
  res.json({ success: true, data: { links, icons: ICONS, providers: PROVIDERS, agents: agents.map((a) => ({ ...a, api_key: undefined, has_key: !!a.api_key, key_hint: a.key_from_env ? 'server default' : mask(a.api_key) })) } });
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
        links.push({ id: str(l.id, 30) || 'l' + Math.random().toString(36).slice(2, 8), label, desc: str(l.desc, 90), icon: ICONS.includes(l.icon) ? l.icon : 'link', url, enabled: l.enabled !== false });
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
        const provider = PROVIDERS.includes(a.provider) ? a.provider : 'openai';
        let base_url = str(a.base_url, 200).replace(/\/+$/, '');
        if (provider === 'openai') base_url = base_url || 'https://api.openai.com/v1';
        // Base URL sirf tab check hota hai jab ye agent ON ho aur openai-type ho (band agent ya gemini/anthropic ko nahi rokna chahiye)
        if (a.enabled && provider === 'openai') {
          const s = isKnownHost(base_url) ? { ok: true } : /^https:\/\//i.test(base_url) ? await checkPublicUrl(base_url) : { ok: false, reason: 'must start with https://' };
          if (!s.ok) return res.status(400).json({ success: false, message: `${d.name}: Base URL not allowed (${s.reason})` });
        }
        const newKey = str(a.api_key, 300);
        const api_key = a.clear_key ? '' : (newKey || prev.api_key);
        const enabled = !!a.enabled;
        if (enabled && !api_key) return res.status(400).json({ success: false, message: `${d.name}: add an API key before turning it on` });
        if (enabled && !str(a.model, 100)) return res.status(400).json({ success: false, message: `${d.name}: model name is required` });
        out.push({ id: d.id, name: str(a.name, 40) || d.name, tagline: str(a.tagline, 80), enabled, provider, base_url, model: str(a.model, 100), api_key, system_prompt: str(a.system_prompt, 4000) || DEFAULT_PROMPT });
      }
      await save('agents', out);
    }
    return res.json({ success: true, message: 'Support settings saved' });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Could not save (run migrations/010_support.sql?)' });
  }
});

// Test: admin ek agent ko test message bhej ke dekh sake
adm.post('/test', dbAdminMiddleware, rateLimit({ name: 'support-test', windowMs: 60000, max: 10, key: (r) => r.ip }), async (req, res) => {
  const agent = (await getAgents()).find((a) => a.id === String(req.body && req.body.agent || ''));
  if (!agent || !agent.api_key) return res.status(400).json({ success: false, message: 'Save an API key first' });
  try {
    const reply = await callAI(agent, [{ role: 'user', content: 'Say hi in one short line.' }]);
    return res.json({ success: true, message: 'Working', data: { reply: reply.slice(0, 300) } });
  } catch (e) {
    return res.status(502).json({ success: false, message: 'AI error: ' + String(e.message).slice(0, 200) });
  }
});

module.exports = { pub, adm };

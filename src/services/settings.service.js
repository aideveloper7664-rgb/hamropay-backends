// Platform-wide settings the admin can change WITHOUT a code change.
// Stored in table `platform_settings` (key text primary key, value jsonb) - see migrations/003.
// If the table is missing or a key is unset, the DEFAULT below is used, so the API never breaks.
const supabase = require('../config/supabase');

// key -> { default, validate(value) -> cleaned value | undefined (invalid), label }
const DEFINITIONS = {
  referral_cashback_percent: {
    default: 18,
    label: 'Referral cashback (% of the referred merchant\'s first credit purchase)',
    validate: (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 && Math.round(v * 100) / 100 === v ? v : undefined)
  },
  referral_signup_bonus: {
    default: 0,
    label: 'Hamro Bonus (₹) given to a new merchant who signs up with a referral code (0 = off)',
    validate: (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1000 && Math.round(v * 100) / 100 === v ? v : undefined)
  }
};

let cache = null;
let cacheAt = 0;
const TTL = 20 * 1000;

async function loadAll(force = false) {
  if (!force && cache && Date.now() - cacheAt < TTL) return cache;
  const values = {};
  try {
    const { data, error } = await supabase.from('platform_settings').select('key, value');
    if (error) throw error;
    for (const row of data || []) {
      const def = DEFINITIONS[row.key];
      if (!def) continue;
      const ok = def.validate(row.value);
      if (ok !== undefined) values[row.key] = ok;
    }
  } catch (e) {
    // table missing / DB hiccup: keep last good values if we have them, otherwise defaults
    if (cache) return cache;
  }
  cache = values; cacheAt = Date.now();
  return cache;
}

async function get(key) {
  const def = DEFINITIONS[key];
  if (!def) throw new Error(`Unknown setting ${key}`);
  const all = await loadAll();
  return all[key] !== undefined ? all[key] : def.default;
}

async function getAll() {
  const all = await loadAll(true);
  return Object.entries(DEFINITIONS).map(([key, def]) => ({
    key, label: def.label, default: def.default,
    value: all[key] !== undefined ? all[key] : def.default, customised: all[key] !== undefined
  }));
}

// returns { ok:true, value } or { ok:false, message }
async function set(key, value, adminEmail) {
  const def = DEFINITIONS[key];
  if (!def) return { ok: false, message: `Unknown setting "${key}"` };
  const clean = def.validate(value);
  if (clean === undefined) return { ok: false, message: `Invalid value for ${key}` };
  const { error } = await supabase.from('platform_settings')
    .upsert([{ key, value: clean, updated_at: new Date().toISOString(), updated_by: adminEmail || null }], { onConflict: 'key' });
  if (error) return { ok: false, message: 'Settings are not set up yet. Run migrations/003_links_settings_store.sql first.' };
  cache = null;
  return { ok: true, value: clean };
}

async function reset(key) {
  if (!DEFINITIONS[key]) return { ok: false, message: `Unknown setting "${key}"` };
  const { error } = await supabase.from('platform_settings').delete().eq('key', key);
  if (error) return { ok: false, message: 'Settings are not set up yet.' };
  cache = null;
  return { ok: true };
}

module.exports = { get, getAll, set, reset, DEFINITIONS };

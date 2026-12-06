// Safe money helpers.
//
// Problem they solve: the old code did  read balance -> check -> write (balance - amount).
// Two requests arriving together both read the same balance, so the same money could be
// spent twice (withdraw twice, convert twice ...). Also, `amount` came straight from JSON,
// so a string like "5" turned `balance + amount` into the TEXT "205" (= 205 credits for 5).
//
//   parseAmount()   -> strict number parsing (rejects strings like "1e9", NaN, negatives, > 2 decimals)
//   changeBalance() -> compare-and-set update: the write only succeeds if the balance is still
//                      exactly what we read. If someone else changed it, we re-read and retry.
const supabase = require('../config/supabase');

const round2 = (n) => Math.round(Number(n) * 100) / 100;

// Returns a clean number, or null when the input is not a valid amount.
function parseAmount(value, { min = 0.01, max = 10000000, integer = false } = {}) {
  let n;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && /^\d{1,9}(\.\d{1,2})?$/.test(value.trim())) n = Number(value.trim());
  else return null;
  if (!Number.isFinite(n)) return null;
  if (integer && !Number.isInteger(n)) return null;
  if (round2(n) !== n) return null;            // more than 2 decimals
  if (n < min || n > max) return null;
  return n;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Add `delta` (can be negative) to table.balance for one merchant.
 *   table:   'wallets' | 'hamro_credits' | 'hamro_bonus'
 *   extra:   (row) => ({ total_spent: ..., ... })  extra columns to write in the same update
 *   create:  if the merchant has no row yet, insert one (only for positive delta)
 * Returns { ok: true, balance, before, row }  or  { ok: false, reason }
 *   reason: 'INSUFFICIENT' | 'NO_ROW' | 'BUSY' | 'ERROR'
 */
async function changeBalance(table, merchantId, delta, { extra = null, create = false, startBalance = 0 } = {}) {
  const d = round2(delta);
  for (let attempt = 0; attempt < 8; attempt++) {
    const { data: row, error } = await supabase.from(table).select('*').eq('merchant_id', merchantId).maybeSingle();
    if (error) return { ok: false, reason: 'ERROR', error };

    if (!row) {
      if (!(create && d > 0)) return { ok: false, reason: 'NO_ROW' };
      const first = { merchant_id: merchantId, balance: round2(startBalance + d) };
      const { data: ins, error: insErr } = await supabase.from(table).insert([{ ...first, ...(extra ? extra({ balance: startBalance }) : {}) }]).select().maybeSingle();
      if (!insErr && ins) return { ok: true, balance: first.balance, before: startBalance, row: ins };
      continue;                                 // someone created it at the same time -> re-read
    }

    const before = Number(row.balance) || 0;
    const next = round2(before + d);
    if (next < 0) return { ok: false, reason: 'INSUFFICIENT', balance: before };

    const patch = { balance: next, updated_at: new Date().toISOString(), ...(extra ? extra(row) : {}) };
    const { data: upd, error: updErr } = await supabase.from(table).update(patch)
      .eq('merchant_id', merchantId).eq('balance', row.balance).select();
    if (updErr) return { ok: false, reason: 'ERROR', error: updErr };
    if (upd && upd.length) return { ok: true, balance: next, before, row: upd[0] };

    await sleep(15 + Math.floor(Math.random() * 40));   // lost the race -> small pause, retry
  }
  return { ok: false, reason: 'BUSY' };
}

// Tiny in-memory rate limiter (per key). Good enough for one instance; blocks brute force / spam.
const hits = new Map();
// name: groups requests of one kind into one bucket (needed for routes with ids in the path)
function rateLimit({ windowMs = 60000, max = 20, name = null, key = (req) => (req.merchant && req.merchant.id) || req.ip } = {}) {
  return (req, res, next) => {
    const k = `${name || (req.baseUrl + req.path)}:${key(req)}`;
    const now = Date.now();
    const arr = (hits.get(k) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) {
      hits.set(k, arr);
      return res.status(429).json({ success: false, code: 'RATE_LIMIT', message: 'Too many requests. Please slow down and try again shortly.' });
    }
    arr.push(now); hits.set(k, arr);
    if (hits.size > 5000) { for (const x of hits.keys()) { hits.delete(x); if (hits.size < 2500) break; } }
    next();
  };
}

// Counts FAILED attempts per key (e.g. wrong UTR guesses for one checkout). After `max` failures within
// `windowMs` the key is blocked until the window passes. A success clears it.
function attemptLimiter({ max = 10, windowMs = 15 * 60 * 1000 } = {}) {
  const m = new Map();
  const live = (k) => { const a = (m.get(k) || []).filter((t) => Date.now() - t < windowMs); m.set(k, a); return a; };
  return {
    blocked: (k) => live(k).length >= max,
    fail: (k) => { const a = live(k); a.push(Date.now()); m.set(k, a); if (m.size > 5000) { for (const x of m.keys()) { m.delete(x); if (m.size < 2500) break; } } },
    reset: (k) => m.delete(k)
  };
}

module.exports = { round2, parseAmount, changeBalance, rateLimit, attemptLimiter };

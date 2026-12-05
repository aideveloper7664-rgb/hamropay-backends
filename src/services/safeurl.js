// Webhook URL safety (SSRF protection).
// A merchant can save any URL as a webhook and our server then calls it. Without this check a merchant could
// point it at internal addresses (http://127.0.0.1, cloud metadata 169.254.169.254, private networks) and make
// our server probe them. We only allow http(s) URLs whose host resolves to PUBLIC addresses.
const dns = require('dns').promises;
const net = require('net');

function isPrivateIPv4(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||      // carrier-grade NAT
    (a === 169 && b === 254) ||                // link-local + cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224                                   // multicast / reserved
  );
}

function isPrivateIPv6(ip) {
  const x = ip.toLowerCase();
  if (x === '::' || x === '::1') return true;
  if (x.startsWith('fc') || x.startsWith('fd')) return true;            // unique local
  if (x.startsWith('fe8') || x.startsWith('fe9') || x.startsWith('fea') || x.startsWith('feb')) return true; // link-local
  const m = x.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);                    // IPv4-mapped
  if (m) return isPrivateIPv4(m[1]);
  return false;
}

const isPrivateIp = (ip) => (net.isIPv4(ip) ? isPrivateIPv4(ip) : net.isIPv6(ip) ? isPrivateIPv6(ip) : true);

// Returns { ok: true } or { ok: false, reason }
async function checkPublicUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return { ok: false, reason: 'Invalid URL' }; }
  if (!['http:', 'https:'].includes(u.protocol)) return { ok: false, reason: 'URL must start with http:// or https://' };
  if (u.username || u.password) return { ok: false, reason: 'URL must not contain a username or password' };

  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return { ok: false, reason: 'Private or local addresses are not allowed' };
  }
  if (net.isIP(host)) return isPrivateIp(host) ? { ok: false, reason: 'Private or local addresses are not allowed' } : { ok: true };

  try {
    const addrs = await dns.lookup(host, { all: true });
    if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
      return { ok: false, reason: 'Private or local addresses are not allowed' };
    }
  } catch {
    return { ok: false, reason: 'Could not resolve this host' };
  }
  return { ok: true };
}

module.exports = { checkPublicUrl };

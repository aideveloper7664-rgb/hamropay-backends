// Email bhejne ka HTTP API (Render free plan SMTP ports block karta hai, isliye SMTP nahi).
// .env: MAIL_PROVIDER=brevo|resend, BREVO_API_KEY ya RESEND_API_KEY, MAIL_FROM_EMAIL, MAIL_FROM_NAME
class MailError extends Error { constructor(message, code = 'MAIL_FAILED') { super(message); this.code = code; } }

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function provider() {
  const p = (process.env.MAIL_PROVIDER || '').toLowerCase();
  if (p === 'resend' || (!p && process.env.RESEND_API_KEY && !process.env.BREVO_API_KEY)) return 'resend';
  if (p === 'brevo' || process.env.BREVO_API_KEY) return 'brevo';
  return null;
}

async function sendMail({ to, subject, html, text }) {
  const from = process.env.MAIL_FROM_EMAIL;
  const name = process.env.MAIL_FROM_NAME || 'HamroPay';
  const prov = provider();
  if (!prov || !from) throw new MailError('Email service is not configured', 'MAIL_NOT_CONFIGURED');

  let res;
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 12000);
    if (prov === 'brevo') {
      res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST', signal: ctl.signal,
        headers: { 'api-key': process.env.BREVO_API_KEY, 'Content-Type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sender: { email: from, name }, to: [{ email: to }], subject, htmlContent: html, textContent: text })
      });
    } else {
      res = await fetch('https://api.resend.com/emails', {
        method: 'POST', signal: ctl.signal,
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: `${name} <${from}>`, to: [to], subject, html, text })
      });
    }
    clearTimeout(timer);
  } catch (e) {
    throw new MailError('Could not reach the email service', 'MAIL_NETWORK');
  }
  if (!res.ok) {
    let detail = '';
    try { detail = JSON.stringify(await res.json()).slice(0, 200); } catch { /* ignore */ }
    console.error(`[mail] ${prov} ${res.status} ${detail}`);
    throw new MailError('Email service rejected the message', 'MAIL_REJECTED');
  }
  return true;
}

function otpEmail(code, { isNew, purpose, minutes }) {
  purpose = purpose || (isNew ? 'signup' : 'login');
  const logo = process.env.MAIL_LOGO_URL || `${(process.env.BACKEND_URL || 'https://hamropay-backends-54xp.onrender.com').replace(/\/+$/, '')}/email-logo.png`;
  const label = { signup: 'VERIFICATION', login: 'SECURE LOGIN', reset: 'PASSWORD RESET', backup_clear: 'DATA DELETION' }[purpose] || 'VERIFICATION';
  const heading = { signup: 'Welcome to HamroPay', login: 'Your login code', reset: 'Reset your password', backup_clear: 'Confirm data deletion' }[purpose] || 'Your verification code';
  const intro = {
    signup: 'Use this code to verify your email and finish creating your account.',
    login: 'Use this code to log in to your HamroPay account.',
    reset: 'Use this code to set a new password for your HamroPay account.',
    backup_clear: 'Use this code to confirm deleting your backed-up data from HamroPay. This cannot be undone.'
  }[purpose] || 'Use this code to continue.';
  const digits = String(code).split('').map((d) =>
    `<td style="padding:0 3px"><div style="width:42px;height:56px;line-height:56px;text-align:center;font-size:28px;font-weight:700;font-family:'Courier New',monospace;color:#ffffff;background:#1d1d29;border:1px solid #ff1e4b;border-radius:12px">${esc(d)}</div></td>`
  ).join('');
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"></head><body style="margin:0;padding:0;background:#0b0b10">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(code)} is your HamroPay code. Expires in ${minutes} minutes.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0b0b10;padding:28px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#14141c;border:1px solid #2a2a36;border-radius:20px;overflow:hidden;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif">
<tr><td align="center" bgcolor="#2a0a14" style="padding:34px 28px 14px;background:#2a0a14;background-image:linear-gradient(180deg,#3a0715 0%,#14141c 100%)"><img src="${esc(logo)}" width="84" height="84" alt="HamroPay" style="display:block;border-radius:20px;border:0"></td></tr>
<tr><td align="center" style="padding:6px 32px 0"><div style="font-size:11px;letter-spacing:3px;color:#ff1e4b;font-weight:700">${label}</div>
<h1 style="margin:10px 0 8px;font-size:24px;color:#ffffff">${esc(heading)}</h1>
<p style="margin:0;font-size:14px;line-height:1.6;color:#9a9aae">${esc(intro)}</p></td></tr>
<tr><td align="center" style="padding:26px 12px 6px"><table role="presentation" cellpadding="0" cellspacing="0"><tr>${digits}</tr></table></td></tr>
<tr><td align="center" style="padding:14px"><span style="font-size:13px;color:#9a9aae">Expires in <b style="color:#ffffff">${minutes} minutes</b></span></td></tr>
<tr><td style="padding:8px 28px 26px"><div style="background:#1d1d29;border-left:3px solid #ff1e4b;border-radius:8px;padding:12px 14px;font-size:12.5px;line-height:1.5;color:#b8b8c8">&#128274; Never share this code. HamroPay will never ask for it.</div></td></tr>
<tr><td align="center" style="padding:16px;border-top:1px solid #2a2a36;font-size:11.5px;line-height:1.6;color:#6b6b80">If you didn't request this, you can safely ignore this email.<br>&copy; HamroPay &middot; Secure UPI payments</td></tr>
</table></td></tr></table></body></html>`;
  const text = `${heading}\n\n${intro}\n\nYour code: ${code}\nThis code expires in ${minutes} minutes. Never share it with anyone.\n\nIf you did not request this, ignore this email.`;
  return { subject: purpose === 'signup' ? `${code} is your HamroPay verification code` : purpose === 'reset' ? `${code} is your HamroPay password reset code` : purpose === 'backup_clear' ? `${code} confirms deleting your HamroPay data` : `${code} is your HamroPay login code`, html, text };
}

module.exports = { sendMail, otpEmail, MailError, provider, esc };

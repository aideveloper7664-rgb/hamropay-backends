const express = require('express');
const cors = require('cors');
const path = require('path');
require('dotenv').config();

const app = express();
app.set('trust proxy', 1);   // Render proxy ke peeche asli client IP (OTP/rate-limit ke liye)

app.disable('x-powered-by');
app.use(cors());

// Basic security headers on every response
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Strict-Transport-Security': 'max-age=15552000; includeSubDomains',
    'Cross-Origin-Resource-Policy': 'cross-origin',   // the checkout widget script is loaded from merchants' sites
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
  });
  next();
});
app.use(express.json({ limit: '200kb' }));   // was unlimited (default 100kb); keep it small and explicit

// API responses kabhi cache na ho (admin/DB me badlav turant frontend ko dikhe)
app.use((req, res, next) => {
  if (!req.path.startsWith('/docs') && req.path !== '/hamropay-pay.js') res.set('Cache-Control', 'no-store');
  next();
});

// Routes
app.use('/auth', require('./routes/auth'));
app.use('/order', require('./routes/order'));
app.use('/wallet', require('./routes/wallet'));
app.use('/api/wallet', require('./routes/wallet'));   // same router; the frontend calls /api/wallet/balance
app.use('/admin', require('./routes/adminPanel'));   // DB admin login + full-data admin API
app.use('/admin', require('./routes/planAdmin'));    // edit plan price/limits (needs migrations/001)
app.use('/admin', require('./routes/admin'));
app.use('/api/payment-link', require('./routes/links'));
app.use('/api/developer', require('./routes/developer'));
app.use('/api/cashier', require('./routes/cashier'));
app.use('/api/credits', require('./routes/credits'));
app.use('/api/referral', require('./routes/referral'));
app.use('/api/plans', require('./routes/plans'));
app.use('/api/billing', require('./routes/billing'));
app.use('/api/store', require('./routes/store'));
app.use('/api/promo', require('./routes/promo'));
app.use('/api/customize', require('./routes/customize'));
app.use('/api/backup', require('./routes/backup'));
app.use('/api/support', require('./routes/support').pub);   // support links + AI agents (config from admin panel)
app.use('/admin/support', require('./routes/support').adm);

// Developer documentation + checkout widget (static files, src/static/)
const STATIC_DIR = path.join(__dirname, 'static');
const sendStatic = (file, type) => (req, res) => {
  res.set('Content-Type', type);
  res.set('Cache-Control', 'public, max-age=300');
  res.sendFile(path.join(STATIC_DIR, file), (err) => {
    if (err && !res.headersSent) res.status(404).send('Not found');
  });
};
// The full docs live on the frontend site (FRONTEND_URL/docs); keep the old backend page only as a fallback
app.get('/docs', (req, res, next) => {
  const fe = String(process.env.FRONTEND_URL || '').replace(/\/+$/, '');
  if (/^https?:\/\//.test(fe)) return res.redirect(302, fe + '/docs');
  return next();
}, sendStatic('docs.html', 'text/html; charset=utf-8'));
app.get('/docs.js', sendStatic('docs.js', 'application/javascript; charset=utf-8'));
app.get('/hamropay-pay.js', sendStatic('hamropay-pay.js', 'application/javascript; charset=utf-8'));
app.get('/email-logo.png', sendStatic('pdf-logo.png', 'image/png'));   // OTP email logo
app.get(['/support-chat', '/support-chat/'], (req, res, next) => {
  // FRONTEND_URL set ho to naya (sidebar + model switch) chat frontend par khulta hai; warna simple built-in page
  const fe = (process.env.FRONTEND_URL || '').trim().replace(/\/+$/, '');
  if (/^https?:\/\//i.test(fe)) {
    const q = typeof req.query.agent === 'string' ? '?agent=' + encodeURIComponent(req.query.agent) : '';
    return res.redirect(302, fe + '/support-chat' + q);
  }
  return sendStatic('support-chat.html', 'text/html; charset=utf-8')(req, res, next);
});   // AI support chat (opens in a new tab)
app.get(['/admin-panel', '/admin-panel/'], sendStatic('admin.html', 'text/html; charset=utf-8'));   // admin dashboard (login needs a DB admin account)

// Health check
app.get('/', (req, res) => {
  res.json({ name: 'HamroPay API', version: '2.0.0', status: 'running' });
});

// Unknown route -> JSON 404 (instead of an HTML page)
app.use((req, res) => res.status(404).json({ success: false, message: 'Not found' }));

// Last-resort error handler: bad JSON -> 400, everything else -> 500 WITHOUT leaking internals (stack / DB text)
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) return res.status(400).json({ success: false, message: 'Invalid JSON in request body' });
  if (err && err.type === 'entity.too.large') return res.status(413).json({ success: false, message: 'Request body is too large' });
  console.error('[error]', req.method, req.path, err && err.message);
  return res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
});

process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e && e.message));

// Load admin-edited plans (falls back to built-in plans if the table is not created yet)
require('./services/plans.service').startPlanRefresh();

// Exported so tests can start it on their own port; started here only when run as the main program
module.exports = app;
if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`HamroPay API running on port ${PORT}`);
    require('./services/backup.service').startBackupJobs();   // nightly cleanup of never-paid checkouts
  });
}

// Checkout (pay page) themes + branding. Frontend me koi rang pakka nahi: sab kuch yahin se aata hai,
// isliye naya theme jodna = neeche THEMES me ek entry.

const DARK_SEMANTIC = { ok: '#34d399', warn: '#fbbf24', bad: '#fb7185' };
const LIGHT_SEMANTIC = { ok: '#059669', warn: '#b45309', bad: '#e11d48' };

// base = page ka mukhya rang (contrast check aur preview ke liye). bg = asli CSS background (gradient ho sakta hai).
const THEMES = [
  // ---------- DARK ----------
  { id: 'default', name: 'Hamro Crimson', group: 'Dark', mode: 'dark', base: '#0b0508',
    bg: 'radial-gradient(ellipse at top, #2a0a14 0%, #0b0508 62%)', surface: '#150a0e', surface2: '#1e0f15', border: '#3a1522',
    text: '#fff4f6', muted: '#c9a3ae', accent: '#ff2d55', accent2: '#be123c', onAccent: '#ffffff' },
  { id: 'midnight', name: 'Midnight Blue', group: 'Dark', mode: 'dark', base: '#070b16',
    bg: 'radial-gradient(ellipse at top, #0f2552 0%, #070b16 65%)', surface: '#0e1526', surface2: '#141d33', border: '#233256',
    text: '#eef3ff', muted: '#9db0d6', accent: '#3b82f6', accent2: '#1d4ed8', onAccent: '#ffffff' },
  { id: 'emerald', name: 'Emerald Night', group: 'Dark', mode: 'dark', base: '#06100c',
    bg: 'radial-gradient(ellipse at top, #0d3324 0%, #06100c 65%)', surface: '#0c1a14', surface2: '#12261d', border: '#1f4033',
    text: '#ecfdf5', muted: '#8fc7ae', accent: '#10b981', accent2: '#047857', onAccent: '#04130d' },
  { id: 'ember', name: 'Ember', group: 'Dark', mode: 'dark', base: '#110804',
    bg: 'radial-gradient(ellipse at top, #3a1a08 0%, #110804 65%)', surface: '#1b0f08', surface2: '#26160c', border: '#47260f',
    text: '#fff7ed', muted: '#d6a57d', accent: '#f97316', accent2: '#c2410c', onAccent: '#1a0a02' },
  { id: 'obsidian', name: 'Obsidian', group: 'Dark', mode: 'dark', base: '#050505',
    bg: '#050505', surface: '#0f0f10', surface2: '#18181a', border: '#2a2a2e',
    text: '#fafafa', muted: '#a1a1aa', accent: '#f4f4f5', accent2: '#a1a1aa', onAccent: '#0a0a0a' },
  { id: 'royal', name: 'Royal Gold', group: 'Dark', mode: 'dark', base: '#070a14',
    bg: 'radial-gradient(ellipse at top, #1b2150 0%, #070a14 65%)', surface: '#0d1226', surface2: '#141b38', border: '#2e3763',
    text: '#fff8e7', muted: '#c4b98a', accent: '#fbbf24', accent2: '#d97706', onAccent: '#1a1203' },
  { id: 'slate', name: 'Slate', group: 'Dark', mode: 'dark', base: '#0b0f14',
    bg: '#0b0f14', surface: '#121820', surface2: '#1a222d', border: '#2b3646',
    text: '#e8edf4', muted: '#93a1b5', accent: '#38bdf8', accent2: '#0284c7', onAccent: '#04141e' },
  { id: 'forest', name: 'Forest', group: 'Dark', mode: 'dark', base: '#080d08',
    bg: 'radial-gradient(ellipse at top, #16301a 0%, #080d08 65%)', surface: '#0f170f', surface2: '#162116', border: '#2a3f2a',
    text: '#f1f8ec', muted: '#9dbb92', accent: '#84cc16', accent2: '#4d7c0f', onAccent: '#0d1503' },
  { id: 'plum', name: 'Plum', group: 'Dark', mode: 'dark', base: '#0d0612',
    bg: 'radial-gradient(ellipse at top, #34104a 0%, #0d0612 65%)', surface: '#160c1d', surface2: '#201229', border: '#3d2252',
    text: '#fbf2ff', muted: '#c3a3d6', accent: '#c026d3', accent2: '#86198f', onAccent: '#ffffff' },

  // ---------- GRADIENT / NEON ----------
  { id: 'aurora', name: 'Aurora', group: 'Gradient', mode: 'dark', base: '#0a0f2a',
    bg: 'linear-gradient(160deg, #0a0620 0%, #0b2a3a 55%, #0b3b2e 100%)', surface: '#0d1630', surface2: '#13203f', border: '#27407a',
    text: '#effbff', muted: '#9cc4d8', accent: '#2dd4bf', accent2: '#7c3aed', onAccent: '#041416' },
  { id: 'sunset', name: 'Sunset', group: 'Gradient', mode: 'dark', base: '#1a0716',
    bg: 'linear-gradient(160deg, #1a0716 0%, #3a0d2a 50%, #4a1a0a 100%)', surface: '#240d1d', surface2: '#301427', border: '#5a2740',
    text: '#fff1ee', muted: '#e0a8a0', accent: '#fb7185', accent2: '#f97316', onAccent: '#1c0508' },
  { id: 'ocean', name: 'Ocean Deep', group: 'Gradient', mode: 'dark', base: '#03111f',
    bg: 'linear-gradient(160deg, #03111f 0%, #062b4a 100%)', surface: '#07203a', surface2: '#0c2d4d', border: '#1b4a73',
    text: '#eaf6ff', muted: '#93bcd9', accent: '#22d3ee', accent2: '#0ea5e9', onAccent: '#021520' },
  { id: 'neon', name: 'Neon', group: 'Gradient', mode: 'dark', base: '#02030a',
    bg: '#02030a', surface: '#080b14', surface2: '#0e1320', border: '#183a3a',
    text: '#e8fffb', muted: '#7fd6c8', accent: '#00ffd5', accent2: '#00b3ff', onAccent: '#00110e' },
  { id: 'cyber', name: 'Cyberpunk', group: 'Gradient', mode: 'dark', base: '#0d0221',
    bg: 'linear-gradient(160deg, #0d0221 0%, #1a0536 100%)', surface: '#150433', surface2: '#1e0a47', border: '#43207a',
    text: '#fdf4ff', muted: '#c9a8f0', accent: '#ff2bd6', accent2: '#ffe600', onAccent: '#14001a' },

  // ---------- LIGHT ----------
  { id: 'daylight', name: 'Daylight', group: 'Light', mode: 'light', base: '#f4f6fb',
    bg: '#f4f6fb', surface: '#ffffff', surface2: '#f0f3fa', border: '#dfe5f1',
    text: '#0f172a', muted: '#5b6a85', accent: '#2563eb', accent2: '#1d4ed8', onAccent: '#ffffff' },
  { id: 'paper', name: 'Paper', group: 'Light', mode: 'light', base: '#f7f2e9',
    bg: '#f7f2e9', surface: '#fffdf8', surface2: '#f2eadb', border: '#e3d7c0',
    text: '#2b2418', muted: '#6f6450', accent: '#b45309', accent2: '#92400e', onAccent: '#ffffff' },
  { id: 'rose', name: 'Rose', group: 'Light', mode: 'light', base: '#fff1f4',
    bg: '#fff1f4', surface: '#ffffff', surface2: '#ffe6ec', border: '#fbc9d6',
    text: '#3a0a18', muted: '#8a4a5c', accent: '#e11d48', accent2: '#be123c', onAccent: '#ffffff' },
  { id: 'mint', name: 'Mint', group: 'Light', mode: 'light', base: '#ecfdf5',
    bg: '#ecfdf5', surface: '#ffffff', surface2: '#dcfce7', border: '#b6efd0',
    text: '#052e1a', muted: '#3f6b55', accent: '#059669', accent2: '#047857', onAccent: '#ffffff' },
  { id: 'lavender', name: 'Lavender', group: 'Light', mode: 'light', base: '#f5f3ff',
    bg: '#f5f3ff', surface: '#ffffff', surface2: '#ede9fe', border: '#d6ccfa',
    text: '#1e1146', muted: '#5f4f94', accent: '#7c3aed', accent2: '#5b21b6', onAccent: '#ffffff' },
  { id: 'sky', name: 'Sky', group: 'Light', mode: 'light', base: '#f0f9ff',
    bg: '#f0f9ff', surface: '#ffffff', surface2: '#e0f2fe', border: '#bae0f7',
    text: '#082f49', muted: '#476a85', accent: '#0284c7', accent2: '#075985', onAccent: '#ffffff' },
  // ---------- MORE (v2) ----------
  { id: 'zenith', name: 'Zenith Violet', group: 'Dark', mode: 'dark', base: '#0b0b10',
    bg: 'radial-gradient(ellipse at top, #1f1147 0%, #0b0b10 62%)', surface: '#14141b', surface2: '#1c1c26', border: '#2a2a3a',
    text: '#f3f3f9', muted: '#9a9ab0', accent: '#8b5cf6', accent2: '#5b21b6', onAccent: '#ffffff' },
  { id: 'carbon', name: 'Carbon Lime', group: 'Dark', mode: 'dark', base: '#0a0a0a',
    bg: '#0a0a0a', surface: '#131313', surface2: '#1b1b1b', border: '#2b2b2b',
    text: '#f5f5f5', muted: '#9a9a9a', accent: '#a3e635', accent2: '#65a30d', onAccent: '#0b1203' },
  { id: 'matrix', name: 'Matrix', group: 'Dark', mode: 'dark', base: '#020a04',
    bg: '#020a04', surface: '#06130a', surface2: '#0a1d10', border: '#12391d',
    text: '#d6ffe3', muted: '#6fbf88', accent: '#22ff6a', accent2: '#0aa540', onAccent: '#02140a' },
  { id: 'ruby', name: 'Ruby', group: 'Dark', mode: 'dark', base: '#12040a',
    bg: 'radial-gradient(ellipse at top, #4a0a22 0%, #12040a 65%)', surface: '#1d0910', surface2: '#2a0f19', border: '#561a2e',
    text: '#fff1f4', muted: '#d9a1b0', accent: '#f43f5e', accent2: '#9f1239', onAccent: '#ffffff' },
  { id: 'twilight', name: 'Twilight', group: 'Gradient', mode: 'dark', base: '#0b0720',
    bg: 'linear-gradient(160deg, #0b0720 0%, #1b1450 55%, #3b1a6b 100%)', surface: '#120d36', surface2: '#1a1348', border: '#3a2d83',
    text: '#f1efff', muted: '#b5aef0', accent: '#a78bfa', accent2: '#6366f1', onAccent: '#0d0828' },
  { id: 'lava', name: 'Lava', group: 'Gradient', mode: 'dark', base: '#180503',
    bg: 'linear-gradient(160deg, #180503 0%, #4a0f06 55%, #7a2a05 100%)', surface: '#240a06', surface2: '#33110a', border: '#6a2410',
    text: '#fff3ec', muted: '#e5ab92', accent: '#ff6a2b', accent2: '#e11d48', onAccent: '#1d0802' },
  { id: 'glacier', name: 'Glacier', group: 'Light', mode: 'light', base: '#eef4f8',
    bg: 'linear-gradient(160deg, #eef4f8 0%, #dcecf5 100%)', surface: '#ffffff', surface2: '#e9f2f8', border: '#cfe1ec',
    text: '#0c2233', muted: '#4f6b7e', accent: '#0891b2', accent2: '#0e7490', onAccent: '#ffffff' },
  { id: 'sand', name: 'Sand', group: 'Light', mode: 'light', base: '#faf5ec',
    bg: 'linear-gradient(160deg, #faf5ec 0%, #f3e8d3 100%)', surface: '#fffdf9', surface2: '#f6ecda', border: '#e8d9bb',
    text: '#33281a', muted: '#7a6a50', accent: '#d97706', accent2: '#b45309', onAccent: '#ffffff' },
  { id: 'candy', name: 'Candy', group: 'Light', mode: 'light', base: '#fff0f9',
    bg: 'linear-gradient(160deg, #fff0f9 0%, #efe9ff 100%)', surface: '#ffffff', surface2: '#fbe9f6', border: '#f0cfe6',
    text: '#3a0f33', muted: '#8a5a82', accent: '#d946ef', accent2: '#7c3aed', onAccent: '#ffffff' },
  { id: 'mono', name: 'Mono Light', group: 'Light', mode: 'light', base: '#ffffff',
    bg: '#ffffff', surface: '#fafafa', surface2: '#f1f1f1', border: '#e2e2e2',
    text: '#0a0a0a', muted: '#6b6b6b', accent: '#111111', accent2: '#3f3f46', onAccent: '#ffffff' }
];


const SHAPES = {
  sharp: { id: 'sharp', name: 'Sharp', card: '6px', inner: '4px', button: '6px' },
  round: { id: 'round', name: 'Rounded', card: '20px', inner: '12px', button: '12px' },
  pill:  { id: 'pill',  name: 'Pill',  card: '30px', inner: '18px', button: '999px' }
};

const FONTS = {
  modern:  { id: 'modern',  name: 'Modern',  stack: "Inter, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif" },
  classic: { id: 'classic', name: 'Classic', stack: "Georgia, 'Times New Roman', serif" },
  mono:    { id: 'mono',    name: 'Mono',    stack: "ui-monospace, 'SF Mono', Menlo, Consolas, monospace" },
  rounded: { id: 'rounded', name: 'Rounded', stack: "ui-rounded, 'Nunito', 'Varela Round', system-ui, sans-serif" }
};

const LAYOUTS = {
  classic: { id: 'classic', name: 'Classic', hint: 'One column, QR first (best on phones)' },
  split:   { id: 'split',   name: 'Split',   hint: 'Two columns on desktop: QR left, timer + UTR right' },
  minimal: { id: 'minimal', name: 'Minimal', hint: 'Just the amount and the QR' }
};
const PATTERNS = {
  none:     { id: 'none',     name: 'None' },
  dots:     { id: 'dots',     name: 'Dots' },
  grid:     { id: 'grid',     name: 'Grid' },
  diagonal: { id: 'diagonal', name: 'Stripes' },
  glow:     { id: 'glow',     name: 'Glow' }
};
const BUTTONS = {
  gradient: { id: 'gradient', name: 'Gradient' },
  solid:    { id: 'solid',    name: 'Solid' },
  outline:  { id: 'outline',  name: 'Outline' },
  glow:     { id: 'glow',     name: 'Glow' }
};


// ---------- TEMPLATES (21 ready-made pay page designs) ----------
// Har template ek poora alag pay-page design hai (apna layout + apni styling). Ye SAB PLANS ke liye FREE hain.
// 'default' = purana Hamro pay page (jisme Theme section ke rang/shape/font lagte hain).
// Koi template chunne par pay page us template ke design me khulta hai; success/cancel animation sab me wahi purani rehti hai.
const TEMPLATE_LIST = [
  // ---- payment-link / checkout templates 101-120 ----
  ['ticket-stub-arctic-white',    '101', 'Ticket Stub', 'Arctic White', true ],
  ['ticket-stub-obsidian-gold',   '102', 'Ticket Stub', 'Obsidian Gold', true ],
  ['split-panel-ocean-navy',      '103', 'Split Panel', 'Ocean Navy', true ],
  ['split-panel-mint-fresh',      '104', 'Split Panel', 'Mint Fresh', true ],
  ['terminal-cyber-neon',         '105', 'Terminal', 'Cyber Neon', true ],
  ['terminal-forest-moss',        '106', 'Terminal', 'Forest Moss', true ],
  ['receipt-editorial-ink',       '107', 'Receipt', 'Editorial Ink', true ],
  ['receipt-desert-sand',         '108', 'Receipt', 'Desert Sand', true ],
  ['island-aurora-glass',         '109', 'Island', 'Aurora Glass', true ],
  ['island-lavender-cloud',       '110', 'Island', 'Lavender Cloud', true ],
  ['timeline-midnight-violet',    '111', 'Timeline', 'Midnight Violet', true ],
  ['timeline-rose-quartz',        '112', 'Timeline', 'Rose Quartz', true ],
  ['poster-neo-brutal',           '113', 'Poster', 'Neo Brutal', true ],
  ['poster-lime-punch',           '114', 'Poster', 'Lime Punch', true ],
  ['dock-sunset-pop',             '115', 'Dock', 'Sunset Pop', true ],
  ['dock-plum-wine',              '116', 'Dock', 'Plum Wine', true ],
  ['card-stack-candy-pop',        '117', 'Card Stack', 'Candy Pop', true ],
  ['card-stack-coffee-cream',     '118', 'Card Stack', 'Coffee Cream', true ],
  ['ledger-slate-mono',           '119', 'Ledger', 'Slate Mono', true ],
  ['ledger-ice-blue',             '120', 'Ledger', 'Ice Blue', true ],
  ['ticket-live-status',         '97', 'Ticket',       'Live Status',     true ],
  ['vault-obsidian-gold',        '00', 'Vault',        'Obsidian Gold',   true ],
  ['classic-card-midnight-violet','01', 'Classic Card', 'Midnight Violet', false],
  ['bottom-sheet-neo-brutal',    '03', 'Bottom Sheet', 'Neo Brutal',      false],
  ['bento-grid-editorial-ink',   '07', 'Bento Grid',   'Editorial Ink',   false],
  ['hero-overlap-editorial-ink', '16', 'Hero Overlap', 'Editorial Ink',   false],
  ['classic-card-neo-brutal',    '21', 'Classic Card', 'Neo Brutal',      false],
  ['tabbed-steps-editorial-ink', '25', 'Tabbed Steps', 'Editorial Ink',   false],
  ['hero-overlap-cyber-neon',    '26', 'Hero Overlap', 'Cyber Neon',      false],
  ['classic-card-aurora-glass',  '31', 'Classic Card', 'Aurora Glass',    false],
  ['tabbed-steps-cyber-neon',    '35', 'Tabbed Steps', 'Cyber Neon',      false],
  ['wallet-card-neo-brutal',     '40', 'Wallet Card',  'Neo Brutal',      false],
  ['bottom-sheet-editorial-ink', '43', 'Bottom Sheet', 'Editorial Ink',   false],
  ['classic-card-editorial-ink', '61', 'Classic Card', 'Editorial Ink',   false],
  ['bento-grid-neo-brutal',      '67', 'Bento Grid',   'Neo Brutal',      false],
  ['hero-overlap-neo-brutal',    '76', 'Hero Overlap', 'Neo Brutal',      false],
  ['wallet-card-editorial-ink',  '80', 'Wallet Card',  'Editorial Ink',   false],
  ['tabbed-steps-neo-brutal',    '85', 'Tabbed Steps', 'Neo Brutal',      false],
  ['orbit-ring-editorial-ink',   '89', 'Orbit Ring',   'Editorial Ink',   false],
  ['wallet-card-cyber-neon',     '90', 'Wallet Card',  'Cyber Neon',      false],
  ['hero-overlap-sunset-pop',    '96', 'Hero Overlap', 'Sunset Pop',      false]
];
const TEMPLATES = Object.fromEntries([
  ['default', { id: 'default', no: null, name: 'Hamro Classic', layout: 'Default', style: 'Theme based', is_new: false, free: true }],
  ...TEMPLATE_LIST.map(([id, no, layout, style, isNew]) => [id, { id, no, name: `${layout} · ${style}`, layout, style, is_new: isNew, free: true }])
]);
// Scope: 'order' = API/developer order checkout, 'link' = payment-link checkout. Templates numbered 101-120 are payment-link only.
const SCOPES = ['order', 'link'];
const normScope = (s) => (s === 'link' ? 'link' : 'order');
const templateScope = (id) => (id === 'default' ? 'both' : (Number((TEMPLATES[id] || {}).no) >= 101 ? 'link' : 'order'));
const isValidTemplate = (id, scope) => {
  if (!Object.prototype.hasOwnProperty.call(TEMPLATES, id)) return false;
  if (!scope) return true;
  const ts = templateScope(id);
  return ts === 'both' || ts === normScope(scope);
};
// Merchant row -> checkout_* view for one scope. 'link' reads link_checkout_* columns (own look, own template).
const FORSCOPE_KEYS = ['theme', 'color', 'brand_name', 'logo_url', 'footer', 'shape', 'font', 'layout', 'pattern', 'button', 'template', 'title', 'success_msg', 'support'];
function forScope(m, scope) {
  if (!m || normScope(scope) !== 'link') return m;
  const out = { ...m };
  for (const k of FORSCOPE_KEYS) out['checkout_' + k] = m['link_checkout_' + k] === undefined ? null : m['link_checkout_' + k];
  return out;
}

const DEFAULTS = { theme: 'default', color: null, brand_name: null, logo_url: null, footer: null, shape: 'round', font: 'modern',
  layout: 'classic', pattern: 'none', button: 'gradient', template: 'default', title: null, success_msg: null, support: null };
const LIMITS = { brand_name: 40, logo_url: 500, footer: 120, title: 40, success_msg: 80, support: 60 };
const HEX = /^#[0-9a-fA-F]{6}$/;

// ---------- color helpers ----------
const toRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const toHex = (rgb) => '#' + rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
const mix = (a, b, t) => { const x = toRgb(a), y = toRgb(b); return toHex(x.map((v, i) => v + (y[i] - v) * t)); };
const rgba = (hex, a) => { const [r, g, b] = toRgb(hex); return `rgba(${r}, ${g}, ${b}, ${a})`; };
function luminance(hex) {
  const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  const [r, g, b] = toRgb(hex);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function contrast(a, b) {
  const l1 = luminance(a), l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

const THEME_BY_ID = Object.fromEntries(THEMES.map((t) => [t.id, t]));
const isValidTheme = (id) => Object.prototype.hasOwnProperty.call(THEME_BY_ID, id);

// Merchant row (kuch columns na ho to bhi chalega) -> pay page ke liye taiyaar branding.
// `vars` ko seedha style={{...vars}} me laga do. Isme koi secret nahi hota.
function resolveBranding(m) {
  m = m || {};
  const theme = THEME_BY_ID[m.checkout_theme] || THEME_BY_ID[DEFAULTS.theme];
  const shape = SHAPES[m.checkout_shape] || SHAPES[DEFAULTS.shape];
  const font = FONTS[m.checkout_font] || FONTS[DEFAULTS.font];
  const layout = LAYOUTS[m.checkout_layout] || LAYOUTS[DEFAULTS.layout];
  const pattern = PATTERNS[m.checkout_pattern] || PATTERNS[DEFAULTS.pattern];
  const button = BUTTONS[m.checkout_button] || BUTTONS[DEFAULTS.button];
  const template = TEMPLATES[m.checkout_template] || TEMPLATES[DEFAULTS.template];   // (scope check is done by the callers)

  let accent = theme.accent, accent2 = theme.accent2, onAccent = theme.onAccent;
  const custom = m.checkout_color && HEX.test(m.checkout_color) ? m.checkout_color.toLowerCase() : null;
  if (custom) {
    accent = custom;
    accent2 = mix(custom, '#000000', 0.28);
    onAccent = contrast(custom, '#ffffff') >= contrast(custom, '#0a0a0a') ? '#ffffff' : '#0a0a0a';
  }
  if (contrast(onAccent, accent) < 4.5) onAccent = contrast('#ffffff', accent) >= contrast('#0a0a0a', accent) ? '#ffffff' : '#0a0a0a';
  const sem = theme.mode === 'light' ? LIGHT_SEMANTIC : DARK_SEMANTIC;

  return {
    theme_id: theme.id,
    theme_name: theme.name,
    mode: theme.mode,
    custom_color: custom,
    brand_name: m.checkout_brand_name || m.name || '',
    logo_url: m.checkout_logo_url || null,
    footer: m.checkout_footer || null,
    shape: shape.id,
    font: font.id,
    layout: layout.id,
    pattern: pattern.id,
    button: button.id,
    template: template.id,
    template_name: template.name,
    template_layout: template.layout,
    template_style: template.style,
    title: m.checkout_title || null,
    success_msg: m.checkout_success_msg || null,
    support: m.checkout_support || null,
    powered_by: 'Hamro Pay',
    vars: {
      '--hp-bg': theme.bg,
      '--hp-bg-base': theme.base,
      '--hp-surface': theme.surface,
      '--hp-surface-2': theme.surface2,
      '--hp-border': theme.border,
      '--hp-text': theme.text,
      '--hp-muted': theme.muted,
      '--hp-accent': accent,
      '--hp-accent-2': accent2,
      '--hp-on-accent': onAccent,
      '--hp-grad': `linear-gradient(135deg, ${accent}, ${accent2})`,
      '--hp-glow': rgba(accent, 0.35),
      '--hp-accent-soft': rgba(accent, 0.14),
      '--hp-ok': sem.ok,
      '--hp-warn': sem.warn,
      '--hp-bad': sem.bad,
      '--hp-radius': shape.card,
      '--hp-radius-sm': shape.inner,
      '--hp-radius-btn': shape.button,
      '--hp-font': font.stack,
      ...patternVars(pattern.id, theme.mode, accent),
      ...buttonVars(button.id, accent, accent2, onAccent)
    }
  };
}

// Background pattern drawn on top of the theme background (frontend: background-image: var(--hp-pattern); background-size: var(--hp-pattern-size))
function patternVars(id, mode, accent) {
  const ink = mode === 'light' ? 'rgba(0,0,0,0.07)' : 'rgba(255,255,255,0.07)';
  const map = {
    none:     { img: 'none', size: 'auto' },
    dots:     { img: `radial-gradient(${ink} 1.2px, transparent 1.2px)`, size: '22px 22px' },
    grid:     { img: `linear-gradient(${ink} 1px, transparent 1px), linear-gradient(90deg, ${ink} 1px, transparent 1px)`, size: '32px 32px' },
    diagonal: { img: `repeating-linear-gradient(45deg, ${ink} 0 2px, transparent 2px 14px)`, size: 'auto' },
    glow:     { img: `radial-gradient(circle at 50% -10%, ${rgba(accent, 0.28)}, transparent 55%)`, size: 'auto' }
  };
  const p = map[id] || map.none;
  return { '--hp-pattern': p.img, '--hp-pattern-size': p.size };
}
// Primary button look (frontend: background: var(--hp-btn-bg); color: var(--hp-btn-color); border: var(--hp-btn-border); box-shadow: var(--hp-btn-shadow))
function buttonVars(id, accent, accent2, onAccent) {
  const map = {
    gradient: { bg: `linear-gradient(135deg, ${accent}, ${accent2})`, color: onAccent, border: '1px solid transparent', shadow: `0 8px 22px ${rgba(accent, 0.28)}` },
    solid:    { bg: accent, color: onAccent, border: '1px solid transparent', shadow: 'none' },
    outline:  { bg: 'transparent', color: accent, border: `1.5px solid ${accent}`, shadow: 'none' },
    glow:     { bg: accent, color: onAccent, border: '1px solid transparent', shadow: `0 0 0 4px ${rgba(accent, 0.18)}, 0 10px 34px ${rgba(accent, 0.55)}` }
  };
  const b = map[id] || map.gradient;
  return { '--hp-btn-bg': b.bg, '--hp-btn-color': b.color, '--hp-btn-border': b.border, '--hp-btn-shadow': b.shadow };
}

// Catalog (customize page ki gallery): har theme ka preview rang + group
function catalog(scope) {
  const sc = scope ? normScope(scope) : null;
  return {
    themes: THEMES.map((t) => ({
      id: t.id, name: t.name, group: t.group, mode: t.mode,
      preview: { bg: t.bg, base: t.base, surface: t.surface, text: t.text, accent: t.accent, accent2: t.accent2, on_accent: t.onAccent }
    })),
    shapes: Object.values(SHAPES).map(({ id, name }) => ({ id, name })),
    fonts: Object.values(FONTS).map(({ id, name, stack }) => ({ id, name, stack })),
    layouts: Object.values(LAYOUTS).map(({ id, name, hint }) => ({ id, name, hint })),
    patterns: Object.values(PATTERNS).map(({ id, name }) => ({ id, name })),
    buttons: Object.values(BUTTONS).map(({ id, name }) => ({ id, name })),
    templates: Object.values(TEMPLATES).filter((t) => !sc || isValidTemplate(t.id, sc)).map(({ id, no, name, layout, style, is_new, free }) => ({ id, no, name, layout, style, is_new, free })),
    accent_presets: ['#ff2d55', '#f97316', '#fbbf24', '#84cc16', '#10b981', '#14b8a6', '#06b6d4', '#3b82f6', '#6366f1', '#8b5cf6', '#d946ef', '#ec4899', '#ef4444', '#64748b'],
    limits: LIMITS,
    defaults: DEFAULTS
  };
}

module.exports = { TEMPLATES, isValidTemplate, normScope, forScope, SCOPES, THEMES, SHAPES, FONTS, LAYOUTS, PATTERNS, BUTTONS, LIMITS, DEFAULTS, HEX, isValidTheme, resolveBranding, catalog, contrast, luminance, mix };

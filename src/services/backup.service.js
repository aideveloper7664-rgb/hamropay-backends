// Data Backup: export a merchant's old data as a ZIP of branded PDFs (+ CSV copies) and delete it safely afterwards.
//
// Safety rules (the reason this file is long):
//  * A backup is a "snapshot": a cutoff time. Export and delete both only touch rows created at/before that cutoff,
//    so nothing newer than the downloaded backup can ever be deleted.
//  * Delete is allowed only for a snapshot whose ZIP was fully streamed (downloaded_at set), and only once (CAS status).
//  * Payments that may still be in progress (pending and not yet expired) are never exported or deleted.
//  * Before transactions are deleted their UTRs go to `used_utrs` (so an old payment can't be claimed twice) and the
//    per-day totals go to `daily_summaries` (so statistics survive).
//  * store_orders of the CURRENT month are kept: the plan's monthly store-order limit is counted from them.
const path = require('path');
const PDFDocument = require('pdfkit');
const supabase = require('../config/supabase');

const LOGO = path.join(__dirname, '..', 'static', 'pdf-logo.png');
const WATERMARK = path.join(__dirname, '..', 'static', 'pdf-watermark.png');
const HOUR = 3600 * 1000;
const JUNK_DAYS = 1;          // never-paid checkouts / orders are removed after 24 hours
const KEEP_LAST = 50;         // storage feature OFF: only the newest 50 rows per dataset are kept
const PAGE_SIZE = 1000;
const MAX_ROWS_PER_PDF = 5000;

// ---------- small helpers ----------
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n) => String(n).padStart(2, '0');
const istDate = (d) => { const t = new Date(d).getTime(); return Number.isFinite(t) ? new Date(t + 330 * 60000) : null; };   // shifted so getUTC* = IST
const fmtDT = (d) => { const x = istDate(d); return x ? `${pad(x.getUTCDate())} ${MON[x.getUTCMonth()]} ${x.getUTCFullYear()}, ${pad(x.getUTCHours())}:${pad(x.getUTCMinutes())}` : ''; };
const monthKey = (d) => { const x = istDate(d); return x ? `${x.getUTCFullYear()}-${pad(x.getUTCMonth() + 1)}` : 'unknown'; };
const dayKey = (d) => { const x = istDate(d); return x ? `${x.getUTCFullYear()}-${pad(x.getUTCMonth() + 1)}-${pad(x.getUTCDate())}` : null; };
const monthLabel = (k) => { const [y, m] = k.split('-'); return MON[Number(m) - 1] ? `${MON[Number(m) - 1]} ${y}` : k; };
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const r2 = (n) => Math.round(n * 100) / 100;
const money = (n) => 'Rs. ' + num(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// pdfkit's built-in fonts only know Latin-1: replace anything else so the PDF never shows broken boxes
const safe = (v) => String(v == null ? '' : v).replace(/₹/g, 'Rs.').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-')
  .replace(/[^\x20-\x7e\xa0-\xff]/g, '?');
const csvCell = (v, raw) => {
  let s = String(v == null ? '' : v);
  if (!raw && /^[=+\-@\t\r]/.test(s)) s = "'" + s;   // spreadsheet formula injection
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const isMissing = (err) => !!err && (err.code === '42P01' || err.code === 'PGRST205' || err.code === '42703' || /does not exist|schema cache|Could not find/i.test(String(err.message || '')));

// Live = a payment that might still be paid right now. Never exported, never deleted.
const isLive = (row, cutoffMs) => String(row.status || '') === 'pending' && row.expires_at && new Date(row.expires_at).getTime() > cutoffMs - HOUR;
const payStatus = (r) => (r.status === 'paid' ? 'Paid' : r.status === 'cancelled' ? 'Cancelled' : r.status === 'failed' ? 'Failed' : 'Timed out');

// ---------- what is backed up ----------
// t: text | date | money (column type). clearCols: the minimum a delete pass needs to read.
const DATASETS = {
  payments: {
    key: 'payments', table: 'checkout_sessions', title: 'Payments', clearCols: 'id,created_at,status,expires_at,pay_amount,base_amount',
    columns: [
      { k: 'date', label: 'Date (IST)', w: 1.5, t: 'date' }, { k: 'session_id', label: 'Payment ID', w: 2.3 }, { k: 'type', label: 'Type', w: 1.1 },
      { k: 'status', label: 'Status', w: 1 }, { k: 'amount', label: 'Amount', w: 1.1, t: 'money', align: 'right' }, { k: 'utr', label: 'UTR / Ref', w: 1.7 }, { k: 'test', label: 'Test', w: 0.6 }
    ],
    map: (r) => ({ date: r.created_at, session_id: r.session_id, type: r.link_id ? 'Payment link' : 'API / Store', status: payStatus(r), amount: r.pay_amount != null ? r.pay_amount : r.base_amount, utr: r.utr, test: r.is_test ? 'Yes' : '' }),
    paid: (r) => r.status === 'paid', amt: (r) => num(r.pay_amount != null ? r.pay_amount : r.base_amount)
  },
  transactions: {
    key: 'transactions', table: 'transactions', title: 'Transactions', clearCols: 'id,created_at,utr,amount,commission,net_amount',
    columns: [
      { k: 'date', label: 'Date (IST)', w: 1.6, t: 'date' }, { k: 'utr', label: 'UTR / Ref', w: 2.4 }, { k: 'amount', label: 'Amount', w: 1.2, t: 'money', align: 'right' },
      { k: 'commission', label: 'Commission', w: 1.2, t: 'money', align: 'right' }, { k: 'net', label: 'Net amount', w: 1.2, t: 'money', align: 'right' }
    ],
    map: (r) => ({ date: r.created_at, utr: r.utr, amount: r.amount, commission: r.commission, net: r.net_amount }),
    paid: () => true, amt: (r) => num(r.amount)
  },
  orders: {
    key: 'orders', table: 'orders', title: 'Orders', clearCols: 'id,created_at,status,expires_at,amount',
    columns: [
      { k: 'date', label: 'Date (IST)', w: 1.6, t: 'date' }, { k: 'order_id', label: 'Order ID', w: 2.3 }, { k: 'status', label: 'Status', w: 1 },
      { k: 'amount', label: 'Amount', w: 1.2, t: 'money', align: 'right' }, { k: 'utr', label: 'UTR / Ref', w: 1.9 }
    ],
    map: (r) => ({ date: r.created_at, order_id: r.order_id, status: r.status, amount: r.amount, utr: r.utr }),
    paid: (r) => r.status === 'success' || r.status === 'paid', amt: (r) => num(r.amount)
  },
  store_orders: {
    key: 'store_orders', table: 'store_orders', title: 'Store orders', clearCols: 'id,created_at,status,total', keepCurrentMonth: true,
    columns: [
      { k: 'date', label: 'Date (IST)', w: 1.5, t: 'date' }, { k: 'order_code', label: 'Order', w: 1.5 }, { k: 'customer', label: 'Customer', w: 1.8 }, { k: 'phone', label: 'Phone', w: 1.2 },
      { k: 'total', label: 'Total', w: 1.1, t: 'money', align: 'right' }, { k: 'status', label: 'Status', w: 0.9 }, { k: 'fulfilment', label: 'Fulfilment', w: 1 }
    ],
    map: (r) => ({ date: r.created_at, order_code: r.order_code, customer: r.customer_name, phone: r.customer_phone, total: r.total, status: r.status, fulfilment: r.fulfilment }),
    paid: (r) => r.status === 'paid', amt: (r) => num(r.total)
  }
};
const ORDER_OF_DELETE = ['transactions', 'orders', 'store_orders', 'payments'];   // children first
const LINKS = {
  title: 'Payment links (reference copy - links are not deleted)',
  columns: [
    { k: 'date', label: 'Created (IST)', w: 1.5, t: 'date' }, { k: 'link_id', label: 'Link ID', w: 1.8 }, { k: 'title', label: 'Title', w: 2.4 },
    { k: 'amount', label: 'Amount', w: 1, t: 'money', align: 'right' }, { k: 'orders', label: 'Orders', w: 0.7, align: 'right' }, { k: 'collected', label: 'Collected', w: 1.2, t: 'money', align: 'right' }
  ],
  map: (r) => ({ date: r.created_at, link_id: r.link_id, title: r.title, amount: r.amount, orders: r.total_orders, collected: r.total_collected })
};

// ---------- reading rows ----------
function scoped(ds, merchantId, cutoffIso, cols) {
  return supabase.from(ds.table).select(cols).eq('merchant_id', merchantId).lte('created_at', cutoffIso)
    .order('created_at', { ascending: true }).order('id', { ascending: true });
}

async function* pagesOf(ds, merchantId, cutoffIso, cols = '*') {
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await scoped(ds, merchantId, cutoffIso, cols).range(offset, offset + PAGE_SIZE - 1);
    if (error) throw error;
    if (!data || !data.length) return;
    yield data;
    if (data.length < PAGE_SIZE) return;
  }
}

async function countOf(ds, merchantId, cutoffIso) {
  const base = () => supabase.from(ds.table).select('id', { count: 'exact', head: true }).eq('merchant_id', merchantId).lte('created_at', cutoffIso);
  const all = await base();
  if (all.error) throw all.error;
  let live = 0;
  if (ds.key === 'payments' || ds.key === 'orders') {
    const l = await base().eq('status', 'pending').gt('expires_at', new Date(new Date(cutoffIso).getTime() - HOUR).toISOString());
    if (!l.error) live = l.count || 0;
  }
  return Math.max((all.count || 0) - live, 0);
}

// ---------- PDF ----------
function renderPdf({ title, merchantName, period, columns, rows, chips }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 36, bufferPages: true, autoFirstPage: false, info: { Title: safe(title), Author: 'Hamro Pay', Creator: 'Hamro Pay Data Backup' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const W = 842, H = 595, M = 36, FOOT = 34;
    const generated = fmtDT(new Date());

    const drawPage = () => {
      // watermark first, so it sits behind everything
      doc.save();
      doc.opacity(0.12).image(WATERMARK, (W - 360) / 2, (H - 360) / 2 + 10, { width: 360 });
      doc.opacity(0.045).fillColor('#0f172a').font('Helvetica-Bold').fontSize(64);
      doc.rotate(-28, { origin: [W / 2, H / 2] }).text('HAMRO PAY', 0, H / 2 - 30, { width: W, align: 'center', lineBreak: false });
      doc.restore();
      // header
      doc.save(); doc.roundedRect(M, 22, 32, 32, 7).clip(); doc.image(LOGO, M, 22, { width: 32, height: 32 }); doc.restore();
      doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(15).text('Hamro Pay', M + 42, 24, { lineBreak: false });
      doc.fillColor('#64748b').font('Helvetica').fontSize(8).text('Data Backup', M + 42, 43, { lineBreak: false });
      doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(12).text(safe(title), W - M - 420, 24, { width: 420, align: 'right', lineBreak: false });
      doc.fillColor('#64748b').font('Helvetica').fontSize(8).text(safe(`${merchantName || 'Merchant'}  |  ${period}`), W - M - 420, 42, { width: 420, align: 'right', lineBreak: false });
      doc.moveTo(M, 62).lineTo(W - M, 62).lineWidth(0.8).strokeColor('#cbd5e1').stroke();
      doc.x = M; doc.y = 74;
    };
    doc.on('pageAdded', drawPage);

    const usable = W - 2 * M;
    const tw = columns.reduce((a, c) => a + c.w, 0);
    const cols = columns.map((c) => ({ ...c, width: (c.w / tw) * usable }));
    const ROW = 17;
    const drawHead = () => {
      const y = doc.y;
      doc.rect(M, y, usable, 20).fill('#0f172a');
      let x = M;
      cols.forEach((c) => { doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(8).text(safe(c.label), x + 5, y + 6, { width: c.width - 10, height: 11, align: c.align || 'left', lineBreak: false }); x += c.width; });
      doc.y = y + 20;
    };

    doc.addPage();
    if (chips && chips.length) {
      const cw = Math.min(170, (usable - (chips.length - 1) * 8) / chips.length);
      const chipY = doc.y;
      chips.forEach((c, i) => {
        const x = M + i * (cw + 8), y = chipY;
        doc.roundedRect(x, y, cw, 38, 6).fillAndStroke('#f8fafc', '#e2e8f0');
        doc.fillColor('#64748b').font('Helvetica').fontSize(7.5).text(safe(c.label), x + 9, y + 7, { width: cw - 18, lineBreak: false });
        doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(12).text(safe(c.value), x + 9, y + 19, { width: cw - 18, lineBreak: false });
      });
      doc.y = chipY + 50;
    }
    drawHead();
    rows.forEach((row, i) => {
      if (doc.y + ROW > H - FOOT - 8) { doc.addPage(); drawHead(); }
      const y = doc.y;
      if (i % 2 === 0) { doc.save(); doc.fillOpacity(0.55).rect(M, y, usable, ROW).fill('#e2e8f0'); doc.restore(); }
      let x = M;
      cols.forEach((c) => {
        const raw = row[c.k];
        const val = c.t === 'date' ? fmtDT(raw) : c.t === 'money' ? money(raw) : raw;
        doc.fillColor('#1e293b').font('Helvetica').fontSize(7.8).text(safe(val), x + 5, y + 5, { width: c.width - 10, height: 10, ellipsis: true, align: c.align || 'left' });
        x += c.width;
      });
      doc.y = y + ROW;
    });
    if (!rows.length) doc.fillColor('#64748b').font('Helvetica').fontSize(10).text('No records.', M, doc.y + 12, { lineBreak: false });

    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      doc.page.margins.bottom = 0;   // otherwise writing in the footer area would add a blank page
      doc.moveTo(M, H - FOOT).lineTo(W - M, H - FOOT).lineWidth(0.5).strokeColor('#e2e8f0').stroke();
      doc.fillColor('#94a3b8').font('Helvetica').fontSize(7.5);
      doc.text(`Generated by Hamro Pay on ${generated} IST  |  Confidential - for the account holder only`, M, H - FOOT + 9, { width: usable - 80, lineBreak: false });
      doc.text(`Page ${i + 1} of ${range.count}`, W - M - 80, H - FOOT + 9, { width: 80, align: 'right', lineBreak: false });
    }
    doc.end();
  });
}

function toCsv(columns, rows) {
  const lines = [columns.map((c) => csvCell(c.label, true)).join(',')];
  for (const r of rows) {
    lines.push(columns.map((c) => {
      const v = r[c.k];
      if (c.t === 'date') return csvCell(v ? new Date(v).toISOString() : '', true);
      if (c.t === 'money') return csvCell(v == null || v === '' ? '' : num(v).toFixed(2), true);
      return csvCell(v);
    }).join(','));
  }
  return Buffer.from('﻿' + lines.join('\r\n') + '\r\n', 'utf8');   // BOM: Excel opens it as UTF-8
}

// ---------- snapshot + export ----------
async function createSnapshot(merchantId) {
  const cutoff = new Date().toISOString();
  const counts = {};
  for (const ds of Object.values(DATASETS)) counts[ds.key] = await countOf(ds, merchantId, cutoff);
  const { data, error } = await supabase.from('backup_snapshots').insert([{ merchant_id: merchantId, cutoff, counts, status: 'ready' }]).select().single();
  if (error) throw error;
  return data;
}

// Streams the ZIP into `archive` (an archiver instance). Returns { counts } of what was written.
async function buildZip(archive, { merchant, snapshot }) {
  const merchantName = merchant.name || merchant.email || 'Merchant';
  const cutoffIso = new Date(snapshot.cutoff).toISOString();
  const overview = [];     // rows for the summary pdf
  const written = {};
  let first = null, last = null;

  for (const ds of Object.values(DATASETS)) {
    written[ds.key] = 0;
    let bucket = [], bucketMonth = null, part = 0;
    let acc = { count: 0, paid: 0, amount: 0 };
    const cutoffMs = new Date(cutoffIso).getTime();

    const flush = async () => {
      if (!bucket.length) return;
      part += 1;
      const suffix = part > 1 ? `_part${part}` : '';
      const rows = bucket.map(ds.map);
      const chips = [{ label: 'Records', value: String(acc.count) }];
      if (ds.key === 'transactions') {
        chips.push({ label: 'Total amount', value: money(acc.amount) });
        chips.push({ label: 'Commission', value: money(acc.commission || 0) });
      } else {
        chips.push({ label: 'Successful', value: String(acc.paid) });
        chips.push({ label: 'Successful amount', value: money(acc.amount) });
      }
      const pdf = await renderPdf({ title: `${ds.title} - ${monthLabel(bucketMonth)}`, merchantName, period: `${monthLabel(bucketMonth)} (IST)`, columns: ds.columns, rows, chips });
      archive.append(pdf, { name: `PDF/${ds.key}/${bucketMonth}_${ds.key}${suffix}.pdf` });
      archive.append(toCsv(ds.columns, rows), { name: `CSV/${ds.key}/${bucketMonth}_${ds.key}${suffix}.csv` });
      overview.push({ date: bucket[0].created_at, dataset: ds.title, month: monthLabel(bucketMonth), count: acc.count, paid: acc.paid, amount: acc.amount });
      written[ds.key] += bucket.length;
      bucket = []; acc = { count: 0, paid: 0, amount: 0, commission: 0 };
    };

    acc.commission = 0;
    for await (const page of pagesOf(ds, merchant.id, cutoffIso)) {
      for (const row of page) {
        if (isLive(row, cutoffMs)) continue;
        const mk = monthKey(row.created_at);
        if (bucketMonth && (mk !== bucketMonth || bucket.length >= MAX_ROWS_PER_PDF)) {
          const sameMonth = mk === bucketMonth;
          await flush();           // writes the OLD month (bucketMonth is still the old one here)
          if (!sameMonth) part = 0;
        }
        bucketMonth = mk;
        bucket.push(row);
        acc.count += 1;
        if (ds.paid(row)) { acc.paid += 1; acc.amount = r2(acc.amount + ds.amt(row)); }
        if (ds.key === 'transactions') acc.commission = r2((acc.commission || 0) + num(row.commission));
        if (!first || row.created_at < first) first = row.created_at;
        if (!last || row.created_at > last) last = row.created_at;
      }
    }
    await flush();
  }

  // Payment links: reference copy only
  {
    const rows = [];
    for (let offset = 0; offset < 20000; offset += PAGE_SIZE) {
      const { data, error } = await supabase.from('payment_links').select('*').eq('merchant_id', merchant.id).order('created_at', { ascending: true }).range(offset, offset + PAGE_SIZE - 1);
      if (error) break;
      rows.push(...(data || []).map(LINKS.map));
      if (!data || data.length < PAGE_SIZE) break;
    }
    if (rows.length) {
      archive.append(await renderPdf({ title: 'Payment links', merchantName, period: `As on ${fmtDT(new Date())} IST`, columns: LINKS.columns, rows, chips: [{ label: 'Links', value: String(rows.length) }] }), { name: 'PDF/payment_links/payment_links.pdf' });
      archive.append(toCsv(LINKS.columns, rows), { name: 'CSV/payment_links/payment_links.csv' });
    }
  }

  // Earlier archived totals (days whose detail rows were deleted in a previous backup)
  const sums = [];
  const sres = await supabase.from('daily_summaries').select('*').eq('merchant_id', merchant.id).order('day', { ascending: true }).limit(5000);
  if (!sres.error) sums.push(...(sres.data || []));
  if (sums.length) {
    const cols = [
      { k: 'day', label: 'Day', w: 1.4 }, { k: 'payments_total', label: 'Checkouts', w: 1, align: 'right' }, { k: 'payments_paid', label: 'Paid', w: 1, align: 'right' },
      { k: 'paid_amount', label: 'Paid amount', w: 1.3, t: 'money', align: 'right' }, { k: 'commission', label: 'Commission', w: 1.2, t: 'money', align: 'right' }, { k: 'net_amount', label: 'Net amount', w: 1.2, t: 'money', align: 'right' }
    ];
    archive.append(await renderPdf({ title: 'Archived daily totals', merchantName, period: 'Days whose details were deleted in earlier backups', columns: cols, rows: sums }), { name: 'PDF/archived_daily_totals.pdf' });
    archive.append(toCsv(cols, sums), { name: 'CSV/archived_daily_totals.csv' });
  }

  // Overview pdf (first file in the zip)
  const ocols = [
    { k: 'dataset', label: 'Dataset', w: 1.6 }, { k: 'month', label: 'Month', w: 1.3 }, { k: 'count', label: 'Records', w: 1, align: 'right' },
    { k: 'paid', label: 'Successful', w: 1, align: 'right' }, { k: 'amount', label: 'Successful amount', w: 1.5, t: 'money', align: 'right' }
  ];
  const total = Object.values(written).reduce((a, b) => a + b, 0);
  archive.append(await renderPdf({
    title: 'Backup overview', merchantName, period: `Data up to ${fmtDT(cutoffIso)} IST`, columns: ocols, rows: overview,
    chips: [{ label: 'Total records', value: String(total) }, { label: 'From', value: first ? fmtDT(first) : '-' }, { label: 'To', value: last ? fmtDT(last) : '-' }, { label: 'Backup ID', value: String(snapshot.id).slice(0, 8) }]
  }), { name: '00_Overview.pdf' });
  archive.append(Buffer.from(
    `Hamro Pay - Data Backup\r\nBackup ID : ${snapshot.id}\r\nMerchant  : ${merchantName}\r\nData up to: ${cutoffIso}\r\n\r\n` +
    `PDF/ = print-ready reports, split by month (IST).\r\nCSV/ = the same data for Excel / Google Sheets.\r\n` +
    `Payments that were still in progress are not part of a backup.\r\n`, 'utf8'), { name: 'README.txt' });
  return { counts: written };
}

// ---------- delete ----------
// Adds per-day totals to daily_summaries (read-modify-write; callers hold a per-merchant lock).
async function addSummaries(merchantId, days) {
  for (const [day, d] of Object.entries(days)) {
    const cur = await supabase.from('daily_summaries').select('*').eq('merchant_id', merchantId).eq('day', day).maybeSingle();
    if (cur.error) throw cur.error;
    const o = cur.data || {};
    const row = {
      merchant_id: merchantId, day,
      payments_total: (o.payments_total || 0) + d.payments_total, payments_paid: (o.payments_paid || 0) + d.payments_paid,
      paid_amount: r2(num(o.paid_amount) + d.paid_amount), commission: r2(num(o.commission) + d.commission), net_amount: r2(num(o.net_amount) + d.net_amount),
      txn_count: (o.txn_count || 0) + d.txn_count, txn_amount: r2(num(o.txn_amount) + d.txn_amount)
    };
    const up = await supabase.from('daily_summaries').upsert([row], { onConflict: 'merchant_id,day' });
    if (up.error) throw up.error;
  }
}
const blankDay = () => ({ payments_total: 0, payments_paid: 0, paid_amount: 0, commission: 0, net_amount: 0, txn_count: 0, txn_amount: 0 });
function tally(days, key, row) {
  const day = dayKey(row.created_at); if (!day) return;
  const d = days[day] || (days[day] = blankDay());
  if (key === 'payments') { d.payments_total += 1; if (row.status === 'paid') { d.payments_paid += 1; d.paid_amount = r2(d.paid_amount + num(row.pay_amount != null ? row.pay_amount : row.base_amount)); } }
  if (key === 'transactions') { d.txn_count += 1; d.txn_amount = r2(d.txn_amount + num(row.amount)); d.commission = r2(d.commission + num(row.commission)); d.net_amount = r2(d.net_amount + num(row.net_amount)); }
}

// Deletes one dataset's rows created at/before limitIso (live payments stay). Totals/UTRs are archived first.
async function deleteDatasetUpTo(merchantId, key, limitIso, cutoffMs) {
  const ds = DATASETS[key];
  let count = 0;
  let skip = 0;   // live rows that stay behind and shift the paging window
  for (let guard = 0; guard < 2000; guard++) {
    const { data, error } = await scoped(ds, merchantId, limitIso, ds.clearCols).range(skip, skip + 499);
    if (error) throw error;
    if (!data || !data.length) break;
    const gone = data.filter((r) => !isLive(r, cutoffMs));
    skip += data.length - gone.length;
    if (gone.length) {
      const days = {};
      gone.forEach((r) => tally(days, key, r));
      if (key === 'transactions') {
        const utrs = gone.filter((r) => r.utr).map((r) => ({ utr: String(r.utr), merchant_id: merchantId }));
        if (utrs.length) { const u = await supabase.from('used_utrs').upsert(utrs, { onConflict: 'utr' }); if (u.error) throw u.error; }
      }
      const del = await supabase.from(ds.table).delete().eq('merchant_id', merchantId).in('id', gone.map((r) => r.id));
      if (del.error) throw del.error;
      count += gone.length;
      if (Object.keys(days).length) await addSummaries(merchantId, days);
    }
    if (data.length < 500) break;
  }
  return count;
}

// Deletes everything of the snapshot (cutoff) for one merchant. Returns counts of deleted rows.
async function deleteSnapshotRows(merchantId, cutoffIso) {
  const cutoffMs = new Date(cutoffIso).getTime();
  const d = new Date();
  const monthStart = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
  const deleted = {};
  for (const key of ORDER_OF_DELETE) {
    const ds = DATASETS[key];
    const limitIso = ds.keepCurrentMonth && monthStart < cutoffIso ? monthStart : cutoffIso;
    deleted[key] = await deleteDatasetUpTo(merchantId, key, limitIso, cutoffMs);
  }
  return deleted;
}

// Storage feature OFF: keep only the newest `keep` rows of each dataset, delete the rest (totals stay in daily_summaries).
async function pruneToLast(merchantId, keep = KEEP_LAST) {
  const out = {};
  const now = Date.now();
  const d = new Date();
  const monthStart = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
  for (const key of ORDER_OF_DELETE) {
    const ds = DATASETS[key];
    out[key] = 0;
    const edge = await supabase.from(ds.table).select('created_at').eq('merchant_id', merchantId)
      .order('created_at', { ascending: false }).range(keep - 1, keep - 1);
    if (edge.error) throw edge.error;
    const t = edge.data && edge.data[0] && new Date(edge.data[0].created_at).getTime();
    if (!t) continue;                                   // fewer than `keep` rows: nothing to delete
    let limitIso = new Date(t - 1).toISOString();        // strictly older than the 50th newest
    if (ds.keepCurrentMonth && monthStart < limitIso) limitIso = monthStart;   // store-order monthly limit counts this month
    out[key] = await deleteDatasetUpTo(merchantId, key, limitIso, now);
  }
  return out;
}

// Is the merchant's storage feature on? Default OFF. If the column does not exist yet (migration not run) we
// answer "on" so nothing is ever deleted by mistake.
const storageCache = new Map();
async function storageEnabled(merchantId, { fresh = false } = {}) {
  const hit = storageCache.get(merchantId);
  if (!fresh && hit && Date.now() - hit.t < 60 * 1000) return hit.v;
  const { data, error } = await supabase.from('merchants').select('storage_enabled').eq('id', merchantId).maybeSingle();
  let v = true;
  if (!error) v = data ? data.storage_enabled !== false : true;   // only an explicit false means OFF
  else if (!isMissing(error)) throw error;
  storageCache.set(merchantId, { t: Date.now(), v });
  if (storageCache.size > 5000) storageCache.clear();
  return v;
}
async function setStorageEnabled(merchantId, on) {
  const { error } = await supabase.from('merchants').update({ storage_enabled: !!on }).eq('id', merchantId);
  if (error) throw error;
  storageCache.delete(merchantId); invalidateState(merchantId);
  if (!on) { try { await withLock(merchantId, () => pruneToLast(merchantId)); } catch (e) { console.error('[backup] prune failed:', e && e.message); } }
}

// Hourly: prune every merchant whose storage feature is off.
async function pruneAll() {
  const out = { merchants: 0, rows: 0 };
  for (let offset = 0; offset < 200000; offset += 500) {
    const { data, error } = await supabase.from('merchants').select('id,storage_enabled').order('id', { ascending: true }).range(offset, offset + 499);
    if (error) { if (!isMissing(error)) console.error('[backup] prune list:', error.message); return out; }
    if (!data || !data.length) break;
    for (const m of data) {
      if (m.storage_enabled !== false) continue;   // only merchants with an explicit OFF
      try {
        const r = await withLock(m.id, () => pruneToLast(m.id));
        out.merchants += 1; out.rows += Object.values(r).reduce((a, b) => a + b, 0);
      } catch (e) { console.error('[backup] prune error:', e && e.message); }
    }
    if (data.length < 500) break;
  }
  if (out.rows) console.log('[backup] pruned', JSON.stringify(out));
  return out;
}

// Nightly: checkouts that were never paid (expired / cancelled / failed / timed-out pending) older than 7 days.
// No backup needed: there is no money in them. Per-day attempt counts are kept in daily_summaries.
async function cleanupJunk() {
  const cutoff = new Date(Date.now() - JUNK_DAYS * 24 * HOUR).toISOString();
  const out = { sessions: 0, store_orders: 0 };
  try {
    // store orders that never got paid
    for (let g = 0; g < 100; g++) {
      const { data, error } = await supabase.from('store_orders').select('id').in('status', ['expired', 'cancelled']).lt('created_at', cutoff).limit(500);
      if (error || !data || !data.length) break;
      const del = await supabase.from('store_orders').delete().in('id', data.map((r) => r.id));
      if (del.error) break;
      out.store_orders += data.length;
      if (data.length < 500) break;
    }
    // API orders that never got paid
    for (let g = 0; g < 100; g++) {
      const { data, error } = await supabase.from('orders').select('id').in('status', ['expired', 'cancelled', 'failed']).lt('created_at', cutoff).limit(500);
      if (error || !data || !data.length) break;
      const del = await supabase.from('orders').delete().in('id', data.map((r) => r.id));
      if (del.error) break;
      out.orders = (out.orders || 0) + data.length;
      if (data.length < 500) break;
    }
    const kinds = [(q) => q.in('status', ['expired', 'cancelled', 'failed']), (q) => q.eq('status', 'pending').lt('expires_at', cutoff)];
    for (const narrow of kinds) {
      for (let g = 0; g < 200; g++) {
        const { data, error } = await narrow(supabase.from('checkout_sessions').select('id,merchant_id,created_at,status,pay_amount,base_amount').lt('created_at', cutoff)).limit(500);
        if (error || !data || !data.length) break;
        const byMerchant = {};
        data.forEach((r) => { tally((byMerchant[r.merchant_id] = byMerchant[r.merchant_id] || {}), 'payments', r); });
        const del = await supabase.from('checkout_sessions').delete().in('id', data.map((r) => r.id));
        if (del.error) { console.error('[backup] junk delete failed:', del.error.message); break; }
        for (const [mid, days] of Object.entries(byMerchant)) {
          if (!mid || mid === 'null') continue;
          try { await withLock(mid, () => addSummaries(mid, days)); } catch (e) { console.error('[backup] summary write failed:', e && e.message); }
        }
        out.sessions += data.length;
        if (data.length < 500) break;
      }
    }
  } catch (e) { console.error('[backup] junk cleanup error:', e && e.message); }
  if (out.sessions || out.store_orders || out.orders) console.log('[backup] junk cleanup removed', JSON.stringify(out));
  return out;
}

// ---------- per-merchant lock (one backup / delete at a time) ----------
const locks = new Set();
function tryLock(id) { if (locks.has(id)) return false; locks.add(id); return true; }
function unlock(id) { locks.delete(id); }
async function withLock(id, fn) {
  const t0 = Date.now();
  while (!tryLock(id)) { if (Date.now() - t0 > 30000) throw new Error('busy'); await new Promise((r) => setTimeout(r, 100)); }
  try { return await fn(); } finally { unlock(id); }
}


// ---------- Phase 2: retention state, warnings, blocking, storage estimate ----------
const P = require('./plans.service');
const { sendMail, MailError, esc } = require('./mail.service');
const DAYMS = 24 * HOUR;
const WARN_DAYS = 3;          // warnings at 3 days and 1 day before the limit
const GRACE_DAYS = 3;         // after the limit: 3 more days, then NEW orders are blocked
const LAPSE_DAYS = 7;         // plan expired: retention shrinks to FREE, so give this many days from the expiry date
const EST_BYTES = { payments: 700, transactions: 350, orders: 350, store_orders: 1000 };   // rough row sizes for the meter

// Oldest row that counts as "real" data. Unpaid checkouts are left out: they are cleaned automatically after 7 days.
async function oldestData(merchantId) {
  const probes = [
    supabase.from('transactions').select('created_at').eq('merchant_id', merchantId),
    supabase.from('orders').select('created_at').eq('merchant_id', merchantId),
    supabase.from('checkout_sessions').select('created_at').eq('merchant_id', merchantId).eq('status', 'paid'),
    supabase.from('store_orders').select('created_at').eq('merchant_id', merchantId).eq('status', 'paid')
  ];
  let oldest = null;
  for (const q of probes) {
    const { data } = await q.order('created_at', { ascending: true }).limit(1);
    const c = data && data[0] && data[0].created_at;
    if (c && (!oldest || c < oldest)) oldest = c;
  }
  return oldest;
}

const stateCache = new Map();   // merchantId -> { t, v }
const invalidateState = (merchantId) => stateCache.delete(merchantId);

// phase: ok | warn (<=3 days left) | due (limit passed, grace running) | blocked (grace over: new orders blocked)
async function backupState(merchantId, { fresh = false } = {}) {
  const hit = stateCache.get(merchantId);
  if (!fresh && hit && Date.now() - hit.t < 5 * 60 * 1000) return hit.v;
  const { plan, expired, row } = await P.getMerchantPlan(merchantId);
  const retention = plan.backup_days == null ? null : plan.backup_days;
  let on = true; try { on = await storageEnabled(merchantId); } catch (e) { on = true; }
  const v = { storage_enabled: on, keep_last: KEEP_LAST, plan: plan.name, retention_days: retention, oldest: null, days_left: null, phase: 'ok', grace_days: GRACE_DAYS, blocks_in_days: null };
  if (on && retention != null) {
    v.oldest = await oldestData(merchantId);
    if (v.oldest) {
      let deadline = new Date(v.oldest).getTime() + retention * DAYMS;
      if (expired && row && row.expires_at) deadline = Math.max(deadline, new Date(row.expires_at).getTime() + LAPSE_DAYS * DAYMS);
      const daysLeft = (deadline - Date.now()) / DAYMS;
      v.days_left = Math.round(daysLeft * 10) / 10;
      v.phase = daysLeft > WARN_DAYS ? 'ok' : daysLeft > 0 ? 'warn' : daysLeft > -GRACE_DAYS ? 'due' : 'blocked';
      v.blocks_in_days = Math.max(Math.round((daysLeft + GRACE_DAYS) * 10) / 10, 0);
    }
  }
  stateCache.set(merchantId, { t: Date.now(), v });
  if (stateCache.size > 5000) stateCache.clear();
  return v;
}

// Used by order-creation routes. Fails open: a backup-check problem must never stop a payment.
async function isBlocked(merchantId) {
  try { return (await backupState(merchantId)).phase === 'blocked'; } catch (e) { return false; }
}
const BLOCKED_BODY = { success: false, code: 'BACKUP_REQUIRED', message: 'Your data backup is overdue. Open Data Backup, download your backup and clear it to accept new orders again.' };

const estBytes = (rows) => Object.entries(rows).reduce((a, [k, r]) => a + (EST_BYTES[k] || 500) * (r.count || 0), 0);

function noticeEmail(kind, st, name) {
  const when = kind === 'warn3' ? 'in about 3 days' : kind === 'warn1' ? 'tomorrow' : kind === 'due' ? 'now' : 'already';
  const head = kind === 'blocked' ? 'New orders are paused' : kind === 'due' ? 'Backup time limit reached' : 'Backup reminder';
  const body = kind === 'blocked'
    ? 'Your data was not backed up in time, so new orders are paused. Payments that are already in progress are not affected. Download your backup and clear it to start accepting new orders again.'
    : kind === 'due'
      ? `Your ${st.plan} plan keeps ${st.retention_days} days of data and that limit is over. Please download a backup and clear it within ${GRACE_DAYS} days, otherwise new orders will be paused.`
      : `Your ${st.plan} plan keeps ${st.retention_days} days of data. The limit is reached ${when}. Download a backup and clear it any time before that.`;
  const fe = String(process.env.FRONTEND_URL || '').replace(/\/+$/, '');
  const html = `<div style="font-family:Arial,sans-serif;max-width:460px;margin:0 auto;padding:24px;color:#111827"><h2 style="margin:0 0 10px">${esc(head)}</h2><p style="font-size:14px;line-height:1.6;color:#374151">Hi ${esc(name || 'there')},<br>${esc(body)}</p>${fe ? `<p><a href="${esc(fe)}" style="display:inline-block;background:#e11d48;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:700">Open HamroPay</a></p>` : ''}<p style="font-size:12px;color:#9ca3af">Sidebar > Data Backup</p></div>`;
  return { subject: `HamroPay: ${head}`, html, text: `${head}\n\n${body}` };
}

// Runs from the 6-hour job. Each warning is sent once per backup cycle (backup_notices has a unique key).
async function runNotices() {
  const out = { checked: 0, sent: 0 };
  for (let offset = 0; offset < 100000; offset += 500) {
    const { data, error } = await supabase.from('merchants').select('id,name,email,is_active').order('id', { ascending: true }).range(offset, offset + 499);
    if (error || !data || !data.length) break;
    for (const m of data) {
      if (m.is_active === false) continue;
      try {
        const st = await backupState(m.id, { fresh: true });
        out.checked += 1;
        if (st.phase === 'ok' || !st.oldest) continue;
        const kind = st.phase === 'warn' ? (st.days_left <= 1 ? 'warn1' : 'warn3') : st.phase;
        const key = String(st.oldest).slice(0, 10);
        const seen = await supabase.from('backup_notices').select('id').eq('merchant_id', m.id).eq('kind', kind).eq('key', key).maybeSingle();
        if (seen.error && isMissing(seen.error)) return out;
        if (seen.data) continue;
        const ins = await supabase.from('backup_notices').insert([{ merchant_id: m.id, kind, key: String(st.oldest).slice(0, 10) }]);
        if (ins.error) { if (isMissing(ins.error)) return out; continue; }   // 23505 = already sent
        if (m.email) {
          try { await sendMail({ to: m.email, ...noticeEmail(kind, st, m.name) }); out.sent += 1; }
          catch (e) {
            await supabase.from('backup_notices').delete().eq('merchant_id', m.id).eq('kind', kind).eq('key', String(st.oldest).slice(0, 10));   // retry next run
            if (!(e instanceof MailError)) console.error('[backup] notice mail failed:', e && e.message);
          }
        }
      } catch (e) { console.error('[backup] notice error:', e && e.message); }
    }
    if (data.length < 500) break;
  }
  return out;
}

let jobTimer = null;
function startBackupJobs(everyMs = 6 * HOUR) {
  if (jobTimer) return;
  const run = () => cleanupJunk().then(() => pruneAll()).then(() => runNotices()).catch((e) => console.error('[backup] job error:', e && e.message));
  setTimeout(run, 2 * 60 * 1000).unref();
  jobTimer = setInterval(run, Math.min(everyMs, HOUR)); jobTimer.unref();
}

module.exports = { backupState, invalidateState, isBlocked, BLOCKED_BODY, estBytes, runNotices, WARN_DAYS, GRACE_DAYS, DATASETS, JUNK_DAYS, createSnapshot, buildZip, deleteSnapshotRows, cleanupJunk, pruneToLast, pruneAll, storageEnabled, setStorageEnabled, KEEP_LAST, startBackupJobs, countOf, isMissing, tryLock, unlock, withLock, fmtDT };

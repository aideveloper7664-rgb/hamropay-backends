const express = require('express');
const archiver = require('archiver');
const router = express.Router();
const supabase = require('../config/supabase');
const { authMiddleware } = require('../middleware/auth');
const { rateLimit } = require('../services/balance.service');
const P = require('../services/plans.service');
const B = require('../services/backup.service');

const DAY = 864e5;
const limitHeavy = rateLimit({ name: 'backup-heavy', windowMs: 60 * 60 * 1000, max: 20 });
const fail = (res, e) => {
  if (B.isMissing(e)) return res.status(503).json({ success: false, code: 'MIGRATION_NEEDED', message: 'Run migrations/006_data_backup.sql in Supabase first.' });
  console.error('[backup]', e && e.message);
  return res.status(500).json({ success: false, message: 'Backup failed. Please try again.' });
};
const snapView = (s) => ({ id: s.id, cutoff: s.cutoff, counts: s.counts || {}, status: s.status, downloaded_at: s.downloaded_at || null, cleared_at: s.cleared_at || null, cleared_counts: s.cleared_counts || null, created_at: s.created_at });

// Where the merchant stands: plan retention, rows per table, oldest row, is a backup due?
router.get('/status', authMiddleware, async (req, res) => {
  try {
    const { plan } = await P.getMerchantPlan(req.merchant.id);
    const retention = plan.backup_days == null ? null : plan.backup_days;
    const nowIso = new Date().toISOString();
    const rows = {}; let oldest = null;
    for (const ds of Object.values(B.DATASETS)) {
      const n = await B.countOf(ds, req.merchant.id, nowIso);
      const o = await supabase.from(ds.table).select('created_at').eq('merchant_id', req.merchant.id).order('created_at', { ascending: true }).limit(1);
      const first = o.data && o.data[0] ? o.data[0].created_at : null;
      rows[ds.key] = { label: ds.title, count: n, oldest: first };
      if (first && (!oldest || first < oldest)) oldest = first;
    }
    const ageDays = oldest ? Math.floor((Date.now() - new Date(oldest).getTime()) / DAY) : 0;
    const due = retention != null && oldest != null && ageDays >= retention;
    const snaps = await supabase.from('backup_snapshots').select('*').eq('merchant_id', req.merchant.id).order('created_at', { ascending: false }).limit(5);
    if (snaps.error) return fail(res, snaps.error);
    return res.json({ success: true, data: {
      plan: plan.name, retention_days: retention, rows, total_rows: Object.values(rows).reduce((a, r) => a + r.count, 0),
      oldest, age_days: ageDays, due, days_left: retention == null || oldest == null ? null : Math.max(retention - ageDays, 0),
      junk_cleanup_days: B.JUNK_DAYS, snapshots: (snaps.data || []).map(snapView)
    } });
  } catch (e) { return fail(res, e); }
});

// Step 1: freeze "what is in this backup" (cutoff time + counts)
router.post('/snapshots', authMiddleware, limitHeavy, async (req, res) => {
  try {
    const s = await B.createSnapshot(req.merchant.id);
    return res.status(201).json({ success: true, data: snapView(s) });
  } catch (e) { return fail(res, e); }
});

async function loadSnapshot(req) {
  const { data, error } = await supabase.from('backup_snapshots').select('*').eq('id', String(req.params.id)).eq('merchant_id', req.merchant.id).maybeSingle();
  if (error) throw error;
  return data;
}

// Step 2: the ZIP (PDF + CSV). Marks the snapshot as downloaded only after the whole file was sent.
router.post('/snapshots/:id/download', authMiddleware, limitHeavy, async (req, res) => {
  let locked = false;
  try {
    const snap = await loadSnapshot(req);
    if (!snap) return res.status(404).json({ success: false, message: 'Backup not found' });
    if (snap.status === 'cleared') return res.status(410).json({ success: false, message: 'This backup was already cleared from the database. Create a new backup.' });
    if (!B.tryLock(req.merchant.id)) return res.status(409).json({ success: false, message: 'Another backup is running. Please wait a moment.' });
    locked = true;

    const archive = archiver('zip', { zlib: { level: 1 } });
    const day = new Date().toISOString().slice(0, 10);
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="HamroPay-Backup-${day}.zip"`, 'Access-Control-Expose-Headers': 'Content-Disposition' });
    let aborted = false;
    res.on('close', () => { if (!res.writableFinished) { aborted = true; archive.abort(); } if (locked) { B.unlock(req.merchant.id); locked = false; } });
    archive.on('error', (e) => { console.error('[backup] zip error:', e && e.message); aborted = true; if (!res.headersSent) res.status(500).end(); else res.destroy(e); });
    res.on('finish', () => {
      if (aborted) return;
      supabase.from('backup_snapshots').update({ downloaded_at: new Date().toISOString() }).eq('id', snap.id).eq('merchant_id', req.merchant.id)
        .then(({ error }) => { if (error) console.error('[backup] mark downloaded failed:', error.message); });
    });
    archive.pipe(res);
    await B.buildZip(archive, { merchant: req.merchant, snapshot: snap });
    await archive.finalize();
  } catch (e) {
    if (locked) { B.unlock(req.merchant.id); locked = false; }
    if (!res.headersSent) return fail(res, e);
    console.error('[backup] download failed mid-way:', e && e.message);
    res.destroy();
  }
});

// Step 3: delete exactly what the downloaded snapshot contained. Needs { confirm: true }.
router.post('/snapshots/:id/clear', authMiddleware, limitHeavy, async (req, res) => {
  let locked = false;
  try {
    if (!req.body || req.body.confirm !== true) return res.status(400).json({ success: false, message: 'Send { "confirm": true } to delete.' });
    const snap = await loadSnapshot(req);
    if (!snap) return res.status(404).json({ success: false, message: 'Backup not found' });
    if (!snap.downloaded_at) return res.status(409).json({ success: false, code: 'NOT_DOWNLOADED', message: 'Download the backup first. Data can only be cleared after the ZIP was downloaded.' });
    if (snap.status === 'cleared') return res.status(409).json({ success: false, message: 'Already cleared.' });
    if (!B.tryLock(req.merchant.id)) return res.status(409).json({ success: false, message: 'Another backup is running. Please wait a moment.' });
    locked = true;

    // compare-and-set: only one clear can ever run for a snapshot
    const claim = await supabase.from('backup_snapshots').update({ status: 'clearing' }).eq('id', snap.id).eq('merchant_id', req.merchant.id).eq('status', 'ready').select();
    if (claim.error) throw claim.error;
    if (!claim.data || !claim.data.length) return res.status(409).json({ success: false, message: 'This backup is already being cleared.' });
    try {
      const deleted = await B.deleteSnapshotRows(req.merchant.id, new Date(snap.cutoff).toISOString());
      await supabase.from('backup_snapshots').update({ status: 'cleared', cleared_at: new Date().toISOString(), cleared_counts: deleted }).eq('id', snap.id);
      return res.json({ success: true, data: { deleted } });
    } catch (e) {
      await supabase.from('backup_snapshots').update({ status: 'ready' }).eq('id', snap.id);   // safe to try again
      throw e;
    }
  } catch (e) { return fail(res, e); }
  finally { if (locked) B.unlock(req.merchant.id); }
});

// Permanent per-day totals (kept even after details are deleted)
router.get('/summary', authMiddleware, async (req, res) => {
  try {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 90, 1), 730);
    const from = new Date(Date.now() - days * DAY).toISOString().slice(0, 10);
    const { data, error } = await supabase.from('daily_summaries').select('*').eq('merchant_id', req.merchant.id).gte('day', from).order('day', { ascending: false });
    if (error) return fail(res, error);
    return res.json({ success: true, data: data || [] });
  } catch (e) { return fail(res, e); }
});

module.exports = router;

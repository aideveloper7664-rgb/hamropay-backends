// UTR already used? Checks live transactions AND `used_utrs` (UTRs of transactions that were deleted by Data Backup).
const supabase = require('../config/supabase');
async function utrUsed(utr) {
  const { data } = await supabase.from('transactions').select('id').eq('utr', utr).maybeSingle();
  if (data) return true;
  const { data: old, error } = await supabase.from('used_utrs').select('utr').eq('utr', String(utr)).maybeSingle();
  return !error && !!old;   // table missing (migration not run yet) -> behave as before
}
module.exports = { utrUsed };

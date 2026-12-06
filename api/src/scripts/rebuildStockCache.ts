/* eslint-disable no-console */
/**
 * Reconcile (and optionally rebuild) the ProductStock cache from the
 * StockMovement ledger.
 *
 *   npm run reconcile                 dry run: report drift, change nothing
 *   npm run rebuild-stock-cache       apply:   rewrite drifting rows from the ledger
 *
 * Exit codes (so it can gate a CI job or a scheduled check):
 *   0  cache matches the ledger (or was repaired with --apply)
 *   2  dry run found drift
 *   1  error
 */
import dotenv from 'dotenv';
dotenv.config();

import { connectDB, disconnectDB } from '../config/db';
import { rebuildStockCache } from '../services/reconciliationService';

async function main() {
  const apply = process.argv.includes('--apply');
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('MONGO_URI is not set. Copy .env.example to .env and fill it in.');

  await connectDB(uri);

  const result = await rebuildStockCache({ apply });

  console.log(`[reconcile] checked ${result.checked} product/warehouse pairs`);

  if (result.negativeInLedger.length > 0) {
    console.error(`[reconcile] WARNING: ${result.negativeInLedger.length} pair(s) have a NEGATIVE ledger total (invariant violated):`);
    console.table(result.negativeInLedger);
  }

  if (result.drift.length === 0) {
    console.log('[reconcile] cache matches the ledger. Nothing to do.');
    await disconnectDB();
    return;
  }

  console.log(`[reconcile] ${result.drift.length} pair(s) where the cache disagrees with the ledger:`);
  console.table(result.drift);

  if (apply) {
    console.log(`[reconcile] rebuilt ${result.fixed} row(s) from the ledger.`);
    await disconnectDB();
    return;
  }

  console.log('[reconcile] dry run, nothing changed. Re-run with --apply (npm run rebuild-stock-cache) to repair.');
  await disconnectDB();
  process.exitCode = 2;
}

main().catch(async (err) => {
  console.error('[reconcile] failed', err);
  process.exit(1);
});

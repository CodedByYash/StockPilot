import mongoose, { Types } from 'mongoose';
import { StockMovement } from '../models/StockMovement';
import { ProductStock } from '../models/ProductStock';
import { DIRECTION } from './stockService';

/**
 * Ledger reconciliation: proves (and if necessary repairs) the invariant
 *
 *     ProductStock.quantity  ==  Σ direction(type) × StockMovement.quantity
 *
 * for every product + warehouse. StockMovement is the source of truth;
 * ProductStock is a derived cache. recordMovement() keeps them equal by
 * writing both in one transaction, so any drift means a bug, a manual edit in
 * the database, or a restore from a partial backup.
 *
 * This module is the only code besides recordMovement() that writes
 * ProductStock, and it only ever does so to make the cache match the ledger —
 * it never touches StockMovement.
 */

// Quantities can be fractional (min 0.0001), so compare with a tolerance
// rather than strict equality to avoid floating-point false positives.
const EPSILON = 1e-6;

export interface StockDrift {
  productId: string;
  warehouseId: string;
  /** What ProductStock currently says; null if there is no cache row at all. */
  cached: number | null;
  /** What the ledger says the quantity should be. */
  expected: number;
}

export interface ReconcileResult {
  /** product+warehouse pairs examined (union of ledger pairs and cache rows). */
  checked: number;
  drift: StockDrift[];
  /** Pairs whose ledger-derived quantity is negative — a violated invariant, not just stale cache. */
  negativeInLedger: StockDrift[];
  /** Rows written. Always 0 for a dry run. */
  fixed: number;
}

const keyOf = (productId: unknown, warehouseId: unknown) => `${String(productId)}:${String(warehouseId)}`;

/** Ledger-derived quantity per product+warehouse. */
async function expectedFromLedger(session?: mongoose.ClientSession): Promise<Map<string, number>> {
  const rows = await StockMovement.aggregate<{
    _id: { productId: Types.ObjectId; warehouseId: Types.ObjectId; type: keyof typeof DIRECTION };
    total: number;
  }>([
    {
      $group: {
        _id: { productId: '$productId', warehouseId: '$warehouseId', type: '$type' },
        total: { $sum: '$quantity' },
      },
    },
  ]).session(session ?? null);

  const expected = new Map<string, number>();
  for (const row of rows) {
    const key = keyOf(row._id.productId, row._id.warehouseId);
    expected.set(key, (expected.get(key) ?? 0) + DIRECTION[row._id.type] * row.total);
  }
  return expected;
}

async function compute(session?: mongoose.ClientSession): Promise<Omit<ReconcileResult, 'fixed'>> {
  const expected = await expectedFromLedger(session);
  const cacheRows = await ProductStock.find({}, null, session ? { session } : undefined).lean();

  const cached = new Map<string, number>();
  for (const row of cacheRows) cached.set(keyOf(row.productId, row.warehouseId), row.quantity);

  const keys = new Set<string>([...expected.keys(), ...cached.keys()]);
  const drift: StockDrift[] = [];
  const negativeInLedger: StockDrift[] = [];

  for (const key of keys) {
    const [productId, warehouseId] = key.split(':') as [string, string];
    const want = expected.get(key) ?? 0; // a cache row with no ledger history should be 0
    const have = cached.has(key) ? (cached.get(key) as number) : null;
    const entry: StockDrift = { productId, warehouseId, cached: have, expected: want };

    if (want < -EPSILON) negativeInLedger.push(entry);
    if (have === null ? Math.abs(want) > EPSILON : Math.abs(have - want) > EPSILON) drift.push(entry);
  }

  return { checked: keys.size, drift, negativeInLedger };
}

/** Read-only check: compares the cache with the ledger and reports every mismatch. */
export async function findStockDrift(): Promise<ReconcileResult> {
  return { ...(await compute()), fixed: 0 };
}

/**
 * Makes ProductStock match the ledger.
 *
 * `apply: false` (default) is a dry run identical to findStockDrift().
 * `apply: true` recomputes and rewrites the drifting rows inside ONE
 * transaction. Because the recompute and the writes share a snapshot, a
 * movement that commits while this runs causes a write conflict on the affected
 * row and the whole thing is retried against fresh data, so the rebuild can't
 * silently overwrite a concurrent sale with a stale number. Even so, prefer
 * running it in a quiet window.
 */
export async function rebuildStockCache(options: { apply?: boolean } = {}): Promise<ReconcileResult> {
  if (!options.apply) return findStockDrift();

  const session = await mongoose.startSession();
  try {
    let result: ReconcileResult | undefined;

    await session.withTransaction(async () => {
      const snapshot = await compute(session);

      if (snapshot.drift.length > 0) {
        await ProductStock.bulkWrite(
          snapshot.drift.map((d) => ({
            updateOne: {
              filter: { productId: new Types.ObjectId(d.productId), warehouseId: new Types.ObjectId(d.warehouseId) },
              update: { $set: { quantity: d.expected, lastMovementAt: new Date() } },
              upsert: true,
            },
          })),
          { session }
        );
      }

      result = { ...snapshot, fixed: snapshot.drift.length };
    });

    return result as ReconcileResult;
  } finally {
    await session.endSession();
  }
}

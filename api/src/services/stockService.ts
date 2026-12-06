import mongoose, { ClientSession, Types } from 'mongoose';
import { StockMovement } from '../models/StockMovement';
import { ProductStock } from '../models/ProductStock';
import { MovementType, RecordMovementInput } from '../types';

/**
 * Maps a movement type to its effect on quantity.
 * `quantity` on the movement document is always stored positive;
 * this map is the single place that decides sign.
 */
export const DIRECTION: Record<MovementType, 1 | -1> = {
  inbound: 1,
  outbound: -1,
  adjustment: 1, // adjustments are modeled as their own signed pair when needed;
  // a "reduce stock" adjustment should be recorded as outbound with
  // referenceType 'manual' instead of a negative adjustment. Keeping
  // adjustment as +1 here and enforcing that convention at the call site
  // keeps `quantity` non-negative everywhere, which the schema also enforces.
  transfer: -1, // a transfer OUT of a warehouse; the transfer IN is a second
  // movement recorded against the destination warehouse by the caller.
};

export class InsufficientStockError extends Error {
  constructor(productId: string, warehouseId: string, available: number, requested: number) {
    super(
      `Insufficient stock for product ${productId} in warehouse ${warehouseId}: ` +
        `available ${available}, requested ${requested}`
    );
    this.name = 'InsufficientStockError';
  }
}

/**
 * Records a stock movement and atomically updates the derived ProductStock
 * cache. This is the ONLY function in the codebase allowed to write to
 * StockMovement or ProductStock. Controllers and other services must call
 * this rather than touching those models directly.
 *
 * Uses a MongoDB session/transaction so the ledger insert and the cache
 * update either both succeed or both roll back — this is what prevents
 * quantity drift under concurrent writes.
 *
 * By default it opens (and commits) its own transaction. A caller that needs
 * the movement to be part of a larger atomic unit (e.g. receiving a purchase
 * order: ledger writes + the order document update) passes its own `session`
 * from inside `session.withTransaction(...)`; in that case this function
 * joins the caller's transaction and leaves commit/abort to the caller.
 */
export async function recordMovement(input: RecordMovementInput) {
  if (input.quantity <= 0) {
    throw new Error('quantity must be positive');
  }

  if (input.session) {
    return applyMovement(input, input.session);
  }

  const session = await mongoose.startSession();
  try {
    let result: Awaited<ReturnType<typeof applyMovement>> | undefined;
    await session.withTransaction(async () => {
      result = await applyMovement(input, session);
    });
    return result as Awaited<ReturnType<typeof applyMovement>>;
  } finally {
    await session.endSession();
  }
}

/** The ledger insert + cache update. Must run inside a transaction on `session`. */
async function applyMovement(input: RecordMovementInput, session: ClientSession) {
  const productId = new Types.ObjectId(input.productId);
  const warehouseId = new Types.ObjectId(input.warehouseId);
  const createdBy = new Types.ObjectId(input.createdBy);
  const referenceId = input.referenceId ? new Types.ObjectId(input.referenceId) : undefined;

  const delta = DIRECTION[input.type] * input.quantity;

  // Outbound-style movements must not push stock negative. This runs inside
  // the transaction: if a concurrent transaction changes the same
  // ProductStock row first, MongoDB raises a write conflict on our $inc below
  // and the transaction (owned by us or the caller) is retried against fresh
  // data, so this check is re-evaluated against the new quantity.
  if (delta < 0) {
    const current = await ProductStock.findOne({ productId, warehouseId }, null, { session });
    const available = current?.quantity ?? 0;
    if (available + delta < 0) {
      throw new InsufficientStockError(
        productId.toString(),
        warehouseId.toString(),
        available,
        input.quantity
      );
    }
  }

  const [movement] = await StockMovement.create(
    [
      {
        productId,
        warehouseId,
        type: input.type,
        quantity: input.quantity,
        referenceType: input.referenceType,
        referenceId,
        lotNumber: input.lotNumber,
        expiryDate: input.expiryDate,
        createdBy,
        createdAt: input.occurredAt ?? new Date(),
      },
    ],
    { session }
  );

  const stock = await ProductStock.findOneAndUpdate(
    { productId, warehouseId },
    {
      $inc: { quantity: delta },
      $set: { lastMovementAt: input.occurredAt ?? new Date() },
    },
    { upsert: true, new: true, session }
  );

  return { movement, stock };
}

/**
 * Current quantity for a product in a specific warehouse (0 if no record yet).
 * Pass `session` to read inside a transaction (snapshot-consistent with the
 * writes that transaction is about to make).
 */
export async function getCurrentStock(
  productId: string,
  warehouseId: string,
  session?: ClientSession
): Promise<number> {
  const doc = await ProductStock.findOne(
    {
      productId: new Types.ObjectId(productId),
      warehouseId: new Types.ObjectId(warehouseId),
    },
    null,
    session ? { session } : undefined
  );
  return doc?.quantity ?? 0;
}

/** Full movement history for a product, most recent first. */
export async function getMovementHistory(productId: string, warehouseId?: string, limit = 100) {
  const filter: Record<string, unknown> = { productId: new Types.ObjectId(productId) };
  if (warehouseId) filter.warehouseId = new Types.ObjectId(warehouseId);

  return StockMovement.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
}

import mongoose, { Types } from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { recordMovement, getCurrentStock, InsufficientStockError } from '../services/stockService';
import { StockMovement } from '../models/StockMovement';
import { findStockDrift } from '../services/reconciliationService';

// Transactions require a replica set, even in the in-memory test DB —
// this mirrors production (MongoDB Atlas is always a replica set).
let replSet: MongoMemoryReplSet;

const productId = new Types.ObjectId().toString();
const warehouseId = new Types.ObjectId().toString();
const userId = new Types.ObjectId().toString();

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri());
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await replSet.stop();
});

afterEach(async () => {
  const collections = mongoose.connection.collections;
  for (const key of Object.keys(collections)) {
    await collections[key]?.deleteMany({});
  }
});

describe('stockService.recordMovement', () => {
  it('applies a single inbound movement correctly', async () => {
    await recordMovement({
      productId,
      warehouseId,
      type: 'inbound',
      quantity: 100,
      referenceType: 'manual',
      createdBy: userId,
    });

    const qty = await getCurrentStock(productId, warehouseId);
    expect(qty).toBe(100);
  });

  it('rejects outbound movements that would take stock negative', async () => {
    await recordMovement({
      productId,
      warehouseId,
      type: 'inbound',
      quantity: 10,
      referenceType: 'manual',
      createdBy: userId,
    });

    await expect(
      recordMovement({
        productId,
        warehouseId,
        type: 'outbound',
        quantity: 15,
        referenceType: 'manual',
        createdBy: userId,
      })
    ).rejects.toThrow(InsufficientStockError);

    // stock must be unchanged after the rejected attempt
    const qty = await getCurrentStock(productId, warehouseId);
    expect(qty).toBe(10);
  });

  it('stays exactly correct under 50 concurrent inbound writes (the core proof)', async () => {
    const concurrentWrites = 50;
    const qtyEach = 3;

    await Promise.all(
      Array.from({ length: concurrentWrites }, () =>
        recordMovement({
          productId,
          warehouseId,
          type: 'inbound',
          quantity: qtyEach,
          referenceType: 'manual',
          createdBy: userId,
        })
      )
    );

    const qty = await getCurrentStock(productId, warehouseId);
    expect(qty).toBe(concurrentWrites * qtyEach);
  });

  it('stays exactly correct under mixed concurrent inbound/outbound writes', async () => {
    // Seed enough stock that outbound writes won't race into insufficiency
    await recordMovement({
      productId,
      warehouseId,
      type: 'inbound',
      quantity: 1000,
      referenceType: 'manual',
      createdBy: userId,
    });

    const inbound = Array.from({ length: 25 }, () =>
      recordMovement({
        productId,
        warehouseId,
        type: 'inbound',
        quantity: 4,
        referenceType: 'manual',
        createdBy: userId,
      })
    );
    const outbound = Array.from({ length: 25 }, () =>
      recordMovement({
        productId,
        warehouseId,
        type: 'outbound',
        quantity: 2,
        referenceType: 'manual',
        createdBy: userId,
      })
    );

    await Promise.all([...inbound, ...outbound]);

    // 1000 + (25*4) - (25*2) = 1050
    const qty = await getCurrentStock(productId, warehouseId);
    expect(qty).toBe(1050);
  });
});

/**
 * The headline invariant: stock can never go negative, even when many writers
 * fight over a small quantity at the same instant. These tests deliberately
 * ask for far more stock than exists, all at once, and assert that
 *   (1) the number of successes is exactly what the stock can cover,
 *   (2) every failure is a clean InsufficientStockError (nothing else),
 *   (3) the final quantity is never negative, and
 *   (4) the cache still equals the ledger afterwards.
 */
describe('stockService.recordMovement: scarce-stock concurrency', () => {
  const stock = (qty: number) =>
    recordMovement({ productId, warehouseId, type: 'inbound', quantity: qty, referenceType: 'manual', createdBy: userId });

  const sell = (qty: number) =>
    recordMovement({ productId, warehouseId, type: 'outbound', quantity: qty, referenceType: 'manual', createdBy: userId });

  it('20 concurrent single-unit sales against 5 units: exactly 5 succeed, 15 are rejected, stock ends at 0', async () => {
    await stock(5);

    const results = await Promise.allSettled(Array.from({ length: 20 }, () => sell(1)));

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

    expect(fulfilled).toHaveLength(5);
    expect(rejected).toHaveLength(15);
    // every rejection is the business error, not a write conflict or crash leaking out
    expect(rejected.every((r) => r.reason instanceof InsufficientStockError)).toBe(true);

    expect(await getCurrentStock(productId, warehouseId)).toBe(0);
    // only the successful sales (plus the initial stock-in) reached the ledger
    expect(await StockMovement.countDocuments({ type: 'outbound' })).toBe(5);
  });

  it('30 concurrent sales of 3 against 10 units: exactly 3 succeed and 1 unit is left', async () => {
    await stock(10);

    const results = await Promise.allSettled(Array.from({ length: 30 }, () => sell(3)));

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3); // floor(10 / 3)
    expect(await getCurrentStock(productId, warehouseId)).toBe(1);
  });

  it('mixed sizes racing for scarce stock never oversell and the final quantity matches what succeeded', async () => {
    const initial = 50;
    await stock(initial);

    // 40 concurrent sales of 1..7 units: far more demand than the 50 on hand
    const sizes = Array.from({ length: 40 }, (_, i) => (i % 7) + 1);
    const results = await Promise.allSettled(sizes.map((qty) => sell(qty)));

    const soldUnits = results.reduce((sum, r, i) => (r.status === 'fulfilled' ? sum + (sizes[i] as number) : sum), 0);
    const final = await getCurrentStock(productId, warehouseId);

    expect(final).toBeGreaterThanOrEqual(0);
    expect(soldUnits).toBeLessThanOrEqual(initial);
    expect(final).toBe(initial - soldUnits);
    expect(results.filter((r) => r.status === 'rejected').every((r) => (r as PromiseRejectedResult).reason instanceof InsufficientStockError)).toBe(true);
  });

  it('concurrent stock-ins and sales on a nearly empty shelf stay non-negative and consistent', async () => {
    await stock(3);

    const inbound = Array.from({ length: 10 }, () => stock(1));
    const outbound = Array.from({ length: 10 }, () => sell(1));
    const results = await Promise.allSettled([...inbound, ...outbound]);

    const sold = results.slice(10).filter((r) => r.status === 'fulfilled').length;
    const final = await getCurrentStock(productId, warehouseId);

    // some sales may land before the stock-ins and be rejected; whichever did succeed is exactly accounted for
    expect(final).toBeGreaterThanOrEqual(0);
    expect(final).toBe(3 + 10 - sold);
  });

  it('after all that contention the ProductStock cache still equals the ledger', async () => {
    await stock(20);
    await Promise.allSettled([
      ...Array.from({ length: 30 }, (_, i) => sell((i % 4) + 1)),
      ...Array.from({ length: 10 }, () => stock(2)),
    ]);

    const report = await findStockDrift();
    expect(report.drift).toEqual([]);
    expect(report.negativeInLedger).toEqual([]);
  });
});

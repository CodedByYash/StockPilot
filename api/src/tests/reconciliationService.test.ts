import mongoose, { Types } from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { recordMovement } from '../services/stockService';
import { findStockDrift, rebuildStockCache } from '../services/reconciliationService';
import { ProductStock } from '../models/ProductStock';
import { StockMovement } from '../models/StockMovement';

let replSet: MongoMemoryReplSet;

const warehouseId = new Types.ObjectId().toString();
const otherWarehouseId = new Types.ObjectId().toString();
const productA = new Types.ObjectId().toString();
const productB = new Types.ObjectId().toString();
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

const move = (productId: string, type: 'inbound' | 'outbound' | 'adjustment', quantity: number, wh = warehouseId) =>
  recordMovement({ productId, warehouseId: wh, type, quantity, referenceType: 'manual', createdBy: userId });

async function cacheQty(productId: string, wh = warehouseId) {
  const row = await ProductStock.findOne({ productId, warehouseId: wh });
  return row?.quantity ?? null;
}

describe('reconciliationService', () => {
  it('reports no drift when the cache matches the ledger', async () => {
    await move(productA, 'inbound', 100);
    await move(productA, 'outbound', 30);
    await move(productA, 'adjustment', 5);
    await move(productB, 'inbound', 7, otherWarehouseId);

    const report = await findStockDrift();
    expect(report.checked).toBe(2);
    expect(report.drift).toEqual([]);
    expect(report.negativeInLedger).toEqual([]);
    expect(await cacheQty(productA)).toBe(75); // 100 - 30 + 5
  });

  it('detects a tampered cache row and reports cached vs expected, without changing anything (dry run)', async () => {
    await move(productA, 'inbound', 100);
    await ProductStock.updateOne({ productId: productA, warehouseId }, { $set: { quantity: 999 } });

    const report = await rebuildStockCache(); // apply defaults to false
    expect(report.drift).toEqual([{ productId: productA, warehouseId, cached: 999, expected: 100 }]);
    expect(report.fixed).toBe(0);
    expect(await cacheQty(productA)).toBe(999); // untouched
  });

  it('repairs a tampered cache row from the ledger with apply: true, and a re-run is clean', async () => {
    await move(productA, 'inbound', 100);
    await move(productA, 'outbound', 40);
    await ProductStock.updateOne({ productId: productA, warehouseId }, { $set: { quantity: 5 } });

    const repaired = await rebuildStockCache({ apply: true });
    expect(repaired.fixed).toBe(1);
    expect(await cacheQty(productA)).toBe(60);

    expect((await findStockDrift()).drift).toEqual([]);
  });

  it('recreates a cache row that is missing entirely', async () => {
    await move(productA, 'inbound', 25);
    await ProductStock.deleteMany({});

    const report = await findStockDrift();
    expect(report.drift).toEqual([{ productId: productA, warehouseId, cached: null, expected: 25 }]);

    await rebuildStockCache({ apply: true });
    expect(await cacheQty(productA)).toBe(25);
  });

  it('zeroes a cache row that has no ledger history behind it', async () => {
    await ProductStock.create({ productId: productB, warehouseId, quantity: 12 });

    const report = await findStockDrift();
    expect(report.drift).toEqual([{ productId: productB, warehouseId, cached: 12, expected: 0 }]);

    await rebuildStockCache({ apply: true });
    expect(await cacheQty(productB)).toBe(0);
  });

  it('flags a negative ledger total as a violated invariant (it never happens via recordMovement)', async () => {
    // Bypass recordMovement on purpose to simulate a corrupted ledger.
    await StockMovement.create({
      productId: productA,
      warehouseId,
      type: 'outbound',
      quantity: 5,
      referenceType: 'manual',
      createdBy: userId,
    });

    const report = await findStockDrift();
    expect(report.negativeInLedger).toEqual([{ productId: productA, warehouseId, cached: null, expected: -5 }]);
  });
});

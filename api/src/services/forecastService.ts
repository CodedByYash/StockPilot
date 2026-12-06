import { Types } from 'mongoose';
import { StockMovement } from '../models/StockMovement';
import { ProductStock } from '../models/ProductStock';
import { Product } from '../models/Product';
import { AlertLog } from '../models/AlertLog';
import { getCurrentStock } from './stockService';

const VELOCITY_WINDOW_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
// Never divide by less than a full day: one sale 20 minutes after a product
// was first stocked must not read as "72 units/day".
const MIN_VELOCITY_WINDOW_DAYS = 1;
const REORDER_BUFFER = 1.2; // suggest 20% more than bare minimum to absorb demand variance

export interface ForecastResult {
  productId: Types.ObjectId;
  warehouseId: Types.ObjectId;
  currentStock: number;
  dailyVelocity: number; // avg units sold/day over the lookback window
  velocityWindowDays: number; // days actually averaged over: min(30, days since the product was first stocked here)
  daysOfStockRemaining: number | null; // null if velocity is 0 (no recent sales history)
  leadTimeDays: number;
  reorderSuggested: boolean;
  suggestedReorderQty: number;
  reason: string;
}

/**
 * Average daily outbound quantity for a product in a warehouse over the
 * lookback window. This is intentionally a plain moving average, not a
 * weighted/exponential one — the simplest thing that's still honest about
 * recent demand. Swap the aggregation for exponential smoothing later if the
 * plain average proves too noisy for spiky SKUs.
 *
 * The divisor is the number of days the product has actually existed in this
 * warehouse, capped at VELOCITY_WINDOW_DAYS:
 *
 *   windowDays = clamp(daysSinceFirstMovement, 1, 30)
 *   velocity   = outboundUnitsInLast30Days / windowDays
 *
 * Why not always divide by 30? A product first stocked 5 days ago that sold
 * 10 units really sells 2/day, not 10/30 = 0.33/day. Always dividing by 30
 * would understate its demand ~6x and delay the reorder alert exactly when a
 * new product is most likely to sell out. "First movement" (any type) is used
 * as the start of history, rather than the first *sale*, so a product that
 * sat in stock for 20 days and then sold 1 unit isn't read as 1/day.
 * For any product with 30+ days of history this is identical to the old
 * "divide by 30".
 */
async function getDailyVelocity(
  productId: Types.ObjectId,
  warehouseId: Types.ObjectId
): Promise<{ dailyVelocity: number; windowDays: number }> {
  const now = Date.now();
  const since = new Date(now - VELOCITY_WINDOW_DAYS * DAY_MS);

  const [result] = await StockMovement.aggregate([
    { $match: { productId, warehouseId } },
    {
      $group: {
        _id: null,
        firstMovementAt: { $min: '$createdAt' },
        totalOutbound: {
          $sum: {
            $cond: [{ $and: [{ $eq: ['$type', 'outbound'] }, { $gte: ['$createdAt', since] }] }, '$quantity', 0],
          },
        },
      },
    },
  ]);

  if (!result) return { dailyVelocity: 0, windowDays: VELOCITY_WINDOW_DAYS };

  const historyDays = (now - new Date(result.firstMovementAt).getTime()) / DAY_MS;
  const windowDays = Math.min(VELOCITY_WINDOW_DAYS, Math.max(MIN_VELOCITY_WINDOW_DAYS, historyDays));

  return { dailyVelocity: (result.totalOutbound ?? 0) / windowDays, windowDays };
}

/** Full velocity-based forecast for one product in one warehouse. */
export async function getForecastForProduct(
  productId: string,
  warehouseId: string
): Promise<ForecastResult> {
  const pId = new Types.ObjectId(productId);
  const wId = new Types.ObjectId(warehouseId);

  const product = await Product.findById(pId);
  if (!product) throw new Error('Product not found');

  const [currentStock, { dailyVelocity, windowDays }] = await Promise.all([
    getCurrentStock(productId, warehouseId),
    getDailyVelocity(pId, wId),
  ]);

  const leadTimeDays = product.leadTimeDays;

  if (dailyVelocity === 0) {
    return {
      productId: pId,
      warehouseId: wId,
      currentStock,
      dailyVelocity: 0,
      velocityWindowDays: windowDays,
      daysOfStockRemaining: null,
      leadTimeDays,
      reorderSuggested: false,
      suggestedReorderQty: 0,
      reason: `No outbound sales recorded for ${product.name} in the last ${VELOCITY_WINDOW_DAYS} days — not enough history to forecast.`,
    };
  }

  const daysOfStockRemaining = currentStock / dailyVelocity;
  const reorderSuggested = daysOfStockRemaining <= leadTimeDays;
  const suggestedReorderQty = Math.ceil(dailyVelocity * leadTimeDays * REORDER_BUFFER);

  const basis =
    windowDays < VELOCITY_WINDOW_DAYS
      ? ` (averaged over the ${windowDays.toFixed(1)} days since it was first stocked here)`
      : '';

  const reason = reorderSuggested
    ? `${product.name} has about ${daysOfStockRemaining.toFixed(1)} days of stock left at a velocity of ` +
      `${dailyVelocity.toFixed(2)} units/day${basis}. Lead time is ${leadTimeDays} days, so it's due to run out ` +
      `before a new order would arrive — suggest reordering ~${suggestedReorderQty} units.`
    : `${product.name} has about ${daysOfStockRemaining.toFixed(1)} days of stock left at a velocity of ` +
      `${dailyVelocity.toFixed(2)} units/day${basis}, comfortably ahead of the ${leadTimeDays}-day lead time.`;

  return {
    productId: pId,
    warehouseId: wId,
    currentStock,
    dailyVelocity,
    velocityWindowDays: windowDays,
    daysOfStockRemaining,
    leadTimeDays,
    reorderSuggested,
    suggestedReorderQty,
    reason,
  };
}

/**
 * The nightly job. For every product+warehouse combination that currently
 * has stock on record, computes velocity and creates/dedupes a
 * 'reorder_suggested' AlertLog entry when it's due to run out before lead
 * time. Mirrors alertService.runLowStockCheck's create/dedupe/auto-resolve
 * pattern, just driven by velocity instead of a static threshold — the two
 * systems complement each other: reorderPoint catches sudden drops
 * regardless of history, this catches slow-bleed items before they ever
 * cross a manually-set threshold.
 */
export async function runReorderCheck(): Promise<{ created: number; resolved: number }> {
  const stockRows = await ProductStock.aggregate([
    {
      $lookup: {
        from: 'products',
        localField: 'productId',
        foreignField: '_id',
        as: 'product',
      },
    },
    { $unwind: '$product' },
    { $match: { 'product.isActive': true } },
    { $project: { productId: 1, warehouseId: 1 } },
  ]);

  let created = 0;
  const dueKeySet = new Set<string>();

  for (const row of stockRows) {
    const forecast = await getForecastForProduct(row.productId.toString(), row.warehouseId.toString());
    if (!forecast.reorderSuggested) continue;

    const key = `${row.productId.toString()}:${row.warehouseId.toString()}`;
    dueKeySet.add(key);

    const existing = await AlertLog.findOne({
      productId: row.productId,
      warehouseId: row.warehouseId,
      type: 'reorder_suggested',
      resolved: false,
    });
    if (existing) continue;

    await AlertLog.create({
      productId: row.productId,
      warehouseId: row.warehouseId,
      type: 'reorder_suggested',
      message: forecast.reason,
    });
    created++;
  }

  const openAlerts = await AlertLog.find({ type: 'reorder_suggested', resolved: false });
  let resolved = 0;
  for (const alert of openAlerts) {
    const key = `${alert.productId.toString()}:${alert.warehouseId.toString()}`;
    if (!dueKeySet.has(key)) {
      alert.resolved = true;
      await alert.save();
      resolved++;
    }
  }

  return { created, resolved };
}

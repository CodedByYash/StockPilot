import mongoose, { Types } from 'mongoose';
import { SalesOrder, ISalesOrder } from '../models/SalesOrder';
import { recordMovement, getCurrentStock } from './stockService';
import { SalesOrderLineInput, FulfillLineInput } from '../types';

export class SalesOrderError extends Error {}

interface CreateSOInput {
  orderNumber: string;
  warehouseId: string;
  lines: SalesOrderLineInput[];
  createdBy: string;
}

export async function createSalesOrder(input: CreateSOInput): Promise<ISalesOrder> {
  if (input.lines.length === 0) {
    throw new SalesOrderError('A sales order needs at least one line');
  }

  return SalesOrder.create({
    orderNumber: input.orderNumber,
    warehouseId: input.warehouseId,
    status: 'pending',
    createdBy: input.createdBy,
    lines: input.lines.map((l) => ({
      productId: l.productId,
      qty: l.qty,
      fulfilledQty: 0,
      unitPrice: l.unitPrice,
    })),
  });
}

/**
 * Fulfills some or all lines of a sales order, ATOMICALLY.
 *
 * DESIGN DECISION (worth revisiting if your requirements differ): this does
 * PARTIAL FULFILLMENT + implicit backorder, not all-or-nothing rejection.
 * For each requested line, it fulfills as much as current stock allows —
 * up to the requested qty — and leaves the rest outstanding on the order
 * (qty - fulfilledQty is the backordered amount, there's no separate field
 * for it, it's derived). A line with 0 stock available simply gets 0
 * fulfilled this round and stays 'pending' at the order level.
 *
 * If you'd rather hard-reject an order that can't be fully fulfilled,
 * swap the `Math.min(...)` below for a throw of InsufficientStockError.
 *
 * Atomicity: all outbound ledger movements, the stock cache updates and the
 * sales order document (fulfilledQty + status) commit in ONE transaction, so
 * the order can never disagree with the ledger.
 *
 * Race-safety: stock is read INSIDE the transaction. If a concurrent order
 * takes the same stock first, MongoDB raises a write conflict on our
 * ProductStock update and withTransaction re-runs this callback against the
 * committed quantity, so we never oversell. recordMovement re-checks
 * `available + delta >= 0` as a final guard.
 */
export async function fulfillSalesOrder(
  soId: string,
  requestedLines: FulfillLineInput[],
  userId: string
): Promise<ISalesOrder> {
  const session = await mongoose.startSession();
  try {
    let result: ISalesOrder | undefined;

    await session.withTransaction(async () => {
      const so = await SalesOrder.findById(soId).session(session);
      if (!so) throw new SalesOrderError('Sales order not found');
      if (so.status === 'fulfilled' || so.status === 'cancelled') {
        throw new SalesOrderError(`Cannot fulfill a '${so.status}' sales order`);
      }

      // Validate the whole request before writing anything.
      const pending = new Map<string, number>();
      for (const req of requestedLines) {
        const line = so.lines.find((l) => l.productId.toString() === req.productId);
        if (!line) {
          throw new SalesOrderError(`Product ${req.productId} is not on this sales order`);
        }
        const already = pending.get(req.productId) ?? 0;
        const remaining = line.qty - line.fulfilledQty - already;
        if (req.qty > remaining) {
          throw new SalesOrderError(
            `Cannot fulfill ${req.qty} of product ${req.productId}: only ${remaining} remaining on the order`
          );
        }
        pending.set(req.productId, already + Math.max(req.qty, 0));
      }

      for (const req of requestedLines) {
        if (req.qty <= 0) continue;
        const line = so.lines.find((l) => l.productId.toString() === req.productId)!;

        const available = await getCurrentStock(req.productId, so.warehouseId.toString(), session);
        const qtyToRecord = Math.min(req.qty, available);

        if (qtyToRecord > 0) {
          await recordMovement({
            productId: line.productId,
            warehouseId: so.warehouseId,
            type: 'outbound',
            quantity: qtyToRecord,
            referenceType: 'salesOrder',
            referenceId: so._id,
            createdBy: new Types.ObjectId(userId),
            session,
          });
          line.fulfilledQty += qtyToRecord;
        }
        // else: zero stock available, this line stays fully backordered for now
      }

      const fullyFulfilled = so.lines.every((l) => l.fulfilledQty >= l.qty);
      const anyFulfilled = so.lines.some((l) => l.fulfilledQty > 0);
      so.status = fullyFulfilled ? 'fulfilled' : anyFulfilled ? 'partially_fulfilled' : so.status;

      await so.save({ session });
      result = so;
    });

    return result as ISalesOrder;
  } finally {
    await session.endSession();
  }
}

export async function cancelSalesOrder(soId: string): Promise<ISalesOrder> {
  const so = await SalesOrder.findById(soId);
  if (!so) throw new SalesOrderError('Sales order not found');
  if (so.status === 'fulfilled') {
    throw new SalesOrderError('Cannot cancel a fully fulfilled order — issue a return/adjustment instead');
  }
  so.status = 'cancelled';
  await so.save();
  return so;
}

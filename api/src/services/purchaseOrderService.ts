import mongoose, { Types } from 'mongoose';
import { PurchaseOrder, IPurchaseOrder } from '../models/PurchaseOrder';
import { recordMovement } from './stockService';
import { PurchaseOrderLineInput, ReceiveLineInput } from '../types';

export class PurchaseOrderError extends Error {}

interface CreatePOInput {
  poNumber: string;
  supplierName: string;
  warehouseId: string;
  lines: PurchaseOrderLineInput[];
  createdBy: string;
}

export async function createPurchaseOrder(input: CreatePOInput): Promise<IPurchaseOrder> {
  if (input.lines.length === 0) {
    throw new PurchaseOrderError('A purchase order needs at least one line');
  }

  return PurchaseOrder.create({
    poNumber: input.poNumber,
    supplierName: input.supplierName,
    warehouseId: input.warehouseId,
    status: 'draft',
    createdBy: input.createdBy,
    lines: input.lines.map((l) => ({
      productId: l.productId,
      orderedQty: l.orderedQty,
      receivedQty: 0,
      unitCost: l.unitCost,
    })),
  });
}

export async function markOrdered(poId: string): Promise<IPurchaseOrder> {
  const po = await PurchaseOrder.findById(poId);
  if (!po) throw new PurchaseOrderError('Purchase order not found');
  if (po.status !== 'draft') {
    throw new PurchaseOrderError(`Cannot mark as ordered from status '${po.status}'`);
  }
  po.status = 'ordered';
  await po.save();
  return po;
}

/**
 * Receives some or all lines of a purchase order, ATOMICALLY.
 *
 * The whole receipt runs in ONE MongoDB transaction: every inbound ledger
 * movement, the ProductStock cache updates, and the PO document's new
 * receivedQty totals + status commit together or not at all. There is no
 * window in which stock has been added but the PO still shows it as
 * outstanding (which would let the same goods be received twice).
 *
 * Trade-off, chosen deliberately: a receipt is all-or-nothing. If any line in
 * the submitted receipt is invalid (not on the order, or more than remains),
 * nothing is recorded and the caller corrects the receipt and resubmits. To
 * record a genuinely partial delivery, submit only the lines (and
 * quantities) that actually arrived — partial *receipt* is still fully
 * supported; what is no longer possible is a half-applied receipt.
 *
 * Concurrency: the PO is loaded INSIDE the transaction callback. If two
 * people receive against the same PO at once, both transactions try to
 * write the same PO document; MongoDB raises a write conflict on one, and
 * withTransaction re-runs its callback against the committed state, so the
 * over-receipt check is evaluated against fresh receivedQty values.
 */
export async function receivePurchaseOrder(
  poId: string,
  receivedLines: ReceiveLineInput[],
  userId: string
): Promise<IPurchaseOrder> {
  const session = await mongoose.startSession();
  try {
    let result: IPurchaseOrder | undefined;

    await session.withTransaction(async () => {
      const po = await PurchaseOrder.findById(poId).session(session);
      if (!po) throw new PurchaseOrderError('Purchase order not found');
      if (po.status === 'received' || po.status === 'cancelled') {
        throw new PurchaseOrderError(`Cannot receive against a '${po.status}' purchase order`);
      }

      // Validate the whole receipt before writing anything.
      const pending = new Map<string, number>();
      for (const receipt of receivedLines) {
        const line = po.lines.find((l) => l.productId.toString() === receipt.productId);
        if (!line) {
          throw new PurchaseOrderError(`Product ${receipt.productId} is not on this purchase order`);
        }
        const already = pending.get(receipt.productId) ?? 0;
        const remaining = line.orderedQty - line.receivedQty - already;
        if (receipt.qty > remaining) {
          throw new PurchaseOrderError(
            `Cannot receive ${receipt.qty} of product ${receipt.productId}: only ${remaining} remaining on the order`
          );
        }
        pending.set(receipt.productId, already + receipt.qty);
      }

      for (const receipt of receivedLines) {
        const line = po.lines.find((l) => l.productId.toString() === receipt.productId)!;

        await recordMovement({
          productId: line.productId,
          warehouseId: po.warehouseId,
          type: 'inbound',
          quantity: receipt.qty,
          referenceType: 'purchaseOrder',
          referenceId: po._id,
          lotNumber: receipt.lotNumber,
          expiryDate: receipt.expiryDate,
          createdBy: new Types.ObjectId(userId),
          session,
        });

        line.receivedQty += receipt.qty;
      }

      const fullyReceived = po.lines.every((l) => l.receivedQty >= l.orderedQty);
      const anyReceived = po.lines.some((l) => l.receivedQty > 0);
      po.status = fullyReceived ? 'received' : anyReceived ? 'partially_received' : po.status;

      await po.save({ session });
      result = po;
    });

    return result as IPurchaseOrder;
  } finally {
    await session.endSession();
  }
}

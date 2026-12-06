import { Router } from 'express';
import { createMovement, getCurrentStock, getHistory } from '../controllers/stockController';
import { requireAuth, requireRole } from '../middleware/auth';

const router = Router();

router.use(requireAuth);

router.post('/movements', requireRole('admin', 'manager', 'staff'), createMovement);
// Order matters: '/:productId/history' must be declared BEFORE
// '/:productId/:warehouseId', otherwise Express matches "history" as a
// warehouseId and the history endpoint is unreachable.
router.get('/:productId/history', getHistory);
router.get('/:productId/:warehouseId', getCurrentStock);

export default router;

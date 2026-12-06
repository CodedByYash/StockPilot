import express from 'express';
import request from 'supertest';

// Replace auth + controllers with markers so this test needs no database or
// token and checks only ONE thing: which handler a given URL reaches.
jest.mock('../middleware/auth', () => ({
  requireAuth: (_req: unknown, _res: unknown, next: () => void) => next(),
  requireRole: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
jest.mock('../controllers/stockController', () => ({
  createMovement: (_req: unknown, res: express.Response) => res.json({ handler: 'createMovement' }),
  getCurrentStock: (req: express.Request, res: express.Response) =>
    res.json({ handler: 'getCurrentStock', params: req.params }),
  getHistory: (req: express.Request, res: express.Response) =>
    res.json({ handler: 'getHistory', params: req.params }),
}));

import stockRoutes from '../routes/stockRoutes';

const app = express();
app.use('/stock', stockRoutes);

describe('stock routes', () => {
  it('GET /stock/:productId/history reaches the history handler (not read as a warehouseId)', async () => {
    const res = await request(app).get('/stock/prod123/history');
    expect(res.body.handler).toBe('getHistory');
    expect(res.body.params).toEqual({ productId: 'prod123' });
  });

  it('GET /stock/:productId/:warehouseId still reaches the current-stock handler', async () => {
    const res = await request(app).get('/stock/prod123/wh456');
    expect(res.body.handler).toBe('getCurrentStock');
    expect(res.body.params).toEqual({ productId: 'prod123', warehouseId: 'wh456' });
  });

  it('POST /stock/movements reaches the create handler', async () => {
    const res = await request(app).post('/stock/movements').send({});
    expect(res.body.handler).toBe('createMovement');
  });
});

import express from 'express';
import request from 'supertest';
import { createApp } from '../app';
import { createAuthLimiters } from '../middleware/security';

/**
 * These tests need no database: they cover the HTTP-edge hardening
 * (security headers, brute-force throttling, validation -> 400).
 */
describe('security headers (helmet)', () => {
  it('sets hardening headers and hides X-Powered-By', async () => {
    const res = await request(createApp()).get('/health');

    expect(res.status).toBe(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['strict-transport-security']).toBeDefined();
    expect(res.headers['x-frame-options']).toBeDefined();
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('validation errors', () => {
  it('returns 400 (not 500) for a malformed login body', async () => {
    const res = await request(createApp()).post('/auth/login').send({ email: 'not-an-email' });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain('Validation failed');
    expect(res.body.error).toContain('email');
  });
});

describe('auth rate limiting', () => {
  function limitedApp(opts: Parameters<typeof createAuthLimiters>[0]) {
    const app = express();
    app.use(express.json());
    app.post('/login', ...createAuthLimiters(opts), (req, res) =>
      req.body.ok ? res.json({ ok: true }) : res.status(401).json({ error: 'Invalid credentials' })
    );
    return app;
  }

  it('blocks repeated FAILED logins for one account with 429 and a Retry-After header', async () => {
    const app = limitedApp({ perAccount: 3, perIp: 50 });
    const attempt = () => request(app).post('/login').send({ email: 'a@example.com' });

    for (let i = 0; i < 3; i++) expect((await attempt()).status).toBe(401);

    const blocked = await attempt();
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toMatch(/too many/i);
    expect(blocked.headers['retry-after']).toBeDefined();
  });

  it('does not count successful logins against the budget', async () => {
    const app = limitedApp({ perAccount: 3, perIp: 50 });

    for (let i = 0; i < 10; i++) {
      const ok = await request(app).post('/login').send({ email: 'a@example.com', ok: true });
      expect(ok.status).toBe(200);
    }
  });

  it('keeps accounts independent: locking one email does not lock another from the same IP', async () => {
    const app = limitedApp({ perAccount: 2, perIp: 50 });

    await request(app).post('/login').send({ email: 'victim@example.com' });
    await request(app).post('/login').send({ email: 'victim@example.com' });
    expect((await request(app).post('/login').send({ email: 'victim@example.com' })).status).toBe(429);

    expect((await request(app).post('/login').send({ email: 'other@example.com' })).status).toBe(401);
  });

  it('still caps one IP that cycles through many accounts', async () => {
    const app = limitedApp({ perAccount: 50, perIp: 3 });

    for (let i = 0; i < 3; i++) {
      expect((await request(app).post('/login').send({ email: `u${i}@example.com` })).status).toBe(401);
    }
    expect((await request(app).post('/login').send({ email: 'u99@example.com' })).status).toBe(429);
  });

  it('is wired into the real app: 5 failed logins for one account, then 429', async () => {
    const app = createApp();
    const attempt = () => request(app).post('/auth/login').send({ email: 'not-an-email' });

    for (let i = 0; i < 5; i++) expect((await attempt()).status).toBe(400);
    expect((await attempt()).status).toBe(429);
  });
});

const { test, expect } = require('@playwright/test');

test.describe('Dialyra Backend API Smoke Suite', () => {
  test('GET /health returns 200 ok', async ({ request }) => {
    const res = await request.get('/health');
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ status: 'ok' });
  });

  test('GET /help returns active middleware status', async ({ request }) => {
    const res = await request.get('/help');
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('ok');
    expect(body.message).toContain('Dialyra');
  });

  test('GET /api/v1/unknown-endpoint returns 404 ROUTE_NOT_FOUND', async ({ request }) => {
    const res = await request.get('/api/v1/unknown-endpoint');
    expect(res.status()).toBe(404);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toBe('ROUTE_NOT_FOUND');
  });

  test('GET /api/v1/orders rejects unauthenticated requests', async ({ request }) => {
    const res = await request.get('/api/v1/orders');
    expect(res.status()).toBe(401);
  });
});

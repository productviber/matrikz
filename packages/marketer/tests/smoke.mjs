/**
 * Smoke test for the visibility-marketing worker.
 *
 * Usage:
 *   node tests/smoke.mjs [base_url]
 *
 * Defaults to http://localhost:8787 if no base URL is provided.
 *
 * Requires SYSTEM_TOKEN, ADMIN_TOKEN and AFFILIATE_AUTH_SECRET in the
 * environment, matching the values the target worker runs with (.dev.vars for
 * `wrangler dev`). These tests write data, so only run them against a local worker.
 */

import { createHmac } from 'node:crypto';

const BASE = process.env.BASE_URL || process.argv[2] || 'http://localhost:8787';
const { SYSTEM_TOKEN, ADMIN_TOKEN, AFFILIATE_AUTH_SECRET } = process.env;

const missing = Object.entries({ SYSTEM_TOKEN, ADMIN_TOKEN, AFFILIATE_AUTH_SECRET })
  .filter(([, value]) => !value)
  .map(([key]) => key);
if (missing.length > 0) {
  console.error(`Missing environment variables: ${missing.join(', ')}`);
  process.exit(1);
}

const systemHeaders = { 'Content-Type': 'application/json', 'x-system-token': SYSTEM_TOKEN };

/** Signed affiliate session, same format as issueAffiliateSessionToken(). */
function affiliateSession(code, email) {
  const iat = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({ v: 1, code, email, iat, exp: iat + 300 })).toString('base64url');
  const signature = createHmac('sha256', AFFILIATE_AUTH_SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

const tests = [];
let passed = 0;
let failed = 0;

function test(name, fn) {
  tests.push({ name, fn });
}

async function run() {
  console.log(`\n🧪 Smoke Tests — ${BASE}\n`);

  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log(`  ✅ ${t.name}`);
    } catch (err) {
      failed++;
      console.log(`  ❌ ${t.name}: ${err.message}`);
    }
  }

  console.log(`\n  Results: ${passed} passed, ${failed} failed, ${tests.length} total\n`);
  process.exit(failed > 0 ? 1 : 0);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// ─── Tests ──────────────────────────────────────────────────────────────────

test('GET / returns worker info', async () => {
  const res = await fetch(`${BASE}/`);
  assert(res.ok, `Expected 200, got ${res.status}`);
  const body = await res.json();
  assert(body.worker === 'visibility-marketing', 'Worker name mismatch');
});

test('GET /health returns ok', async () => {
  const res = await fetch(`${BASE}/health`);
  assert(res.ok, `Expected 200, got ${res.status}`);
  const body = await res.json();
  assert(body.ok === true, 'Expected ok: true');
  assert(body.data.status === 'ok', 'Status should be ok');
});

test('GET /api/health returns detailed health', async () => {
  const res = await fetch(`${BASE}/api/health`, {
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  assert(res.ok, `Expected 200, got ${res.status}`);
  const body = await res.json();
  assert(body.ok === true, 'Expected ok: true');
  assert(body.data.checks, 'Should have checks object');
});

test('POST /events with valid envelope returns ok', async () => {
  const res = await fetch(`${BASE}/events`, {
    method: 'POST',
    headers: systemHeaders,
    body: JSON.stringify({
      event: 'user.converted',
      source: 'visibility-analytics',
      timestamp: new Date().toISOString(),
      data: {
        userId: 'test@example.com',
        purchaseType: 'pro',
        plan: 'yearly',
        amountCents: 29900,
        gateway: 'stripe',
      },
    }),
  });
  assert(res.ok, `Expected 200, got ${res.status}`);
  const body = await res.json();
  assert(body.ok === true, 'Expected ok: true');
});

test('POST /events with affiliate.conversion returns ok', async () => {
  const res = await fetch(`${BASE}/events`, {
    method: 'POST',
    headers: systemHeaders,
    body: JSON.stringify({
      event: 'affiliate.conversion',
      source: 'visibility-analytics',
      timestamp: new Date().toISOString(),
      data: {
        affiliateCode: 'test-partner',
        userId: 'buyer@example.com',
        eventType: 'subscription.created',
        amountCents: 2900,
        commissionCents: 580,
        plan: 'pro',
      },
    }),
  });
  assert(res.ok, `Expected 200, got ${res.status}`);
});

test('POST /events without a system token returns 401', async () => {
  const res = await fetch(`${BASE}/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      event: 'user.converted',
      source: 'visibility-analytics',
      timestamp: new Date().toISOString(),
      data: {},
    }),
  });
  assert(res.status === 401, `Expected 401, got ${res.status}`);
});

test('POST /events with unknown source returns 400', async () => {
  const res = await fetch(`${BASE}/events`, {
    method: 'POST',
    headers: systemHeaders,
    body: JSON.stringify({
      event: 'test.event',
      source: 'unknown-source',
      timestamp: new Date().toISOString(),
      data: {},
    }),
  });
  assert(res.status === 400, `Expected 400, got ${res.status}`);
});

test('POST /events with unknown event type returns 200 (forward compatible)', async () => {
  const res = await fetch(`${BASE}/events`, {
    method: 'POST',
    headers: systemHeaders,
    body: JSON.stringify({
      event: 'future.unknown.event',
      source: 'visibility-analytics',
      timestamp: new Date().toISOString(),
      data: { foo: 'bar' },
    }),
  });
  assert(res.ok, `Expected 200, got ${res.status}`);
});

test('GET /api/affiliate/stats without a session returns 401', async () => {
  const res = await fetch(`${BASE}/api/affiliate/stats?code=test-partner`);
  assert(res.status === 401, `Expected 401, got ${res.status}`);
});

test('GET /api/affiliate/stats with a session returns data', async () => {
  const res = await fetch(`${BASE}/api/affiliate/stats`, {
    headers: { Authorization: `Bearer ${affiliateSession('test-partner', 'partner@example.com')}` },
  });
  assert(res.ok, `Expected 200, got ${res.status}`);
  const body = await res.json();
  assert(body.ok === true, 'Expected ok: true');
  assert(body.data.code === 'test-partner', 'Code mismatch');
});

test('GET /api/campaigns without an admin token returns 401', async () => {
  const res = await fetch(`${BASE}/api/campaigns`);
  assert(res.status === 401, `Expected 401, got ${res.status}`);
});

test('GET /api/campaigns returns list', async () => {
  const res = await fetch(`${BASE}/api/campaigns`, {
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  assert(res.ok, `Expected 200, got ${res.status}`);
  const body = await res.json();
  assert(body.ok === true, 'Expected ok: true');
  assert(Array.isArray(body.data.campaigns), 'Should return campaigns array');
});

test('POST /api/affiliate/apply creates application', async () => {
  const res = await fetch(`${BASE}/api/affiliate/apply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: `smoke-test-${Date.now()}@example.com`,
      name: `Smoke Test ${Date.now()}`,
      website: 'https://example.com',
    }),
  });
  assert(res.status === 201, `Expected 201, got ${res.status}`);
  const body = await res.json();
  assert(body.ok === true, 'Expected ok: true');
  assert(body.data.status === 'pending', 'Should be pending');
});

test('GET /r/nonexistent redirects with fallback', async () => {
  const res = await fetch(`${BASE}/r/nonexistent-slug`, { redirect: 'manual' });
  assert(res.status === 302, `Expected 302, got ${res.status}`);
});

test('GET /nonexistent returns 404', async () => {
  const res = await fetch(`${BASE}/this-does-not-exist`);
  assert(res.status === 404, `Expected 404, got ${res.status}`);
});

test('OPTIONS / returns CORS headers', async () => {
  const res = await fetch(`${BASE}/`, { method: 'OPTIONS' });
  assert(res.status === 204, `Expected 204, got ${res.status}`);
  const origin = res.headers.get('Access-Control-Allow-Origin');
  assert(origin === 'https://visibility.clodo.dev', `Unexpected CORS origin: ${origin}`);
});

// Run
run();

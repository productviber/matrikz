/** scripts/glitr-push-contacts.mjs, run for real against a stand-in site and worker. */
import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../scripts/glitr-push-contacts.mjs', import.meta.url));
const ROWS = [
  { id: '1', name: 'G R T Jewellers Pvt Ltd', city: 'Chennai', st: 'Tamil Nadu', email: 'a@example.com' },
  { id: '2', name: 'No Page Gold', city: 'Chennai', st: 'Tamil Nadu', email: 'b@example.com' },
  { id: '3', name: 'Third Gold', city: 'Chennai', st: 'Tamil Nadu', email: 'c@example.com' },
];
let server: Server;
let base: string;
let dir: string;
let events: any[];
let answer: Record<string, unknown>;
let pageStatus: (url: string) => number;

beforeEach(async () => {
  events = [];
  answer = { status: 'prospect', enrolled: 1 };
  pageStatus = (url) => (url.includes('bis-2') ? 404 : 200);
  dir = mkdtempSync(join(tmpdir(), 'glitr-push-'));
  writeFileSync(join(dir, 'clean.json'), JSON.stringify(ROWS));
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.method === 'GET') { res.statusCode = pageStatus(req.url!); res.end(); return; }
      events.push(JSON.parse(body));
      res.end(JSON.stringify({ ok: true, data: answer }));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });

const run = (...extra: string[]) => new Promise<{ code: number; out: string }>((done) => {
  execFile(process.execPath, [SCRIPT, '--file', join(dir, 'clean.json'), '--apply', ...extra],
    { env: { ...process.env, GLITR_EVENT_KEY: 'k', GLITR_API: base, GLITR_SITE: base } },
    (err, stdout, stderr) => done({ code: err ? Number(err.code) : 0, out: stdout + stderr }));
});
const record = () => (existsSync(join(dir, 'pushed.json')) ? JSON.parse(readFileSync(join(dir, 'pushed.json'), 'utf8')) : []);

it('pushes each shop whose page exists, with that page in the event, and remembers it', async () => {
  const first = await run();
  expect(first.code, first.out).toBe(0);
  expect(events.map((e) => [e.id, e.data.email, e.data.listingUrl])).toEqual([
    ['claim-1', 'a@example.com', `${base}/hallmark-jewellers/tamil-nadu/chennai/grt-jewellers-bis-1/`],
    ['claim-3', 'c@example.com', `${base}/hallmark-jewellers/tamil-nadu/chennai/third-gold-bis-3/`],
  ]);
  expect(record()).toEqual(['a@example.com', 'c@example.com']);
  await run();
  expect(events).toHaveLength(2);
});

it.each(['brand_not_active', 'no_active_series'])('stops, and records nobody, when the worker says %s', async (reason) => {
  answer = { status: 'prospect', enrolled: 0, reason };
  const result = await run();
  expect(result.code).toBe(1);
  expect(result.out).toContain('Stopped:');
  expect(events).toHaveLength(1);
  expect(record()).toEqual([]);
});

it('moves past someone the worker will not email', async () => {
  answer = { status: 'lead', enrolled: 0, reason: 'already_claimed' };
  const result = await run();
  expect(result.out).toContain('2 of those will not be emailed: already_claimed.');
  expect(record()).toEqual(['a@example.com', 'c@example.com']);
});

// A site that will not answer is not a shop without a page. Returning a bare
// false for both once reported 8,308 live listings as missing, so these two
// pin the difference down.
it('leaves a shop alone when the site will not say, and stops rather than guess', async () => {
  pageStatus = () => 429;
  const run1 = await run('--page-retries', '0', '--unknown-limit', '2');

  // Nothing is pushed, nothing is recorded, and the run says why it gave up.
  expect(events).toEqual([]);
  expect(record()).toEqual([]);
  expect(run1.out).toContain('could not be checked');
  expect(run1.out).toMatch(/stopped answering \(HTTP 429\)/);
  expect(run1.out).toContain('Nothing is wrong with the list');
  // The summary names both kinds; what matters is that none was called missing.
  expect(run1.out).toContain('0 have no page');
  expect(run1.code).toBe(1);

  // Once it answers again, the same shops go through: none was written off.
  pageStatus = () => 200;
  const run2 = await run('--page-retries', '0', '--unknown-limit', '2');
  expect(run2.code, run2.out).toBe(0);
  expect(events.map((e) => e.data.email)).toEqual(['a@example.com', 'b@example.com', 'c@example.com']);
});

it('retries a wobble and pushes the shop anyway', async () => {
  let hits = 0;
  pageStatus = (url) => (url.includes('bis-1') && ++hits <= 2 ? 503 : 200);
  const res = await run();
  expect(res.code, res.out).toBe(0);
  expect(hits).toBeGreaterThan(2);
  expect(events.map((e) => e.data.email)).toContain('a@example.com');
  expect(res.out).not.toContain('could not be checked');
});

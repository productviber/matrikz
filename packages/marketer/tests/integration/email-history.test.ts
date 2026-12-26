/**
 * Copying past results to the Copilot in visibility-analytics.
 *
 * `../fixtures/analytics-history.json` is the agreement between the two repos.
 * visibility-analytics keeps the same file (tests/fixtures/marketing-history.json)
 * and feeds it to its real endpoint. If a change here alters it, copy it there and run
 * that test too.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import worker from '../../src/index';
import { PEOPLE_PER_PAGE } from '../../src/lib/email/copy-results';
import { createMockCtx, makeRequest } from '../helpers';
import { createRealDb, type RealDb } from '../real-db';

const COLD = 8;
const SENT_AT = 1767225600;

let db: RealDb;
let env: any;
let received: Array<{ url: string; headers: Headers; body: any }>;
/** Stands in for visibility-analytics. */
let analytics: (people: any[]) => Response;

beforeAll(async () => { db = await createRealDb(); }, 60_000);
afterAll(async () => { await db?.dispose(); });
beforeEach(async () => {
  for (const table of ['email_sends', 'marketing_contacts', 'suppression_list']) await db.run(`DELETE FROM ${table}`);
  received = [];
  analytics = (people) => Response.json({ ok: true, people: people.length, matched: people.length, updated: people.length });
  env = db.env({
    ADMIN_TOKEN: 'admin-token', SYSTEM_TOKEN: 'system-token', WEBHOOK_SIGNING_SECRET: 'webhook-secret', WEBHOOK_TOKEN: 'hook-token',
    AFFILIATE_AUTH_SECRET: 'affiliate-secret', INTERNAL_SECRET: 'general-secret', ANALYTICS_REPORT_SECRET: 'reports-secret',
    ANALYTICS: {
      async fetch(url: string, init: RequestInit) {
        const body = JSON.parse(String(init.body));
        received.push({ url, headers: new Headers(init.headers), body });
        return analytics(body.data.people);
      },
    },
  } as any);
});

async function call(method: string, path: string, body?: unknown, token = 'admin-token') {
  const response = await worker.fetch(makeRequest(method, path, body, { Authorization: `Bearer ${token}` }), env, createMockCtx());
  return { status: response.status, body: await response.json() as any };
}
const copy = (cursor: string | null = null, token?: string) => call('POST', '/api/admin/emails/history/copy', { cursor }, token);
const copiedAt = async (brand = 'visibility') => (await call('GET', `/api/admin/brands/${brand}/results`)).body.data.copiedAt;

async function sentEmail(email: string, fields: Record<string, unknown> = {}, sequence = COLD) {
  const [step] = await db.all<{ id: number }>(`SELECT id FROM email_steps WHERE sequence_id = ? ORDER BY step_order LIMIT 1`, sequence);
  const row = { contact_email: email, sequence_id: sequence, step_id: step.id, status: 'sent', scheduled_at: SENT_AT, sent_at: SENT_AT, ...fields };
  const columns = Object.keys(row);
  await db.run(`INSERT INTO email_sends (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, ...Object.values(row));
}
const stop = (email: string, reason: string, at: number) =>
  db.run(`INSERT INTO suppression_list (email, reason, source, created_at) VALUES (?, ?, 'admin', ?)`, email, reason, at);

describe('copying past results to the Copilot', () => {
  it('matches the format visibility-analytics is tested against', async () => {
    const arrived = { delivered_at: SENT_AT + 60 };
    await sentEmail('quiet@example.com', arrived);
    await sentEmail('opened@example.com', { ...arrived, opened_at: SENT_AT + 3600 });
    // Several emails to one person are one line, with the first time of each thing.
    await sentEmail('opened@example.com', { sent_at: SENT_AT + 9000, opened_at: SENT_AT + 9999 });
    await sentEmail('clicked@example.com', { ...arrived, opened_at: SENT_AT + 3600, clicked_at: SENT_AT + 3660 });
    await sentEmail('left@example.com', { ...arrived, opened_at: SENT_AT + 3600, unsubscribe_clicked_at: SENT_AT + 3690 });
    await stop('Left@example.com', 'unsubscribed', SENT_AT + 3700);
    await sentEmail('bounced@example.com', { bounced_at: SENT_AT + 60 });
    await stop('bounced@example.com', 'hard_bounce', SENT_AT + 100);

    expect(await copy()).toMatchObject({ status: 200, body: { data: { cursor: null, people: 5, matched: 5 } } });
    expect(received).toHaveLength(1);
    expect(received[0].url).toBe('https://analytics/api/events');
    expect(received[0].headers.get('x-internal-secret')).toBe('reports-secret');
    await expect(`${JSON.stringify(received[0].body, null, 2)}\n`).toMatchFileSnapshot('../fixtures/analytics-history.json');
  });

  it('covers only cold emails that left, and only Visibility’s', async () => {
    const [welcome] = await db.all<{ id: number }>(`SELECT id FROM email_sequences WHERE trigger_event = 'user.signup' LIMIT 1`);
    await sentEmail('cold@example.com');
    await sentEmail('customer@example.com', {}, welcome.id);
    await sentEmail('waiting@example.com', { status: 'scheduled', sent_at: null });
    await sentEmail('failed@example.com', { status: 'failed', sent_at: null });
    await copy();
    expect(received[0].body.data.people.map((person: any) => person.email)).toEqual(['cold@example.com']);

    await db.run(`UPDATE email_sequences SET brand = 'other' WHERE id = ?`, COLD);
    try {
      expect((await copy()).body.data).toEqual({ cursor: null, people: 0, matched: 0, updated: 0 });
      expect(received).toHaveLength(1);
    } finally {
      await db.run(`UPDATE email_sequences SET brand = 'visibility' WHERE id = ?`, COLD);
    }
  });

  it('covers everyone once, and changes nothing here', async () => {
    const emails = Array.from({ length: PEOPLE_PER_PAGE + 1 }, (_, index) => `p${String(index).padStart(4, '0')}@example.com`);
    for (const email of emails) await sentEmail(email);
    const before = await db.all(`SELECT * FROM email_sends ORDER BY id`);

    const first = (await copy()).body.data;
    expect(first).toMatchObject({ cursor: emails[PEOPLE_PER_PAGE - 1], people: PEOPLE_PER_PAGE });
    expect(await copiedAt()).toBeNull();
    expect((await copy(first.cursor)).body.data).toMatchObject({ cursor: null, people: 1 });
    expect(received.flatMap(({ body }) => body.data.people.map((person: any) => person.email))).toEqual(emails);
    expect(await copiedAt()).toEqual(expect.any(String));
    expect(await db.all(`SELECT * FROM email_sends ORDER BY id`)).toEqual(before);
  });

  it.each([
    ['refuses', () => new Response('{}', { status: 403 }), /refused the results \(error 403\)/],
    ['is busy', () => new Response('{}', { status: 429 }), /Wait a minute/],
    ['does not answer', () => { throw new Error('gone'); }, /did not answer/],
  ])('says so when the Copilot %s, and does not count as done', async (_name, response, message) => {
    await sentEmail('a@example.com');
    analytics = response;
    const { status, body } = await copy();
    expect([status, body.error]).toEqual([400, expect.stringMatching(message)]);
    expect(await copiedAt()).toBeNull();
    // A refusal here must not hold back the reports of new results.
    expect(await env.KV_MARKETING.get('analytics:circuit:default')).toBeNull();
    expect(await db.all(`SELECT * FROM telemetry_fallback_queue`)).toEqual([]);
  });

  it('needs the admin key', async () => {
    expect((await copy(null, 'wrong')).status).toBe(401);
    expect(received).toEqual([]);
  });

  it('is offered only for the brand the Copilot covers', async () => {
    expect((await call('POST', '/api/admin/brands', { slug: 'beeline', name: 'Beeline' })).status).toBe(201);
    expect(await copiedAt('beeline')).toBeUndefined();
    await db.run(`DELETE FROM brands WHERE slug = 'beeline'`);
  });
});

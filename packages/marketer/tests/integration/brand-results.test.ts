/// <reference types="vite/client" />
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../src/index';
import { createMockCtx, makeRequest } from '../helpers';
import { createRealDb, type RealDb } from '../real-db';

const [REPAIR, UNSUBSCRIBE_CLICKS] = Object.values(import.meta.glob<string>(
  ['../../migrations/0025_email_outcomes.sql', '../../migrations/0026_unsubscribe_clicks.sql'],
  { query: '?raw', import: 'default', eager: true },
));
/** The correction in a migration, without the columns it adds. */
const correctionIn = (migration: string) => migration.slice(migration.indexOf('UPDATE email_sends')).replace(/;\s*$/, '');
const DAY = 86_400;
const COLD = 8;
const nowSeconds = () => Math.floor(Date.now() / 1000);

let db: RealDb;
let env: any;
/** Stands in for Brevo's log. */
let brevoLog: (params: URLSearchParams) => Response;
let asked: URLSearchParams[];
/** Which provider key each read of Brevo's log was made with. */
let askedKeys: string[];

beforeAll(async () => { db = await createRealDb(); }, 60_000);
afterAll(async () => { await db?.dispose(); });
beforeEach(async () => {
  for (const table of ['email_sends', 'marketing_contacts', 'brand_contacts', 'suppression_list']) await db.run(`DELETE FROM ${table}`);
  env = db.env({
    ADMIN_TOKEN: 'admin-token', SYSTEM_TOKEN: 'system-token', WEBHOOK_SIGNING_SECRET: 'webhook-secret', WEBHOOK_TOKEN: 'hook-token',
    AFFILIATE_AUTH_SECRET: 'affiliate-secret', EMAIL_PROVIDER: 'brevo', EMAIL_API_KEY: 'provider-key',
  } as any);
  asked = [];
  askedKeys = [];
  brevoLog = () => Response.json({ code: 'document_not_found', message: 'none' }, { status: 400 });
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname !== '/v3/smtp/statistics/events') return Response.json({});
    asked.push(url.searchParams);
    askedKeys.push(String(new Headers(init?.headers).get('api-key')));
    return brevoLog(url.searchParams);
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

async function call(method: string, path: string, body?: unknown, token = 'admin-token') {
  const response = await worker.fetch(makeRequest(method, path, body, { Authorization: `Bearer ${token}` }), env, createMockCtx());
  return { status: response.status, body: await response.json() as any };
}
const results = async (query = '', brand = 'visibility') => (await call('GET', `/api/admin/brands/${brand}/results${query}`)).body.data;
const report = (event: string, email: string, extra: Record<string, unknown>) =>
  call('POST', '/webhooks/brevo', { event, email, ts_event: nowSeconds(), ...extra }, 'hook-token');

/** An email that left, as a row. Returns its id. */
async function sentEmail(email: string, fields: Record<string, unknown> = {}, sequence = COLD): Promise<number> {
  const [step] = await db.all<{ id: number }>(`SELECT id FROM email_steps WHERE sequence_id = ? ORDER BY step_order LIMIT 1`, sequence);
  const row: Record<string, unknown> = {
    contact_email: email, sequence_id: sequence, step_id: step.id, status: 'sent', scheduled_at: nowSeconds() - 3 * DAY, sent_at: nowSeconds() - 3 * DAY, ...fields,
  };
  const columns = Object.keys(row);
  const [{ id }] = await db.all<{ id: number }>(
    `INSERT INTO email_sends (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) RETURNING id`, ...Object.values(row));
  return id;
}
const contact = (email: string, status: string, source: string, convertedAt: number | null = null) =>
  db.run(`INSERT INTO marketing_contacts (email, status, source, converted_at) VALUES (?, ?, ?, ?)`, email, status, source, convertedAt);
const rowOf = async (id: number) => (await db.all<any>(`SELECT * FROM email_sends WHERE id = ?`, id))[0];

describe('results', () => {
  it('count what happened, and keep "no report" apart from "not opened"', async () => {
    const at = nowSeconds() - DAY;
    await sentEmail('a@x.test', { delivered_at: at });
    await sentEmail('b@x.test', { delivered_at: at, opened_at: at });
    // An open or click proves it arrived, whatever came before.
    await sentEmail('c@x.test', { bounced_at: at, clicked_at: at });
    await sentEmail('d@x.test', { bounced_at: at });
    await sentEmail('e@x.test');
    await sentEmail('f@x.test', { sent_at: nowSeconds() - 60 });
    await sentEmail('g@x.test', { status: 'scheduled', sent_at: null });
    await sentEmail('h@x.test', { status: 'failed', sent_at: null, error: 'Brevo API error 400' });

    const data = await results();
    expect(data).toMatchObject({ people: 6, unreported: 1, repliesCounted: false, historyLoaded: false });
    expect(data.totals).toEqual({ sent: 6, arrived: 3, refused: 1, opened: 2, clicked: 1, replied: 0 });
    expect(data.series).toHaveLength(1);
    expect(data.series[0]).toMatchObject({ id: COLD, people: 6, emails: [{ key: 'cold-outreach-step1', sent: 6 }] });
  });

  it('count someone once, and only in the period asked for', async () => {
    await sentEmail('a@x.test', { sent_at: nowSeconds() - 200 * DAY });
    await sentEmail('a@x.test');
    await sentEmail('b@x.test', { sent_at: nowSeconds() - 200 * DAY });
    expect(await results()).toMatchObject({ people: 2, totals: { sent: 3 } });
    expect(await results('?days=90')).toMatchObject({ people: 1, totals: { sent: 1 } });
  });

  it('count people who joined after being emailed, not those already known', async () => {
    await contact('won@x.test', 'customer', 'outbound', nowSeconds());
    await contact('lead@x.test', 'lead', 'outbound');
    await contact('still@x.test', 'prospect', 'outbound');
    await contact('engaged@x.test', 'engaged', 'outbound');
    await contact('former@x.test', 'churned', 'organic');
    await contact('bought@x.test', 'customer', 'direct', nowSeconds());
    await contact('before@x.test', 'customer', 'direct', nowSeconds() - 10 * DAY);
    for (const name of ['won', 'lead', 'still', 'engaged', 'former']) await sentEmail(`${name}@x.test`);
    const [welcome] = await db.all<{ id: number }>(`SELECT id FROM email_sequences WHERE trigger_event = 'user.signup' LIMIT 1`);
    for (const name of ['bought', 'before']) await sentEmail(`${name}@x.test`, {}, welcome.id);
    expect(await results()).toMatchObject({ people: 7, joined: 3 });
  });

  it('count people who joined from a company after it was emailed', async () => {
    const before = nowSeconds() - 5 * DAY;
    const joiner = (email: string, status: string, seenAt: number) =>
      db.run(`INSERT INTO marketing_contacts (email, status, source, first_seen_at) VALUES (?, ?, 'direct', ?)`, email, status, seenAt);
    for (const email of ['info@acme.test', 'sales@acme.test', 'info@early.test', 'someone@gmail.com']) await sentEmail(email);
    await sentEmail('info@refused.test', { bounced_at: nowSeconds() });
    await joiner('owner@acme.test', 'customer', nowSeconds());
    await joiner('intern@acme.test', 'prospect', nowSeconds());
    await joiner('owner@early.test', 'customer', before);
    await joiner('owner@refused.test', 'customer', nowSeconds());
    await joiner('owner@elsewhere.test', 'customer', nowSeconds());
    await joiner('stranger@gmail.com', 'customer', nowSeconds());
    // Being welcomed afterwards is not the same as having been emailed first.
    const [welcome] = await db.all<{ id: number }>(`SELECT id FROM email_sequences WHERE trigger_event = 'user.signup' LIMIT 1`);
    await sentEmail('owner@acme.test', { sent_at: nowSeconds() + 60 }, welcome.id);
    expect(await results()).toMatchObject({ joined: 0, colleaguesJoined: 1 });
  });

  it('are kept apart by brand, and count who opted out', async () => {
    await sentEmail('a@x.test');
    await db.run(`INSERT INTO suppression_list (email, reason, source) VALUES ('a@x.test', 'unsubscribed', 'user_request')`);
    expect((await results()).optedOut).toBe(1);
    expect((await call('POST', '/api/admin/brands', { slug: 'beeline', name: 'Beeline' })).status).toBe(201);
    expect(await results('', 'beeline')).toMatchObject({ people: 0, optedOut: 0, totals: { sent: 0 }, series: [] });
    await db.run(`DELETE FROM brands WHERE slug = 'beeline'`);
  });

  it('need the admin key', async () => {
    expect((await call('GET', '/api/admin/brands/visibility/results', undefined, 'wrong')).status).toBe(401);
    expect((await call('POST', '/api/admin/emails/history', {}, 'wrong')).status).toBe(401);
  });
});

describe("Brevo's reports", () => {
  it('say which emails arrived and which were refused', async () => {
    const arrived = await sentEmail('a@x.test', { brevo_message_id: '<a@brevo>' });
    const refused = await sentEmail('b@x.test');
    await report('delivered', 'A@x.test', { 'message-id': '<a@brevo>' });
    await report('soft_bounce', 'b@x.test', { tags: [`send:${refused}`] });
    expect((await rowOf(arrived)).delivered_at).toBeGreaterThan(0);
    expect(await rowOf(refused)).toMatchObject({ delivered_at: null, bounced_at: expect.any(Number), status: 'sent' });
  });

  it('do not take a click on Unsubscribe for interest', async () => {
    const id = await sentEmail('a@x.test');
    const next = await sentEmail('a@x.test', { status: 'scheduled', sent_at: null, scheduled_at: nowSeconds() + 4 * DAY });
    await contact('a@x.test', 'prospect', 'outbound');
    const planned = await rowOf(next);
    await report('click', 'a@x.test', { tags: [`send:${id}`], link: 'https://visibility.clodo.dev/unsubscribe?email=a%40x.test' });
    expect(await rowOf(id)).toMatchObject({ clicked_at: null, opened_at: null, unsubscribe_clicked_at: expect.any(Number) });
    expect(await rowOf(next)).toEqual(planned);
    expect((await db.all<any>(`SELECT status FROM marketing_contacts`))[0].status).toBe('prospect');
    expect((await results()).totals).toMatchObject({ arrived: 1, opened: 0, clicked: 0 });

    await report('click', 'a@x.test', { tags: [`send:${id}`], link: 'https://visibility.clodo.dev/audit?url=x.test&utm_source=outbound' });
    expect((await results()).totals).toMatchObject({ arrived: 1, clicked: 1 });
  });

  it('are not credited to a different email to the same person', async () => {
    const id = await sentEmail('a@x.test');
    await report('delivered', 'a@x.test', { 'message-id': '<a-test-send@brevo>' });
    await report('delivered', 'someone-else@x.test', { tags: [`send:${id}`] });
    expect((await rowOf(id)).delivered_at).toBeNull();
  });
});

describe('loading past results', () => {
  async function loadAll(): Promise<{ pages: number; found: number }> {
    let cursor: string | null = null;
    let found = 0;
    for (let pages = 1; pages <= 60; pages++) {
      const { status, body } = await call('POST', '/api/admin/emails/history', { cursor });
      expect(status).toBe(200);
      found += body.data.found;
      cursor = body.data.cursor;
      if (!cursor) return { pages, found };
    }
    throw new Error('never finished');
  }
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

  it('covers every day once, in ranges Brevo accepts, back to the first email', async () => {
    await sentEmail('a@x.test', { sent_at: nowSeconds() - 200 * DAY });
    const { pages } = await loadAll();
    expect(pages).toBe(3 * 7);
    const ranges = asked.filter((params) => params.get('event') === 'delivered').map((params) => [params.get('startDate')!, params.get('endDate')!]);
    expect(ranges[0][1]).toBe(iso(nowSeconds()).slice(0, 10));
    expect(ranges[2][0]).toBe(iso(nowSeconds() - 200 * DAY).slice(0, 10));
    ranges.forEach(([start, end], index) => {
      expect((Date.parse(end) - Date.parse(start)) / 86_400_000).toBeLessThan(90);
      if (index > 0) expect(Date.parse(ranges[index - 1][0]) - Date.parse(end)).toBe(86_400_000);
    });
    expect((await results()).historyLoaded).toBe(true);
  });

  it('finds emails by our tag or by message id, reads every page, and is safe to repeat', async () => {
    const sentAt = nowSeconds() - 5 * DAY;
    const tagged = await sentEmail('a@x.test', { sent_at: sentAt });
    const older = await sentEmail('b@x.test', { sent_at: sentAt, brevo_message_id: '<b@brevo>' });
    const live = await sentEmail('c@x.test', { sent_at: sentAt, opened_at: sentAt + 60, open_count: 4 });
    await contact('a@x.test', 'prospect', 'outbound');
    const opens = [
      { email: 'a@x.test', tag: `["send:${tagged}","tpl:x"]`, messageId: '<unknown>', date: iso(sentAt + 900) },
      { email: 'A@x.test', tag: `send:${tagged}`, messageId: '<unknown>', date: iso(sentAt + 300) },
      { email: 'c@x.test', tag: `send:${live}`, date: iso(sentAt + 600) },
      { email: 'stranger@x.test', tag: `send:${tagged}`, date: iso(sentAt + 1) },
    ];
    // A full first page, so that the emails that matter are on the second.
    const filler = Array.from({ length: 2500 }, (_, index) => ({ email: 'n@x.test', messageId: `<n${index}>`, date: iso(sentAt) }));
    brevoLog = (params) => {
      const lists: Record<string, unknown[]> = {
        opened: [...filler, ...opens],
        delivered: [{ email: 'b@x.test', messageId: '<b@brevo>', date: iso(sentAt + 5) }],
      };
      const from = Number(params.get('offset'));
      return Response.json({ events: (lists[params.get('event')!] ?? []).slice(from, from + Number(params.get('limit'))) });
    };

    const before = await db.all(`SELECT id, status, scheduled_at, sent_at, error FROM email_sends ORDER BY id`);
    expect((await loadAll()).found).toBe(3);
    const loaded = await db.all(`SELECT * FROM email_sends ORDER BY id`);
    await loadAll();
    expect(await db.all(`SELECT * FROM email_sends ORDER BY id`)).toEqual(loaded);

    expect(await rowOf(tagged)).toMatchObject({ opened_at: sentAt + 300, open_count: 1 });
    expect(await rowOf(older)).toMatchObject({ delivered_at: sentAt + 5 });
    expect(await rowOf(live)).toMatchObject({ opened_at: sentAt + 60, open_count: 4 });
    expect(await db.all(`SELECT id, status, scheduled_at, sent_at, error FROM email_sends ORDER BY id`)).toEqual(before);
    expect((await db.all<any>(`SELECT status FROM marketing_contacts`))[0].status).toBe('prospect');
  });

  it('keeps clicks on Unsubscribe apart from the rest', async () => {
    const sentAt = nowSeconds() - 5 * DAY;
    const [left, read] = [await sentEmail('a@x.test', { sent_at: sentAt }), await sentEmail('b@x.test', { sent_at: sentAt })];
    brevoLog = (params) => Response.json({ events: params.get('event') !== 'clicks' ? [] : [
      { email: 'a@x.test', tag: `send:${left}`, date: iso(sentAt + 60), link: 'https://visibility.clodo.dev/unsubscribe?email=a%40x.test' },
      { email: 'b@x.test', tag: `send:${read}`, date: iso(sentAt + 60), link: 'https://visibility.clodo.dev/audit?url=x.test' },
    ] });
    expect((await loadAll()).found).toBe(2);
    expect(await rowOf(left)).toMatchObject({ clicked_at: null, unsubscribe_clicked_at: sentAt + 60 });
    expect(await rowOf(read)).toMatchObject({ clicked_at: sentAt + 60, unsubscribe_clicked_at: null });
  });

  it('passes on what Brevo says when it refuses, and does not count as done', async () => {
    await sentEmail('a@x.test');
    brevoLog = () => Response.json({ code: 'unauthorized', message: 'unrecognised IP address' }, { status: 401 });
    const { status, body } = await call('POST', '/api/admin/emails/history', {});
    expect(status).toBe(400);
    expect(body.error).toBe('Brevo refused: unrecognised IP address');
    expect((await results()).historyLoaded).toBe(false);
    expect((await call('POST', '/api/admin/emails/history', { cursor: '2026-99-99.0.0' })).status).toBe(400);
  });
});

it('the migration corrects emails that were sent but marked failed, and only those', async () => {
  const lost = { status: 'failed', error: 'D1_ERROR: no such column: message_id: SQLITE_ERROR', scheduled_at: 1_780_000_000 };
  const undated = await sentEmail('a@x.test', { ...lost, sent_at: null });
  const dated = await sentEmail('b@x.test', { ...lost, sent_at: 1_780_000_500 });
  const real = await sentEmail('c@x.test', { status: 'failed', error: 'Brevo API error 400', sent_at: null });
  await db.run(correctionIn(REPAIR));
  expect(await rowOf(undated)).toMatchObject({ status: 'sent', sent_at: 1_780_000_000, error: lost.error });
  expect(await rowOf(dated)).toMatchObject({ status: 'sent', sent_at: 1_780_000_500 });
  expect(await rowOf(real)).toMatchObject({ status: 'failed', sent_at: null });
});

it('the migration moves the clicks on cold emails, which could only be on Unsubscribe', async () => {
  const [welcome] = await db.all<{ id: number }>(`SELECT id FROM email_sequences WHERE trigger_event = 'user.signup' LIMIT 1`);
  const cold = await sentEmail('a@x.test', { clicked_at: 1_780_000_000, click_count: 2 });
  const other = await sentEmail('b@x.test', { clicked_at: 1_780_000_000, click_count: 2 }, welcome.id);
  await db.run(correctionIn(UNSUBSCRIBE_CLICKS));
  expect(await rowOf(cold)).toMatchObject({ clicked_at: null, click_count: 0, unsubscribe_clicked_at: 1_780_000_000 });
  expect(await rowOf(other)).toMatchObject({ clicked_at: 1_780_000_000, click_count: 2, unsubscribe_clicked_at: null });
});

describe("reading a brand's own provider account", () => {
  /** Beeline sends on its own key, so its results are in its own Brevo log. */
  async function beelineSend(email: string) {
    await db.run(
      `INSERT OR IGNORE INTO email_sequences (id, brand, name, trigger_event, is_active) VALUES (900, 'beeline', 'Welcome', 'user.signup', 1)`,
    );
    await db.run(`INSERT OR IGNORE INTO email_steps (id, sequence_id, step_order, template_key, subject) VALUES (900, 900, 1, 'welcome', 'Hi')`);
    await db.run(
      `INSERT INTO email_sends (contact_email, sequence_id, step_id, status, scheduled_at, sent_at)
       VALUES (?, 900, 900, 'sent', ?, ?)`,
      email, nowSeconds() - 2 * DAY, nowSeconds() - 2 * DAY,
    );
  }

  it('reads it with the brand\'s own key, not the shared one', async () => {
    env.EMAIL_API_KEY_BEELINE = 'beeline-own-key';
    await beelineSend('owner@beeline.test');
    const { status } = await call('POST', '/api/admin/emails/history', { brand: 'beeline' });
    expect(status).toBe(200);
    expect(askedKeys.length).toBeGreaterThan(0);
    expect([...new Set(askedKeys)]).toEqual(['beeline-own-key']);
  });

  it('still reads Visibility with the shared key when no brand is named', async () => {
    env.EMAIL_API_KEY_BEELINE = 'beeline-own-key';
    await sentEmail('a@x.test', { sent_at: nowSeconds() - 2 * DAY });
    expect((await call('POST', '/api/admin/emails/history', {})).status).toBe(200);
    expect([...new Set(askedKeys)]).toEqual(['provider-key']);
  });

  it('reads back only to the brand\'s first send, not the whole table\'s', async () => {
    // Visibility sent long ago; Beeline sent two days ago. Beeline's read must
    // not walk back through two hundred days of someone else's history.
    await sentEmail('old@x.test', { sent_at: nowSeconds() - 200 * DAY });
    env.EMAIL_API_KEY_BEELINE = 'beeline-own-key';
    await beelineSend('owner@beeline.test');

    let cursor: string | null = null;
    let pages = 0;
    do {
      const { body } = await call('POST', '/api/admin/emails/history', { cursor, brand: 'beeline' });
      cursor = body.data.cursor;
      pages++;
    } while (cursor && pages < 60);
    // Seven logs, one range each: two days back needs no second range.
    expect(pages).toBe(7);
  });

  it('refuses a brand name that is not one', async () => {
    const bad = await call('POST', '/api/admin/emails/history', { brand: '../visibility' });
    // Falls back to Visibility rather than reaching for a key named after junk.
    expect(bad.status).toBe(200);
    expect([...new Set(askedKeys)]).not.toContain('undefined');
  });
});

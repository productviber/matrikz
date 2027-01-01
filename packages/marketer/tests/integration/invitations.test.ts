/**
 * Listing invitations, from the queue to the provider and back.
 *
 * The first 25 were sent within a minute at 05:30 in the morning, 6 bounced, and
 * nothing in the tool would have stopped the next 25. These pin down what does.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../src/index';
import { listActiveBrands } from '../../src/lib/brands';
import { processDueEmails } from '../../src/lib/email';
import { pickInvitations } from '../../src/lib/email/invitations';
import { createMockCtx } from '../helpers';
import { createRealDb, type RealDb } from '../real-db';

const INVITE = 'shop.listing_published';
const DAY = 86_400;
/** 14:00 on a Monday in India, half way through the day's invitations. */
const AFTERNOON = '2027-01-04T08:30:00Z';

let db: RealDb;
let env: any;
let sent: string[];
/** Everyone the provider was asked to write to, whatever it answered. */
let asked: string[];
/** What the provider answers instead of taking an email. */
let refuse: (email: string) => Response | null;
let mailServers: (domain: string) => unknown;
/** Runs after the provider has taken an email. */
let onSend: (email: string) => Promise<void> | void;
let key: string;
let series: number;
let step: number;
let n = 0;

const nowSeconds = () => Math.floor(Date.now() / 1000);
const call = async (method: string, path: string, body?: unknown, token = 'admin') => {
  const res = await worker.fetch(new Request(`https://test.workers.dev${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, createMockCtx());
  const parsed = await res.json() as any;
  expect(res.ok, `${method} ${path}: ${JSON.stringify(parsed)}`).toBe(true);
  return parsed.data;
};

const freshEnv = () => db.env({
  ADMIN_TOKEN: 'admin', WEBHOOK_TOKEN: 'hook', WEBHOOK_SIGNING_SECRET: 's', AFFILIATE_AUTH_SECRET: 's', EMAIL_PROVIDER: 'brevo', EMAIL_API_KEY: 'k',
  EMAIL_API_KEY_GLITR: 'k', UNSUBSCRIBE_HOSTS: 'mail.example.com', FROM_NAME: 'Alex', FROM_EMAIL: 'alex@example.com',
} as any);

beforeAll(async () => {
  db = await createRealDb();
  env = freshEnv();
  await call('POST', '/api/admin/brands', { slug: 'glitr', name: 'Glitr', senderName: 'Glitr', senderEmail: 'hello@example.com', homeUrl: 'https://glitr.example.com', unsubscribeBase: 'https://mail.example.com' });
  for (const [emailKey, name, trigger] of [['claim', 'Claim', INVITE], ['welcome', 'Welcome', 'user.signup']]) {
    await call('PUT', `/api/admin/brands/glitr/emails/${emailKey}`, { subject: 'Hello', html: '<p>Hello</p>' });
    const { id } = await call('POST', '/api/admin/brands/glitr/sequences', { name, event: trigger, steps: [{ emailKey, delayDays: 0 }] });
    await call('PUT', `/api/admin/brands/glitr/sequences/${id}`, { active: true });
    if (trigger === INVITE) series = id;
  }
  await call('PUT', '/api/admin/brands/glitr', { status: 'active' });
  key = (await call('POST', '/api/admin/brands/glitr/event-key')).key;
  step = (await db.all<{ id: number }>(`SELECT id FROM email_steps WHERE sequence_id = ?`, series))[0].id;
}, 60_000);
afterAll(async () => { await db?.dispose(); });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(AFTERNOON) });
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  for (const table of ['email_sends', 'brand_contacts', 'suppression_list']) await db.run(`DELETE FROM ${table}`);
  await db.run(`UPDATE brands SET daily_send_limit = 25 WHERE slug = 'glitr'`);
  env = freshEnv();
  sent = [];
  asked = [];
  refuse = () => null;
  mailServers = () => ({ Status: 0, Answer: [{ type: 15, data: '10 mx.example.com' }] });
  onSend = () => {};
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const { hostname, searchParams } = new URL(String(url));
    if (hostname === 'cloudflare-dns.com') return Response.json(mailServers(searchParams.get('name')!));
    const { email } = JSON.parse(String(init?.body)).to[0];
    asked.push(email);
    const refusal = refuse(email);
    if (refusal) return refusal;
    sent.push(email);
    await onSend(email);
    return Response.json({ messageId: `<${email}>` });
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** Invitations waiting for these addresses, the first one longest. */
async function waiting(emails: string[], mailbox?: string) {
  const list = JSON.stringify(emails);
  await db.run(`INSERT INTO brand_contacts (brand, email, status, metadata)
    SELECT 'glitr', value, 'prospect', json_patch(json_object('email', value), ?) FROM json_each(?)`, JSON.stringify(mailbox ? { mailbox } : {}), list);
  await db.run(`INSERT INTO email_sends (contact_email, sequence_id, step_id, status, scheduled_at)
    SELECT value, ?, ?, 'scheduled', ? + key FROM json_each(?) ORDER BY key`, series, step, 1000 + n, list);
  n += emails.length;
}
/** Invitations that went out before. */
async function past(emails: string[], at: number, outcome: 'delivered_at' | 'bounced_at' = 'delivered_at', mailbox?: string) {
  await waiting(emails, mailbox);
  await db.run(`UPDATE email_sends SET status = 'sent', sent_at = ?, ${outcome} = ? WHERE contact_email IN (SELECT value FROM json_each(?))`, at, at, JSON.stringify(emails));
}
const event = (name: string, email: string, data: Record<string, unknown> = {}) =>
  call('POST', '/api/brands/glitr/events', { event: name, id: `e-${++n}`, timestamp: new Date().toISOString(), data: { email, ...data } }, key);
const row = async (email: string) => (await db.all<any>(`SELECT * FROM email_sends WHERE contact_email = ?`, email))[0];
const listed = async (email: string) => (await db.all<any>(`SELECT reason, metadata ->> 'via' AS via, metadata ->> 'why' AS why FROM suppression_list WHERE email = ?`, email))[0];
const shops = (count: number, prefix = 'shop') => Array.from({ length: count }, (_, i) => `owner@${prefix}${String(i).padStart(2, '0')}.example`);
const run = (options?: { force?: boolean }, batch = 50) => processDueEmails(env, batch, options);

/** The database refuses statements that match, as it does when a connection drops. */
function breakDatabase(pattern: RegExp, when = () => true) {
  const real = env.DB;
  const lost = async () => { throw new Error('D1_ERROR: Network connection lost.'); };
  const broken = { bind: () => ({ run: lost, first: lost, all: lost }) };
  env = { ...env, DB: { prepare: (sql: string) => (pattern.test(sql) && when() ? broken : real.prepare(sql)), batch: (all: unknown[]) => real.batch(all) } };
}

/** Something else happens just before the database carries out a statement that matches. */
function meanwhile(pattern: RegExp, what: () => Promise<unknown>) {
  const real = env.DB;
  const late = (statement: any) => Object.fromEntries(['run', 'first', 'all'].map((how) => [how, async (...args: unknown[]) => { await what(); return statement[how](...args); }]));
  env = { ...env, DB: { prepare: (sql: string) => (pattern.test(sql) ? { bind: (...params: unknown[]) => late(real.prepare(sql).bind(...params)) } : real.prepare(sql)), batch: (all: unknown[]) => real.batch(all) } };
}

describe('which invitations go, and when', () => {
  it('sends a few at a time by day, and none at night', async () => {
    await waiting(shops(10));
    expect(await run()).toBe(3);
    vi.setSystemTime('2027-01-04T20:00:00Z');
    expect(await run()).toBe(0);
    vi.setSystemTime('2027-01-05T00:05:00Z'); // 05:35 in India, just into the new day's allowance
    expect(await run()).toBe(0);
    vi.setSystemTime('2027-01-05T04:30:00Z');
    expect(await run()).toBe(1);
    // The longest waiting first. Those of one run leave together, in any order.
    expect([...sent.slice(0, 3)].sort()).toEqual(shops(10).slice(0, 3));
    expect(sent[3]).toBe(shops(10)[3]);
  });

  it('sends to addresses known to exist first, and tries one unknown address in five', async () => {
    await waiting(shops(10, 'unknown'));
    await waiting(shops(12, 'known'), 'live');
    expect(await run({ force: true }, 3)).toBe(3);
    expect([...sent].sort()).toEqual(shops(12, 'known').slice(0, 3));
    // One run sends its emails in no fixed order, so what comes next is read from the choice itself.
    const glitr = (await listActiveBrands(env)).find((brand) => brand.slug === 'glitr')!;
    const next = await pickInvitations(env, glitr, nowSeconds(), { force: true, most: 7 });
    const emails = new Map((await db.all<any>(`SELECT id, contact_email FROM email_sends`)).map(({ id, contact_email }) => [id, contact_email]));
    expect(next.map((id) => /@([a-z]+)/.exec(emails.get(id))![1])).toEqual(['known', 'unknown', 'known', 'known', 'known', 'known', 'unknown']);
  });

  it('does not wait for known addresses when there are none', async () => {
    await waiting(shops(5));
    expect(await run({ force: true })).toBe(5);
  });

  it('writes to one address at a company, and to the next one three days later', async () => {
    const branches = ['a@chain.example', 'b@chain.example', 'c@chain.example'];
    await waiting([...branches, 'one.shop@gmail.com', 'two.shop@gmail.com']);
    expect(await run({ force: true })).toBe(3);
    expect(sent.sort()).toEqual(['a@chain.example', 'one.shop@gmail.com', 'two.shop@gmail.com']);
    vi.setSystemTime(Date.parse(AFTERNOON) + 2 * DAY * 1000);
    expect(await run({ force: true })).toBe(0);
    vi.setSystemTime(Date.parse(AFTERNOON) + 3 * DAY * 1000 + 1000);
    expect(await run({ force: true })).toBe(1);
    expect(sent.at(-1)).toBe('b@chain.example');
  });

  it('stops at the daily limit even when told to hurry, and counts other emails in it', async () => {
    await past(shops(24, 'earlier'), nowSeconds() - 3600);
    await waiting(shops(5));
    expect(await run({ force: true })).toBe(1);
    expect(await run({ force: true })).toBe(0);
  });

  it('stops at 50 a day for a brand that has set no limit', async () => {
    await call('PUT', '/api/admin/brands/glitr', { dailySendLimit: null });
    await past(shops(49, 'earlier'), nowSeconds() - 3600);
    await waiting(shops(5));
    expect(await run({ force: true })).toBe(1);
  });

  it('never keeps back a welcome email, however many invitations are in front of it', async () => {
    await waiting(shops(30));
    await event('user.signup', 'new.customer@gmail.com');
    await db.run(`UPDATE email_sends SET scheduled_at = 9999 WHERE contact_email = 'new.customer@gmail.com'`);
    await run(undefined, 3);
    expect(sent[0]).toBe('new.customer@gmail.com');
    // At night too: only invitations keep office hours.
    vi.setSystemTime('2027-01-04T20:00:00Z');
    sent = [];
    await event('user.signup', 'night.owl@gmail.com');
    vi.setSystemTime('2027-01-04T20:05:00Z');
    expect(await run()).toBe(1);
    expect(sent).toEqual(['night.owl@gmail.com']);
  });
});

describe('after too many bounces', () => {
  const twoDaysAgo = () => nowSeconds() - 2 * DAY;

  it('sends only to addresses known to exist', async () => {
    await past(shops(18, 'fine'), twoDaysAgo());
    await past(shops(2, 'gone'), twoDaysAgo(), 'bounced_at');
    await waiting(shops(3, 'unknown'));
    await waiting(shops(3, 'known'), 'live');
    expect(await run({ force: true })).toBe(3);
    expect(sent.sort()).toEqual(shops(3, 'known'));
    expect((await row('owner@unknown00.example')).status).toBe('scheduled');
  });

  it('sends to nobody once those bounce as well', async () => {
    await past(shops(18, 'fine'), twoDaysAgo(), 'delivered_at', 'live');
    await past(shops(2, 'gone'), twoDaysAgo(), 'bounced_at', 'live');
    await waiting(shops(3, 'known'), 'live');
    expect(await run({ force: true })).toBe(0);
  });

  it('does not take one closed mailbox for a pattern', async () => {
    await past(shops(9, 'fine'), twoDaysAgo(), 'delivered_at', 'live');
    await past(shops(1, 'gone'), twoDaysAgo(), 'bounced_at', 'live');
    await waiting(shops(3, 'known'), 'live');
    expect(await run({ force: true })).toBe(3);
  });
});

describe('an address that cannot take mail', () => {
  it('is refused when handed over, and listed only if it can never be right', async () => {
    mailServers = (domain) => (domain === 'lapsed.example' ? { Status: 0 } : { Status: 0, Answer: [{ type: 15, data: '10 mx.example.com' }] });
    expect(await event(INVITE, 'sam.jewels@gmail.co')).toMatchObject({ enrolled: 0, reason: 'bad_address', detail: 'misspelt: gmail.co, probably gmail.com' });
    expect(await event(INVITE, 'info@lapsed.example')).toMatchObject({ enrolled: 0, reason: 'bad_address', detail: 'lapsed.example has no mail server' });
    expect(await event(INVITE, 'gone@shop.example', { mailbox: 'dead' })).toMatchObject({ enrolled: 0, reason: 'bad_address' });
    expect(await event(INVITE, 'fine@shop.example')).toMatchObject({ enrolled: 1 });

    expect(await listed('sam.jewels@gmail.co')).toMatchObject({ reason: 'manual', via: 'address_check' });
    expect(await listed('gone@shop.example')).toMatchObject({ reason: 'manual', via: 'mailbox_check' });
    // The domain may get a mail server tomorrow, so it is looked up again next time.
    expect(await listed('info@lapsed.example')).toBeUndefined();
    expect(await db.all(`SELECT email FROM brand_contacts`)).toEqual([{ email: 'fine@shop.example' }]);
    expect(await event(INVITE, 'sam.jewels@gmail.co')).toMatchObject({ reason: 'do_not_contact' });
  });

  it('is caught before sending when it went wrong while waiting', async () => {
    await waiting(['info@lapsed.example', 'sam.jewels@gmail.co', 'fine@shop.example']);
    mailServers = (domain) => (domain === 'lapsed.example' ? { Status: 3 } : { Status: 0, Answer: [{ type: 15, data: '10 mx.example.com' }] });
    expect(await run({ force: true })).toBe(1);
    expect(sent).toEqual(['fine@shop.example']);
    expect(await row('info@lapsed.example')).toMatchObject({ status: 'cancelled', error: 'lapsed.example does not exist' });
    expect(await row('sam.jewels@gmail.co')).toMatchObject({ status: 'cancelled' });
    expect(await listed('info@lapsed.example')).toBeUndefined();
    expect(await listed('sam.jewels@gmail.co')).toBeDefined();
  });

  it('is not written off because a lookup failed', async () => {
    mailServers = () => ({ Status: 2 });
    await waiting(['fine@shop.example']);
    expect(await run({ force: true })).toBe(1);
  });

  it('still gets the welcome email it signed up for', async () => {
    mailServers = () => ({ Status: 0 });
    await event('user.signup', 'info@shop.example');
    vi.setSystemTime(Date.now() + 1000);
    expect(await run()).toBe(1);
  });

  it('is taken out of the queue once a mailbox check says so, and a good one moves up', async () => {
    await event(INVITE, 'first@one.example', { shopName: 'One' });
    await event(INVITE, 'second@two.example', { shopName: 'Two' });
    await event(INVITE, 'third@three.example', { shopName: 'Three' });
    expect(await event(INVITE, 'first@one.example', { mailbox: 'dead' })).toMatchObject({ reason: 'bad_address' });
    expect(await event(INVITE, 'third@three.example', { mailbox: 'live' })).toMatchObject({ enrolled: 0, reason: 'already_enrolled' });
    expect((await row('first@one.example')).status).toBe('cancelled');
    vi.setSystemTime(Date.now() + 1000);
    expect(await run({ force: true }, 1)).toBe(1);
    expect(sent).toEqual(['third@three.example']);
    // What was known about the shop is still there.
    const [{ metadata }] = await db.all<any>(`SELECT metadata FROM brand_contacts WHERE email = 'third@three.example'`);
    expect(JSON.parse(metadata)).toMatchObject({ shopName: 'Three', mailbox: 'live' });
  });
});

describe('sending each email exactly once', () => {
  it('two runs at the same moment do not both send it', async () => {
    await waiting(shops(8));
    const counts = await Promise.all([run({ force: true }), run({ force: true })]);
    expect(counts[0] + counts[1]).toBe(sent.length);
    // On a busy computer the test database can lose an answer. That email then waits, as it should.
    vi.setSystemTime(Date.now() + 3600 * 1000);
    await run({ force: true });
    expect([...sent].sort()).toEqual(shops(8));
  });

  describe('when another run got to it after this one read the queue', () => {
    it('leaves it to that run, also when this one fails', async () => {
      const [shop] = shops(1);
      await waiting([shop]);
      const until = nowSeconds() + 3600;
      meanwhile(/FROM suppression_list WHERE email/, async () => {
        await db.run(`UPDATE email_sends SET scheduled_at = ?`, until);
        throw new Error('D1_ERROR: Network connection lost.');
      });
      expect(await run({ force: true })).toBe(0);
      expect(await row(shop)).toMatchObject({ status: 'scheduled', scheduled_at: until, error: null });
    });

    it.each([
      ['the shop has unsubscribed since', '<p>Hello</p>'],
      ['a value is missing', '<p>Hello {{shopName}}</p>'],
    ])('does not call it cancelled once it has gone out, even if %s', async (_name, html) => {
      const [shop] = shops(1);
      await waiting([shop]);
      const write = (text: string) => db.run(`UPDATE email_templates SET html = ? WHERE brand = 'glitr' AND template_key = 'claim'`, text);
      await write(html);
      meanwhile(/FROM suppression_list WHERE email/, async () => {
        await db.run(`UPDATE email_sends SET status = 'sent', sent_at = ?`, nowSeconds());
        if (!html.includes('{{')) await db.run(`INSERT INTO suppression_list (email, reason, source) VALUES (?, 'unsubscribed', 'admin')`, shop);
      });
      try {
        expect(await run({ force: true })).toBe(0);
      } finally {
        await write('<p>Hello</p>');
      }
      expect(await row(shop)).toMatchObject({ status: 'sent', sent_at: nowSeconds(), error: null });
    });
  });

  it('one cancelled while the run was busy is not sent', async () => {
    await waiting(shops(1));
    // Keeping the answer of the lookup is one of the last things before sending.
    const real = env.KV_MARKETING.put;
    env.KV_MARKETING.put = async (...args: unknown[]) => { await db.run(`UPDATE email_sends SET status = 'cancelled'`); return real(...args); };
    expect(await run({ force: true })).toBe(0);
    expect(sent).toEqual([]);
    expect((await row(shops(1)[0])).status).toBe('cancelled');
  });

  it('keeps the time it was due, which the reports use', async () => {
    await waiting(shops(1));
    const { scheduled_at: due } = await row(shops(1)[0]);
    await run({ force: true });
    expect(await row(shops(1)[0])).toMatchObject({ status: 'sent', scheduled_at: due, sent_at: nowSeconds(), brevo_message_id: `<${shops(1)[0]}>` });
  });

  // 5,853 emails that had gone out were once recorded as failed, for this reason.
  it.each([
    ['the send itself', /rendered_subject = \?/],
    ['a detail about it', /INSERT INTO channel_message_lineage/],
  ])('never calls it failed because we could not note %s', async (_name, pattern) => {
    await waiting(shops(1));
    breakDatabase(pattern);
    expect(await run({ force: true })).toBe(1);
    expect(sent).toHaveLength(1);
    expect(await row(shops(1)[0])).toMatchObject({ status: 'sent', sent_at: nowSeconds(), error: null, brevo_message_id: `<${shops(1)[0]}>` });
    expect(await run({ force: true })).toBe(0);
  });

  // What once stopped the note: the code was live before the column was.
  it('notes that it left even when there is no column for its message id', async () => {
    const [shop] = shops(1);
    await waiting([shop]);
    breakDatabase(/message_id/);
    expect(await run({ force: true })).toBe(1);
    expect(await row(shop)).toMatchObject({ status: 'sent', sent_at: nowSeconds(), brevo_message_id: null });
    vi.setSystemTime(Date.now() + 2 * 3600 * 1000);
    expect(await run({ force: true })).toBe(0);
    expect(asked).toEqual([shop]);
  });

  it('notes that it left once the database is back a moment later', async () => {
    const [shop] = shops(1);
    await waiting([shop]);
    let failures = 0;
    let gone = false;
    onSend = () => { gone = true; };
    breakDatabase(/UPDATE email_sends/, () => gone && ++failures <= 3);
    expect(await run({ force: true })).toBe(1);
    expect(await row(shop)).toMatchObject({ status: 'sent', brevo_message_id: `<${shop}>` });
  });

  it.each([
    ['delivered', { delivered_at: expect.any(Number) }],
    ['hard_bounce', { bounced_at: expect.any(Number) }],
    ['opened', { opened_at: expect.any(Number) }],
    ['click', { clicked_at: expect.any(Number) }],
  ])('does not send again when nothing at all could be noted, once a report comes: %s', async (reported, seen) => {
    const [shop] = shops(1);
    await waiting([shop]);
    const whole = env;
    let gone = false;
    onSend = () => { gone = true; };
    breakDatabase(/UPDATE email_sends/, () => gone);
    await run({ force: true });
    env = whole;
    const { id, status } = await row(shop);
    expect(status).toBe('scheduled');
    // Not for an hour, in case no report comes at all.
    expect(await run({ force: true })).toBe(0);

    await call('POST', '/webhooks/brevo', { event: reported, email: shop, ts_event: nowSeconds() + 5, tags: [`send:${id}`] }, 'hook');
    expect(await row(shop)).toMatchObject({ status: 'sent', sent_at: nowSeconds() + 5, ...seen });
    vi.setSystemTime(Date.now() + 2 * 3600 * 1000);
    expect(await run({ force: true })).toBe(0);
    expect(sent).toEqual([shop]);
  });

  it('a report about an email we had down as failed puts that right', async () => {
    await waiting(shops(2));
    await db.run(`UPDATE email_sends SET status = 'failed', error = 'timed out'`);
    const { id } = await row(shops(2)[0]);
    await call('POST', '/webhooks/brevo', { event: 'opened', email: shops(2)[0], ts_event: nowSeconds(), tags: [`send:${id}`] }, 'hook');
    expect(await row(shops(2)[0])).toMatchObject({ status: 'sent', error: null, opened_at: nowSeconds() });
    expect(await row(shops(2)[1])).toMatchObject({ status: 'failed', error: 'timed out' });
  });
});

describe('when an email cannot be sent', () => {
  const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
  const answer = (status: number, message: string, code = 'invalid_parameter') => () => Response.json({ code, message }, { status });
  const trouble = async () => (await call('GET', '/api/admin/brands/glitr/results')).trouble;

  it('loses nothing to a fault on our side: it goes out a few minutes later', async () => {
    const [shop] = shops(1);
    await waiting([shop]);
    const whole = env;
    breakDatabase(/FROM suppression_list WHERE email/);
    expect(await run({ force: true })).toBe(0);
    expect(await row(shop)).toMatchObject({ status: 'scheduled', error: 'D1_ERROR: Network connection lost. (try 1)', scheduled_at: nowSeconds() + 300 });

    env = whole;
    expect(await run({ force: true })).toBe(0);
    later(300);
    expect(await run({ force: true })).toBe(1);
    expect(await row(shop)).toMatchObject({ status: 'sent', error: null });
    expect(asked).toEqual([shop]);
  });

  it.each([
    [1, 10], [2, 15], [11, 60], [22, 60],
  ])('waits longer each time, but never over an hour: after try %i, %i minutes', async (tries, minutes) => {
    const [shop] = shops(1);
    await waiting([shop]);
    await db.run(`UPDATE email_sends SET error = 'something else (try ${tries})'`);
    breakDatabase(/FROM suppression_list WHERE email/);
    await run({ force: true });
    expect(await row(shop)).toMatchObject({
      status: 'scheduled', error: `D1_ERROR: Network connection lost. (try ${tries + 1})`, scheduled_at: nowSeconds() + minutes * 60,
    });
  });

  it('gives up after most of a day, and says when it was due', async () => {
    const [shop] = shops(1);
    await waiting([shop]);
    await db.run(`UPDATE email_sends SET error = 'something else (try 23)'`);
    const { scheduled_at: due } = await row(shop);
    breakDatabase(/FROM suppression_list WHERE email/);
    await run({ force: true });
    expect(await row(shop)).toMatchObject({ status: 'failed', error: 'D1_ERROR: Network connection lost.', scheduled_at: due });
  });

  it.each([
    [401, 'Key not found', 'unauthorized'],
    [402, 'You do not have enough credits', 'not_enough_credits'],
    [403, 'Your account is suspended', 'permission_denied'],
    [429, 'Too many requests', 'too_many_requests'],
    [400, 'Sending has been rejected because the sender you used hello@example.com is not valid', 'invalid_parameter'],
  ])('keeps the queue as it is when the provider refuses us with %i: %s', async (status, message, code) => {
    await waiting(shops(12));
    const before = await db.all(`SELECT id, status, scheduled_at, error FROM email_sends ORDER BY id`);
    refuse = answer(status, message, code);
    expect(await run({ force: true })).toBe(0);
    // Those already on their way when the first answer came. The rest are not even tried.
    expect(asked.length).toBeLessThanOrEqual(4);
    expect(await db.all(`SELECT id, status, scheduled_at, error FROM email_sends ORDER BY id`)).toEqual(before);
    expect(await trouble()).toEqual({ at: nowSeconds(), status, message: expect.stringContaining(message) });

    asked = [];
    later(1799);
    expect(await run()).toBe(0);
    expect(asked).toEqual([]);

    refuse = () => null;
    later(1);
    expect(await run()).toBe(3);
    expect(await trouble()).toBeNull();
  });

  it('does not wait out the rest when told to go now', async () => {
    await waiting(shops(2));
    refuse = answer(401, 'Key not found');
    await run({ force: true });
    refuse = () => null;
    expect(await run()).toBe(0);
    expect(await run({ force: true })).toBe(2);
  });

  it('calls nothing sent when there is no key', async () => {
    await waiting(shops(2));
    env = { ...env, EMAIL_API_KEY: undefined, EMAIL_API_KEY_GLITR: undefined };
    expect(await run({ force: true })).toBe(0);
    expect(asked).toEqual([]);
    expect((await db.all(`SELECT DISTINCT status, error FROM email_sends`))).toEqual([{ status: 'scheduled', error: null }]);
    expect(await trouble()).toMatchObject({ status: 401, message: expect.stringContaining('No provider key for glitr') });
  });

  it('leaves another brand alone', async () => {
    await waiting(shops(1));
    refuse = answer(401, 'Key not found');
    await run({ force: true });
    expect((await call('GET', '/api/admin/brands/visibility/results')).trouble).toBeNull();
  });

  // Brevo once answered 522, and later reported that very email as bounced: it had left.
  describe.each([
    ['breaks down', () => new Response('<html>error code: 522</html>', { status: 522 })],
    ['does not answer', () => { throw new Error('Network connection lost.'); }],
  ])('and the provider %s', (_name, breakdown) => {
    it('waits an hour for a report, and does not send it again once there is one', async () => {
      await waiting(shops(12));
      refuse = breakdown;
      expect(await run({ force: true })).toBe(0);
      expect(asked.length).toBeLessThanOrEqual(4);
      const tried = asked[0];
      const { id, status, scheduled_at: next } = await row(tried);
      expect([status, next]).toEqual(['scheduled', nowSeconds() + 3600]);

      refuse = () => null;
      await call('POST', '/webhooks/brevo', { event: 'delivered', email: tried, ts_event: nowSeconds(), tags: [`send:${id}`] }, 'hook');
      expect(await row(tried)).toMatchObject({ status: 'sent', error: null });
      later(2 * 3600);
      await run({ force: true });
      expect(asked.filter((email) => email === tried)).toHaveLength(1);
      expect((await db.all(`SELECT id FROM email_sends WHERE status <> 'sent'`))).toEqual([]);
    });

    it('tries once more without a report, and not a third time', async () => {
      const [shop] = shops(1);
      await waiting([shop]);
      refuse = breakdown;
      await run({ force: true });
      later(3600);
      await run({ force: true });
      expect((await row(shop)).status).toBe('failed');
      later(DAY);
      await run({ force: true });
      expect(asked).toEqual([shop, shop]);
    });
  });

  it('believes a report that comes in before the breakdown is noted', async () => {
    const [shop] = shops(1);
    await waiting([shop]);
    const { id } = await row(shop);
    onSend = async () => {
      await db.run(`UPDATE email_sends SET status = 'sent', sent_at = ?, delivered_at = ? WHERE id = ?`, nowSeconds(), nowSeconds(), id);
      throw new Error('Network connection lost.');
    };
    await run({ force: true });
    expect(await row(shop)).toMatchObject({ status: 'sent', error: null });
  });

  it('drops only the one whose address the provider refuses', async () => {
    const [bad, ...rest] = shops(6);
    await waiting([bad, ...rest]);
    refuse = (email) => (email === bad ? answer(400, 'email is not valid in to')() : null);
    expect(await run({ force: true })).toBe(5);
    expect([...sent].sort()).toEqual(rest);
    expect(await row(bad)).toMatchObject({ status: 'failed', error: expect.stringContaining('email is not valid in to') });
    expect(await trouble()).toBeNull();
  });

  it('tries one again when something else about it was refused, and sends the others', async () => {
    const [odd, ...rest] = shops(6);
    await waiting([odd, ...rest]);
    refuse = (email) => (email === odd ? answer(400, 'subject is missing', 'missing_parameter')() : null);
    expect(await run({ force: true })).toBe(5);
    expect(await row(odd)).toMatchObject({ status: 'scheduled', error: expect.stringMatching(/subject is missing.*\(try 1\)$/), scheduled_at: nowSeconds() + 300 });
  });
});

describe('what the results say', () => {
  it('how many are still to go, and how many of those are known to exist', async () => {
    expect((await call('GET', '/api/admin/brands/glitr/results')).invitesWaiting).toBeNull();
    await waiting(shops(4));
    await waiting(shops(3, 'known'), 'live');
    await waiting(shops(1, 'full'), 'full');
    expect((await call('GET', '/api/admin/brands/glitr/results')).invitesWaiting)
      .toEqual({ count: 8, confirmed: 3, perDay: 25, hours: { place: 'India', from: 10, to: 18 } });
  });

  it('who replied, clicked or opened, the keenest first, and nobody who asked to be left alone', async () => {
    const at = nowSeconds() - DAY;
    await past(['opened@a.example', 'clicked@b.example', 'replied@c.example', 'quiet@d.example', 'left@e.example', 'odd@f.example'], at);
    const did = (email: string, set: string) => db.run(`UPDATE email_sends SET ${set} WHERE contact_email = ?`, email);
    await did('opened@a.example', `opened_at = ${at + 500}`);
    await did('clicked@b.example', `opened_at = ${at + 100}, clicked_at = ${at + 200}`);
    await did('replied@c.example', `replied_at = ${at + 50}`);
    await did('left@e.example', `opened_at = ${at + 600}`);
    await did('odd@f.example', `opened_at = ${at + 400}`);
    await db.run(`INSERT INTO suppression_list (email, reason) VALUES ('left@e.example', 'unsubscribed')`);
    const know = (email: string, metadata: unknown) => db.run(`UPDATE brand_contacts SET metadata = ? WHERE email = ?`, JSON.stringify(metadata), email);
    await know('clicked@b.example', { shopName: 'B Jewels', city: 'Rajkot', state: 'Gujarat', listingUrl: 'https://glitr.example.com/b/' });
    await know('odd@f.example', { firstName: 'Fay', listingUrl: 'javascript:alert(1)' });

    const { reacted } = await call('GET', '/api/admin/brands/glitr/results');
    expect(reacted.map((person: any) => person.email)).toEqual(['replied@c.example', 'clicked@b.example', 'opened@a.example', 'odd@f.example']);
    expect(reacted[1]).toEqual({
      email: 'clicked@b.example', repliedAt: null, clickedAt: at + 200, openedAt: at + 100, status: 'prospect', name: 'B Jewels', place: 'Rajkot', page: 'https://glitr.example.com/b/',
    });
    expect(reacted[3]).toMatchObject({ name: 'Fay', place: null, page: null });
    expect((await call('GET', '/api/admin/brands/visibility/results')).reacted).toBeNull();
  });
});

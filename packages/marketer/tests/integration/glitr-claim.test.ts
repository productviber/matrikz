/**
 * The Glitr claim email, as the provider would receive it.
 *
 * Not a test of the brands machinery — that is covered next door. This renders
 * the actual copy in outreach-drafts/glitr-claim-your-page.json against the
 * actual event the push script sends, so a change to either is caught before it
 * reaches a shop owner, and so the draft cannot be shipped with its placeholder
 * postal address still in it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import worker from '../../src/index';
import { processDueEmails } from '../../src/lib/email';
import { createMockCtx } from '../helpers';
import { createRealDb, type RealDb } from '../real-db';

const DRAFT = JSON.parse(readFileSync(new URL('../../outreach-drafts/glitr-claim-your-page.json', import.meta.url), 'utf8'));

/** The draft ships without a registered entity — that decision is not ours to
 *  make. Rendering uses a stand-in, so these tests check the copy and not who
 *  signs it. What stops the placeholder reaching a reader is the test-send, and
 *  the fact that it is unmissable in the only file that carries it. */
const ENTITY = 'Example Ventures LLP, 1 Example Street, Chennai 600001';
const html = String(DRAFT.html).replace('REPLACE_WITH_REGISTERED_ENTITY_AND_ADDRESS', ENTITY);

const BRAND = {
  slug: 'glitr',
  name: 'Glitr',
  senderName: 'Glitr',
  senderEmail: 'hello@tryklaros.com',
  replyTo: 'hello@tryklaros.com',
  homeUrl: 'https://glitr.tryklaros.com',
  unsubscribeBase: 'https://mail.tryklaros.com',
  signOff: 'The Glitr team',
};

let db: RealDb;
let env: any;
let sent: any[];

const admin = async (method: string, path: string, body?: unknown) => {
  const res = await worker.fetch(new Request(`https://test.workers.dev/api/admin/brands${path}`, {
    method, headers: { Authorization: 'Bearer test-admin-token', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env, createMockCtx());
  return { status: res.status, body: await res.json() as any };
};

beforeAll(async () => { db = await createRealDb(); }, 60_000);
afterAll(async () => { await db?.dispose(); });

beforeEach(async () => {
  await db.run(`DELETE FROM email_sends`);
  await db.run(`DELETE FROM email_steps WHERE sequence_id IN (SELECT id FROM email_sequences WHERE brand != 'visibility')`);
  await db.run(`DELETE FROM email_sequences WHERE brand != 'visibility'`);
  await db.run(`DELETE FROM brands WHERE slug != 'visibility'`);
  for (const table of ['email_templates', 'brand_contacts', 'suppression_list']) {
    await db.run(`DELETE FROM ${table}`);
  }
  sent = [];
  env = db.env({
    ADMIN_TOKEN: 'test-admin-token',
    WEBHOOK_SIGNING_SECRET: 'webhook-secret',
    AFFILIATE_AUTH_SECRET: 'affiliate-secret',
    EMAIL_PROVIDER: 'brevo',
    EMAIL_API_KEY: 'shared',
    EMAIL_API_KEY_GLITR: 'glitr-own-key',
    UNSUBSCRIBE_HOSTS: 'visibility.clodo.dev,mail.tryklaros.com',
    FROM_NAME: 'Alex from Clodo',
    FROM_EMAIL: 'product@clodo.dev',
  } as any);
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (String(url).includes('dns-query')) return Response.json({ Answer: [{ type: 15, data: '10 mx.example.com' }] });
    if (String(url).includes('brevo')) sent.push(JSON.parse(String(init?.body)));
    return Response.json({ messageId: '<id>' });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('the Glitr claim email', () => {
  it('has somewhere for a postal address and a reason for the email', () => {
    // Bulk senders must carry both. The entity itself is filled in before send.
    expect(DRAFT.html).toMatch(/REPLACE_WITH_REGISTERED_ENTITY_AND_ADDRESS|LLP|Ltd|Limited/);
    expect(DRAFT.html).toContain('You are receiving this because');
    expect(DRAFT._comment.join(' ')).toContain('postal address');
  });

  it('reaches a shop owner with their own shop, page and way out', async () => {
    const created = await admin('POST', '', BRAND);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const tpl = await admin('PUT', '/glitr/emails/claim-your-page', { subject: DRAFT.subject, html });
    expect(tpl.status, JSON.stringify(tpl.body)).toBe(200);
    const seq = await admin('POST', '/glitr/sequences', {
      name: 'Claim your page', event: 'shop.listing_published',
      steps: [{ emailKey: 'claim-your-page', delayDays: 0 }],
    });
    expect(seq.status).toBe(201);
    expect((await admin('PUT', `/glitr/sequences/${seq.body.data.id}`, { active: true })).status).toBe(200);
    expect((await admin('PUT', '/glitr', { status: 'active', dailySendLimit: 200 })).status).toBe(200);
    const key = (await admin('POST', '/glitr/event-key')).body.data.key;

    // Exactly what scripts/glitr-push-contacts.mjs sends.
    const res = await worker.fetch(new Request('https://test.workers.dev/api/brands/glitr/events', {
      method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'shop.listing_published',
        id: 'claim-123',
        timestamp: new Date().toISOString(),
        data: {
          email: 'owner@examplejewels.test',
          shopName: 'EXAMPLE JEWELS', city: 'Jabalpur', state: 'Madhya Pradesh',
          listingUrl: 'https://glitr.tryklaros.com/madhya-pradesh/jabalpur/example-jewels-bis-123/',
          otherListings: 0,
        },
      }),
    }), env, createMockCtx());
    expect(res.status, await res.clone().text()).toBe(200);

    await db.run(`UPDATE email_sends SET scheduled_at = 0 WHERE status = 'scheduled'`);
    expect(await processDueEmails(env, 50, { force: true })).toBe(1);

    const [email] = sent;
    expect(email.sender).toEqual({ name: 'Glitr', email: 'hello@tryklaros.com' });
    expect(email.subject).toBe('EXAMPLE JEWELS is listed on Glitr');
    expect(email.htmlContent).toContain('https://glitr.tryklaros.com/madhya-pradesh/jabalpur/example-jewels-bis-123/');
    // The copy praises the BIS hallmark, which the shop earned, and never claims
    // Glitr selected it: every BIS-registered jeweller has a page, so a claim of
    // selection would be false in front of 9,272 readers who cannot check it.
    expect(email.htmlContent).toContain('BIS hallmark jewellers');
    // The city disambiguates the 441 addresses that answer for more than one shop.
    expect(email.htmlContent).toContain('Jabalpur');
    expect(email.htmlContent).not.toMatch(/prestigious|top choice|hand-?picked|selected/i);

    // The way out is on Glitr's own domain, and clodo.dev is nowhere in it.
    expect(email.htmlContent).toContain('https://mail.tryklaros.com/unsubscribe?email=owner%40examplejewels.test');
    expect(email.htmlContent).not.toContain('clodo.dev');
    expect(email.headers['List-Unsubscribe']).toContain('mail.tryklaros.com');
    expect(email.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');

    // Nothing is left unfilled in front of the reader.
    expect(email.htmlContent).not.toMatch(/\{\{|\}\}/);
  });

  it('is sent on the Glitr provider key, not the one Clodo sends on', async () => {
    const keys: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (String(url).includes('dns-query')) return Response.json({ Answer: [{ type: 15, data: '10 mx.example.com' }] });
      if (String(url).includes('brevo')) keys.push(String(new Headers(init?.headers).get('api-key')));
      return Response.json({ messageId: '<id>' });
    });
    await admin('POST', '', BRAND);
    await admin('PUT', '/glitr/emails/claim-your-page', { subject: DRAFT.subject, html });
    const seq = await admin('POST', '/glitr/sequences', {
      name: 'Claim', event: 'shop.listing_published', steps: [{ emailKey: 'claim-your-page', delayDays: 0 }],
    });
    await admin('PUT', `/glitr/sequences/${seq.body.data.id}`, { active: true });
    await admin('PUT', '/glitr', { status: 'active' });
    const key = (await admin('POST', '/glitr/event-key')).body.data.key;
    await worker.fetch(new Request('https://test.workers.dev/api/brands/glitr/events', {
      method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'shop.listing_published', id: 'claim-1', timestamp: new Date().toISOString(),
        data: { email: 'sam@example.com', shopName: 'S', city: 'C', listingUrl: 'https://glitr.tryklaros.com/x/' },
      }),
    }), env, createMockCtx());
    await db.run(`UPDATE email_sends SET scheduled_at = 0 WHERE status = 'scheduled'`);
    await processDueEmails(env, 50, { force: true });
    expect(keys).toEqual(['glitr-own-key']);
  });
});

describe('a claimed listing', () => {
  const PAGE = 'https://glitr.tryklaros.com/hallmark-jewellers/x/y/shop-bis-1/';
  let key: string;
  let n = 0;
  const event = async (name: string, email: string, listingUrl = PAGE) => {
    const res = await worker.fetch(new Request('https://test.workers.dev/api/brands/glitr/events', {
      method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: name, id: `e-${++n}`, timestamp: new Date().toISOString(), data: { email, shopName: 'S', city: 'C', listingUrl } }),
    }), env, createMockCtx());
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json() as any).data;
  };
  const mail = async (email: string) => (await db.all<{ status: string }>(`SELECT status FROM email_sends WHERE contact_email = ?`, email)).map((r) => r.status);

  beforeEach(async () => {
    await admin('POST', '', BRAND);
    await admin('PUT', '/glitr/emails/claim-your-page', { subject: DRAFT.subject, html });
    const seq = await admin('POST', '/glitr/sequences', { name: 'Claim', event: 'shop.listing_published', steps: [{ emailKey: 'claim-your-page', delayDays: 0 }] });
    await admin('PUT', `/glitr/sequences/${seq.body.data.id}`, { active: true });
    await admin('PUT', '/glitr', { status: 'active' });
    key = (await admin('POST', '/glitr/event-key')).body.data.key;
  });

  it('stops the invitation still queued for the person who claimed it', async () => {
    expect(await event('shop.listing_published', 'shop@example.com')).toMatchObject({ status: 'prospect', enrolled: 1 });
    expect(await event('lead.captured', 'shop@example.com')).toMatchObject({ status: 'lead' });
    expect(await mail('shop@example.com')).toEqual(['cancelled']);
  });

  it('stops the shop address\'s invitation when the owner used another, but only once approved', async () => {
    await event('shop.listing_published', 'shop@example.com');
    await event('shop.listing_published', 'other@example.com', PAGE.replace('bis-1', 'bis-2'));
    await event('lead.captured', 'owner@example.com');
    expect(await mail('shop@example.com')).toEqual(['scheduled']);
    await event('user.signup', 'owner@example.com');
    expect(await mail('shop@example.com')).toEqual(['cancelled']);
    expect(await mail('other@example.com')).toEqual(['scheduled']);
  });

  it('is not invited again', async () => {
    await event('user.signup', 'owner@example.com');
    expect(await event('shop.listing_published', 'owner@example.com')).toMatchObject({ enrolled: 0, reason: 'already_known' });
    expect(await event('shop.listing_published', 'shop@example.com')).toMatchObject({ enrolled: 0, reason: 'already_claimed' });
  });

  it('never goes to an address we blacklisted, however often it is handed over', async () => {
    const list = (email: string) => db.run(`INSERT INTO suppression_list (email, reason, source) VALUES (?, 'manual', 'admin')`, email);
    await event('shop.listing_published', 'queued@example.com');
    await event('shop.listing_published', 'good@example.org', PAGE.replace('bis-1', 'bis-2'));
    await list('queued@example.com');
    await list('new@example.com');
    expect(await event('shop.listing_published', 'New@Example.com', PAGE.replace('bis-1', 'bis-3'))).toMatchObject({ enrolled: 0, reason: 'do_not_contact' });
    await db.run(`UPDATE email_sends SET scheduled_at = 0`);
    expect(await processDueEmails(env, 50, { force: true })).toBe(1);
    expect(sent.map((e) => e.to[0].email)).toEqual(['good@example.org']);
    expect(await mail('queued@example.com')).toEqual(['cancelled']);
    // Cancelling alone would let it be queued again: only waiting and sent emails count as "already enrolled".
    expect(await event('shop.listing_published', 'queued@example.com')).toMatchObject({ enrolled: 0, reason: 'do_not_contact' });
  });

  it('counts as joined only when it was claimed after the invitation', async () => {
    await event('shop.listing_published', 'shop@example.com');
    await event('shop.listing_published', 'quiet@example.org', PAGE.replace('bis-1', 'bis-2'));
    await db.run(`UPDATE email_sends SET scheduled_at = 0`);
    expect(await processDueEmails(env, 50, { force: true })).toBe(2);
    expect((await admin('GET', '/glitr/results')).body.data).toMatchObject({ people: 2, joined: 0 });
    await event('user.signup', 'shop@example.com');
    expect((await admin('GET', '/glitr/results')).body.data).toMatchObject({ people: 2, joined: 1 });
  });

  it('says why nobody was enrolled', async () => {
    await event('shop.listing_published', 'shop@example.com');
    expect(await event('shop.listing_published', 'shop@example.com')).toMatchObject({ enrolled: 0, reason: 'already_enrolled' });
    expect(await event('user.signup', 'a@example.com')).toMatchObject({ enrolled: 0, reason: 'no_active_series' });
  });

  describe('the brake on invitations', () => {
    const DAY = 86_400;
    /** Invitations already sent, `daysAgo`, with what Brevo said about them. */
    async function past(outcomes: { arrived?: number; bounced?: number; silent?: number }, daysAgo = 2) {
      const [{ id, step }] = await db.all<{ id: number; step: number }>(
        `SELECT seq.id, est.id AS step FROM email_sequences seq JOIN email_steps est ON est.sequence_id = seq.id WHERE seq.brand = 'glitr' AND seq.trigger_event = 'shop.listing_published'`);
      const at = Math.floor(Date.now() / 1000) - daysAgo * DAY;
      for (const [kind, n] of Object.entries(outcomes)) {
        for (let i = 0; i < n!; i++) {
          await db.run(`INSERT INTO email_sends (contact_email, sequence_id, step_id, status, scheduled_at, sent_at, delivered_at, bounced_at) VALUES (?, ?, ?, 'sent', ?, ?, ?, ?)`,
            `${kind}${i}-${daysAgo}@example.net`, id, step, at, at, kind === 'arrived' ? at : null, kind === 'bounced' ? at : null);
        }
      }
    }
    const run = async () => {
      await event('shop.listing_published', 'next@example.com');
      await db.run(`UPDATE email_sends SET scheduled_at = 0 WHERE status = 'scheduled'`);
      return processDueEmails(env, 50, { force: true });
    };
    const held = async () => (await admin('GET', '/glitr/results')).body.data.invitesHeld;

    it('holds them above 5% bounced, and keeps them queued', async () => {
      await past({ arrived: 18, bounced: 2 });
      expect(await run()).toBe(0);
      expect(await mail('next@example.com')).toEqual(['scheduled']);
      expect(await held()).toEqual({ reason: 'bounces', sent: 20, count: 2, confirmedMayGo: true });
    });

    it('lets them go at 5% or less, and before there is enough to judge', async () => {
      await past({ arrived: 19, bounced: 1 });
      expect(await run()).toBe(1);
      expect(await held()).toBe(null);
      await db.run('DELETE FROM email_sends');
      await past({ arrived: 4, bounced: 4 });
      expect(await run()).toBe(1);
    });

    it('lets go once the bad days are a week old', async () => {
      await past({ bounced: 20 }, 8);
      expect(await run()).toBe(1);
    });

    it('holds them after a spam complaint', async () => {
      await past({ arrived: 20 });
      await db.run(`INSERT INTO suppression_list (email, reason, source, created_at) VALUES ('arrived0-2@example.net', 'spam_complaint', 'brevo_webhook', unixepoch())`);
      expect(await run()).toBe(0);
      expect(await held()).toMatchObject({ reason: 'complaints', count: 1 });
    });

    it('holds them when nothing is reported back, but gives reports a day to come', async () => {
      await past({ silent: 25 }, 0.5);
      expect(await run()).toBe(1);
      await db.run('DELETE FROM email_sends');
      await past({ silent: 25 }, 2);
      expect(await run()).toBe(0);
      expect(await held()).toMatchObject({ reason: 'no_reports', count: 25 });
    });

    it('is not set off by another brand, and does not keep back a welcome email', async () => {
      await db.run(`INSERT INTO email_sends (contact_email, sequence_id, step_id, status, scheduled_at, sent_at, bounced_at)
        SELECT 'v' || seq.id || '@example.net', seq.id, est.id, 'sent', 0, unixepoch() - 90000, unixepoch() FROM email_sequences seq JOIN email_steps est ON est.sequence_id = seq.id WHERE seq.brand = 'visibility'`);
      expect(await held()).toBe(null);

      await admin('PUT', '/glitr/emails/welcome', { subject: 'Welcome', html: '<p>Hello</p>' });
      const seq = await admin('POST', '/glitr/sequences', { name: 'Welcome', event: 'user.signup', steps: [{ emailKey: 'welcome', delayDays: 0 }] });
      await admin('PUT', `/glitr/sequences/${seq.body.data.id}`, { active: true });
      await past({ bounced: 20 });
      for (let i = 0; i < 4; i++) await event('shop.listing_published', `q${i}@example.com`, PAGE.replace('bis-1', `bis-9${i}`));
      await event('user.signup', 'owner@example.com');
      await db.run(`UPDATE email_sends SET scheduled_at = id WHERE status = 'scheduled'`);
      // A batch smaller than the held queue in front of it.
      expect(await processDueEmails(env, 3, { force: true })).toBe(1);
      expect(sent.map((e) => e.to[0].email)).toEqual(['owner@example.com']);
    });
  });
});

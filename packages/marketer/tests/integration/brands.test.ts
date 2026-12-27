import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../src/index';
import { enrollInSequences, processDueEmails } from '../../src/lib/email';
import { createMockCtx, makeRequest } from '../helpers';
import { createRealDb, type RealDb } from '../real-db';

/**
 * A second brand, end to end: set up through the admin API, fed by its own
 * events, sending through the shared queue. "Beeline" is made up.
 */

let db: RealDb;
let env: any;
/** What the email provider was asked to send. */
let sent: any[];

beforeAll(async () => { db = await createRealDb(); }, 60_000);
afterAll(async () => { await db?.dispose(); });

beforeEach(async () => {
  await db.run(`DELETE FROM email_sends`);
  await db.run(`DELETE FROM email_steps WHERE sequence_id IN (SELECT id FROM email_sequences WHERE brand != 'visibility')`);
  await db.run(`DELETE FROM email_sequences WHERE brand != 'visibility'`);
  await db.run(`DELETE FROM brands WHERE slug != 'visibility'`);
  await db.run(`UPDATE brands SET status = 'active', paused_at = NULL, sender_name = NULL, sender_email = NULL`);
  for (const table of ['email_templates', 'brand_contacts', 'marketing_contacts', 'suppression_list', 'outbound_campaigns']) {
    await db.run(`DELETE FROM ${table}`);
  }
  env = db.env({
    ADMIN_TOKEN: 'admin-token',
    SYSTEM_TOKEN: 'system-token',
    WEBHOOK_SIGNING_SECRET: 'webhook-secret',
    WEBHOOK_TOKEN: 'hook-token',
    AFFILIATE_AUTH_SECRET: 'affiliate-secret',
    FROM_NAME: 'Alex from Clodo',
    FROM_EMAIL: 'product@clodo.dev',
    UNSUBSCRIBE_HOSTS: 'visibility.clodo.dev,mail.tryklaros.com',
  } as any);
  sent = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (String(url).includes('dns-query')) return Response.json({ Answer: [{ type: 15, data: '10 mx.example.com' }] });
    if (String(url).includes('brevo')) sent.push(JSON.parse(String(init?.body)));
    return Response.json({ messageId: `<provider-${sent.length}>` });
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await worker.fetch(makeRequest(method, path, body, headers), env, createMockCtx());
  return { status: response.status, body: await response.json() as any };
}
const admin = (method: string, path: string, body?: unknown) =>
  call(method, `/api/admin/brands${path}`, body, { Authorization: 'Bearer admin-token' });

let eventId = 0;
function sendEvent(key: string, event: string, data: Record<string, unknown>, brand = 'beeline', extra: Record<string, unknown> = {}) {
  return call('POST', `/api/brands/${brand}/events`, {
    event, id: `evt-${++eventId}`, timestamp: new Date().toISOString(), data, ...extra,
  }, { Authorization: `Bearer ${key}` });
}

const SETTINGS = {
  slug: 'beeline', name: 'Beeline', senderName: 'Robin at Beeline', senderEmail: 'robin@beeline.test',
  replyTo: 'help@beeline.test', homeUrl: 'https://beeline.test', appUrl: 'https://app.beeline.test',
};
const WELCOME = {
  subject: 'Welcome to {{brandName}}, {{firstName|there}}',
  html: '<p>Hi {{firstName|there}}, open <a href="{{appUrl}}">your account</a>.</p><p>{{signOff}}</p>',
};

/** A live brand with a one-email welcome series. Returns its event key. */
async function setUpBeeline(steps = [{ emailKey: 'welcome', delayDays: 0 }], event = 'user.signup'): Promise<string> {
  expect((await admin('POST', '', SETTINGS)).status).toBe(201);
  for (const { emailKey } of steps) {
    expect((await admin('PUT', `/beeline/emails/${emailKey}`, WELCOME)).status).toBe(200);
  }
  const sequence = await admin('POST', '/beeline/sequences', { name: 'Welcome', event, steps });
  expect(sequence.status).toBe(201);
  expect((await admin('PUT', `/beeline/sequences/${sequence.body.data.id}`, { active: true })).status).toBe(200);
  expect((await admin('PUT', '/beeline', { status: 'active' })).status).toBe(200);
  return (await admin('POST', '/beeline/event-key')).body.data.key;
}

const deliver = async () => {
  await db.run(`UPDATE email_sends SET scheduled_at = 0 WHERE status = 'scheduled'`);
  return processDueEmails(env, 50, { force: true });
};
const statusOf = async (email: string, table = 'brand_contacts') =>
  (await db.all<{ status: string }>(`SELECT status FROM ${table} WHERE email = ?`, email))[0]?.status;

describe('sending', () => {
  it("uses the brand's own sender, links and wording", async () => {
    const key = await setUpBeeline();
    const result = await sendEvent(key, 'user.signup', { email: 'Sam@Example.com', firstName: 'Sam' });
    expect(result.body.data).toMatchObject({ status: 'lead', enrolled: 1 });
    expect(await deliver()).toBe(1);

    const [email] = sent;
    expect(email.sender).toEqual({ name: 'Robin at Beeline', email: 'robin@beeline.test' });
    expect(email.replyTo).toEqual({ email: 'help@beeline.test' });
    expect(email.to).toEqual([{ email: 'sam@example.com' }]);
    expect(email.subject).toBe('Welcome to Beeline, Sam');
    expect(email.htmlContent).toContain('https://app.beeline.test');
    expect(email.htmlContent).toContain('— The Beeline team');
    expect(email.htmlContent).toContain('/unsubscribe?email=sam');
    expect(email.headers['List-Unsubscribe']).toContain('sam%40example.com');
    // The unsubscribe page is shared, so it is the only mention of Visibility's address.
    expect(email.htmlContent.replace(/https:\/\/visibility\.clodo\.dev\/unsubscribe[^"]*/g, '')).not.toMatch(/visibility|clodo|axeo/i);
  });

  it("does not tell analytics about another brand's emails", async () => {
    const analytics = vi.spyOn(env.ANALYTICS, 'fetch');
    const key = await setUpBeeline();
    await sendEvent(key, 'user.signup', { email: 'sam@example.com' });
    await deliver();
    expect(sent).toHaveLength(1);
    expect(analytics).not.toHaveBeenCalled();
  });

  it('escapes what an event says, and does not let it replace links', async () => {
    const key = await setUpBeeline();
    await sendEvent(key, 'user.signup', { email: 'sam@example.com', firstName: '<b>Sam</b>', appUrl: 'https://evil.test', unsubscribe: 'gone' });
    await deliver();
    expect(sent[0].htmlContent).not.toContain('<b>');
    expect(sent[0].htmlContent).not.toContain('evil.test');
    expect(sent[0].htmlContent).toContain('/unsubscribe?email=');
  });

  it('cancels an email that lacks a value, saying which', async () => {
    const key = await setUpBeeline();
    const saved = await admin('PUT', '/beeline/emails/welcome', { subject: 'Hi', html: '<p>Your code is {{code}}</p>' });
    expect(saved.body.data.needsValues).toEqual(['code']);
    await sendEvent(key, 'user.signup', { email: 'sam@example.com' });
    expect(await deliver()).toBe(0);
    expect(sent).toHaveLength(0);
    expect(await db.all('SELECT status, error FROM email_sends')).toEqual([{ status: 'cancelled', error: 'No value for {{code}}' }]);
  });

  it('still knows the name after the 30-day copy has expired', async () => {
    const key = await setUpBeeline();
    await sendEvent(key, 'user.signup', { email: 'sam@example.com', firstName: 'Sam' });
    const [{ sequence_id }] = await db.all<{ sequence_id: number }>('SELECT sequence_id FROM email_sends');
    await env.KV_MARKETING.delete(`email-ctx:sam@example.com:${sequence_id}`);
    await deliver();
    expect(sent[0].subject).toBe('Welcome to Beeline, Sam');
  });

  it('holds an email with no wording instead of sending something else', async () => {
    const key = await setUpBeeline();
    await sendEvent(key, 'user.signup', { email: 'sam@example.com' });
    await db.run(`UPDATE email_templates SET is_live = 0`);
    expect(await deliver()).toBe(0);
    expect(await db.all('SELECT status FROM email_sends')).toEqual([{ status: 'scheduled' }]);
  });

  it('respects one unsubscribe across all brands', async () => {
    const key = await setUpBeeline();
    await sendEvent(key, 'user.signup', { email: 'sam@example.com' });
    await worker.fetch(new Request('https://test.workers.dev/unsubscribe?email=sam@example.com', { method: 'POST' }), env, createMockCtx());
    expect(await deliver()).toBe(0);
    const again = await sendEvent(key, 'plan.renewed', { email: 'sam@example.com' });
    expect(again.body.data).toMatchObject({ enrolled: 0, reason: 'do_not_contact' });
  });

  it("does not let one brand's trouble stop another's emails", async () => {
    const key = await setUpBeeline();
    await sendEvent(key, 'user.signup', { email: 'sam@example.com' });
    const [visibility] = await db.all<{ id: number; step: number }>(
      `SELECT seq.id, MIN(est.id) AS step FROM email_sequences seq JOIN email_steps est ON est.sequence_id = seq.id
        WHERE seq.brand = 'visibility' AND seq.trigger_event = 'user.churned' GROUP BY seq.id LIMIT 1`,
    );
    await db.run(`INSERT INTO email_sends (contact_email, sequence_id, step_id, status, scheduled_at) VALUES ('kim@example.org', ?, ?, 'scheduled', 0)`, visibility.id, visibility.step);
    const prepare = env.DB.prepare.bind(env.DB);
    env.DB = {
      prepare: (sql: string) => {
        const statement = prepare(sql);
        if (!sql.includes('FROM email_sends es')) return statement;
        return { bind: (...params: unknown[]) => { if (params.includes('beeline')) throw new Error('boom'); return statement.bind(...params); } };
      },
      batch: db.DB.batch.bind(db.DB),
    };
    await expect(deliver()).rejects.toThrow('boom');
    expect(sent.map((email) => [email.sender.email, email.to[0].email])).toEqual([['product@clodo.dev', 'kim@example.org']]);
  });
});

describe('pausing', () => {
  it('sends nothing while paused, then carries on at the same pace', async () => {
    const key = await setUpBeeline();
    await sendEvent(key, 'user.signup', { email: 'sam@example.com' });
    await admin('PUT', '/beeline', { status: 'paused' });
    expect(await deliver()).toBe(0);
    expect((await sendEvent(key, 'user.signup', { email: 'kim@example.com' })).body.data).toMatchObject({ enrolled: 0, reason: 'brand_not_active' });

    await db.run(`UPDATE brands SET paused_at = paused_at - 1000 WHERE slug = 'beeline'`);
    await db.run(`UPDATE email_sends SET scheduled_at = 5000`);
    await admin('PUT', '/beeline', { status: 'active' });
    const [{ scheduled_at }] = await db.all<{ scheduled_at: number }>('SELECT scheduled_at FROM email_sends');
    expect(scheduled_at).toBeGreaterThanOrEqual(6000);
    expect(scheduled_at).toBeLessThan(6060);
    expect(await deliver()).toBe(1);
  });
});

describe("a brand's events", () => {
  it('need that brand\'s own key', async () => {
    const key = await setUpBeeline();
    await admin('POST', '', { slug: 'other', name: 'Other' });
    const otherKey = (await admin('POST', '/other/event-key')).body.data.key;
    const data = { email: 'sam@example.com' };

    for (const wrong of [otherKey, 'nonsense', 'admin-token', 'system-token']) {
      expect((await sendEvent(wrong, 'user.signup', data)).status, wrong).toBe(401);
    }
    const body = { event: 'user.signup', id: 'x', timestamp: new Date().toISOString(), data };
    expect((await call('POST', '/api/brands/beeline/events', body, { 'cf-worker': 'visibility-analytics', 'x-source': 'visibility-analytics' })).status).toBe(401);
    expect((await sendEvent(key, 'user.signup', data, 'visibility')).status).toBe(401);
    expect((await sendEvent(key, 'user.signup', data, 'missing')).status).toBe(401);
    expect(await db.all('SELECT * FROM brand_contacts')).toEqual([]);

    // A new key replaces the old one, and only its hash is kept.
    const newKey = (await admin('POST', '/beeline/event-key')).body.data.key;
    expect((await sendEvent(key, 'user.signup', data)).status).toBe(401);
    expect((await sendEvent(newKey, 'user.signup', data)).status).toBe(200);
    expect(JSON.stringify(await db.all('SELECT * FROM brands'))).not.toContain(newKey);
    expect(JSON.stringify((await admin('GET', '')).body)).not.toContain('token');
  });

  it('are checked, and counted once', async () => {
    const key = await setUpBeeline();
    const data = { email: 'sam@example.com' };
    expect((await sendEvent(key, 'signup', data)).status).toBe(400);
    expect((await sendEvent(key, 'user.signup', { email: 'nope' })).status).toBe(400);
    expect((await sendEvent(key, 'user.signup', data, 'beeline', { timestamp: '2020-01-01T00:00:00Z' })).status).toBe(400);
    expect((await sendEvent(key, 'user.signup', data, 'beeline', { id: 'same' })).status).toBe(200);
    expect((await sendEvent(key, 'user.signup', data, 'beeline', { id: 'same' })).status).toBe(409);
    expect(await db.all('SELECT id FROM email_sends')).toHaveLength(1);
  });

  it('move people forward, and stop emails that no longer fit', async () => {
    const key = await setUpBeeline([{ emailKey: 'hello', delayDays: 0 }], 'outbound.prospect_discovered');
    const email = 'sam@example.com';
    expect((await sendEvent(key, 'outbound.prospect_discovered', { email })).body.data).toMatchObject({ status: 'prospect', enrolled: 1 });

    expect((await sendEvent(key, 'user.signup', { email })).body.data.status).toBe('lead');
    expect(await db.all('SELECT status FROM email_sends')).toEqual([{ status: 'cancelled' }]);
    expect((await sendEvent(key, 'user.converted', { email })).body.data.status).toBe('customer');
    expect((await sendEvent(key, 'user.signup', { email })).body.data.status).toBe('customer');
    expect((await sendEvent(key, 'outbound.prospect_discovered', { email })).body.data).toMatchObject({ enrolled: 0, reason: 'already_known' });
    expect((await sendEvent(key, 'outbound.prospect_discovered', { email: 'sam@gmail.com' })).body.data.reason).toBe('personal_address');
    expect((await sendEvent(key, 'user.churned', { email })).body.data.status).toBe('churned');
  });

  it('leave Visibility alone', async () => {
    const key = await setUpBeeline();
    const email = 'sam@example.com';
    await db.run(`INSERT INTO marketing_contacts (email, status) VALUES (?, 'customer')`, email);
    const [{ id, step }] = await db.all<{ id: number; step: number }>(
      `SELECT seq.id, MIN(est.id) AS step FROM email_sequences seq JOIN email_steps est ON est.sequence_id = seq.id
        WHERE seq.brand = 'visibility' GROUP BY seq.id LIMIT 1`,
    );
    await db.run(`INSERT INTO email_sends (contact_email, sequence_id, step_id, status, scheduled_at) VALUES (?, ?, ?, 'scheduled', 4102444800)`, email, id, step);

    await sendEvent(key, 'user.churned', { email });
    expect(await statusOf(email)).toBe('churned');
    expect(await statusOf(email, 'marketing_contacts')).toBe('customer');
    expect(await db.all('SELECT status FROM email_sends')).toEqual([{ status: 'scheduled' }]);
  });
});

describe('opens and replies', () => {
  const brevo = (body: unknown, path = '') => call('POST', `/webhooks/brevo${path}`, body, { Authorization: 'Bearer hook-token' });

  it('count for the brand that sent the email', async () => {
    const key = await setUpBeeline([{ emailKey: 'hello', delayDays: 0 }], 'outbound.prospect_discovered');
    const email = 'sam@example.com';
    await db.run(`INSERT INTO marketing_contacts (email, status) VALUES (?, 'prospect')`, email);
    await sendEvent(key, 'outbound.prospect_discovered', { email });
    await deliver();
    expect(sent).toHaveLength(1);

    expect((await brevo({ event: 'opened', email, tags: sent[0].tags })).status).toBe(200);
    expect(await statusOf(email)).toBe('engaged');
    expect(await statusOf(email, 'marketing_contacts')).toBe('prospect');
    expect((await db.all<any>('SELECT opened_at FROM email_sends'))[0].opened_at).toBeGreaterThan(0);

    expect((await brevo({ From: { Address: email }, Subject: 'Re: hello' }, '/inbound')).status).toBe(200);
    expect(await statusOf(email, 'marketing_contacts')).toBe('prospect');
  });
});

describe('setting up a brand', () => {
  it('is refused until it has a sender and every email', async () => {
    await admin('POST', '', { slug: 'beeline', name: 'Beeline' });
    const early = await admin('PUT', '/beeline', { status: 'active' });
    expect(early.status).toBe(409);
    expect(early.body.missing).toEqual(['sender name', 'sender email', 'home page link']);

    const { body } = await admin('POST', '/beeline/sequences', { name: 'Welcome', event: 'user.signup', steps: [{ emailKey: 'welcome', delayDays: 0 }] });
    expect(body.data.active).toBe(false);
    const on = await admin('PUT', `/beeline/sequences/${body.data.id}`, { active: true });
    expect(on.status).toBe(409);
    expect(on.body.missing).toEqual(['email "welcome"']);
  });

  it('shows what was filled in apart from what stands in for a blank', async () => {
    const { body } = await admin('POST', '', { slug: 'beeline', name: 'Beeline', homeUrl: 'https://beeline.test' });
    expect(body.data.pricingUrl).toBe('https://beeline.test');
    expect(body.data.settings).toMatchObject({ name: 'Beeline', homeUrl: 'https://beeline.test', pricingUrl: null, senderEmail: null });
  });

  it('lets a series made by mistake be deleted, but not one that is on or has been used', async () => {
    const key = await setUpBeeline();
    const [{ id }] = await db.all<{ id: number }>(`SELECT id FROM email_sequences WHERE brand = 'beeline'`);
    const path = `/beeline/sequences/${id}`;
    expect((await admin('DELETE', path)).status).toBe(400);

    await admin('PUT', path, { active: false });
    await admin('POST', '', { slug: 'other', name: 'Other' });
    expect((await admin('DELETE', `/other/sequences/${id}`)).status).toBe(404);
    expect((await admin('DELETE', `/visibility/sequences/${id}`)).status).toBe(400);

    await admin('PUT', path, { active: true });
    await sendEvent(key, 'user.signup', { email: 'sam@example.com' });
    await admin('PUT', path, { active: false });
    expect((await admin('DELETE', path)).status).toBe(400);
    expect((await admin('GET', '/beeline/sequences')).body.data.sequences).toHaveLength(1);

    const spare = await admin('POST', '/beeline/sequences', { name: 'Oops', event: 'user.signup', steps: [{ emailKey: 'oops', delayDays: 0 }] });
    expect((await admin('DELETE', `/beeline/sequences/${spare.body.data.id}`)).status).toBe(200);
    expect((await admin('GET', '/beeline/sequences')).body.data.sequences.map((sequence: any) => sequence.name)).toEqual(['Welcome']);
    expect(await db.all(`SELECT id FROM email_steps WHERE sequence_id = ?`, spare.body.data.id)).toEqual([]);
    expect((await admin('GET', '/beeline/emails/welcome')).status).toBe(200);
  });

  it('refuses settings and wording that would misbehave', async () => {
    await setUpBeeline();
    const bad: Array<[string, string, unknown]> = [
      ['POST', '', { slug: 'Bad Slug', name: 'x' }],
      ['POST', '', { slug: 'beeline', name: 'again' }],
      ['PUT', '/beeline', { homeUrl: 'javascript:alert(1)' }],
      ['PUT', '/beeline', { senderName: 'A\r\nBcc: x@example.com' }],
      ['PUT', '/beeline', { senderEmail: 'nope' }],
      ['PUT', '/beeline/emails/welcome', { subject: 'Hi', html: '<script>1</script>' }],
      ['PUT', '/beeline/emails/welcome', { subject: 'Hi', html: 'Hi {{first name}}' }],
      ['PUT', '/beeline/emails/welcome', { html: 'no subject' }],
      ['DELETE', '/beeline/emails/welcome', undefined],
      ['PUT', '/visibility/emails/made-up', { html: 'x' }],
      ['PUT', '/visibility', { homeUrl: 'https://example.com' }],
      ['POST', '/visibility/event-key', undefined],
    ];
    for (const [method, path, body] of bad) {
      expect((await admin(method, path, body)).status, `${method} ${path} ${JSON.stringify(body)}`).toBe(400);
    }
    expect((await call('GET', '/api/admin/brands')).status).toBe(401);
  });

  it('can be followed in the list of sent emails', async () => {
    const key = await setUpBeeline();
    await sendEvent(key, 'user.signup', { email: 'sam@example.com', firstName: 'Sam' });
    await db.run(`INSERT INTO email_sends (contact_email, sequence_id, step_id, status, scheduled_at)
      SELECT 'ana@example.com', sequence_id, id, 'scheduled', 0 FROM email_steps WHERE template_key = 'welcome-signup'`);
    const list = async (query: string) =>
      (await call('GET', `/api/admin/emails/sends${query}`, undefined, { Authorization: 'Bearer admin-token' })).body.data.sends
        .map((send: any) => send.contact_email).sort();

    expect(await list('')).toEqual(['ana@example.com', 'sam@example.com']);
    expect(await list('?brand=beeline')).toEqual(['sam@example.com']);
    expect(await list('?brand=beeline&status=sent')).toEqual([]);
    expect(await list('?brand=visibility&status=scheduled')).toEqual(['ana@example.com']);
  });

  it('gives the address its app should report to', async () => {
    expect((await admin('GET', '')).body.data.origin).toBe(new URL(makeRequest('GET', '/').url).origin);
  });

  it('previews and test-sends without touching the queue', async () => {
    await setUpBeeline();
    const preview = await admin('POST', '/beeline/emails/welcome/preview', { subject: 'Draft {{firstName}}', html: '<p>New</p>' });
    expect(preview.body.data).toMatchObject({ subject: 'Draft Sam', missing: [] });
    expect((await admin('GET', '/beeline/emails/welcome')).body.data.subject).toBe(WELCOME.subject);

    expect((await admin('POST', '/beeline/emails/welcome/test', { to: 'me@example.com' })).body.data.sent).toBe(true);
    expect(sent[0]).toMatchObject({ subject: '[Test] Welcome to Beeline, Sam', sender: { email: 'robin@beeline.test' } });
    expect(await db.all('SELECT id FROM email_sends')).toEqual([]);
  });
});

describe("editing Visibility's emails", () => {
  it('uses the edit, keeps the old wording, and can go back', async () => {
    const [{ id, step, template_key }] = await db.all<{ id: number; step: number; template_key: string }>(
      `SELECT seq.id, est.id AS step, est.template_key FROM email_sequences seq JOIN email_steps est ON est.sequence_id = seq.id
        WHERE seq.trigger_event = 'user.churned' ORDER BY est.id LIMIT 1`,
    );
    const send = async () => {
      sent = [];
      await db.run(`DELETE FROM email_sends`);
      await db.run(`INSERT INTO email_sends (contact_email, sequence_id, step_id, status, scheduled_at) VALUES ('sam@example.com', ?, ?, 'scheduled', 0)`, id, step);
      await deliver();
      return sent[0];
    };
    const path = `/visibility/emails/${template_key}`;
    const original = await send();
    const builtIn = (await admin('GET', path)).body.data;
    expect(builtIn.source).toBe('built-in');

    await admin('PUT', path, { subject: 'First edit', html: '<p>First</p>' });
    await admin('PUT', path, { subject: 'Second edit for {{email}}', html: '<p>Second</p>' });
    const edited = await send();
    expect(edited.subject).toBe('Second edit for sam@example.com');
    expect(edited.htmlContent).toContain('<p>Second</p>');
    expect(edited.htmlContent).toContain('/unsubscribe?email=');
    expect(edited.sender).toEqual({ name: 'Alex from Clodo', email: 'product@clodo.dev' });
    expect((await admin('GET', path)).body.data.earlier.map((version: any) => version.subject)).toEqual(['First edit']);

    expect((await admin('DELETE', path)).body.data.source).toBe('built-in');
    const restored = await send();
    expect(restored.subject).toBe(original.subject);
    expect(restored.htmlContent.replace(/sam%40[^"]*/g, '')).toBe(original.htmlContent.replace(/sam%40[^"]*/g, ''));
  });

  it('says when a subject is being tried out, or has been set by hand', async () => {
    const read = async (key: string) => (await admin('GET', `/visibility/emails/${key}`)).body.data;
    expect(await read('welcome-signup')).toMatchObject({ subjectEdited: false, subjectVaries: false, hasBuiltIn: true });
    expect(await read('cold-outreach-step1')).toMatchObject({ subjectEdited: false, subjectVaries: true });

    // Changing only the text leaves the subjects being tried out alone.
    await admin('PUT', '/visibility/emails/cold-outreach-step1', { html: '<p>New text</p>' });
    expect(await read('cold-outreach-step1')).toMatchObject({ source: 'edited', subjectEdited: false, subjectVaries: true });
    await admin('PUT', '/visibility/emails/cold-outreach-step1', { subject: 'Mine', html: '<p>New text</p>' });
    expect(await read('cold-outreach-step1')).toMatchObject({ subject: 'Mine', subjectEdited: true, subjectVaries: false });
  });

  it('can be previewed, every one of them', async () => {
    const { emails } = (await admin('GET', '/visibility/emails')).body.data;
    expect(emails).toHaveLength(21);
    for (const { key } of emails) {
      const preview = await admin('POST', `/visibility/emails/${key}/preview`, {});
      expect(preview.status, key).toBe(200);
      expect(preview.body.data.subject, key).toBeTruthy();
      expect(preview.body.data.html, key).not.toContain('{{');
    }
  });
});

describe("a brand's own unsubscribe page", () => {
  const MAIL = 'https://mail.tryklaros.com';

  it('is where the footer and the one-click header both point', async () => {
    const key = await setUpBeeline();
    expect((await admin('PUT', '/beeline', { unsubscribeBase: MAIL })).status).toBe(200);
    await sendEvent(key, 'user.signup', { email: 'sam@example.com', firstName: 'Sam' });
    expect(await deliver()).toBe(1);

    const [email] = sent;
    expect(email.htmlContent).toContain(`${MAIL}/unsubscribe?email=sam%40example.com`);
    expect(email.headers['List-Unsubscribe']).toBe(`<${MAIL}/unsubscribe?email=sam%40example.com>`);
    expect(email.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    // The whole point: nothing in a Beeline email names Visibility's domain.
    expect(email.htmlContent).not.toMatch(/visibility\.clodo\.dev/);
    expect(email.headers['List-Unsubscribe']).not.toMatch(/clodo/);
  });

  it('keeps Visibility\'s address when the brand has not set one', async () => {
    const key = await setUpBeeline();
    await sendEvent(key, 'user.signup', { email: 'sam@example.com' });
    await deliver();
    expect(sent[0].htmlContent).toContain('https://visibility.clodo.dev/unsubscribe?email=sam%40example.com');
    expect(sent[0].headers['List-Unsubscribe']).toContain('https://visibility.clodo.dev/unsubscribe');
  });

  it('reads the same whether the base was stored with a trailing slash or without', async () => {
    const key = await setUpBeeline();
    expect((await admin('PUT', '/beeline', { unsubscribeBase: `${MAIL}/` })).status).toBe(200);
    await sendEvent(key, 'user.signup', { email: 'sam@example.com' });
    await deliver();
    expect(sent[0].htmlContent).toContain(`${MAIL}/unsubscribe?email=`);
    expect(sent[0].htmlContent).not.toContain('//unsubscribe');
  });

  it('can be cleared, and goes back to Visibility\'s', async () => {
    const key = await setUpBeeline();
    await admin('PUT', '/beeline', { unsubscribeBase: MAIL });
    expect((await admin('PUT', '/beeline', { unsubscribeBase: null })).status).toBe(200);
    expect((await admin('GET', '/beeline')).body.data.unsubscribeBase).toBe('https://visibility.clodo.dev');
    await sendEvent(key, 'user.signup', { email: 'sam@example.com' });
    await deliver();
    expect(sent[0].htmlContent).toContain('https://visibility.clodo.dev/unsubscribe');
  });

  it('must be a full https address, and is not Visibility\'s to set', async () => {
    await admin('POST', '', SETTINGS);
    expect((await admin('PUT', '/beeline', { unsubscribeBase: 'mail.tryklaros.com' })).status).toBe(400);
    expect((await admin('PUT', '/beeline', { unsubscribeBase: 'http://mail.tryklaros.com' })).status).toBe(400);
    const refused = await admin('PUT', '/visibility', { unsubscribeBase: MAIL });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/part of its emails/);
  });

  it('answers on whichever host the link was opened on', async () => {
    const open = (host: string, method = 'GET') =>
      worker.fetch(new Request(`https://${host}/unsubscribe?email=sam%40example.com`, { method }), env, createMockCtx());

    const page = await open('mail.tryklaros.com');
    expect(page.status).toBe(200);
    const html = await page.text();
    // A relative form action, so the click posts back to the host that served it.
    expect(html).toContain('action="/unsubscribe?email=');
    expect(html).not.toMatch(/https:\/\/[a-z.]*clodo\.dev/);

    expect((await open('mail.tryklaros.com', 'POST')).status).toBe(200);
    const { isUnsubscribed } = await import('../../src/routes/gdpr');
    expect(await isUnsubscribed(env, 'sam@example.com')).toBe(true);
  });
});

describe("a brand sending from its own provider account", () => {
  /** What key the provider was called with, per request. */
  function captureKeys() {
    const keys: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (String(url).includes('dns-query')) return Response.json({ Answer: [{ type: 15, data: '10 mx.example.com' }] });
      if (String(url).includes('brevo')) {
        keys.push(String(new Headers(init?.headers).get('api-key')));
        sent.push(JSON.parse(String(init?.body)));
      }
      return Response.json({ messageId: `<provider-${sent.length}>` });
    });
    return keys;
  }

  it('uses the key named after its slug, not the shared one', async () => {
    env.EMAIL_API_KEY = 'shared-key';
    env.EMAIL_API_KEY_BEELINE = 'beeline-own-key';
    const key = await setUpBeeline();
    const keys = captureKeys();
    await sendEvent(key, 'user.signup', { email: 'sam@example.com' });
    expect(await deliver()).toBe(1);
    expect(keys).toEqual(['beeline-own-key']);
  });

  it('falls back to the shared key when it has none of its own', async () => {
    env.EMAIL_API_KEY = 'shared-key';
    delete env.EMAIL_API_KEY_BEELINE;
    const key = await setUpBeeline();
    const keys = captureKeys();
    await sendEvent(key, 'user.signup', { email: 'sam@example.com' });
    expect(await deliver()).toBe(1);
    expect(keys).toEqual(['shared-key']);
  });

  it('can send on its own key with no shared key set at all', async () => {
    delete env.EMAIL_API_KEY;
    env.EMAIL_API_KEY_BEELINE = 'beeline-own-key';
    const key = await setUpBeeline();
    const keys = captureKeys();
    await sendEvent(key, 'user.signup', { email: 'sam@example.com' });
    expect(await deliver()).toBe(1);
    expect(keys).toEqual(['beeline-own-key']);
  });

  it("leaves Visibility on the shared key", async () => {
    env.EMAIL_API_KEY = 'shared-key';
    env.EMAIL_API_KEY_BEELINE = 'beeline-own-key';
    const keys = captureKeys();
    await enrollInSequences(env, 'sam@example.com', 'user.signup', { firstName: 'Sam' });
    await deliver();
    expect(keys.length).toBeGreaterThan(0);
    expect(new Set(keys)).toEqual(new Set(['shared-key']));
  });
});

describe('where a brand may put its unsubscribe page', () => {
  it('refuses a host this worker does not serve, and says what it does', async () => {
    await admin('POST', '', SETTINGS);
    const refused = await admin('PUT', '/beeline', { unsubscribeBase: 'https://beeline.test' });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain('does not serve an unsubscribe page on beeline.test');
    expect(refused.body.error).toContain('mail.tryklaros.com');
    // Refused means not stored: the brand keeps Visibility's page.
    expect((await admin('GET', '/beeline')).body.data.unsubscribeBase).toBe('https://visibility.clodo.dev');
  });

  it('refuses it at creation too, not only on edit', async () => {
    const refused = await admin('POST', '', { ...SETTINGS, slug: 'otherbrand', unsubscribeBase: 'https://elsewhere.test' });
    expect(refused.status).toBe(400);
    expect((await admin('GET', '')).body.data.brands.some((b: any) => b.slug === 'otherbrand')).toBe(false);
  });

  it("allows Visibility's own host even with nothing configured", async () => {
    env.UNSUBSCRIBE_HOSTS = '';
    await admin('POST', '', SETTINGS);
    expect((await admin('PUT', '/beeline', { unsubscribeBase: 'https://visibility.clodo.dev' })).status).toBe(200);
    expect((await admin('PUT', '/beeline', { unsubscribeBase: 'https://mail.tryklaros.com' })).status).toBe(400);
  });

  it('answers on a claimed host asked for anything else, instead of a bare 404', async () => {
    const ask = (host: string, path: string) =>
      worker.fetch(new Request(`https://${host}${path}`), env, createMockCtx());

    const landing = await ask('mail.tryklaros.com', '/');
    expect(landing.status).toBe(404);
    expect(landing.headers.get('Content-Type')).toContain('text/html');
    const html = await landing.text();
    expect(html).toContain('unsubscribe links in our emails');
    expect(html).toContain('noindex');
    // Never the worker's name or version on a domain readers see.
    expect(html).not.toContain('visibility-marketing');

    // The same for a path that does not exist, not just the bare host.
    const stray = await ask('mail.tryklaros.com', '/pricing');
    expect(stray.status).toBe(404);
    expect(await stray.text()).toContain('unsubscribe links in our emails');

    // Unsubscribing itself still works on that host.
    expect((await ask('mail.tryklaros.com', '/unsubscribe?email=sam%40example.com')).status).toBe(200);

    // A host we do not claim still gets the API's own 404, not this page.
    const other = await ask('test.workers.dev', '/nope');
    expect(other.headers.get('Content-Type')).toContain('application/json');

    // And the API's 404 is unchanged on a claimed host, for callers not browsers.
    const api = await ask('mail.tryklaros.com', '/api/nope');
    expect(api.headers.get('Content-Type')).toContain('application/json');
  });
});

describe('how many a brand may send in a day', () => {
  /** Enrols `n` contacts on the live sequence, so n emails fall due at once. */
  async function queue(key: string, n: number) {
    for (let i = 0; i < n; i++) {
      await sendEvent(key, 'user.signup', { email: `shop${i}@example.com` });
    }
  }

  it('stops at the limit and leaves the rest scheduled', async () => {
    const key = await setUpBeeline();
    expect((await admin('PUT', '/beeline', { dailySendLimit: 3 })).status).toBe(200);
    await queue(key, 8);

    expect(await deliver()).toBe(3);
    expect(sent).toHaveLength(3);

    // The other five are untouched, not failed or cancelled.
    const left = await db.all<{ status: string; n: number }>(
      `SELECT status, COUNT(*) AS n FROM email_sends GROUP BY status`,
    );
    expect(left).toEqual(expect.arrayContaining([{ status: 'scheduled', n: 5 }, { status: 'sent', n: 3 }]));
  });

  it('counts what it already sent today, so a second run does not start over', async () => {
    const key = await setUpBeeline();
    expect((await admin('PUT', '/beeline', { dailySendLimit: 3 })).status).toBe(200);
    await queue(key, 8);

    expect(await deliver()).toBe(3);
    expect(await deliver()).toBe(0);
    expect(await deliver()).toBe(0);
    expect(sent).toHaveLength(3);
  });

  it('sends the oldest first, so nothing queued is left behind for good', async () => {
    const key = await setUpBeeline();
    expect((await admin('PUT', '/beeline', { dailySendLimit: 2 })).status).toBe(200);
    await queue(key, 5);
    // Queued order, kept apart in time. Not deliver(), which flattens them to 0.
    await db.run(`UPDATE email_sends SET scheduled_at = id WHERE status = 'scheduled'`);

    await processDueEmails(env, 50, { force: true });
    // Which two were picked, not what order they came back in: the warm path
    // sends several at once, so completion order says nothing about selection.
    expect(sent.map((e: any) => e.to[0].email).sort()).toEqual(['shop0@example.com', 'shop1@example.com']);

    // And the ones left are the newer ones, so a later day works through them.
    const waiting = await db.all<{ contact_email: string }>(
      `SELECT contact_email FROM email_sends WHERE status = 'scheduled' ORDER BY scheduled_at`,
    );
    expect(waiting.map((r) => r.contact_email)).toEqual(['shop2@example.com', 'shop3@example.com', 'shop4@example.com']);
  });

  it('has no limit unless one is set, so a welcome email never waits', async () => {
    const key = await setUpBeeline();
    await queue(key, 8);
    expect(await deliver()).toBe(8);
  });

  it('refuses a limit that is not a whole number of at least one', async () => {
    await admin('POST', '', SETTINGS);
    for (const bad of [0, -5, 2.5, 'lots', 100_001]) {
      const refused = await admin('PUT', '/beeline', { dailySendLimit: bad });
      expect(refused.status, `rejected ${bad}`).toBe(400);
    }
    expect((await admin('GET', '/beeline')).body.data.dailySendLimit).toBe(null);
    // Null clears it; pausing, not a zero limit, is how a brand is stopped.
    expect((await admin('PUT', '/beeline', { dailySendLimit: 500 })).status).toBe(200);
    expect((await admin('GET', '/beeline')).body.data.dailySendLimit).toBe(500);
    expect((await admin('PUT', '/beeline', { dailySendLimit: null })).status).toBe(200);
    expect((await admin('GET', '/beeline')).body.data.dailySendLimit).toBe(null);
  });
});

describe('a test send', () => {
  it('carries the way out of the person it is sent to, not the sample one', async () => {
    await setUpBeeline();
    await admin('PUT', '/beeline', { unsubscribeBase: 'https://mail.tryklaros.com' });

    const res = await admin('POST', '/beeline/emails/welcome/test', { to: 'Owner@Example.com' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.sent).toBe(true);

    const [email] = sent;
    // Both the footer link and the header must name the reader. A test send is a
    // real email, and clicking the link in one is how the way out gets checked.
    expect(email.htmlContent).toContain('unsubscribe?email=owner%40example.com');
    expect(email.htmlContent).not.toContain('sam%40example.com');
    expect(email.headers['List-Unsubscribe']).toContain('owner%40example.com');
  });

  it('still previews against the sample address, which has no recipient', async () => {
    await setUpBeeline();
    const preview = await admin('POST', '/beeline/emails/welcome/preview', {});
    expect(preview.status).toBe(200);
    expect(preview.body.data.html).toContain('sam%40example.com');
  });
});

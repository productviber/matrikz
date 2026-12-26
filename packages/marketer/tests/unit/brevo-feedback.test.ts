import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../src/index';
import { KV_UNSUBSCRIBE_PREFIX } from '../../src/constants';
import { loadDailyDeliverability } from '../../src/lib/deliverability';
import { processDueEmails } from '../../src/lib/email';
import { handleBrevoInbound, handleBrevoWebhook } from '../../src/routes/webhooks';
import { createMockEnv, type MockEnv } from '../helpers';

const TOKEN = 'hook-token';

/** Shape from Brevo's documentation: `tag` is JSON-encoded, `tags` is an array. */
function brevoEvent(event: string, overrides: Record<string, unknown> = {}) {
  const tags = ['send:42', 'msg:local-1', 'tpl:cold-outreach-step1'];
  return {
    event, email: 'Lead@Example.com', id: 26224, 'message-id': '<abc@smtp-relay.sendinblue.com>',
    ts_event: 1798101236, subject: 'Hi', tag: JSON.stringify(tags), tags, ...overrides,
  };
}

function post(path: string, body: unknown, headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` }) {
  return new Request(`https://test.workers.dev${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
}

describe('Brevo feedback', () => {
  let env: MockEnv;

  beforeEach(() => {
    env = createMockEnv({ WEBHOOK_TOKEN: TOKEN, WEBHOOK_SIGNING_SECRET: 'secret' } as any);
    for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  const queries = (pattern: RegExp) => env.DB._queries.filter((q) => pattern.test(q.sql));

  describe('authentication', () => {
    it('accepts an unsigned request with the bearer token', async () => {
      expect((await handleBrevoWebhook(post('/webhooks/brevo', brevoEvent('delivered')), env as any)).status).toBe(200);
    });

    it.each([
      ['no token', {}],
      ['a wrong token', { Authorization: 'Bearer nope' }],
      ['a bad signature', {
        Authorization: `Bearer ${TOKEN}`,
        'x-webhook-timestamp': String(Math.floor(Date.now() / 1000)),
        'x-webhook-signature': 'a'.repeat(64),
      }],
      ['only half of the signature headers', { Authorization: `Bearer ${TOKEN}`, 'x-webhook-signature': 'a'.repeat(64) }],
    ])('rejects %s', async (_name, headers) => {
      const res = await handleBrevoWebhook(post('/webhooks/brevo', brevoEvent('delivered'), headers as any), env as any);
      expect(res.status).toBe(401);
    });
  });

  it.each([
    ['tags array', {}],
    ['JSON-encoded tag', { tags: undefined }],
    ['bare tag', { tags: undefined, tag: 'send:42' }],
  ])('correlates by send id from the %s', async (_name, overrides) => {
    await handleBrevoWebhook(post('/webhooks/brevo', brevoEvent('opened', overrides)), env as any);
    expect(queries(/WHERE es\.id = \?/)[0]?.params).toEqual([42, 'lead@example.com']);
  });

  it('processes batched events', async () => {
    const res = await handleBrevoWebhook(
      post('/webhooks/brevo', [brevoEvent('delivered'), {}, null, brevoEvent('hard_bounce', { email: 'gone@example.com' })]),
      env as any,
    );
    expect(res.status).toBe(200);
    expect((await res.json() as any).data).toEqual({ processed: 2, received: 4 });
    expect(await env.KV_MARKETING.get(`${KV_UNSUBSCRIBE_PREFIX}gone@example.com`)).toBe('1');
  });

  it('counts delivered as a delivery, not a second send', async () => {
    await handleBrevoWebhook(post('/webhooks/brevo', brevoEvent('delivered')), env as any);
    const params = queries(/INSERT INTO telemetry_channel_daily/)[0].params;
    expect(params.slice(3, 5)).toEqual([0, 1]); // sent_count, delivered_count
  });

  it('finishes recording before it responds', async () => {
    env.ANALYTICS = { fetch: async () => { await new Promise((r) => setTimeout(r, 20)); return new Response('{}'); } } as any;
    await handleBrevoWebhook(post('/webhooks/brevo', brevoEvent('delivered')), env as any);
    expect(queries(/INSERT INTO channel_message_lineage/)).toHaveLength(1);
  });

  it('reads replies from the inbound items array', async () => {
    const res = await handleBrevoInbound(
      post('/webhooks/brevo/inbound', { items: [{ From: { Address: 'Lead@Example.com' }, Subject: 'Re: Hi' }] }),
      env as any,
    );
    expect(res.status).toBe(200);
    expect(queries(/UPDATE email_sends SET status = \? WHERE contact_email/)[0].params).toContain('lead@example.com');
  });

  describe('daily deliverability', () => {
    it('prefers D1 and falls back to KV', async () => {
      await env.KV_MARKETING.put('outbound:deliverability:2026-12-24', JSON.stringify({ delivered: 3, bounced: 1 }));
      expect(await loadDailyDeliverability(env as any, '2026-12-24')).toMatchObject({ delivered: 3, bounced: 1 });
      env.DB.onQuery(/FROM telemetry_channel_daily/, () => [{ delivered: 20, bounced: 2, complained: 0 }]);
      expect(await loadDailyDeliverability(env as any, '2026-12-24')).toMatchObject({ delivered: 20, bounced: 2 });
    });

    it.each([[1, 1], [5, 0]])('with %i bounces against 19 deliveries, sends %i cold email', async (bounced, sends) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-22T10:00:00Z'));
      try {
        env = createMockEnv({ ENVIRONMENT: 'production' } as any);
        env.DB.onQuery(/FROM email_sends es\s+JOIN email_steps est/i, () => [dueRow('lead@example.co.uk')]);
        env.DB.onQuery(/FROM telemetry_channel_daily/, () => [{ delivered: 19, bounced }]);
        await env.KV_MARKETING.put('email-ctx:lead@example.co.uk:cold-outreach', coldContext('example.co.uk'));
        expect(await brevoCalls(() => processDueEmails(env as any, 10))).toBe(sends);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('cancels a queued email to a suppressed address instead of sending it', async () => {
    env = createMockEnv({ ENVIRONMENT: 'production' } as any);
    env.DB.onQuery(/FROM email_sends es\s+JOIN email_steps est/i, () => [dueRow('lead@example.com')]);
    env.DB.onQuery(/FROM suppression_list/, () => [{ id: 1 }]);
    await env.KV_MARKETING.put('email-ctx:lead@example.com:cold-outreach', coldContext('example.com'));
    expect(await brevoCalls(() => processDueEmails(env as any, 10, { force: true }))).toBe(0);
    expect(queries(/SET status = 'cancelled', error = 'suppressed'/)).toHaveLength(1);
  });

  describe('/unsubscribe', () => {
    const ctx = { waitUntil() {}, passThroughOnException() {} } as any;
    const call = (method: string, query: string) =>
      worker.fetch(new Request(`https://visibility.clodo.dev/unsubscribe${query}`, { method }), env as any, ctx);
    const flag = () => env.KV_MARKETING.get(`${KV_UNSUBSCRIBE_PREFIX}lead+a@example.com`);

    it('only asks for confirmation on GET', async () => {
      const res = await call('GET', '?email=lead%2Ba%40example.com');
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('action="/unsubscribe?email=lead%2Ba%40example.com"');
      expect(await flag()).toBeNull();
    });

    it('opts out permanently on POST', async () => {
      const res = await call('POST', '?email=Lead%2Ba%40Example.com');
      expect(res.status).toBe(200);
      expect(await flag()).toBe('1');
      expect(queries(/INSERT OR IGNORE INTO suppression_list/)[0].params.slice(0, 3))
        .toEqual(['lead+a@example.com', 'unsubscribed', 'user_request']);
      expect(queries(/UPDATE email_sends SET status = 'cancelled'/)).toHaveLength(1);
    });

    it('rejects a missing address and never echoes markup', async () => {
      expect((await call('GET', '')).status).toBe(400);
      const html = await (await call('GET', `?email=${encodeURIComponent('"><script>x</script>@example.com')}`)).text();
      expect(html).not.toContain('<script>');
    });
  });
});

/** Everything cold copy states as fact, so a send is held back only for the reason under test. */
function coldContext(domain: string) {
  return JSON.stringify({
    domain,
    companyName: 'Example Co',
    auditScore: 62,
    auditGrade: 'C',
    issueCount: 7,
    passCount: 11,
    primaryTopic: 'widgets',
    angles: [{ type: 'technical', hook: 'Slow pages', detail: 'Compress images' }],
  });
}

function dueRow(contact_email: string) {
  return {
    id: 7, contact_email, sequence_id: 8, step_id: 2, status: 'scheduled', scheduled_at: 1, subject: 'Hi',
    template_key: 'cold-outreach-step2', sequence_name: 'Cold', trigger_event: 'outbound.prospect_discovered',
  };
}

async function brevoCalls(run: () => Promise<unknown>): Promise<number> {
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    new Response(JSON.stringify({ messageId: 'b-1' }), { status: 201 }));
  await run();
  return spy.mock.calls.filter(([url]) => String(url).includes('brevo')).length;
}

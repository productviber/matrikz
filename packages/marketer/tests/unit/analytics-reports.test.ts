/**
 * What this worker reports back to visibility-analytics.
 *
 * `../fixtures/analytics-reports.json` is the agreement between the two repos.
 * visibility-analytics keeps the same file (tests/fixtures/marketing-reports.json)
 * and feeds it to its real endpoint. If a change here alters the file, copy it
 * there and run that test too: a report analytics cannot read is lost quietly.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVENT_TYPES } from '../../src/constants';
import { emitChannelFallbackEvent, emitTelemetryEvent, flushTelemetryFallbackQueue } from '../../src/lib/telemetry';
import { handleBrevoInbound, handleBrevoWebhook } from '../../src/routes/webhooks';
import { createMockEnv, type MockEnv } from '../helpers';

const EMAIL = 'lead@example.com';
const SENT_AT = 1798101000;

interface Report { url: string; headers: Headers; body: any }

describe('reports to visibility-analytics', () => {
  let env: MockEnv;
  let reports: Report[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date((SENT_AT + 600) * 1000));
    for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
    reports = [];
    env = createMockEnv({
      WEBHOOK_TOKEN: 'hook-token',
      INTERNAL_SECRET: 'general-secret',
      ANALYTICS_REPORT_SECRET: 'reports-secret',
      ANALYTICS: {
        async fetch(url: string, init: RequestInit) {
          reports.push({ url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
          return new Response('{"ok":true}');
        },
      } as any,
    });
    env.DB.onQuery(/FROM email_sends es/, () => [{
      id: 42, sequence_id: 1, trigger_event: 'outbound.prospect_discovered', template_key: 'cold-outreach-step1',
      subject_variant_idx: null, body_variant_idx: null, framing_tier: null,
      sent_at: SENT_AT, message_id: 'local-1', brevo_message_id: '<abc@smtp-relay>', brand: null,
    }]);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function post(path: string, body: unknown) {
    return new Request(`https://test.workers.dev${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer hook-token' },
      body: JSON.stringify(body),
    });
  }

  function brevo(event: string, extra: Record<string, unknown> = {}) {
    return handleBrevoWebhook(post('/webhooks/brevo', {
      event, email: EMAIL, 'message-id': '<abc@smtp-relay>', ts_event: SENT_AT + 300, tags: ['send:42', 'msg:local-1'], ...extra,
    }), env as any);
  }

  it('presents the reports secret, not the one other workers share', async () => {
    await brevo('opened');
    expect(reports).toHaveLength(1);
    expect(reports[0].url).toBe('https://analytics/api/events');
    expect(reports[0].headers.get('x-internal-secret')).toBe('reports-secret');
  });

  it.each([undefined, '', '  '])('falls back to the general secret while the reports secret is %j', async (unset) => {
    env.ANALYTICS_REPORT_SECRET = unset;
    await brevo('opened');
    expect(reports[0].headers.get('x-internal-secret')).toBe('general-secret');
  });

  it('presents it when a refused report is sent again', async () => {
    env.DB.onQuery(/FROM telemetry_fallback_queue/, () => [{
      id: 1, event_json: '{"type":"outbound.email_opened","schema_version":"v1"}', tenant_id: 'default',
      event_type: 'outbound.email_opened', attempt_count: 1,
    }]);
    expect(await flushTelemetryFallbackQueue(env as any)).toMatchObject({ replayed: 1 });
    expect(reports[0].headers.get('x-internal-secret')).toBe('reports-secret');
  });

  it('sends no secret header when none is configured', async () => {
    delete env.INTERNAL_SECRET;
    delete env.ANALYTICS_REPORT_SECRET;
    await brevo('opened');
    expect(reports[0].headers.has('x-internal-secret')).toBe(false);
  });

  it('matches the format visibility-analytics is tested against', async () => {
    await brevo('delivered');
    await brevo('opened');
    await brevo('click', { link: 'https://visibility.clodo.dev/?utm_source=outbound' });
    await handleBrevoInbound(post('/webhooks/brevo/inbound', { items: [{ From: { Address: EMAIL }, Subject: 'Re: Hi' }] }), env as any);
    await brevo('soft_bounce', { reason: 'mailbox full' });
    await brevo('hard_bounce', { reason: 'no such user' });
    await brevo('spam');
    await brevo('unsubscribed');
    // Sent for the record only: analytics has nothing to update for these.
    const system = { tenantId: 'default', messageId: 'm-1', correlationId: 'c-1', timestamp: SENT_AT };
    await emitTelemetryEvent(env as any, { ...system, type: EVENT_TYPES.OUTBOUND_PROSPECT_DISCOVERED, prospectEmail: EMAIL });
    await emitTelemetryEvent(env as any, { ...system, type: EVENT_TYPES.OUTBOUND_PROSPECT_ENRICHED, prospectEmail: EMAIL });
    await emitTelemetryEvent(env as any, { ...system, type: EVENT_TYPES.OUTBOUND_PUSH_DELIVERED });
    await emitTelemetryEvent(env as any, { ...system, type: EVENT_TYPES.OUTBOUND_PUSH_DISMISSED });
    await emitTelemetryEvent(env as any, { ...system, type: EVENT_TYPES.OUTBOUND_PUSH_UNSUBSCRIBED });
    await emitChannelFallbackEvent(env as any, {
      tenantId: 'default', messageId: 'm-1', correlationId: 'c-1', fromChannel: 'push', toChannel: 'email', reason: 'push_failed',
    });

    const sent = reports.map((report) => report.body);
    expect(sent).toHaveLength(14);
    await expect(`${JSON.stringify(sent, null, 2)}\n`).toMatchFileSnapshot('../fixtures/analytics-reports.json');
  });
});

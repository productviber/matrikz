import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KV_PREFIX } from '../../src/constants';
import { isInRecipientSendWindow, processDueEmails } from '../../src/lib/email';
import { createMockEnv } from '../helpers';

const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);

describe('isInRecipientSendWindow', () => {
  it.each([
    ['a@x.com.au', '2026-12-21T23:00:00Z', true], // Tue 09:00 Sydney
    ['a@x.com.au', '2026-12-22T06:00:00Z', false], // Tue 16:00 Sydney
    ['a@x.com.au', '2026-12-20T23:00:00Z', true], // Sunday UTC, Monday local
    ['a@x.com.au', '2026-12-25T23:00:00Z', false], // Friday UTC, Saturday local
    ['a@x.jp', '2026-12-22T00:00:00Z', true], // Tue 09:00 Tokyo
    ['a@x.jp', '2026-12-22T08:00:00Z', false], // Tue 17:00 Tokyo
    ['a@x.com', '2026-12-22T14:00:00Z', true], // Tue 09:00 US Eastern
    ['a@x.com', '2026-12-22T09:00:00Z', false], // Tue 04:00 US Eastern
  ])('%s at %s -> %s', (email, iso, expected) => {
    expect(isInRecipientSendWindow(at(iso), email)).toBe(expected);
  });

  it('gives every weekday a reachable window for all supported regions', () => {
    for (const tld of ['com', 'co.uk', 'de', 'in', 'sg', 'jp', 'com.au', 'co.nz', 'com.br']) {
      const hours = Array.from({ length: 24 }, (_, h) => at('2026-12-22T00:00:00Z') + h * 3600);
      expect(hours.filter((t) => isInRecipientSendWindow(t, `a@x.${tld}`))).toHaveLength(7);
    }
  });
});

describe('processDueEmails cold sends', () => {
  const email = 'hello@example.com.au';

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-20T23:05:00Z')); // Monday 09:05 Sydney
    for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function run(context: Record<string, unknown> | null) {
    const env = createMockEnv({ ENVIRONMENT: 'production' });
    env.DB.onQuery(/FROM email_sends es\s+JOIN email_steps est/i, () => [{
      id: 7, contact_email: email, sequence_id: 8, step_id: 2, status: 'scheduled',
      scheduled_at: 1, subject: 'Hi', template_key: 'cold-outreach-step2',
      sequence_name: 'Cold Outreach v1', trigger_event: 'outbound.prospect_discovered',
    }]);
    env.DB.onQuery(/SELECT/i, () => []);
    if (context) {
      await env.KV_MARKETING.put(`${KV_PREFIX.EMAIL_CONTEXT}${email}:cold-outreach`, JSON.stringify(context));
    }
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ messageId: 'b-1' }), { status: 201 }));
    await processDueEmails(env as any, 10);
    return {
      brevoCalls: fetchSpy.mock.calls.filter(([u]) => String(u).includes('brevo')).length,
      updates: env.DB._queries.filter((q: { sql: string }) => /UPDATE email_sends/i.test(q.sql)).length,
    };
  }

  it('sends to an Australian prospect on their Monday morning', async () => {
    // Everything cold-outreach-step2 states, so the send is held back only by
    // the window if at all.
    const r = await run({
      domain: 'example.com.au', companyName: 'Example', auditScore: 60, auditGrade: 'C',
      issueCount: 5, passCount: 9, primaryTopic: 'widgets',
      angles: [{ type: 'technical', hook: 'Slow pages', detail: 'Compress images' }],
    });
    expect(r.brevoCalls).toBe(1);
  });

  it('holds the send, still scheduled, when the prospect context has expired', async () => {
    expect(await run(null)).toEqual({ brevoCalls: 0, updates: 0 });
  });
});

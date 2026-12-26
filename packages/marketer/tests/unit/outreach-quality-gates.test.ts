/**
 * What stops a bad cold email from going out.
 *
 * Nine months of sending produced a 37% bounce rate, 874 subjects with a
 * visible gap in them and no replies at all. Each gate here answers one of
 * those, so each test names the thing it prevents.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { cleanCompanyName, isDoNotContactAddress, KV_PREFIX } from '../../src/constants';
import { ALL_FRAMING_TIERS, selectColdSubjectPool } from '../../src/lib/email/framing';
import { fillSubjectVariant, prepareTemplateContext } from '../../src/lib/email/context';
import { visibilityEmailGaps, processDueEmails } from '../../src/lib/email';
import { createMockEnv, type MockEnv } from '../helpers';

// ─── Addresses we never send cold outreach to ───────────────────────────────

describe('isDoNotContactAddress()', () => {
  it('rejects the inboxes a company receives complaints at', () => {
    // Of the people emailed at these, 34 of 129 refused — and they are where
    // unsolicited mail gets reported, which settles it regardless of the rate.
    for (const local of ['privacy', 'legal', 'abuse', 'security', 'dpo', 'compliance', 'gdpr']) {
      expect(isDoNotContactAddress(`${local}@acme.com`), local).toBe(true);
    }
  });

  it('rejects addresses nobody reads', () => {
    for (const local of ['noreply', 'no-reply', 'donotreply', 'mailer-daemon', 'postmaster']) {
      expect(isDoNotContactAddress(`${local}@acme.com`), local).toBe(true);
    }
  });

  it('sees through plus-addressing and separators', () => {
    expect(isDoNotContactAddress('privacy+acme@acme.com')).toBe(true);
    expect(isDoNotContactAddress('do.not.reply@acme.com')).toBe(true);
  });

  it('allows a shared address, which the send history does not condemn', () => {
    // support@, info@, contact@, sales@ and team@ refused 50 of 880 people
    // emailed (6%), against 49 of 567 (9%) for people's own addresses. Blocking
    // them as a class would have blocked the better half of the list.
    for (const local of ['support', 'info', 'contact', 'sales', 'team', 'hello', 'hi']) {
      expect(isDoNotContactAddress(`${local}@acme.com`), local).toBe(false);
    }
  });

  it('allows a person', () => {
    for (const local of ['jane', 'jane.doe', 'j.smith', 'priya.n']) {
      expect(isDoNotContactAddress(`${local}@acme.com`), local).toBe(false);
    }
  });
});

// ─── Company names ──────────────────────────────────────────────────────────

describe('cleanCompanyName()', () => {
  it('rejects the page text that reached 565 subject lines', () => {
    expect(cleanCompanyName('focuses on content')).toBeNull();
    expect(cleanCompanyName('focuses on page not found')).toBeNull();
    expect(cleanCompanyName('Page Not Found')).toBeNull();
    expect(cleanCompanyName('provides enterprise solutions for teams')).toBeNull();
  });

  it('rejects a sentence, and anything with no name in it', () => {
    expect(cleanCompanyName('A company that does many different things well')).toBeNull();
    expect(cleanCompanyName('   ')).toBeNull();
    expect(cleanCompanyName(null)).toBeNull();
    expect(cleanCompanyName(42)).toBeNull();
  });

  it('keeps a real name, tidied', () => {
    expect(cleanCompanyName('Acme Inc')).toBe('Acme Inc');
    expect(cleanCompanyName('  Skylive  ')).toBe('Skylive');
    expect(cleanCompanyName('Acme   Widgets')).toBe('Acme Widgets');
  });
});

// ─── Subject lines ──────────────────────────────────────────────────────────

describe('fillSubjectVariant()', () => {
  it('reports the hole instead of leaving a blank in the sentence', () => {
    // This is the subject that went out as "Avec is losing visibility on  fixable issues".
    const { subject, missing } = fillSubjectVariant(
      '{{companyName}} is losing visibility on {{issueCount}} fixable issues',
      { companyName: 'Avec' },
    );
    expect(missing).toEqual(['issueCount']);
    expect(subject).toBe('Avec is losing visibility on  fixable issues');
  });

  it('treats zero as a real value', () => {
    const { missing } = fillSubjectVariant('{{companyName}}: {{issueCount}} issues', {
      companyName: 'Acme', issueCount: 0,
    });
    expect(missing).toEqual([]);
  });

  it('treats blank as missing', () => {
    const { missing } = fillSubjectVariant('{{companyName}} - hello', { companyName: '   ' });
    expect(missing).toEqual(['companyName']);
  });
});

// ─── The gate over a whole email ────────────────────────────────────────────

describe('visibilityEmailGaps()', () => {
  const full = {
    domain: 'acme.com',
    companyName: 'Acme',
    auditScore: 72,
    auditGrade: 'B',
    issueCount: 5,
    passCount: 10,
    primaryTopic: 'SaaS',
    techStack: ['Next.js'],
    auditedPages: ['/', '/pricing'],
    angles: [{ type: 'critical-seo', hook: 'Missing metadata', detail: 'Add meta descriptions' }],
  };

  it('passes a complete cold email', () => {
    const context = prepareTemplateContext(full, 'cold-outreach-step1');
    expect(visibilityEmailGaps('cold-outreach-step1', true, context)).toEqual([]);
  });

  it('holds one whose score never arrived', () => {
    const { auditScore, ...withoutScore } = full;
    const context = prepareTemplateContext(withoutScore, 'cold-outreach-step1');
    expect(visibilityEmailGaps('cold-outreach-step1', true, context)).toContain('auditScore');
  });

  it('holds one whose company name is page text', () => {
    const context = prepareTemplateContext({ ...full, companyName: 'focuses on content' }, 'cold-outreach-step1');
    expect(visibilityEmailGaps('cold-outreach-step1', true, context)).toContain('companyName');
  });

  it('does not mind an absent capability hook or page list', () => {
    const { auditedPages, ...withoutPages } = full;
    const context = prepareTemplateContext(withoutPages, 'cold-outreach-step1');
    expect(context.capabilityHookBlock).toBeFalsy();
    expect(context.auditedPagesHeadline).toBe('');
    expect(visibilityEmailGaps('cold-outreach-step1', true, context)).toEqual([]);
  });
});

// ─── Greeting ───────────────────────────────────────────────────────────────

describe('greeting', () => {
  it('never says "Hi there Sam,"', () => {
    for (let i = 0; i < 50; i++) {
      const context = prepareTemplateContext(
        { domain: 'acme.com', companyName: 'Acme', contactName: 'Sam Lee' },
        'cold-outreach-step1',
      );
      expect(`${context.greetingPrefix}${context.contactNameGreeting}`).not.toContain('there Sam');
    }
  });

  it('still greets someone it cannot name', () => {
    const context = prepareTemplateContext({ domain: 'acme.com', companyName: 'Acme' }, 'cold-outreach-step1');
    expect(context.contactNameGreeting).toBe('');
    expect(String(context.greetingPrefix).length).toBeGreaterThan(0);
  });
});

// ─── Not emailing an address that already refused ───────────────────────────

describe('an address that has only ever bounced', () => {
  let env: MockEnv;

  beforeEach(() => {
    env = createMockEnv({ ENVIRONMENT: 'production' } as any);
    for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  });

  it('is suppressed and not sent to again', async () => {
    env.DB.onQuery(/FROM email_sends es\s+JOIN email_steps est/i, () => [{
      id: 7, contact_email: 'jane@acme.com', sequence_id: 8, step_id: 2, status: 'scheduled',
      scheduled_at: 1, subject: 'Hi', template_key: 'cold-outreach-step2',
      sequence_name: 'Cold Outreach v1', trigger_event: 'outbound.prospect_discovered',
    }]);
    env.DB.onQuery(/FROM suppression_list/, () => []);
    env.DB.onQuery(/MAX\(bounced_at IS NOT NULL\)/, () => [{ bounced: 1, accepted: 0 }]);
    await env.KV_MARKETING.put(
      `${KV_PREFIX.EMAIL_CONTEXT}jane@acme.com:cold-outreach`,
      JSON.stringify({ domain: 'acme.com', companyName: 'Acme', auditScore: 60, auditGrade: 'C', issueCount: 5, passCount: 9, primaryTopic: 'widgets', angles: [{ type: 't', hook: 'h', detail: 'd' }] }),
    );

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ messageId: 'b-1' }), { status: 201 }));
    await processDueEmails(env as any, 10, { force: true });

    expect(fetchSpy.mock.calls.filter(([u]) => String(u).includes('brevo'))).toHaveLength(0);
    const inserts = env.DB._queries.filter((q: { sql: string }) => /INSERT OR IGNORE INTO suppression_list/i.test(q.sql));
    expect(inserts).toHaveLength(1);
    expect(inserts[0].params).toContain('hard_bounce');
  });
});

// ─── Figures in subject lines ───────────────────────────────────────────────

describe('cold subject pools', () => {
  const COLD_STEPS = ['cold-outreach-step1', 'cold-outreach-step2', 'cold-outreach-step3'];

  it('never states a count out of a denominator the audit does not fix', () => {
    // '{{passCount}}/8 strong' read as "13/8 strong": the audit runs a variable
    // number of checks and passCount reaches 14 in the recorded prospects.
    // auditScore is the exception — it is a percentage and /100 is its range.
    for (const tier of ALL_FRAMING_TIERS) {
      for (const step of COLD_STEPS) {
        const pool = selectColdSubjectPool(step, tier);
        expect(pool, `no pool for ${tier}/${step}`).toBeDefined();
        for (const subject of pool ?? []) {
          const fractions = subject.match(/\{\{(\w+)\}\}\s*\/\s*\d+/g) ?? [];
          for (const fraction of fractions) {
            expect(fraction, `${tier}/${step}: ${subject}`).toMatch(/\{\{auditScore\}\}\s*\/\s*100/);
          }
        }
      }
    }
  });
});

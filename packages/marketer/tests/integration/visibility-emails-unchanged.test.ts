import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { enrollInSequences, processDueEmails } from '../../src/lib/email';
import { createRealDb, type RealDb } from '../real-db';

/**
 * Records every email Visibility sends today, exactly as the provider receives
 * it: sender, subject, headers and body. A change to shared email code must not
 * alter these by accident. If you meant to change an email, update the snapshot
 * and check the diff.
 */

const CONTEXT = {
  domain: 'example.com',
  companyName: 'Example Co',
  contactName: 'Sam Lee',
  auditScore: 62,
  auditGrade: 'C',
  issueCount: 7,
  passCount: 11,
  primaryTopic: 'gardening',
  techStack: ['WordPress', 'Cloudflare'],
  auditedPages: ['/', '/about', '/blog'],
  angles: [{ type: 'technical', hook: 'Slow pages', detail: 'Compress images' }],
  capabilityHook: { id: 'hook-1', headline: 'Fix it once', oneLiner: 'And keep it fixed' },
  plan: 'trial',
  saleAmount: '$20.00',
  commissionAmount: '$4.00',
  totalEarnings: '$40.00',
  dwellSeconds: 140,
  token: 'tok_1',
  totalShares: 3,
  totalConversions: 1,
};

const CONTACT = 'sam@example.com';

let db: RealDb;
beforeAll(async () => { db = await createRealDb(); }, 60_000);
afterAll(async () => { await db?.dispose(); vi.restoreAllMocks(); });

type Send = { id: number; template_key: string; sequence_id: number };

/** Send these now and return what the provider received, by template key. */
async function deliver(sends: Send[]): Promise<Map<string, any>> {
  const env = db.env({ FROM_EMAIL: 'product@clodo.dev', FROM_NAME: 'Alex from Clodo' });
  for (const send of sends) {
    await env.KV_MARKETING.put(`email-ctx:${CONTACT}:${send.sequence_id}`, JSON.stringify(CONTEXT));
  }
  await db.run(`UPDATE email_sends SET scheduled_at = 0 WHERE id IN (${sends.map((send) => send.id).join(',')})`);

  vi.spyOn(Math, 'random').mockReturnValue(0.3);
  vi.spyOn(crypto, 'randomUUID').mockReturnValue('00000000-0000-4000-8000-000000000000');
  const sent = new Map<string, any>();
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (String(url).includes('dns-query')) return Response.json({ Answer: [{ type: 15, data: '10 mx.example.com' }] });
    const body = JSON.parse(String(init?.body));
    const key = body.tags.find((tag: string) => tag.startsWith('tpl:')).slice(4);
    sent.set(key, {
      url: String(url),
      ...body,
      htmlContent: body.htmlContent.split('\n').map((line: string) => line.trim()).filter(Boolean),
    });
    return Response.json({ messageId: '<provider-id>' });
  });
  await processDueEmails(env, 50, { force: true });
  vi.unstubAllGlobals();
  return sent;
}

describe('emails Visibility sends', () => {
  it('match the recorded copy', async () => {
    await db.run('UPDATE email_sequences SET is_active = 1');
    const triggers = await db.all<{ trigger_event: string }>(
      // The site-findings email depends on what was found, and has its own test.
      `SELECT DISTINCT trigger_event FROM email_sequences WHERE trigger_event != 'outbound.site_findings' ORDER BY id`,
    );
    const env = db.env();
    for (const { trigger_event } of triggers) {
      await enrollInSequences(env, CONTACT, trigger_event, CONTEXT);
    }

    // Hold everything back, then release each batch below.
    await db.run('UPDATE email_sends SET scheduled_at = 4102444800');

    const sends = await db.all<Send>(
      `SELECT es.id, es.sequence_id, st.template_key
         FROM email_sends es JOIN email_steps st ON st.id = es.step_id ORDER BY es.id`,
    );
    expect(sends).toHaveLength(21);

    // Cold emails to one company are spaced out, so those go one at a time.
    const isCold = (send: Send) => send.template_key.startsWith('cold-');
    const batches = [sends.filter((send) => !isCold(send)), ...sends.filter(isCold).map((send) => [send])];
    const sent = new Map<string, any>();
    for (const batch of batches) {
      for (const [key, email] of await deliver(batch)) sent.set(key, email);
    }

    for (const { template_key } of sends) {
      expect(sent.get(template_key), template_key).toMatchSnapshot(template_key);
    }
  }, 60_000);
});

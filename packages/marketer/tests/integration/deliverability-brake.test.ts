/**
 * The brake that is meant to stop a campaign bouncing.
 *
 * It reads a daily figure and pauses cold outreach above 5% bounces or 0.1%
 * complaints. It read a telemetry rollup that was never being written: two rows
 * in nine months, both near zero, while the real bounce rate held at 37%. So
 * these run against a real database, because the bug was in the reading.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadDailyDeliverability } from '../../src/lib/deliverability';
import { domainHasOptedOut, hasOnlyEverBounced } from '../../src/lib/suppression';
import { createRealDb, type RealDb } from '../real-db';

let db: RealDb;
beforeAll(async () => { db = await createRealDb(); }, 60_000);
afterAll(async () => { await db?.dispose(); });

/** 2026-12-22T10:00:00Z, and the day either side of it. */
const DAY = '2026-12-22';
const AT = Math.floor(Date.parse('2026-12-22T10:00:00Z') / 1000);
const DAY_BEFORE = AT - 86_400;

async function send(id: number, email: string, outcome: 'delivered' | 'bounced', at = AT) {
  await db.run(
    `INSERT INTO email_sends (id, contact_email, sequence_id, step_id, status, scheduled_at, sent_at, delivered_at, bounced_at)
     VALUES (?, ?, 8, 1, 'sent', ?, ?, ?, ?)`,
    id, email, at, at,
    outcome === 'delivered' ? at : null,
    outcome === 'bounced' ? at : null,
  );
}

describe('loadDailyDeliverability', () => {
  beforeEach(async () => {
    await db.run('DELETE FROM email_sends');
    await db.run('DELETE FROM suppression_list');
    await db.run('DELETE FROM telemetry_channel_daily');
  });

  it('counts the day from the sends themselves when the rollup is empty', async () => {
    for (let i = 1; i <= 13; i++) await send(i, `a${i}@acme.com`, 'delivered');
    for (let i = 14; i <= 20; i++) await send(i, `b${i}@acme.com`, 'bounced');

    const day = await loadDailyDeliverability(db.env(), DAY);
    expect(day.delivered).toBe(13);
    expect(day.bounced).toBe(7);
  });

  it('counts only that day', async () => {
    await send(1, 'today@acme.com', 'bounced');
    await send(2, 'yesterday@acme.com', 'bounced', DAY_BEFORE);

    expect((await loadDailyDeliverability(db.env(), DAY)).bounced).toBe(1);
  });

  it('counts a complaint from the record the complaint writes', async () => {
    await send(1, 'cross@acme.com', 'delivered');
    await db.run(
      `INSERT INTO suppression_list (email, reason, source, created_at) VALUES (?, 'spam_complaint', 'brevo_webhook', ?)`,
      'cross@acme.com', AT,
    );

    expect((await loadDailyDeliverability(db.env(), DAY)).complained).toBe(1);
  });

  it('still prefers the rollup when it has been written', async () => {
    await send(1, 'a@acme.com', 'bounced');
    await db.run(
      `INSERT INTO telemetry_channel_daily (channel, date_key, tenant_id, delivered_count, bounced_count, updated_at)
       VALUES ('email', ?, 'visibility', 40, 2, ?)`,
      DAY, AT,
    );

    const day = await loadDailyDeliverability(db.env(), DAY);
    expect(day).toMatchObject({ delivered: 40, bounced: 2 });
  });

  it('reads a rate the brake would act on', async () => {
    // 37% bounced, the rate this campaign actually ran at for nine months.
    for (let i = 1; i <= 63; i++) await send(i, `ok${i}@acme.com`, 'delivered');
    for (let i = 64; i <= 100; i++) await send(i, `no${i}@acme.com`, 'bounced');

    const day = await loadDailyDeliverability(db.env(), DAY);
    expect(day.bounced / (day.delivered + day.bounced)).toBeCloseTo(0.37, 2);
  });
});

describe('hasOnlyEverBounced', () => {
  beforeEach(async () => { await db.run('DELETE FROM email_sends'); });

  it('is true for an address that has refused everything', async () => {
    await send(1, 'gone@acme.com', 'bounced');
    await send(2, 'gone@acme.com', 'bounced');
    expect(await hasOnlyEverBounced(db.DB, 'gone@acme.com')).toBe(true);
  });

  it('is false once that address has taken delivery', async () => {
    // A full mailbox is not a dead address, and some of these are customers.
    await send(1, 'customer@acme.com', 'delivered');
    await send(2, 'customer@acme.com', 'bounced');
    expect(await hasOnlyEverBounced(db.DB, 'customer@acme.com')).toBe(false);
  });

  it('is false for one that has only ever accepted mail', async () => {
    await send(1, 'fine@acme.com', 'delivered');
    expect(await hasOnlyEverBounced(db.DB, 'fine@acme.com')).toBe(false);
  });

  it('is false for an address with no history at all', async () => {
    expect(await hasOnlyEverBounced(db.DB, 'stranger@acme.com')).toBe(false);
  });

  it('ignores the case it is asked in', async () => {
    await send(1, 'gone@acme.com', 'bounced');
    expect(await hasOnlyEverBounced(db.DB, 'GONE@Acme.com')).toBe(true);
  });
});

describe('domainHasOptedOut', () => {
  beforeEach(async () => { await db.run('DELETE FROM suppression_list'); });

  const suppress = (email: string, reason: string) => db.run(
    `INSERT INTO suppression_list (email, reason, source) VALUES (?, ?, 'brevo_webhook')`, email, reason,
  );

  it('is true once anyone there has unsubscribed', async () => {
    await suppress('jane@acme.com', 'unsubscribed');
    expect(await domainHasOptedOut(db.DB, 'acme.com')).toBe(true);
  });

  it('is true once anyone there has reported us', async () => {
    await suppress('jane@acme.com', 'spam_complaint');
    expect(await domainHasOptedOut(db.DB, 'acme.com')).toBe(true);
  });

  it('ignores www. on the domain it is asked about', async () => {
    await suppress('jane@acme.com', 'unsubscribed');
    expect(await domainHasOptedOut(db.DB, 'www.acme.com')).toBe(true);
  });

  it('is false for a bounce, which is not a request to stop', async () => {
    await suppress('jane@acme.com', 'hard_bounce');
    expect(await domainHasOptedOut(db.DB, 'acme.com')).toBe(false);
  });

  it('does not spread to another company', async () => {
    await suppress('jane@acme.com', 'unsubscribed');
    expect(await domainHasOptedOut(db.DB, 'other.com')).toBe(false);
  });
});

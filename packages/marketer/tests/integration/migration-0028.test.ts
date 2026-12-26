/**
 * Migration 0028 — suppress the addresses that already refused our mail.
 *
 * 1,403 addresses have a bounce against them and 416 of those were still free
 * to be emailed again, because only the ones the provider still listed reached
 * the suppression list. The send history is the record, so it decides.
 *
 * createRealDb applies every migration, 0028 included, so this checks the
 * migration's effect by seeding rows the way production holds them and then
 * running its statements once more: the INSERT is OR IGNORE and the UPDATE only
 * touches scheduled rows, so both are safe to repeat.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { unstable_splitSqlQuery } from 'wrangler';
import { createRealDb, type RealDb } from '../real-db';

// Read the way real-db.ts reads migrations: Vite inlines the file at build
// time, so the test needs no filesystem and no node types.
const MIGRATION = import.meta.glob<string>('../../migrations/0028_suppress_bounced.sql', {
  query: '?raw',
  import: 'default',
  eager: true,
});

const SQL = Object.values(MIGRATION)[0];

let db: RealDb;
beforeAll(async () => { db = await createRealDb(); }, 60_000);
afterAll(async () => { await db?.dispose(); });

/** Run the migration's statements the way wrangler does. */
async function runMigration() {
  for (const statement of unstable_splitSqlQuery(SQL)) {
    await db.run(statement);
  }
}

const AT = 1_766_000_000;

async function send(
  id: number,
  email: string,
  opts: { bounced?: boolean; delivered?: boolean; opened?: boolean; status?: string } = {},
) {
  await db.run(
    `INSERT INTO email_sends (id, contact_email, sequence_id, step_id, status, scheduled_at, sent_at, bounced_at, delivered_at, opened_at)
     VALUES (?, ?, 8, 1, ?, ?, ?, ?, ?, ?)`,
    id, email, opts.status ?? 'sent', AT, AT,
    opts.bounced ? AT : null,
    opts.delivered ? AT : null,
    opts.opened ? AT : null,
  );
}

describe('migration 0028', () => {
  beforeEach(async () => {
    await db.run('DELETE FROM email_sends');
    await db.run('DELETE FROM suppression_list');
  });

  it('suppresses an address the send history shows bouncing', async () => {
    await send(1, 'gone@acme.com', { bounced: true });
    await runMigration();

    const rows = await db.all<{ email: string; reason: string }>('SELECT email, reason FROM suppression_list');
    expect(rows).toEqual([{ email: 'gone@acme.com', reason: 'hard_bounce' }]);
  });

  it('leaves an address that has never bounced alone', async () => {
    await send(1, 'fine@acme.com', { delivered: true });
    await runMigration();

    expect(await db.all('SELECT email FROM suppression_list')).toEqual([]);
  });

  it('spares an address that has taken delivery before', async () => {
    // 303 of the 1,403 look like this. A full mailbox is not a dead address,
    // and some of them are customers who still need their receipts.
    await send(1, 'customer@acme.com', { delivered: true });
    await send(2, 'customer@acme.com', { bounced: true });
    await runMigration();

    expect(await db.all('SELECT email FROM suppression_list')).toEqual([]);
  });

  it('spares an address that has opened something, even with no delivery recorded', async () => {
    await send(1, 'reader@acme.com', { opened: true });
    await send(2, 'reader@acme.com', { bounced: true });
    await runMigration();

    expect(await db.all('SELECT email FROM suppression_list')).toEqual([]);
  });

  it('records each address once, however many times it bounced', async () => {
    await send(1, 'gone@acme.com', { bounced: true });
    await send(2, 'gone@acme.com', { bounced: true });
    await send(3, 'GONE@acme.com', { bounced: true });
    await runMigration();

    expect(await db.all('SELECT email FROM suppression_list')).toHaveLength(1);
  });

  it('does not overwrite a reason already recorded', async () => {
    await send(1, 'left@acme.com', { bounced: true });
    await db.run(
      `INSERT INTO suppression_list (email, reason, source) VALUES ('left@acme.com', 'unsubscribed', 'user_request')`,
    );
    await runMigration();

    const rows = await db.all<{ reason: string }>('SELECT reason FROM suppression_list');
    expect(rows).toEqual([{ reason: 'unsubscribed' }]);
  });

  it('cancels what was still queued to a suppressed address', async () => {
    await send(1, 'gone@acme.com', { bounced: true });
    await send(2, 'gone@acme.com', { status: 'scheduled' });
    await runMigration();

    const row = await db.all<{ status: string; error: string }>(
      'SELECT status, error FROM email_sends WHERE id = 2',
    );
    expect(row).toEqual([{ status: 'cancelled', error: 'bounced_before' }]);
  });

  it('leaves an email that already went out as sent', async () => {
    await send(1, 'gone@acme.com', { bounced: true });
    await runMigration();

    const row = await db.all<{ status: string }>('SELECT status FROM email_sends WHERE id = 1');
    expect(row).toEqual([{ status: 'sent' }]);
  });

  it('does not cancel a queued email to someone who is fine', async () => {
    await send(1, 'gone@acme.com', { bounced: true });
    await send(2, 'fine@acme.com', { status: 'scheduled' });
    await runMigration();

    const row = await db.all<{ status: string }>('SELECT status FROM email_sends WHERE id = 2');
    expect(row).toEqual([{ status: 'scheduled' }]);
  });
});

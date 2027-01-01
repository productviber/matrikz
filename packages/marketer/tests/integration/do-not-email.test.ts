/** The do-not-email list, which every brand shares: adding, finding and taking off. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../src/index';
import { KV_UNSUBSCRIBE_PREFIX } from '../../src/constants';
import { addSuppression, blockAddresses, isSuppressed } from '../../src/lib/suppression';
import { createMockCtx, makeRequest } from '../helpers';
import { createRealDb, type RealDb } from '../real-db';

const LIST = '/api/admin/do-not-email';
const COLD = 8;

let db: RealDb;
let env: any;
beforeAll(async () => { db = await createRealDb(); }, 60_000);
afterAll(async () => { await db?.dispose(); });
beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await db.run('DELETE FROM suppression_list');
  await db.run('DELETE FROM email_sends');
  env = db.env({ ADMIN_TOKEN: 'admin', WEBHOOK_SIGNING_SECRET: 's', AFFILIATE_AUTH_SECRET: 's' } as any);
});
afterEach(() => { vi.restoreAllMocks(); });

async function call(method: string, path = '', body?: unknown, token = 'admin') {
  const response = await worker.fetch(makeRequest(method, `${LIST}${path}`, body, { Authorization: `Bearer ${token}` }), env, createMockCtx());
  return { status: response.status, body: await response.json() as any };
}
const add = async (emails: unknown, why?: string) => (await call('POST', '', { emails, why })).body.data;
const listed = async (search = '') => (await call('GET', `?search=${encodeURIComponent(search)}`)).body.data;
const entry = async (email: string) => (await db.all<any>('SELECT * FROM suppression_list WHERE email = ?', email))[0];
async function queued(email: string, status = 'scheduled') {
  const [step] = await db.all<{ id: number }>('SELECT id FROM email_steps WHERE sequence_id = ? LIMIT 1', COLD);
  await db.run('INSERT INTO email_sends (contact_email, sequence_id, step_id, status, scheduled_at) VALUES (?, ?, ?, ?, 1)', email, COLD, step.id, status);
}
const states = async () => (await db.all<any>('SELECT contact_email, status, error FROM email_sends ORDER BY id')).map((row) => Object.values(row));

describe('the do-not-email list', () => {
  it('is only for the admin key', async () => {
    expect((await call('GET', '', undefined, 'wrong')).status).toBe(401);
    expect((await call('POST', '', { emails: 'a@example.com' }, 'wrong')).status).toBe(401);
    expect((await call('POST', '/remove', { email: 'a@example.com' }, 'wrong')).status).toBe(401);
    expect(await db.all('SELECT * FROM suppression_list')).toEqual([]);
    expect((await call('DELETE')).status).toBe(404);
  });

  it('takes addresses out of whatever was pasted, and cancels what is waiting for them', async () => {
    await queued('Sam@Shop.example');
    await queued('sam@shop.example');
    await queued('sam@shop.example', 'sent');
    await queued('other@shop.example');
    await addSuppression(env.DB, 'left@shop.example', 'unsubscribed', 'user_request');

    const text = `"Sam S." <Sam@Shop.example>, o'brien@shop.example;left@shop.example
      'quoted@shop.example' mailto:mail@shop.example. broken@ @alone two@at@signs.example nobody`;
    expect(await add(text, ' Closed down ')).toEqual({
      added: 4, alreadyListed: 1, cancelled: 2, notAddresses: ['broken@', '@alone', 'two@at@signs.example'],
    });
    expect((await listed()).entries.map((one: any) => [one.email, one.why, one.canRemove])).toEqual([
      ['mail@shop.example', 'Closed down', true], ['quoted@shop.example', 'Closed down', true], ["o'brien@shop.example", 'Closed down', true],
      ['sam@shop.example', 'Closed down', true], ['left@shop.example', null, false],
    ]);
    expect(await states()).toEqual([
      ['Sam@Shop.example', 'cancelled', 'Closed down'], ['sam@shop.example', 'cancelled', 'Closed down'],
      ['sam@shop.example', 'sent', null], ['other@shop.example', 'scheduled', null],
    ]);
  });

  it('says so when there is no address to add', async () => {
    for (const emails of ['nobody here', '', undefined, { a: 1 }, 'broken@']) {
      expect(await call('POST', '', { emails })).toMatchObject({ status: 400, body: { error: 'No email address found in that text.' } });
    }
    expect((await worker.fetch(new Request(`https://test.workers.dev${LIST}`, { method: 'POST', headers: { Authorization: 'Bearer admin' }, body: 'not json' }), env, createMockCtx())).status).toBe(400);
  });

  it('is counted by kind and searched by any part of an address', async () => {
    await blockAddresses(env.DB, ['a@shop.example', 'b_1@shop.example', 'c@else.example'], { via: 'test', why: '' });
    await addSuppression(env.DB, 'd@shop.example', 'hard_bounce', 'brevo_webhook');
    const all = await listed();
    expect(all).toMatchObject({ total: 4, matching: 4, counts: { manual: 3, hard_bounce: 1 } });
    expect(await listed(' SHOP.example ')).toMatchObject({ total: 4, matching: 3 });
    // "_" and "%" are ordinary characters here.
    expect((await listed('b_1')).entries.map((one: any) => one.email)).toEqual(['b_1@shop.example']);
    expect((await listed('%')).entries).toEqual([]);
    expect((await call('GET', '?limit=2')).body.data).toMatchObject({ matching: 4, entries: [{}, {}] });
  });

  it('lets go only of what we added ourselves', async () => {
    await add('ours@shop.example');
    await addSuppression(env.DB, 'left@shop.example', 'unsubscribed', 'user_request');
    await addSuppression(env.DB, 'angry@shop.example', 'spam_complaint', 'brevo_webhook');
    await addSuppression(env.DB, 'gone@shop.example', 'hard_bounce', 'brevo_webhook');

    expect(await call('POST', '/remove', { email: ' Ours@shop.example' })).toMatchObject({ status: 200 });
    expect(await isSuppressed(env.DB, 'ours@shop.example')).toBe(false);
    for (const [email, because] of [['left', 'asked not to be emailed'], ['angry', 'as spam'], ['gone', 'refused our mail']]) {
      const { status, body } = await call('POST', '/remove', { email: `${email}@shop.example` });
      expect([status, body.error]).toEqual([400, expect.stringContaining(because)]);
      expect(await isSuppressed(env.DB, `${email}@shop.example`)).toBe(true);
    }
    expect((await call('POST', '/remove', { email: 'never@shop.example' })).status).toBe(404);
    expect((await call('POST', '/remove', {})).status).toBe(404);
  });

  it('keeps someone who left or bounced after we had added them', async () => {
    await add(['a@shop.example', 'b@shop.example'], 'Closed down');
    await addSuppression(env.DB, 'a@shop.example', 'unsubscribed', 'user_request');
    expect(await entry('a@shop.example')).toMatchObject({ reason: 'unsubscribed', source: 'user_request', metadata: null });
    expect((await call('POST', '/remove', { email: 'a@shop.example' })).status).toBe(400);
    // A bounce leaves our entry as it is, but marks the address as well.
    await env.KV_MARKETING.put(`${KV_UNSUBSCRIBE_PREFIX}b@shop.example`, '1');
    expect((await call('POST', '/remove', { email: 'b@shop.example' })).status).toBe(400);
    expect(await isSuppressed(env.DB, 'b@shop.example')).toBe(true);
  });

  it('puts what a person told us above what we noted, and never the other way round', async () => {
    const reasonAfter = async (...reasons: ('manual' | 'hard_bounce' | 'unsubscribed' | 'spam_complaint')[]) => {
      await db.run('DELETE FROM suppression_list');
      for (const reason of reasons) await addSuppression(env.DB, 'Sam@shop.example', reason, 'admin');
      return (await entry('sam@shop.example')).reason;
    };
    expect(await reasonAfter('manual', 'unsubscribed')).toBe('unsubscribed');
    expect(await reasonAfter('hard_bounce', 'spam_complaint')).toBe('spam_complaint');
    expect(await reasonAfter('unsubscribed', 'spam_complaint')).toBe('spam_complaint');
    expect(await reasonAfter('spam_complaint', 'unsubscribed', 'hard_bounce', 'manual')).toBe('spam_complaint');
    expect(await reasonAfter('unsubscribed', 'manual')).toBe('unsubscribed');
    expect(await reasonAfter('manual', 'hard_bounce')).toBe('manual');
  });
});

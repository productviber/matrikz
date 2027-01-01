/**
 * The do-not-email list. Every brand shares it: nobody on it is emailed by any.
 *
 *   GET  /api/admin/do-not-email?search=&limit=   the latest entries, and how many there are of each kind
 *   POST /api/admin/do-not-email                  { emails, why } adds by hand, and cancels what is waiting for them
 *   POST /api/admin/do-not-email/remove           { email } takes off an entry of ours
 */

import type { Env } from '../../types';
import { PAGINATION, PATTERNS } from '../../constants';
import { execute, query, queryOne } from '../../lib/db';
import { badRequest, notFound, ok } from '../../lib/response';
import { blockAddresses, type SuppressionReason } from '../../lib/suppression';
import { isUnsubscribed } from '../gdpr';
import { parsePositiveIntParam } from './admin-lib';

const MOST_AT_ONCE = 5000;
const MAX_WHY_CHARS = 200;

/** Only a note of our own can be taken off. The others record what someone else decided. */
const WHY_IT_STAYS: Record<Exclude<SuppressionReason, 'manual'>, string> = {
  unsubscribed: 'They asked not to be emailed, so this address stays on the list.',
  spam_complaint: 'They reported an email as spam, so this address stays on the list.',
  hard_bounce: 'Its mail server refused our mail, so this address stays on the list.',
};

export async function handleDoNotEmail(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const removing = url.pathname.endsWith('/remove');
  if (request.method === 'GET' && !removing) return showList(env, url.searchParams);
  if (request.method !== 'POST') return notFound();

  const body = await request.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object') return badRequest('Expected a JSON object');
  return removing ? remove(env, body) : add(env, body);
}

async function showList(env: Env, params: URLSearchParams): Promise<Response> {
  const search = (params.get('search') ?? '').trim().toLowerCase();
  const limit = parsePositiveIntParam(params.get('limit'), PAGINATION.DEFAULT_PAGE_SIZE, PAGINATION.MAX_PAGE_SIZE);
  const [counts, matching, entries] = await Promise.all([
    query<{ reason: SuppressionReason; count: number }>(
      env.DB,
      `SELECT reason, COUNT(*) AS count FROM suppression_list GROUP BY reason ORDER BY count DESC`,
    ),
    queryOne<{ count: number }>(
      env.DB,
      `SELECT COUNT(*) AS count FROM suppression_list WHERE ? = '' OR instr(lower(email), ?) > 0`,
      [search, search],
    ),
    query<{ email: string; reason: SuppressionReason; why: string | null; addedAt: number }>(
      env.DB,
      `SELECT email, reason, json_extract(metadata, '$.why') AS why, created_at AS addedAt
         FROM suppression_list
        WHERE ? = '' OR instr(lower(email), ?) > 0
        ORDER BY created_at DESC, id DESC LIMIT ?`,
      [search, search, limit],
    ),
  ]);
  return ok({
    total: counts.reduce((total, { count }) => total + count, 0),
    counts: Object.fromEntries(counts.map(({ reason, count }) => [reason, count])),
    matching: matching?.count ?? 0,
    entries: entries.map((entry) => ({ ...entry, canRemove: entry.reason === 'manual' })),
  });
}

/** Addresses are taken from whatever was pasted: a column, a comma list, or "Name <address>". */
async function add(env: Env, body: Record<string, unknown>): Promise<Response> {
  const text = Array.isArray(body.emails) ? body.emails.join('\n') : String(body.emails ?? '');
  // An apostrophe can be part of a name, as in o'brien@, so it only goes from the ends.
  const words = text.split(/[\s,;:<>()"]+/).filter((word) => word.includes('@'));
  const found = [...new Set(words.map((word) => word.replace(/^'+|['.]+$/g, '').toLowerCase()))];
  const isAddress = (word: string) => PATTERNS.EMAIL.test(word) && word.length <= 254;
  const emails = found.filter(isAddress);
  const notAddresses = found.filter((word) => !isAddress(word));
  if (emails.length === 0) return badRequest('No email address found in that text.');
  if (emails.length > MOST_AT_ONCE) return badRequest(`That is ${emails.length} addresses. Add up to ${MOST_AT_ONCE} at a time.`);

  const why = typeof body.why === 'string' ? body.why.trim().slice(0, MAX_WHY_CHARS) : '';
  const { added, cancelled } = await blockAddresses(env.DB, emails, { via: 'admin_page', why });
  return ok({ added, alreadyListed: emails.length - added, cancelled, notAddresses });
}

async function remove(env: Env, body: Record<string, unknown>): Promise<Response> {
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const entry = await queryOne<{ reason: SuppressionReason }>(env.DB, `SELECT reason FROM suppression_list WHERE email = ?`, [email]);
  if (!entry) return notFound('This address is not on the list.');
  if (entry.reason !== 'manual') return badRequest(WHY_IT_STAYS[entry.reason]);
  // Unsubscribing and bouncing leave a second mark, also when we had listed the address first.
  if (await isUnsubscribed(env, email)) {
    return badRequest('Since we added it, this address has refused our mail or asked not to be emailed, so it stays on the list.');
  }

  await execute(env.DB, `DELETE FROM suppression_list WHERE email = ? AND reason = 'manual'`, [email]);
  return ok({ removed: email });
}

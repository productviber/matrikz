/**
 * What became of each email after it left: arrived, refused, opened or clicked.
 * A click on Unsubscribe is kept apart, because it is not interest.
 *
 * Brevo reports this as it happens (routes/webhooks.ts). It also keeps a log,
 * which loadPastOutcomes reads for emails sent before those reports were set up.
 * Neither changes a contact, nor sends, moves or cancels an email.
 */

import type { Env } from '../../types';
import { EMAIL_CONFIG, EMAIL_STATUS } from '../../constants';
import { execute, queryOne } from '../db';
import { DEFAULT_BRAND, emailApiKeyFor } from '../brands';

/** The first time each thing happened is kept, so the same report can arrive twice. */
const SET = {
  delivered: 'delivered_at = MIN(COALESCE(es.delivered_at, report.at), report.at)',
  bounced: 'bounced_at = MIN(COALESCE(es.bounced_at, report.at), report.at)',
  opened: 'opened_at = MIN(COALESCE(es.opened_at, report.at), report.at), open_count = MAX(es.open_count, 1)',
  clicked: 'clicked_at = MIN(COALESCE(es.clicked_at, report.at), report.at), click_count = MAX(es.click_count, 1)',
  unsubscribeClicked: 'unsubscribe_clicked_at = MIN(COALESCE(es.unsubscribe_clicked_at, report.at), report.at)',
} as const;

export type Outcome = keyof typeof SET;

export interface OutcomeReport {
  /** Our own id for the email, from the "send:<id>" tag it was sent with. */
  sendId: number | null;
  /** The provider's id, for emails sent before those tags. */
  messageId: string | null;
  email: string;
  /** Unix seconds. */
  at: number;
}

/**
 * What to set on an email that something was reported about. Whatever we had
 * noted, the report proves that it left. Without this, one that went out just
 * before we lost touch still reads as waiting, and would be sent again.
 *
 * `row` is what the table is called in the statement, with its dot, or nothing.
 */
export const itLeft = (row: string, reportedAt: string) => `status = '${EMAIL_STATUS.SENT}',
              error = CASE WHEN ${row}status = '${EMAIL_STATUS.SENT}' THEN ${row}error END,
              sent_at = COALESCE(${row}sent_at, ${reportedAt})`;

/** Note an outcome on the emails it is about. Returns how many were found. */
export async function recordOutcomes(db: Env['DB'], outcome: Outcome, reports: OutcomeReport[]): Promise<number> {
  // The earliest report for each email. The address is part of the match, so that a
  // stray report cannot hide the real one.
  const bySend = new Map<string, [number, string, number]>();
  const byMessage = new Map<string, [string, string, number]>();
  for (const { sendId, messageId, at, ...report } of reports) {
    const email = report.email.toLowerCase();
    const key = `${sendId ?? messageId} ${email}`;
    if (sendId) {
      if (at < (bySend.get(key)?.[2] ?? Infinity)) bySend.set(key, [sendId, email, at]);
    } else if (messageId) {
      if (at < (byMessage.get(key)?.[2] ?? Infinity)) byMessage.set(key, [messageId, email, at]);
    }
  }

  let found = 0;
  for (const [column, rows] of [['id', [...bySend.values()]], ['brevo_message_id', [...byMessage.values()]]] as const) {
    if (rows.length === 0) continue;
    const result = await execute(
      db,
      `UPDATE email_sends AS es SET ${SET[outcome]}, ${itLeft('es.', 'report.at')}
         FROM (SELECT value ->> 0 AS id, value ->> 1 AS email, value ->> 2 AS at FROM json_each(?)) AS report
        WHERE es.${column} = report.id AND lower(es.contact_email) = report.email`,
      [JSON.stringify(rows)],
    );
    found += result.meta?.changes ?? 0;
  }
  return found;
}

/** Whether a clicked link was the one to stop getting emails. */
export function isUnsubscribeLink(link: unknown): boolean {
  return typeof link === 'string' && /^https?:\/\/[^/?#]+\/unsubscribe\b/i.test(link);
}

/** Our id for an email, from a tag in any of the shapes Brevo returns them. */
export function sendIdFromTag(tag: unknown): number | null {
  const match = typeof tag === 'string' ? /\bsend:(\d{1,15})\b/.exec(tag) : null;
  return match ? Number(match[1]) : null;
}

// ─── Brevo's log ────────────────────────────────────────────────────────────

/** Which of Brevo's logs to read, and what each means here. "loadedByProxy" is left out: nobody opened those. */
const LOGS: ReadonlyArray<readonly [event: string, outcome: Outcome]> = [
  ['delivered', 'delivered'],
  ['opened', 'opened'],
  ['clicks', 'clicked'],
  ['hardBounces', 'bounced'],
  ['softBounces', 'bounced'],
  ['blocked', 'bounced'],
  ['invalid', 'bounced'],
];
const PAGE_SIZE = 2500;
/** Brevo refuses a range of more than 90 days. */
const DAYS_PER_READ = 89;

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const addDays = (day: string, days: number) => dayOf(Date.parse(day) + days * 86_400_000);

/** A problem worth telling the person who asked. */
export class PastOutcomesError extends Error {}

export interface PastOutcomesPage {
  /** Pass this back to carry on, or null when there is no more. */
  cursor: string | null;
  /** The earliest day read so far. */
  readBackTo: string;
  /** How many of our emails this page had news of. */
  found: number;
}

/**
 * Read one page of Brevo's log into email_sends, newest first. The cursor is
 * "<last day of the range>.<log>.<offset>".
 *
 * `brand` says whose Brevo account to read. A brand that sends on its own key
 * has its own account, and its sends appear in no other account's log, so
 * reading with the shared key would report that nothing bounced when plenty
 * had. The sends this records against are matched by message id and address,
 * which are unique across accounts, so a page read for one brand cannot be
 * attributed to another's email.
 */
export async function loadPastOutcomes(env: Env, cursor: string | null, brand = DEFAULT_BRAND): Promise<PastOutcomesPage> {
  const apiKey = emailApiKeyFor(env, brand);
  if ((env.EMAIL_PROVIDER ?? EMAIL_CONFIG.DEFAULT_PROVIDER) !== 'brevo' || !apiKey) {
    throw new PastOutcomesError('Past results can only be loaded when emails are sent with Brevo');
  }
  const position = /^(\d{4}-\d{2}-\d{2})\.([0-6])\.(\d{1,7})$/.exec(cursor ?? `${dayOf(Date.now())}.0.0`);
  if (!position || Number.isNaN(Date.parse(position[1]))) throw new PastOutcomesError('cursor is not valid');
  const [, endDate] = position;
  const log = Number(position[2]);
  const offset = Number(position[3]);

  // How far back to read: this brand's first send, not the whole table's. A new
  // brand would otherwise be read back through years of another's history.
  const oldest = await queryOne<{ at: number | null }>(
    env.DB,
    `SELECT MIN(es.sent_at) AS at FROM email_sends es
     JOIN email_sequences seq ON es.sequence_id = seq.id
     WHERE es.status = '${EMAIL_STATUS.SENT}' AND seq.brand = ?`,
    [brand],
  );
  if (!oldest?.at) return { cursor: null, readBackTo: endDate, found: 0 };
  const firstDay = dayOf(oldest.at * 1000);
  const startDate = [addDays(endDate, 1 - DAYS_PER_READ), firstDay].sort()[1];
  if (startDate > endDate) return { cursor: null, readBackTo: endDate, found: 0 };

  const [event, outcome] = LOGS[log];
  const entries = await readBrevoLog(apiKey, { event, startDate, endDate, offset });
  const reportsFrom = (some: BrevoLogEntry[]) => some.flatMap((entry) => {
    const at = Math.floor(Date.parse(entry.date) / 1000);
    if (!Number.isFinite(at) || !entry.email) return [];
    return [{ sendId: sendIdFromTag(entry.tag), messageId: entry.messageId ?? null, email: entry.email, at }];
  });
  const leaving = outcome === 'clicked' ? entries.filter((entry) => isUnsubscribeLink(entry.link)) : [];
  const found = await recordOutcomes(env.DB, outcome, reportsFrom(entries.filter((entry) => !leaving.includes(entry))))
    + await recordOutcomes(env.DB, 'unsubscribeClicked', reportsFrom(leaving));

  let next: string | null;
  if (entries.length === PAGE_SIZE) next = `${endDate}.${log}.${offset + PAGE_SIZE}`;
  else if (log + 1 < LOGS.length) next = `${endDate}.${log + 1}.0`;
  else next = startDate > firstDay ? `${addDays(startDate, -1)}.0.0` : null;
  return { cursor: next, readBackTo: startDate, found };
}

interface BrevoLogEntry {
  date: string;
  email?: string;
  messageId?: string;
  tag?: string;
  /** The link that was clicked. */
  link?: string;
}

async function readBrevoLog(
  apiKey: string,
  range: { event: string; startDate: string; endDate: string; offset: number },
): Promise<BrevoLogEntry[]> {
  const params = new URLSearchParams({
    event: range.event, startDate: range.startDate, endDate: range.endDate,
    limit: String(PAGE_SIZE), offset: String(range.offset), sort: 'asc',
  });
  let response: Response;
  try {
    response = await fetch(`${EMAIL_CONFIG.BREVO_EVENTS_URL}?${params}`, {
      headers: { [EMAIL_CONFIG.BREVO_AUTH_HEADER]: apiKey, accept: 'application/json' },
      signal: AbortSignal.timeout(25_000),
    });
  } catch {
    throw new PastOutcomesError('Brevo did not answer. What was loaded so far is kept; please try again.');
  }
  const body = await response.json().catch(() => ({})) as { events?: BrevoLogEntry[]; code?: string; message?: string };
  if (response.ok) return body.events ?? [];
  // How Brevo says that a list is empty.
  if (body.code === 'document_not_found') return [];
  throw new PastOutcomesError(`Brevo refused: ${body.message ?? `error ${response.status}`}`);
}

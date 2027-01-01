/**
 * Which listing invitations go out in this run.
 *
 * An invitation is not mail anyone is waiting for, so it goes at a pace that
 * keeps the sender's name good and lets the brake act on the day's first
 * results. All of a day's invitations once left within one minute, before a
 * single bounce had been reported.
 *
 *   When      during the day where the shops are, spread over it
 *   How many  up to the brand's daily limit
 *   Who       addresses known to exist first, one in five not yet known, and
 *             never two at one company within three days
 */

import type { Env } from '../../types';
import { EMAIL_STATUS, SECONDS_PER_DAY } from '../../constants';
import { LISTING_INVITE } from '../brand-contacts';
import type { Brand } from '../brands';
import { query, queryOne } from '../db';
import { inviteBrake } from '../deliverability';
import { COMPLIANCE } from '../warmup';
import { companyDomain } from './address';

/** Every shop invited so far is in India, which keeps one time all year. They open late and trade at weekends. */
export const INVITE_HOURS = { place: 'India', utcOffset: 5.5, from: 10, to: 18 } as const;

/** For a brand that has set no limit. "No limit" suits a welcome email, not writing to thousands of strangers. */
export const INVITES_WITHOUT_LIMIT = 50;

/**
 * One invitation in this many goes to an address nobody has confirmed. Yahoo,
 * Microsoft and Rediff never say whether a mailbox exists, so those shops would
 * otherwise wait for ever. About one in eight of them is dead, and one in five
 * keeps that under 3% of the day's mail, against the 5% that stops everything.
 */
const ONE_IN = 5;

/** After a late start, catch up over at least this many runs. */
const CATCH_UP_RUNS = 12;
const RUN_SECONDS = 300;

/** How many of today's invitations are due by now and not yet sent. */
export function inviteSlots(at: number, sentToday: number, limit: number): number {
  const local = (at + INVITE_HOURS.utcOffset * 3600) % SECONDS_PER_DAY;
  const opens = INVITE_HOURS.from * 3600;
  const closes = INVITE_HOURS.to * 3600;
  if (local < opens || local >= closes) return 0;
  const dueByNow = Math.ceil(limit * Math.min(1, (local - opens + RUN_SECONDS) / (closes - opens)));
  return Math.max(0, Math.min(dueByNow - sentToday, Math.ceil(limit / CATCH_UP_RUNS)));
}

/** Everything a brand has sent since midnight UTC, whatever it was. */
export async function countSentToday(env: Env, brand: string, at: number): Promise<number> {
  const today = await queryOne<{ n: number }>(
    env.DB,
    `SELECT COUNT(*) AS n FROM email_sends es
     JOIN email_sequences seq ON es.sequence_id = seq.id
     WHERE seq.brand = ? AND es.status = '${EMAIL_STATUS.SENT}' AND es.sent_at >= ?`,
    [brand, Math.floor(at / SECONDS_PER_DAY) * SECONDS_PER_DAY],
  );
  return today?.n ?? 0;
}

interface Waiting {
  id: number;
  email: string;
}

const DOMAIN = `lower(substr(es.contact_email, instr(es.contact_email, '@') + 1))`;

/** The sends to make now, as ids. `force` skips the hours and the pace, never the limit, the brake or the gap. */
export async function pickInvitations(
  env: Env,
  brand: Brand,
  at: number,
  { force = false, most }: { force?: boolean; most: number },
): Promise<number[]> {
  // Visibility lists nobody's business, so it never has any.
  if (brand.isDefault) return [];
  const limit = brand.dailySendLimit ?? INVITES_WITHOUT_LIMIT;
  if (!force && inviteSlots(at, 0, limit) === 0) return [];

  const due = `es.status = '${EMAIL_STATUS.SCHEDULED}' AND es.scheduled_at <= ? AND seq.brand = ? AND seq.trigger_event = '${LISTING_INVITE}'`;
  const from = `FROM email_sends es JOIN email_sequences seq ON seq.id = es.sequence_id`;
  if (!await queryOne(env.DB, `SELECT es.id ${from} WHERE ${due} LIMIT 1`, [at, brand.slug])) return [];

  const sentToday = await countSentToday(env, brand.slug, at);
  const slots = Math.min(most, force ? limit - sentToday : inviteSlots(at, sentToday, limit));
  if (slots <= 0) return [];

  const brake = await inviteBrake(env, brand.slug);
  if (brake) {
    console.error(`[Email] ${brand.slug} invitations held (${brake.reason}: ${brake.count} of ${brake.sent} in 7 days)${brake.confirmedMayGo ? ', except to addresses known to exist' : ''}. They stay scheduled.`);
    if (!brake.confirmedMayGo) return [];
  }

  // Several branches of one chain are one company to its mail server, and a run
  // of the same email arriving there together is what a spam filter looks for.
  const lately = await query<{ domain: string }>(
    env.DB,
    `SELECT DISTINCT ${DOMAIN} AS domain FROM email_sends es WHERE es.status = '${EMAIL_STATUS.SENT}' AND es.sent_at > ?`,
    [at - COMPLIANCE.MIN_DOMAIN_GAP_HOURS * 3600],
  );
  const written = new Set(lately.map((row) => row.domain).filter((domain) => companyDomain(`x@${domain}`)));

  const waiting = (known: boolean) => query<Waiting>(
    env.DB,
    `SELECT es.id, es.contact_email AS email ${from}
     LEFT JOIN brand_contacts c ON c.brand = seq.brand AND c.email = es.contact_email
     WHERE ${due} AND COALESCE(json_extract(c.metadata, '$.mailbox') = 'live', 0) = ?
       AND ${DOMAIN} NOT IN (SELECT value FROM json_each(?))
     ORDER BY es.scheduled_at, es.id LIMIT ?`,
    [at, brand.slug, known ? 1 : 0, JSON.stringify([...written]), slots * 20 + 50],
  );
  const known = await waiting(true);
  const unknown = brake ? [] : await waiting(false);

  /** The next one whose company has not been written to, in this run or lately. */
  const take = (line: Waiting[]): Waiting | undefined => {
    for (let next = line.shift(); next; next = line.shift()) {
      const company = companyDomain(next.email);
      if (company && written.has(company)) continue;
      if (company) written.add(company);
      return next;
    }
    return undefined;
  };

  const picked: number[] = [];
  while (picked.length < slots) {
    const tryUnknown = (sentToday + picked.length) % ONE_IN === ONE_IN - 1;
    const next = tryUnknown ? take(unknown) ?? take(known) : take(known) ?? take(unknown);
    if (!next) break;
    picked.push(next.id);
  }
  return picked;
}

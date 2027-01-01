/**
 * Whether a brand's emails are working: who was emailed, what happened to each
 * email, who signed up or bought afterwards, and who is worth writing to.
 *
 *   GET /api/admin/brands/:slug/results?days=90    leave days out for all time
 */

import type { Env } from '../../types';
import { EMAIL_STATUS, KV_PREFIX, PERSONAL_EMAIL_DOMAINS } from '../../constants';
import { LISTING_INVITE } from '../../lib/brand-contacts';
import { isDefaultBrand, type BrandRow } from '../../lib/brands';
import { now, query, queryOne } from '../../lib/db';
import { inviteBrake } from '../../lib/deliverability';
import { INVITES_WITHOUT_LIMIT, INVITE_HOURS } from '../../lib/email/invitations';
import { lastTrouble } from '../../lib/email/provider-trouble';
import { ok } from '../../lib/response';
import { parsePositiveIntParam, safeJsonParse } from './admin-lib';

const MAX_DAYS = 3650;
/** As many as someone would write to by hand. */
const MOST_REACTED = 50;

/**
 * The brand's emails that left in the period, one row each. A later open or
 * click proves an email arrived, even if an earlier try was refused.
 */
const MAIL = `
  WITH mail AS (
    SELECT es.contact_email AS email, es.sequence_id, es.step_id, es.sent_at,
           (seq.trigger_event LIKE 'outbound.%' OR seq.trigger_event = '${LISTING_INVITE}') AS cold,
           COALESCE(es.delivered_at, es.opened_at, es.clicked_at, es.unsubscribe_clicked_at, es.replied_at) IS NOT NULL AS arrived,
           es.bounced_at IS NOT NULL AS refused,
           COALESCE(es.opened_at, es.clicked_at) IS NOT NULL AS opened,
           es.clicked_at IS NOT NULL AS clicked,
           es.replied_at IS NOT NULL AS replied
      FROM email_sends es
      JOIN email_sequences seq ON seq.id = es.sequence_id
     WHERE seq.brand = ? AND es.status = '${EMAIL_STATUS.SENT}' AND es.sent_at >= ?
  )`;

const COUNTS = ['sent', 'arrived', 'refused', 'opened', 'clicked', 'replied'] as const;
type Counts = Record<(typeof COUNTS)[number], number>;

/** Listing invitations still to go, how many are for addresses known to exist, and how fast they leave. */
async function invitesWaiting(env: Env, row: BrandRow) {
  const waiting = await queryOne<{ count: number; confirmed: number }>(
    env.DB,
    `SELECT COUNT(*) AS count, COALESCE(SUM(json_extract(c.metadata, '$.mailbox') = 'live'), 0) AS confirmed
       FROM email_sends es
       JOIN email_sequences seq ON seq.id = es.sequence_id
       LEFT JOIN brand_contacts c ON c.brand = seq.brand AND c.email = es.contact_email
      WHERE seq.brand = ? AND seq.trigger_event = '${LISTING_INVITE}' AND es.status = '${EMAIL_STATUS.SCHEDULED}'`,
    [row.slug],
  );
  if (!waiting?.count) return null;
  const { place, from, to } = INVITE_HOURS;
  return { ...waiting, perDay: row.daily_send_limit || INVITES_WITHOUT_LIMIT, hours: { place, from, to } };
}

/** Why the provider takes none of this brand's mail. Null once an email has gone out again. */
async function providerTrouble(env: Env, brand: string) {
  const trouble = await lastTrouble(env, brand);
  if (!trouble) return null;
  const isOver = await queryOne(
    env.DB,
    `SELECT es.id FROM email_sends es JOIN email_sequences seq ON seq.id = es.sequence_id
      WHERE seq.brand = ? AND es.status = '${EMAIL_STATUS.SENT}' AND es.sent_at >= ? LIMIT 1`,
    [brand, trouble.at],
  );
  return isOver ? null : trouble;
}

/** The first of these details that the brand gave us, since each brand names them its own way. */
const detail = (known: Record<string, unknown>, names: string[]): string | null =>
  names.map((name) => known[name]).find((value): value is string => typeof value === 'string' && value.trim() !== '') ?? null;

/**
 * Who replied, clicked or opened, the most interested first. Counts alone do not
 * say whom to write to. Those who asked not to be emailed are left out.
 */
async function whoReacted(env: Env, scope: unknown[]) {
  const people = await query<{
    email: string; repliedAt: number | null; clickedAt: number | null; openedAt: number | null; status: string | null; metadata: string | null;
  }>(
    env.DB,
    `SELECT es.contact_email AS email, MAX(es.replied_at) AS repliedAt, MAX(es.clicked_at) AS clickedAt, MAX(es.opened_at) AS openedAt,
            c.status, c.metadata
       FROM email_sends es
       JOIN email_sequences seq ON seq.id = es.sequence_id
       LEFT JOIN brand_contacts c ON c.brand = seq.brand AND c.email = es.contact_email
      WHERE seq.brand = ? AND es.status = '${EMAIL_STATUS.SENT}' AND es.sent_at >= ?
        AND COALESCE(es.replied_at, es.clicked_at, es.opened_at) IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM suppression_list s WHERE s.email = es.contact_email)
      GROUP BY es.contact_email
      ORDER BY MAX(es.replied_at) IS NULL, MAX(es.clicked_at) IS NULL, MAX(COALESCE(es.replied_at, es.clicked_at, es.opened_at)) DESC
      LIMIT ${MOST_REACTED}`,
    scope,
  );
  return people.map(({ metadata, ...person }) => {
    const known = safeJsonParse<Record<string, unknown>>(metadata, {});
    const page = detail(known, ['listingUrl', 'website', 'url']);
    return {
      ...person,
      name: detail(known, ['shopName', 'companyName', 'company', 'name', 'firstName']),
      place: detail(known, ['city', 'state', 'country']),
      // It becomes a link, and it came from outside.
      page: page && /^https?:\/\//i.test(page) ? page : null,
    };
  });
}

const sum = (rows: Counts[]): Counts =>
  Object.fromEntries(COUNTS.map((name) => [name, rows.reduce((total, row) => total + row[name], 0)])) as Counts;

export async function brandResults(request: Request, env: Env, row: BrandRow): Promise<Response> {
  const days = parsePositiveIntParam(new URL(request.url).searchParams.get('days'), 0, MAX_DAYS);
  const scope = [row.slug, days > 0 ? now() - days * 86_400 : 0];
  const isVisibility = isDefaultBrand(row.slug);

  const [emails, people, joined, colleagues, optedOut, unreported, replies, historyLoaded, invitesHeld, waiting, reacted, trouble, copiedAt] = await Promise.all([
    query<Counts & { series: number; seriesName: string; event: string; key: string }>(
      env.DB,
      `${MAIL}
       SELECT m.sequence_id AS series, seq.name AS seriesName, seq.trigger_event AS event, est.template_key AS key,
              COUNT(*) AS sent, SUM(m.arrived) AS arrived, SUM(m.refused AND NOT m.arrived) AS refused,
              SUM(m.opened) AS opened, SUM(m.clicked) AS clicked, SUM(m.replied) AS replied
         FROM mail m
         JOIN email_steps est ON est.id = m.step_id
         JOIN email_sequences seq ON seq.id = m.sequence_id
        GROUP BY m.step_id
        ORDER BY m.sequence_id, est.step_order`,
      scope,
    ),
    query<{ series: number | null; people: number }>(
      env.DB,
      `${MAIL}
       SELECT NULL AS series, COUNT(DISTINCT email) AS people FROM mail
        UNION ALL
       SELECT sequence_id, COUNT(DISTINCT email) FROM mail GROUP BY sequence_id`,
      scope,
    ),
    // A prospect who is now more than that joined after a cold email. Visibility's
    // cold emails also reached a few people it already knew, so check where they came from.
    queryOne<{ count: number }>(
      env.DB,
      `${MAIL}
       SELECT COUNT(*) AS count
         FROM (SELECT email, MIN(sent_at) AS first_at, MAX(cold) AS cold FROM mail GROUP BY email) m
         JOIN ${isVisibility ? 'marketing_contacts c ON c.email = m.email' : 'brand_contacts c ON c.email = m.email AND c.brand = ?'}
        WHERE c.status IN ('lead', 'trial', 'customer', 'churned')
          AND ((m.cold ${isVisibility ? "AND c.source = 'outbound'" : ''}) OR c.converted_at > m.first_at)`,
      isVisibility ? scope : [...scope, row.slug],
    ),
    // People often pass a cold email on, or sign up with another address. So also count
    // those who joined from a company after it was emailed, without being emailed themselves.
    query<{ domain: string; count: number }>(
      env.DB,
      `${MAIL}, companies AS (
         SELECT lower(substr(email, instr(email, '@') + 1)) AS domain, MIN(sent_at) AS first_at
           FROM mail WHERE cold AND NOT (refused AND NOT arrived) GROUP BY 1
       ), joiners AS (
         SELECT email, lower(substr(email, instr(email, '@') + 1)) AS domain, COALESCE(converted_at, first_seen_at) AS joined_at
           FROM ${isVisibility ? 'marketing_contacts' : 'brand_contacts'}
          WHERE status IN ('lead', 'trial', 'customer', 'churned') ${isVisibility ? '' : 'AND brand = ?'}
       )
       SELECT j.domain, COUNT(*) AS count
         FROM joiners j JOIN companies ON companies.domain = j.domain AND j.joined_at > companies.first_at
        WHERE NOT EXISTS (SELECT 1 FROM mail m WHERE m.email = j.email AND m.sent_at <= j.joined_at)
        GROUP BY j.domain`,
      isVisibility ? scope : [...scope, row.slug],
    ),
    queryOne<{ count: number }>(
      env.DB,
      `${MAIL}
       SELECT COUNT(DISTINCT m.email) AS count
         FROM mail m JOIN suppression_list s ON s.email = lower(m.email)
        WHERE s.reason IN ('unsubscribed', 'spam_complaint')`,
      scope,
    ),
    // Reports take a while, so today's emails are not missing one yet.
    queryOne<{ count: number }>(
      env.DB,
      `${MAIL} SELECT COUNT(*) AS count FROM mail WHERE NOT arrived AND NOT refused AND sent_at < ?`,
      [...scope, now() - 86_400],
    ),
    queryOne<{ any: number }>(
      env.DB,
      `SELECT EXISTS (SELECT 1 FROM email_sends es JOIN email_sequences seq ON seq.id = es.sequence_id
                       WHERE seq.brand = ? AND es.replied_at IS NOT NULL) AS "any"`,
      [row.slug],
    ),
    env.KV_MARKETING.get(`${KV_PREFIX.EMAIL_HISTORY}loaded-at`),
    isVisibility ? null : inviteBrake(env, row.slug),
    isVisibility ? null : invitesWaiting(env, row),
    // The Copilot already follows up the people Visibility writes to.
    isVisibility ? null : whoReacted(env, scope),
    providerTrouble(env, row.slug),
    env.KV_MARKETING.get(`${KV_PREFIX.EMAIL_HISTORY}copied-at`),
  ]);

  const peopleIn = new Map(people.map((entry) => [entry.series, entry.people]));
  return ok({
    people: peopleIn.get(null) ?? 0,
    joined: joined?.count ?? 0,
    /** Gmail and the like are not companies. */
    colleaguesJoined: colleagues.reduce((total, { domain, count }) => (PERSONAL_EMAIL_DOMAINS.has(domain) ? total : total + count), 0),
    optedOut: optedOut?.count ?? 0,
    unreported: unreported?.count ?? 0,
    /** Replies are only counted once Brevo is set up to receive them. */
    repliesCounted: Boolean(replies?.any),
    historyLoaded: Boolean(historyLoaded),
    /** What stops every email of this brand, or null. */
    trouble,
    /** Why this brand's listing invitations are waiting, or null. */
    invitesHeld,
    /** How many are still to go, or null when there are none. */
    invitesWaiting: waiting,
    /** Whom to write to. Null for Visibility, whose Copilot does that. */
    reacted,
    /** When past results were copied to the Copilot. Left out for brands it does not cover. */
    ...(isVisibility ? { copiedAt } : {}),
    totals: sum(emails),
    series: [...new Set(emails.map((email) => email.series))].map((id) => {
      const own = emails.filter((email) => email.series === id);
      return {
        id,
        name: own[0].seriesName,
        event: own[0].event,
        people: peopleIn.get(id) ?? 0,
        emails: own.map((email) => ({ key: email.key, ...sum([email]) })),
      };
    }).sort((a, b) => b.people - a.people),
  });
}

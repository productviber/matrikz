import type { Env } from '../types';
import { COMPLIANCE, EMAIL_STATUS, KV_PREFIX } from '../constants';
import { LISTING_INVITE } from './brand-contacts';
import { now, queryOne } from './db';

export interface DailyDeliverability {
  delivered: number;
  bounced: number;
  complained: number;
  opened: number;
  clicked: number;
  replied: number;
}

/**
 * Email delivery outcomes for one UTC day.
 *
 * Reads the D1 rollup, whose increments are atomic. The KV counter loses
 * updates when webhooks arrive close together, so it is only a fallback for
 * days that have no D1 outcomes.
 */
export async function loadDailyDeliverability(env: Env, dateKey: string): Promise<DailyDeliverability> {
  let row: DailyDeliverability | null = null;
  try {
    row = await queryOne<DailyDeliverability>(
      env.DB,
      `SELECT SUM(delivered_count) AS delivered, SUM(bounced_count) AS bounced,
              SUM(complained_count) AS complained, SUM(opened_count) AS opened,
              SUM(clicked_count) AS clicked, SUM(replied_count) AS replied
         FROM telemetry_channel_daily
        WHERE channel = 'email' AND date_key = ?`,
      [dateKey],
    );
  } catch {
    // Fall through to KV.
  }

  const fromD1 = normalize(row);
  if (Object.values(fromD1).some((count) => count > 0)) return fromD1;

  // The rollup above is written by the telemetry path, which was not recording:
  // it held two rows while the real bounce rate sat at 37% for nine months, so
  // the auto-pause brake never had a number to act on. email_sends is the record
  // of what happened to each email, so fall back to it before giving up.
  const fromSends = normalize(await loadFromSends(env, dateKey));
  if (Object.values(fromSends).some((count) => count > 0)) return fromSends;

  const raw = await env.KV_MARKETING.get(`${KV_PREFIX.OUTBOUND_DELIVERABILITY}${dateKey}`);
  return normalize(raw ? JSON.parse(raw) as Partial<DailyDeliverability> : null);
}

/**
 * Outcomes for the emails sent on one UTC day, counted from the sends themselves.
 *
 * A complaint is not stamped on the send row, so it is counted from the
 * suppression record the complaint writes.
 */
async function loadFromSends(env: Env, dateKey: string): Promise<Partial<DailyDeliverability> | null> {
  try {
    return await queryOne<Partial<DailyDeliverability>>(
      env.DB,
      `SELECT
         SUM(delivered_at IS NOT NULL)   AS delivered,
         SUM(bounced_at   IS NOT NULL)   AS bounced,
         SUM(opened_at    IS NOT NULL)   AS opened,
         SUM(clicked_at   IS NOT NULL)   AS clicked,
         SUM(replied_at   IS NOT NULL)   AS replied,
         (SELECT COUNT(*) FROM suppression_list
           WHERE reason = 'spam_complaint'
             AND strftime('%Y-%m-%d', created_at, 'unixepoch') = ?) AS complained
       FROM email_sends
      WHERE status = 'sent'
        AND strftime('%Y-%m-%d', sent_at, 'unixepoch') = ?`,
      [dateKey, dateKey],
    );
  } catch (err) {
    console.warn(`[Deliverability] Send-history read failed for ${dateKey}: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}

function normalize(value: Partial<DailyDeliverability> | null): DailyDeliverability {
  return {
    delivered: Number(value?.delivered ?? 0),
    bounced: Number(value?.bounced ?? 0),
    complained: Number(value?.complained ?? 0),
    opened: Number(value?.opened ?? 0),
    clicked: Number(value?.clicked ?? 0),
    replied: Number(value?.replied ?? 0),
  };
}

export interface InviteBrake {
  reason: 'bounces' | 'complaints' | 'no_reports';
  /** Invitations sent in the period, and how many of them went wrong. */
  sent: number;
  count: number;
  /** Whether addresses known to exist may still be invited, because the trouble is with the others. */
  confirmedMayGo: boolean;
}

const BRAKE_DAYS = 7;
const BRAKE_MIN_EMAILS = 10;

/**
 * Why a brand's listing invitations must wait, or null when they may go out.
 *
 * Same limits as the cold-outreach brake, measured differently. That one reads
 * yesterday across every brand; a brand sending 25 a day from its own domain
 * would stop for a day and then carry on into the same bad list. This reads the
 * brand's own invitations over a week, so it lets go as the bad days age out.
 *
 * No reports at all also stops them: with nothing coming back from the provider
 * the bounce rate reads zero whatever is happening.
 *
 * Bounces hold back only addresses nobody has confirmed. A mailbox its own server
 * has vouched for is not what went wrong, and each one that arrives brings the
 * rate down again. Should those start to bounce as well, the trouble is with us
 * and not with the list, and everything waits.
 */
export async function inviteBrake(env: Env, brand: string): Promise<InviteBrake | null> {
  const ts = now();
  const since = ts - BRAKE_DAYS * 86_400;
  const week = await queryOne<{
    sent: number; settled: number; arrived: number; refused: number; complained: number;
    confirmedArrived: number; confirmedRefused: number;
  }>(
    env.DB,
    `WITH invites AS (
       SELECT es.contact_email AS email, es.sent_at,
              COALESCE(es.delivered_at, es.opened_at, es.clicked_at, es.unsubscribe_clicked_at, es.replied_at) IS NOT NULL AS arrived,
              es.bounced_at IS NOT NULL AS refused,
              COALESCE(json_extract(c.metadata, '$.mailbox') = 'live', 0) AS confirmed
         FROM email_sends es JOIN email_sequences seq ON seq.id = es.sequence_id
    LEFT JOIN brand_contacts c ON c.brand = seq.brand AND c.email = es.contact_email
        WHERE seq.brand = ? AND seq.trigger_event = '${LISTING_INVITE}' AND es.status = '${EMAIL_STATUS.SENT}' AND es.sent_at >= ?
     )
     SELECT COUNT(*) AS sent,
            COALESCE(SUM(sent_at < ?), 0) AS settled,
            COALESCE(SUM(arrived), 0) AS arrived,
            COALESCE(SUM(refused AND NOT arrived), 0) AS refused,
            COALESCE(SUM(confirmed AND arrived), 0) AS confirmedArrived,
            COALESCE(SUM(confirmed AND refused AND NOT arrived), 0) AS confirmedRefused,
            (SELECT COUNT(DISTINCT i.email) FROM invites i JOIN suppression_list s ON s.email = lower(i.email)
              WHERE s.reason = 'spam_complaint' AND s.created_at >= i.sent_at) AS complained
       FROM invites`,
    [brand, since, ts - 86_400],
  );
  if (!week) return null;
  const { sent, settled, arrived, refused, complained, confirmedArrived, confirmedRefused } = week;
  const known = arrived + refused;
  if (known === 0) return settled >= BRAKE_MIN_EMAILS ? { reason: 'no_reports', sent, count: settled, confirmedMayGo: false } : null;
  if (known < BRAKE_MIN_EMAILS) return null;
  if (complained / known > COMPLIANCE.MAX_COMPLAINT_RATE) return { reason: 'complaints', sent, count: complained, confirmedMayGo: false };
  if (refused / known > COMPLIANCE.MAX_BOUNCE_RATE) {
    // One can close its mailbox the week after it was checked. Two of a few is a pattern.
    const oursToo = confirmedRefused >= 2 && confirmedRefused / (confirmedArrived + confirmedRefused) > COMPLIANCE.MAX_BOUNCE_RATE;
    return { reason: 'bounces', sent, count: refused, confirmedMayGo: !oursToo };
  }
  return null;
}

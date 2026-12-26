import type { Env } from '../types';
import { KV_PREFIX } from '../constants';
import { queryOne } from './db';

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

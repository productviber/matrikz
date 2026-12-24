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

  const raw = await env.KV_MARKETING.get(`${KV_PREFIX.OUTBOUND_DELIVERABILITY}${dateKey}`);
  return normalize(raw ? JSON.parse(raw) as Partial<DailyDeliverability> : null);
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

/** Where each person stands with each brand other than Visibility (see lib/crm.ts for that). */

import type { Env, MarketingContactRow } from '../types';
import { execute, now, queryOne } from './db';

export type ContactStatus = MarketingContactRow['status'];

export interface BrandContactRow {
  brand: string;
  email: string;
  status: ContactStatus;
  source: string | null;
  plan: string | null;
  metadata: string | null;
  first_seen_at: number;
  converted_at: number | null;
  last_engaged_at: number | null;
  updated_at: number;
}

export async function getBrandContact(env: Env, brand: string, email: string): Promise<BrandContactRow | null> {
  return queryOne<BrandContactRow>(
    env.DB,
    `SELECT * FROM brand_contacts WHERE brand = ? AND email = ?`,
    [brand, email],
  );
}

/** Create or update a contact. Fields left out keep their current value. */
export async function saveBrandContact(
  env: Env,
  brand: string,
  email: string,
  fields: { status: ContactStatus; source?: string | null; plan?: string | null; metadata?: string | null; convertedAt?: number | null },
): Promise<void> {
  const ts = now();
  await execute(
    env.DB,
    `INSERT INTO brand_contacts (brand, email, status, source, plan, metadata, converted_at, first_seen_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(brand, email) DO UPDATE SET
       status = excluded.status,
       source = COALESCE(brand_contacts.source, excluded.source),
       plan = COALESCE(excluded.plan, brand_contacts.plan),
       metadata = COALESCE(excluded.metadata, brand_contacts.metadata),
       converted_at = COALESCE(excluded.converted_at, brand_contacts.converted_at),
       updated_at = excluded.updated_at`,
    [brand, email, fields.status, fields.source ?? null, fields.plan ?? null, fields.metadata ?? null, fields.convertedAt ?? null, ts, ts],
  );
}

/** An open, click or reply. Moves a prospect to engaged, never a customer backwards. */
export async function markBrandContactEngaged(env: Env, brand: string, email: string, ts: number): Promise<void> {
  await execute(
    env.DB,
    `UPDATE brand_contacts
        SET status = CASE WHEN status = 'prospect' THEN 'engaged' ELSE status END,
            last_engaged_at = MAX(COALESCE(last_engaged_at, 0), ?),
            updated_at = ?
      WHERE brand = ? AND email = ?`,
    [ts, now(), brand, email],
  );
}

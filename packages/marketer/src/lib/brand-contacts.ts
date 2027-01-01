/** Where each person stands with each brand other than Visibility (see lib/crm.ts for that). */

import type { Env, MarketingContactRow } from '../types';
import { execute, now, query, queryOne } from './db';

export type ContactStatus = MarketingContactRow['status'];

/**
 * "Your shop has a page here, claim it": sent to people who have not asked for anything, so they are
 * prospects until they claim. Not named outbound.* because those skip Gmail and other personal
 * addresses, which is what most of these shops use.
 */
export const LISTING_INVITE = 'shop.listing_published';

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

/** Whether someone has already claimed this listing, or asked to. */
export async function isListingClaimed(env: Env, brand: string, listingUrl: string): Promise<boolean> {
  return Boolean(await queryOne(
    env.DB,
    `SELECT 1 AS found FROM brand_contacts
      WHERE brand = ? AND status IN ('lead', 'trial', 'customer') AND json_extract(metadata, '$.listingUrl') = ? LIMIT 1`,
    [brand, listingUrl],
  ));
}

/** Others invited to claim this listing: the owner may have claimed it with another address. */
export async function invitedToListing(env: Env, brand: string, listingUrl: string): Promise<string[]> {
  const rows = await query<{ email: string }>(
    env.DB,
    `SELECT email FROM brand_contacts
      WHERE brand = ? AND status IN ('prospect', 'engaged') AND json_extract(metadata, '$.listingUrl') = ?`,
    [brand, listingUrl],
  );
  return rows.map((row) => row.email);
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

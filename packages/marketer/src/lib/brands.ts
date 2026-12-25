/**
 * Brands: what we promote by email, each with its own sender, links and wording.
 *
 * Visibility was the only one for a long time, so its emails and links are built
 * into the code and its contacts live in marketing_contacts. Every other brand is
 * data: a `brands` row, `email_templates` and `brand_contacts`.
 *
 * Shared by all brands, because the inbox and the sending account are shared: the
 * do-not-contact list, the bounce and complaint brake, and the minimum gap
 * between cold emails to one company.
 */

import type { Env } from '../types';
import { APP_URLS, EMAIL_STYLES } from '../constants';
import { query, queryOne } from './db';

export const DEFAULT_BRAND = 'visibility';

export type BrandStatus = 'draft' | 'active' | 'paused';

export interface BrandRow {
  slug: string;
  name: string;
  status: BrandStatus;
  sender_name: string | null;
  sender_email: string | null;
  reply_to: string | null;
  sign_off: string | null;
  home_url: string | null;
  app_url: string | null;
  pricing_url: string | null;
  event_token_hash: string | null;
  paused_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface EmailSender {
  name: string;
  email: string;
  replyTo: string | null;
}

export interface Brand {
  slug: string;
  name: string;
  isDefault: boolean;
  /** Null until it has one. A brand never borrows another brand's sender. */
  sender: EmailSender | null;
  signOff: string;
  homeUrl: string;
  appUrl: string;
  pricingUrl: string;
}

/** Rows written before brands existed have no value, and belong to Visibility. */
export function isDefaultBrand(slug: string | null | undefined): boolean {
  return !slug || slug === DEFAULT_BRAND;
}

export function toBrand(env: Env, row: Partial<BrandRow>): Brand {
  const isDefault = isDefaultBrand(row.slug);
  const senderName = row.sender_name ?? (isDefault ? env.FROM_NAME : null);
  const senderEmail = row.sender_email ?? (isDefault ? env.FROM_EMAIL : null);
  const homeUrl = row.home_url ?? (isDefault ? APP_URLS.HOME : '');
  const name = row.name ?? 'Visibility';
  return {
    slug: row.slug ?? DEFAULT_BRAND,
    name,
    isDefault,
    sender: senderName && senderEmail ? { name: senderName, email: senderEmail, replyTo: row.reply_to ?? null } : null,
    signOff: row.sign_off ?? (isDefault ? EMAIL_STYLES.SIGN_OFF : `— The ${name} team`),
    homeUrl,
    appUrl: row.app_url ?? (isDefault ? APP_URLS.COCKPIT : homeUrl),
    pricingUrl: row.pricing_url ?? (isDefault ? APP_URLS.PRICING : homeUrl),
  };
}

export async function getBrandRow(env: Env, slug: string): Promise<BrandRow | null> {
  return queryOne<BrandRow>(env.DB, `SELECT * FROM brands WHERE slug = ?`, [slug]);
}

/** Brands allowed to send. Visibility counts as active unless its row says otherwise. */
export async function listActiveBrands(env: Env): Promise<Brand[]> {
  const rows: Partial<BrandRow>[] = await query<BrandRow>(env.DB, `SELECT * FROM brands ORDER BY created_at, slug`);
  if (!rows.some((row) => row.slug === DEFAULT_BRAND)) {
    rows.unshift({ slug: DEFAULT_BRAND, status: 'active' });
  }
  return rows.filter((row) => row.status === 'active').map((row) => toBrand(env, row));
}

function domainOf(email: string | null | undefined): string {
  return email?.split('@')[1]?.toLowerCase() ?? '';
}

/**
 * Key for today's cold-send count. Mailbox providers judge the sending domain, so
 * brands on one domain share a daily limit and a brand on its own domain warms up
 * separately.
 */
export function coldSendCountKey(env: Env, brand: Brand, dateKey: string): string {
  const domain = domainOf(brand.sender?.email);
  return brand.isDefault || domain === domainOf(env.FROM_EMAIL) ? dateKey : `${dateKey}:${domain}`;
}

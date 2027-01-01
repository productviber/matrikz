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
 *
 * A brand may serve its unsubscribe page from its own domain (unsubscribe_base),
 * so the way out of its emails is not on someone else's domain. That is the page
 * only. Whichever one a person uses, they are unsubscribed from all of them: one
 * list, reachable from several addresses.
 */

import type { Env } from '../types';
import { APP_URLS, BASE_URL, EMAIL_STYLES } from '../constants';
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
  unsubscribe_base: string | null;
  daily_send_limit: number | null;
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
  /** Origin serving this brand's unsubscribe page. Falls back to Visibility's. */
  unsubscribeBase: string;
  /** Most emails a day, counting every sequence. Null: no limit. */
  dailySendLimit: number | null;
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
    // Visibility's own page, until a brand says where its own one is.
    unsubscribeBase: row.unsubscribe_base ?? BASE_URL,
    dailySendLimit: typeof row.daily_send_limit === 'number' && row.daily_send_limit > 0 ? row.daily_send_limit : null,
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

/**
 * The hostnames this worker actually serves an unsubscribe page on, from
 * UNSUBSCRIBE_HOSTS in wrangler.toml, where the matching routes are declared too
 * — so the setting and the routes are read from one file and cannot drift apart.
 * Visibility's own host is always allowed, so a missing var breaks nothing.
 *
 * A brand's unsubscribe_base must be one of these. Being a valid https address
 * is not enough: a base we do not serve means every unsubscribe link in that
 * brand's emails leads nowhere, which is worse than the problem the setting
 * exists to fix, and silent.
 */
export function unsubscribeHosts(env: Env): Set<string> {
  const hosts = new Set<string>([new URL(BASE_URL).hostname.toLowerCase()]);
  for (const entry of (env.UNSUBSCRIBE_HOSTS ?? '').split(',')) {
    const host = entry.trim().toLowerCase();
    if (host) hosts.add(host);
  }
  return hosts;
}

export function isUnsubscribeHost(env: Env, hostname: string): boolean {
  return unsubscribeHosts(env).has(hostname.toLowerCase());
}

/**
 * The secret holding the provider key a brand sends with, derived from its slug:
 * 'glitr' uses EMAIL_API_KEY_GLITR. Missing, the brand falls back to
 * EMAIL_API_KEY, which is right while every brand shares one provider account.
 *
 * A sender address is only accepted by the account that verified it, so a brand
 * whose sender lives in a different account needs its own key. The name is
 * derived, never stored and never given by a caller, so no setting can aim a
 * brand at another of this worker's secrets.
 */
export function emailApiKeyFor(env: Env, slug: string): string | undefined {
  const name = `EMAIL_API_KEY_${slug.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  return (env as unknown as Record<string, string | undefined>)[name] ?? env.EMAIL_API_KEY;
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

/** Turns a brand's own copy into the email that gets sent. Visibility's path is in renderer.ts. */

import type { Brand } from '../brands';
import { unsubscribeUrl } from '../../constants';
import { injectUtmParams, interpolate, listPlaceholders, unsubscribeFooter, withUnsubscribe } from './renderer';

export interface BrandEmail {
  subject: string;
  html: string;
  /** Placeholders with neither a value nor a fallback. Such an email must not be sent. */
  missing: string[];
}

/** Placeholders every brand email can use, whatever the event carried. */
export function brandPlaceholders(brand: Brand, to: string): Record<string, string> {
  return {
    email: to,
    brandName: brand.name,
    signOff: brand.signOff,
    homeUrl: brand.homeUrl,
    appUrl: brand.appUrl,
    pricingUrl: brand.pricingUrl,
    unsubscribeUrl: unsubscribeUrl(brand.unsubscribeBase, to),
  };
}

/** Placeholders that need a value from the event, because the copy gives no fallback. */
export function placeholdersNeedingValues(brand: Brand, subject: string, html: string): string[] {
  const provided = new Set([...Object.keys(brandPlaceholders(brand, '')), 'unsubscribe']);
  const needed = listPlaceholders(`${subject}\n${html}`)
    .filter(({ key, hasFallback }) => !hasFallback && !provided.has(key))
    .map(({ key }) => key);
  return [...new Set(needed)];
}

export function composeBrandEmail(
  brand: Brand,
  input: { to: string; subject: string; html: string; templateKey: string; campaignSlug: string; context: Record<string, unknown> },
): BrandEmail {
  // Ours last: an event must not be able to replace the brand's links or the unsubscribe link.
  const vars = { ...input.context, ...brandPlaceholders(brand, input.to) };
  const missing = new Set<string>();
  const onMissing = (key: string) => missing.add(key);

  // Values come from outside, so they are escaped. The footer is ours, so it is put in afterwards.
  const FOOTER = '\u0000footer\u0000';
  const body = interpolate(withUnsubscribe(input.html).replace(/\{\{\s*unsubscribe\s*(?:\|[^{}]*)?\}\}/g, FOOTER), vars, { escape: escapeHtml, onMissing });
  const html = body.split(FOOTER).join(unsubscribeFooter(input.to, brand.unsubscribeBase));

  return {
    subject: cleanSubject(interpolate(input.subject, vars, { onMissing })),
    html: injectUtmParams(html, input.templateKey, input.campaignSlug),
    missing: [...missing],
  };
}

export function cleanSubject(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, 160).trim();
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

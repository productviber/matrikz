/**
 * Lightweight email verification for Cloudflare Workers.
 *
 * Checks MX records via Cloudflare DNS-over-HTTPS.
 * Results are cached in KV to avoid repeated lookups.
 * This is a domain-level check — it cannot verify individual mailboxes,
 * but catches typos, parked domains, and non-existent MX.
 *
 * A domain can also publish a mail server named "." to say that it takes no mail
 * at all (RFC 7505). Counting that as a mail server let 70 such domains through:
 * 66 never took a single email, and 223 bounced.
 */

import { KV_PREFIX, TTL } from '../../constants';

interface VerifyResult {
  valid: boolean;
  reason?: string;
}

const KNOWN_DISPOSABLE_DOMAINS = new Set([
  'mailinator.com', 'guerrillamail.com', 'tempmail.com', 'throwaway.email',
  'yopmail.com', 'sharklasers.com', 'guerrillamailblock.com', 'grr.la',
  'dispostable.com', 'trashmail.com', 'fakeinbox.com', 'maildrop.cc',
]);

/**
 * Verify that an email domain has valid MX records.
 * Caches result in KV for 7 days (valid) or 1 day (invalid) to reduce DNS lookups.
 */
export async function verifyEmailDomain(
  kv: { get(key: string): Promise<string | null>; put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void> },
  email: string,
): Promise<VerifyResult> {
  const domain = email.split('@')[1]?.toLowerCase();
  if (!domain) return { valid: false, reason: 'invalid_format' };

  if (KNOWN_DISPOSABLE_DOMAINS.has(domain)) {
    return { valid: false, reason: 'disposable_domain' };
  }

  // Check KV cache first
  const cacheKey = `${KV_PREFIX.OUTBOUND_DELIVERABILITY}mx:${domain}`;
  const cached = await kv.get(cacheKey);
  if (cached) {
    return JSON.parse(cached) as VerifyResult;
  }

  let result: VerifyResult;
  try {
    // Cloudflare DNS-over-HTTPS JSON API
    const dnsUrl = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=MX`;
    const resp = await fetch(dnsUrl, {
      headers: { Accept: 'application/dns-json' },
      signal: AbortSignal.timeout(5000),
    });

    if (!resp.ok) {
      // DNS lookup failed — don't block sending, assume valid
      console.warn(`[Verify] DNS lookup failed for ${domain}: ${resp.status}`);
      return { valid: true, reason: 'dns_lookup_error' };
    }

    const data = await resp.json() as { Status?: number; Answer?: Array<{ type: number; data: string }> };
    // 0 is an answer, 3 is "no such domain". Anything else, such as 2 for a name
    // server that failed or a reply that states neither, says nothing about the
    // domain, and half of the ones that fail today have taken delivery before.
    const status = data.Status ?? (data.Answer ? 0 : undefined);
    if (status !== 0 && status !== 3) {
      console.warn(`[Verify] DNS could not answer for ${domain}: status ${status}`);
      return { valid: true, reason: 'dns_lookup_error' };
    }

    const mxRecords = data.Answer?.filter((r) => r.type === 15) ?? [];
    if (mxRecords.some((r) => r.data.trim().split(/\s+/).pop() !== '.')) {
      result = { valid: true };
    } else if (mxRecords.length > 0) {
      result = { valid: false, reason: 'refuses_all_mail' };
    } else {
      result = { valid: false, reason: status === 3 ? 'no_such_domain' : 'no_mx_records' };
    }
  } catch (err) {
    // Timeout or network error — don't block sending
    console.warn(`[Verify] MX check error for ${domain}:`, err instanceof Error ? err.message : err);
    return { valid: true, reason: 'dns_timeout' };
  }

  // Cache: 7 days for valid, 1 day for invalid (domain may fix MX)
  const ttl = result.valid ? TTL.DAYS_7 : TTL.DAYS_1;
  await kv.put(cacheKey, JSON.stringify(result), { expirationTtl: ttl }).catch(() => {});

  return result;
}

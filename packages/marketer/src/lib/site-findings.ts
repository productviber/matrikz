/** Decides who gets the email about what we found on their site. */

import type { Env, OutboundProspectEnrichedData } from '../types';
import { queryOne } from './db';
import { enrollInSequences } from './email';
import { SITE_FINDINGS_TRIGGER, usableFindings } from './email/site-findings';

/**
 * Schedules the email when its series is switched on. Only for an address the
 * company publishes, because the email says that is where we found it, and only
 * for someone who has had no cold email from us before.
 *
 * @param checkedAt when the site was checked, as an ISO date
 * @returns emails scheduled
 */
export async function enrollForSiteFindings(
  env: Env,
  data: OutboundProspectEnrichedData & { addressSource?: string | null },
  checkedAt: string,
): Promise<number> {
  const { contactEmail, contactName, companyName, domain, addressSource } = data;
  const siteFindings = usableFindings(data.siteFindings);
  if (!contactEmail || addressSource !== 'published' || siteFindings.length === 0) return 0;

  if (!env.POSTAL_ADDRESS?.trim()) {
    console.log(`[Outbound] Site findings for ${domain} not scheduled: POSTAL_ADDRESS is not set`);
    return 0;
  }

  const earlier = await queryOne(
    env.DB,
    `SELECT es.id FROM email_sends es
       JOIN email_sequences seq ON seq.id = es.sequence_id
      WHERE es.contact_email = ? AND seq.trigger_event LIKE 'outbound.%' AND es.status != 'cancelled'
      LIMIT 1`,
    [contactEmail],
  );
  if (earlier) return 0;

  return enrollInSequences(env, contactEmail, SITE_FINDINGS_TRIGGER, {
    domain,
    companyName: companyName ?? null,
    contactName: contactName ?? null,
    siteFindings,
    checkedAt,
  });
}

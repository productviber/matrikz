/**
 * Suppression List — Permanent D1-backed email suppression for CAN-SPAM compliance.
 *
 * KV-based unsubscribe flags expire with TTL. This module provides a permanent
 * suppression record that survives KV expirations, preventing re-enrollment of
 * prospects who bounced, complained, or unsubscribed.
 *
 * @module lib/suppression
 */

import type { Env } from '../types';
import { queryOne, execute } from './db';

export type SuppressionReason = 'hard_bounce' | 'spam_complaint' | 'unsubscribed' | 'manual';
export type SuppressionSource = 'brevo_webhook' | 'admin' | 'user_request';

/**
 * Check if an email is permanently suppressed.
 */
export async function isSuppressed(db: Env['DB'], email: string): Promise<boolean> {
  const row = await queryOne<{ id: number }>(
    db,
    `SELECT id FROM suppression_list WHERE email = ? LIMIT 1`,
    [email.trim().toLowerCase()],
  );
  return !!row;
}

/**
 * Whether this address has refused our mail and never once accepted it.
 *
 * The suppression list is the decision; this is the evidence behind it, and it
 * covers addresses that bounced while the provider's feedback was not being
 * recorded. 2,262 emails went to an address that had already bounced and 2,248
 * bounced again, so a second attempt is wasted.
 *
 * An address that has taken delivery before is not included: that bounce was a
 * full mailbox or a greylisting, and some of those are customers.
 */
export async function hasOnlyEverBounced(db: Env['DB'], email: string): Promise<boolean> {
  const row = await queryOne<{ bounced: number; accepted: number }>(
    db,
    `SELECT MAX(bounced_at IS NOT NULL) AS bounced,
            MAX(delivered_at IS NOT NULL OR opened_at IS NOT NULL) AS accepted
       FROM email_sends
      WHERE contact_email = ?`,
    [email.trim().toLowerCase()],
  );
  return !!row && row.bounced === 1 && row.accepted === 0;
}

/**
 * Whether anyone at this company has asked us to stop, or reported us.
 *
 * A contact form submission is addressed to the company, not to a person, and it
 * carries no unsubscribe link of its own. So the opt-out that the email channel
 * honours has to be read at the domain level before using that channel.
 */
export async function domainHasOptedOut(db: Env['DB'], domain: string): Promise<boolean> {
  const clean = domain.trim().toLowerCase().replace(/^www\./, '');
  if (!clean) return false;
  const row = await queryOne<{ id: number }>(
    db,
    `SELECT id FROM suppression_list
      WHERE reason IN ('unsubscribed', 'spam_complaint')
        AND (substr(email, instr(email, '@') + 1) = ? OR substr(email, instr(email, '@') + 1) = ?)
      LIMIT 1`,
    [clean, `www.${clean}`],
  );
  return !!row;
}

/**
 * Add an email to the permanent suppression list.
 * Idempotent — silently ignores duplicates via INSERT OR IGNORE.
 */
export async function addSuppression(
  db: Env['DB'],
  email: string,
  reason: SuppressionReason,
  source: SuppressionSource,
  metadata?: Record<string, unknown>,
): Promise<void> {
  try {
    await execute(
      db,
      `INSERT OR IGNORE INTO suppression_list (email, reason, source, metadata)
       VALUES (?, ?, ?, ?)`,
      [
        email.trim().toLowerCase(),
        reason,
        source,
        metadata ? JSON.stringify(metadata) : null,
      ],
    );
  } catch (err) {
    console.warn(`[Suppression] Failed to add ${email}: ${err instanceof Error ? err.message : err}`);
  }
}

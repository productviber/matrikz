/**
 * GDPR / Privacy Compliance Routes
 *
 * Endpoints to satisfy GDPR right-to-access, right-to-erasure, and
 * CAN-SPAM / CASL unsubscribe requirements.
 *
 *   GET  /api/affiliate/gdpr/export?code=&email=  — export all data
 *   DELETE /api/affiliate/gdpr/delete?code=&email= — erase all data
 *   POST /api/unsubscribe                         — opt-out of email
 *   GET  /unsubscribe?email=                      — confirmation page linked from emails
 *   POST /unsubscribe?email=                      — confirm, or RFC 8058 one-click
 */

import type { Env } from '../types';
import { ok, badRequest, unauthorized, serverError } from '../lib/response';
import { query, execute, hashEmail } from '../lib/db';
import { verifyAffiliateCredentials } from '../lib/affiliate-auth';
import { resolveAffiliateIdentity } from '../lib/affiliate-session';
import { addSuppression } from '../lib/suppression';
import {
  KV_PREFIX,
  PATTERNS,
  MESSAGES,
  TTL,
  KV_UNSUBSCRIBE_PREFIX,
  EVENT_SECURITY,
} from '../constants';

// ─── Export ──────────────────────────────────────────────────────────────────

/**
 * GET /api/affiliate/gdpr/export?code=:code&email=:email
 *
 * Returns all data held for the authenticated affiliate.
 */
export async function handleGdprExport(
  request: Request,
  env: Env
): Promise<Response> {
  const identity = await resolveAffiliateIdentity(request, env);
  const code = identity?.code ?? null;
  const email = identity?.email ?? null;
  if (!code || !email) return badRequest(MESSAGES.errors.missingCodeEmail);

  if (!env.AFFILIATE_AUTH_SECRET) {
    if (!(await verifyAffiliateCredentials(env, code, email))) {
      return unauthorized(MESSAGES.errors.invalidCredentials);
    }
  }

  const replayDenied = await enforceReplayProtection(request, env, 'gdpr-export', code);
  if (replayDenied) {
    return replayDenied;
  }

  try {
    const [notes, payouts, shareLeads, shareOwnerStats, brandContacts] = await Promise.all([
      query(env.DB, `SELECT * FROM affiliate_notes WHERE affiliate_code = ? ORDER BY created_at DESC`, [code]),
      query(env.DB, `SELECT * FROM payout_items WHERE affiliate_code = ? ORDER BY created_at DESC`, [code]),
      query(env.DB, `SELECT * FROM share_leads WHERE owner_email = ? ORDER BY updated_at DESC`, [email]),
      query(env.DB, `SELECT * FROM share_owner_stats WHERE owner_email = ?`, [email]),
      query(env.DB, `SELECT * FROM brand_contacts WHERE email = ?`, [email.toLowerCase()]),
    ]);

    // Application data lives in KV, not D1
    const appJson = await env.KV_MARKETING.get(`${KV_PREFIX.AFFILIATE_APPLICATION}${code}`);
    const application = appJson ? JSON.parse(appJson) : null;

    const statsJson = await env.KV_MARKETING.get(`${KV_PREFIX.AFFILIATE_STATS}${code}`);
    const stats = statsJson ? JSON.parse(statsJson) : null;

    return ok({
      affiliateCode: code,
      emailHash: await hashEmail(email),
      stats,
      notes,
      payouts,
      application,
      shareLeads,
      shareOwnerStats,
      brandContacts,
      exportedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[GDPR:Export] Error:', err);
    return serverError(MESSAGES.errors.internalError);
  }
}

// ─── Delete ──────────────────────────────────────────────────────────────────

/**
 * DELETE /api/affiliate/gdpr/delete?code=:code&email=:email
 *
 * Erases all personally identifiable data for the affiliate.
 * Finance records (payout_items) are anonymised rather than deleted
 * to preserve accounting integrity.
 */
export async function handleGdprDelete(
  request: Request,
  env: Env
): Promise<Response> {
  const identity = await resolveAffiliateIdentity(request, env);
  const code = identity?.code ?? null;
  const email = identity?.email ?? null;
  if (!code || !email) return badRequest(MESSAGES.errors.missingCodeEmail);

  if (!env.AFFILIATE_AUTH_SECRET) {
    if (!(await verifyAffiliateCredentials(env, code, email))) {
      return unauthorized(MESSAGES.errors.invalidCredentials);
    }
  }

  const replayDenied = await enforceReplayProtection(request, env, 'gdpr-delete', code);
  if (replayDenied) {
    return replayDenied;
  }

  try {
    // Anonymise payout records (keep financial integrity)
    await execute(
      env.DB,
      `UPDATE payout_items SET affiliate_code = '[deleted]' WHERE affiliate_code = ?`,
      [code]
    );

    // Delete notes
    await execute(env.DB, `DELETE FROM affiliate_notes WHERE affiliate_code = ?`, [code]);

    // Delete share data for this user
    await execute(env.DB, `DELETE FROM share_leads WHERE owner_email = ?`, [email]);
    await execute(env.DB, `DELETE FROM share_owner_stats WHERE owner_email = ?`, [email]);
    await execute(env.DB, `DELETE FROM brand_contacts WHERE email = ?`, [email.toLowerCase()]);

    // Wipe KV entries (affiliate + share owner)
    await Promise.all([
      env.KV_MARKETING.delete(`${KV_PREFIX.AFFILIATE_STATS}${code}`),
      env.KV_MARKETING.delete(`${KV_PREFIX.AFFILIATE_EMAIL}${code}`),
      env.KV_MARKETING.delete(`${KV_PREFIX.AFFILIATE_APPLICATION}${code}`),
      env.KV_MARKETING.delete(`${KV_PREFIX.SHARE_OWNER_STATS}${email}`),
    ]);

    // Mark as unsubscribed to block any future emails
    await env.KV_MARKETING.put(`${KV_UNSUBSCRIBE_PREFIX}${email.toLowerCase()}`, '1', {
      expirationTtl: TTL.YEAR_1 * 10,
    });

    await addSuppression(env.DB, email, 'unsubscribed', 'user_request');

    return ok({ deleted: true, note: MESSAGES.success.gdprDeleted });
  } catch (err) {
    console.error('[GDPR:Delete] Error:', err);
    return serverError(MESSAGES.errors.internalError);
  }
}

// ─── Unsubscribe ─────────────────────────────────────────────────────────────

/**
 * POST /api/unsubscribe
 *
 * Persists an email unsubscribe preference in KV and cancels any
 * pending email sends for this address.
 *
 * Body: { email: string }
 */
export async function handleUnsubscribe(
  request: Request,
  env: Env
): Promise<Response> {
  let body: { email?: string };
  try {
    body = await request.json() as { email?: string };
  } catch {
    return badRequest(MESSAGES.errors.invalidJson);
  }

  const email = body.email?.trim().toLowerCase();
  if (!email || !PATTERNS.EMAIL.test(email)) {
    return badRequest(MESSAGES.errors.invalidEmailFormat);
  }

  try {
    await unsubscribeEmail(env, email);
    return ok({ unsubscribed: true, email });
  } catch (err) {
    console.error('[Unsubscribe] Error:', err);
    return serverError(MESSAGES.errors.internalError);
  }
}

/** Record a permanent opt-out and cancel anything still queued. */
async function unsubscribeEmail(env: Env, email: string): Promise<void> {
  await env.KV_MARKETING.put(`${KV_UNSUBSCRIBE_PREFIX}${email}`, '1', {
    expirationTtl: TTL.YEAR_1 * 10,
  });
  // Enrollment checks D1, so without this the contact could be enrolled again.
  await addSuppression(env.DB, email, 'unsubscribed', 'user_request');
  await execute(
    env.DB,
    `UPDATE email_sends SET status = 'cancelled' WHERE contact_email = ? AND status = 'scheduled'`,
    [email]
  );
}

/**
 * GET | POST /unsubscribe?email=
 *
 * GET only shows a confirmation button, because mail scanners follow links.
 * POST opts out, from that button or a mail client's one-click unsubscribe.
 */
export async function handleUnsubscribePage(request: Request, env: Env): Promise<Response> {
  const email = new URL(request.url).searchParams.get('email')?.trim().toLowerCase() ?? '';
  if (!PATTERNS.EMAIL.test(email)) {
    return unsubscribePage('Link not recognised', '<p>This unsubscribe link is incomplete. Please use the link in the email you received.</p>', 400);
  }

  const safeEmail = escapeHtml(email);
  if (request.method !== 'POST') {
    return unsubscribePage('Unsubscribe', `<p>Stop all emails to <strong>${safeEmail}</strong>?</p>
<form method="post" action="/unsubscribe?email=${escapeHtml(encodeURIComponent(email))}"><button type="submit">Unsubscribe</button></form>`);
  }

  try {
    await unsubscribeEmail(env, email);
  } catch (err) {
    console.error('[Unsubscribe] Error:', err);
    return unsubscribePage('Something went wrong', '<p>We could not process your request. Please try again in a few minutes.</p>', 500);
  }
  return unsubscribePage('You are unsubscribed', `<p><strong>${safeEmail}</strong> will not receive any more emails from us.</p>`);
}

/**
 * Any other path on a host claimed only for unsubscribe links. People trim a URL
 * to see whose domain it is; on a domain their email came from, a Cloudflare
 * error page is the wrong answer and reads as something broken or forged.
 */
export function handleUnsubscribeHostLanding(): Response {
  return unsubscribePage(
    'Unsubscribe links only',
    '<p>This address serves the unsubscribe links in our emails and nothing else. Please use the link in the email you received.</p>',
    404,
  );
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function unsubscribePage(title: string, body: string, status = 200): Response {
  return new Response(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;color:#1e293b;background:#f8fafc;margin:0;padding:15vh 24px}main{max-width:440px;margin:auto;overflow-wrap:anywhere}h1{font-size:24px}button{font:inherit;padding:10px 20px;border:0;border-radius:6px;background:#1e293b;color:#fff;cursor:pointer}</style></head>
<body><main><h1>${title}</h1>${body}</main></body></html>`, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

/**
 * Check if an email address is unsubscribed.
 * Used by the email sending pipeline to gate outbound sends.
 */
export async function isUnsubscribed(env: Env, email: string): Promise<boolean> {
  const val = await env.KV_MARKETING.get(`${KV_UNSUBSCRIBE_PREFIX}${email.toLowerCase()}`);
  return val !== null;
}

// ─── Private helpers ─────────────────────────────────────────────────────────

function extractParams(request: Request): { code: string | null; email: string | null } {
  const url = new URL(request.url);
  return {
    code: url.searchParams.get('code'),
    email: url.searchParams.get('email'),
  };
}

async function enforceReplayProtection(
  request: Request,
  env: Env,
  scope: string,
  code: string,
): Promise<Response | null> {
  // Backward compatible mode: only enforce nonce window when strong auth secret is configured.
  if (!env.AFFILIATE_AUTH_SECRET) return null;

  const tsRaw = request.headers.get('x-request-timestamp');
  const nonce = request.headers.get('x-request-nonce')?.trim();
  const ts = tsRaw ? parseInt(tsRaw, 10) : NaN;
  if (!Number.isFinite(ts)) {
    return badRequest('x-request-timestamp header is required');
  }
  if (!nonce || nonce.length < 8 || nonce.length > 128) {
    return badRequest('x-request-nonce header is required');
  }

  const nowSecs = Math.floor(Date.now() / 1000);
  const skew = Math.abs(nowSecs - ts);
  if (skew > EVENT_SECURITY.MAX_SKEW_SECS) {
    return unauthorized('Request timestamp outside replay window');
  }

  const dedupeKey = `${KV_PREFIX.AUTH_NONCE}${scope}:${code}:${nonce}`;
  const seen = await env.KV_MARKETING.get(dedupeKey);
  if (seen) {
    return unauthorized('Replay request detected');
  }

  await env.KV_MARKETING.put(dedupeKey, String(ts), {
    expirationTtl: EVENT_SECURITY.REPLAY_TTL_SECS,
  });
  return null;
}


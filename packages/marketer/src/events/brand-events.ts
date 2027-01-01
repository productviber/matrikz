/**
 * Events from brands other than Visibility: POST /api/brands/<slug>/events
 *
 *   { "event": "user.signup", "id": "evt_123", "timestamp": "2026-12-25T10:00:00Z",
 *     "data": { "email": "sam@example.com", "firstName": "Sam" } }
 *
 * The person's standing with that brand is updated, emails that no longer fit are
 * cancelled, and they are enrolled in the brand's sequences for that event. Any
 * event name works; the ones below also change the person's standing.
 *
 * Visibility's own events, with affiliates, revenue and Shopify, are in router.ts.
 */

import type { Env } from '../types';
import { EVENT_SECURITY, EVENT_TYPES, KV_PREFIX, PATTERNS, isPersonalEmail } from '../constants';
import { LISTING_INVITE, getBrandContact, invitedToListing, isListingClaimed, saveBrandContact, type ContactStatus } from '../lib/brand-contacts';
import { getBrandRow } from '../lib/brands';
import { now, queryOne } from '../lib/db';
import { cancelPendingEmails, enrollInSequences } from '../lib/email';
import { findAddressProblem, listBadAddress } from '../lib/email/address-check';
import { badRequest, json, notFound, ok } from '../lib/response';
import { isSuppressed } from '../lib/suppression';
import { isUnsubscribed } from '../routes/gdpr';

const MAX_BODY_CHARS = 32_000;
const EVENT_NAME = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/;

const STATUS_AFTER: Record<string, ContactStatus> = {
  [EVENT_TYPES.OUTBOUND_PROSPECT_DISCOVERED]: 'prospect',
  [LISTING_INVITE]: 'prospect',
  [EVENT_TYPES.LEAD_CAPTURED]: 'lead',
  [EVENT_TYPES.USER_SIGNUP]: 'lead',
  'trial.started': 'trial',
  [EVENT_TYPES.USER_CONVERTED]: 'customer',
  [EVENT_TYPES.USER_CHURNED]: 'churned',
};

/** Which queued emails stop making sense once this has happened. */
const COLD = ['outbound.*', LISTING_INVITE];
const EVERYTHING = [undefined];
const CANCELS: Record<string, (string | undefined)[]> = {
  [EVENT_TYPES.LEAD_CAPTURED]: COLD,
  [EVENT_TYPES.USER_SIGNUP]: COLD,
  'trial.started': COLD,
  [EVENT_TYPES.USER_CONVERTED]: EVERYTHING,
  [EVENT_TYPES.USER_CHURNED]: EVERYTHING,
};

const RANK: Record<ContactStatus, number> = { prospect: 0, churned: 1, engaged: 1, lead: 2, trial: 3, customer: 4 };

/** Buying and leaving always count. Anything else only moves a person forward. */
function nextStatus(current: ContactStatus | undefined, event: string): ContactStatus {
  const target = STATUS_AFTER[event];
  if (!current) return target ?? 'lead';
  if (!target) return current;
  if (target === 'customer' || target === 'churned') return target;
  return RANK[target] > RANK[current] ? target : current;
}

interface BrandEventBody {
  event?: unknown;
  id?: unknown;
  timestamp?: unknown;
  data?: unknown;
}

/** The caller's key has already been checked (see ensureBrandAccess). */
export async function handleBrandEvent(request: Request, env: Env, brandSlug: string): Promise<Response> {
  const raw = await request.text();
  if (raw.length > MAX_BODY_CHARS) return badRequest('Event is too large');

  let body: BrandEventBody;
  try {
    body = JSON.parse(raw) as BrandEventBody;
  } catch {
    return badRequest('Invalid JSON body');
  }

  const { event, id, timestamp } = body ?? {};
  if (typeof event !== 'string' || event.length > 64 || !EVENT_NAME.test(event)) return badRequest('event must look like "user.signup"');
  if (typeof id !== 'string' || id.length < 1 || id.length > 128) return badRequest('id is required, and must be unique to this event');
  if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) return badRequest('data is required');
  const data = body.data as Record<string, unknown>;

  const email = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
  if (!PATTERNS.EMAIL.test(email) || email.length > 254) return badRequest('data.email must be a valid email address');

  const sentAt = typeof timestamp === 'string' ? Date.parse(timestamp) / 1000 : NaN;
  if (!Number.isFinite(sentAt)) return badRequest('timestamp must be an ISO date');
  if (Math.abs(now() - sentAt) > EVENT_SECURITY.MAX_SKEW_SECS) return badRequest('Stale event timestamp');

  const brand = await getBrandRow(env, brandSlug);
  if (!brand) return notFound('Unknown brand');

  const replayKey = `${KV_PREFIX.DAILY_EVENTS}replay:brand:${brandSlug}:${id}`;
  if (await env.KV_MARKETING.get(replayKey)) return json({ ok: false, error: 'Duplicate event' }, 409);
  await env.KV_MARKETING.put(replayKey, event, { expirationTtl: EVENT_SECURITY.REPLAY_TTL_SECS });

  try {
    return ok({ event, ...(await applyEvent(env, brandSlug, brand.status === 'active', event, email, data)) });
  } catch (err) {
    // Let the caller send it again.
    await env.KV_MARKETING.delete(replayKey);
    throw err;
  }
}

async function applyEvent(
  env: Env,
  brand: string,
  isActive: boolean,
  event: string,
  email: string,
  data: Record<string, unknown>,
): Promise<{ status: ContactStatus | null; enrolled: number; reason?: string; detail?: string }> {
  const contact = await getBrandContact(env, brand, email);
  const doNotContact = await isUnsubscribed(env, email) || await isSuppressed(env.DB, email);

  if (event.startsWith('outbound.')) {
    const status = contact?.status ?? null;
    if (doNotContact) return { status, enrolled: 0, reason: 'do_not_contact' };
    if (isPersonalEmail(email)) return { status, enrolled: 0, reason: 'personal_address' };
    if (status && status !== 'prospect') return { status, enrolled: 0, reason: 'already_known' };
  }

  const listingUrl = typeof data.listingUrl === 'string' ? data.listingUrl : '';
  if (event === LISTING_INVITE) {
    const status = contact?.status ?? null;
    if (status && status !== 'prospect') return { status, enrolled: 0, reason: 'already_known' };
    if (listingUrl && await isListingClaimed(env, brand, listingUrl)) return { status, enrolled: 0, reason: 'already_claimed' };
  }

  // Mail nobody asked for only goes to an address that can take it. One already on the list needs no second look.
  if (!doNotContact && (event === LISTING_INVITE || event.startsWith('outbound.'))) {
    const problem = data.mailbox === 'dead'
      ? { why: 'its mail server says there is no such mailbox', forGood: true }
      : await findAddressProblem(env, email);
    if (problem) {
      if (problem.forGood) await listBadAddress(env, email, problem.why, data.mailbox === 'dead' ? 'mailbox_check' : 'address_check');
      return { status: contact?.status ?? null, enrolled: 0, reason: 'bad_address', detail: problem.why };
    }
  }

  // Keep what earlier events said, so a later email can still use the name given at signup.
  const merged = { ...(contact?.metadata ? JSON.parse(contact.metadata) as Record<string, unknown> : {}), ...data };
  const details = JSON.stringify(merged).length <= MAX_BODY_CHARS ? merged : data;

  const status = nextStatus(contact?.status, event);
  await saveBrandContact(env, brand, email, {
    status,
    source: typeof data.source === 'string' ? data.source : null,
    plan: typeof data.plan === 'string' ? data.plan : null,
    metadata: JSON.stringify(details),
    convertedAt: event === EVENT_TYPES.USER_CONVERTED ? now() : null,
  });

  for (const series of CANCELS[event] ?? []) await cancelPendingEmails(env, email, series, brand);
  // Only once the claim is approved: anyone can start one, and that must not silence the shop's own invitation.
  if (event === EVENT_TYPES.USER_SIGNUP && listingUrl) {
    for (const invited of await invitedToListing(env, brand, listingUrl)) await cancelPendingEmails(env, invited, LISTING_INVITE, brand);
  }

  if (doNotContact) return { status, enrolled: 0, reason: 'do_not_contact' };
  // Nothing queues up while a brand is off, so turning it on does not send stale emails.
  if (!isActive) return { status, enrolled: 0, reason: 'brand_not_active' };
  const enrolled = await enrollInSequences(env, email, event, details, null, brand);
  if (enrolled > 0) return { status, enrolled };
  // Say why, so the caller can tell "they have it already" from "nobody will get this".
  const series = await queryOne(env.DB, `SELECT id FROM email_sequences WHERE trigger_event = ? AND is_active = 1 AND brand = ? LIMIT 1`, [event, brand]);
  return { status, enrolled, reason: series ? 'already_enrolled' : 'no_active_series' };
}

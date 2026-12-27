import type { Env } from '../types';
import {
  CONTENT_TYPE_JSON,
  TRUSTED_SOURCE,
  CF_SERVICE_HEADER,
  KV_PREFIX,
  TTL,
} from '../constants';
import { resolveAffiliateIdentity } from './affiliate-session';
import { timingSafeEqual } from './security';
import { getBrandRow, isDefaultBrand } from './brands';
import { sha256Hex } from './skrip/signing';

export type AccessLane = 'admin' | 'user' | 'system' | 'agentic' | 'webhook' | 'brand';

/** Where a brand sends its events: /api/brands/<slug>/events */
export const BRAND_EVENTS_PATH = /^\/api\/brands\/([a-z0-9-]+)\/events$/;

export interface AccessDecision {
  ok: boolean;
  lane: AccessLane;
  status: number;
  error?: string;
}

const DEFAULT_AGENTIC_SCOPES = [
  'signals:read',
  'subjects:read',
  'actions:read',
  'actions:propose',
  'actions:dry_run',
  'actions:execute_low_risk',
] as const;

function getBearerToken(request: Request): string | null {
  const auth = request.headers.get('Authorization');
  if (!auth) return null;
  if (!auth.startsWith('Bearer ')) return null;
  return auth.slice('Bearer '.length).trim();
}

function parseTokenCandidates(primary?: string, rollover?: string): string[] {
  const fromPrimary = primary ? [primary.trim()] : [];
  const fromRollover = (rollover ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
  return [...fromPrimary, ...fromRollover];
}

function hasMatchingToken(token: string, candidates: string[]): boolean {
  const normalizedToken = token.trim();
  return candidates.some((candidate) => timingSafeEqual(normalizedToken, candidate));
}

function parseScopeList(input?: string): string[] {
  const raw = input && input.trim().length > 0 ? input : DEFAULT_AGENTIC_SCOPES.join(',');
  return raw
    .split(',')
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0);
}

function requestFingerprint(request: Request): string {
  const url = new URL(request.url);
  const ip = request.headers.get('CF-Connecting-IP') ?? request.headers.get('x-forwarded-for') ?? 'na';
  const ua = request.headers.get('User-Agent') ?? 'na';
  const acceptLang = request.headers.get('Accept-Language') ?? 'na';
  return [request.method, url.pathname, ip, ua.slice(0, 80), acceptLang.slice(0, 32)].join('|');
}

export function deny(lane: AccessLane, status: number, error: string): AccessDecision {
  return { ok: false, lane, status, error };
}

export function allow(lane: AccessLane): AccessDecision {
  return { ok: true, lane, status: 200 };
}

export function accessDenied(decision: AccessDecision): Response {
  return new Response(JSON.stringify({ ok: false, error: decision.error ?? 'Unauthorized' }), {
    status: decision.status,
    headers: { 'Content-Type': CONTENT_TYPE_JSON },
  });
}

export async function auditDeniedAdminAttempt(
  env: Env,
  request: Request,
  decision: AccessDecision,
): Promise<void> {
  if (decision.lane !== 'admin') return;

  const now = Date.now();
  const key = `${KV_PREFIX.AUTH_NONCE}admin-denied:${now}:${Math.random().toString(36).slice(2, 8)}`;
  const record = {
    at: new Date(now).toISOString(),
    status: decision.status,
    reason: decision.error ?? 'Unauthorized',
    fingerprint: requestFingerprint(request),
  };

  await env.KV_MARKETING.put(key, JSON.stringify(record), { expirationTtl: TTL.DAYS_30 });
  console.warn(`[Access] Denied admin request: ${record.reason}; fp=${record.fingerprint}`);
}

export function ensureAdminAccess(request: Request, env: Env): AccessDecision {
  const token = getBearerToken(request);
  if (!token) return deny('admin', 401, 'Admin bearer token required');

  const candidates = parseTokenCandidates(env.ADMIN_TOKEN, env.ADMIN_TOKEN_ROLLOVER);
  if (!hasMatchingToken(token, candidates)) {
    return deny('admin', 401, 'Invalid admin token');
  }

  return allow('admin');
}

export function ensureAgenticAccess(request: Request, env: Env): AccessDecision {
  const candidates = parseTokenCandidates(env.AGENT_TOKEN, env.AGENT_TOKEN_ROLLOVER);
  if (candidates.length === 0) {
    return deny('agentic', 503, 'Agentic access is not configured');
  }

  const headerToken = request.headers.get('x-agent-token');
  const bearer = getBearerToken(request);
  const token = headerToken ?? bearer;
  if (!token) return deny('agentic', 401, 'Agent token required');
  if (!hasMatchingToken(token, candidates)) return deny('agentic', 401, 'Invalid agent token');
  return allow('agentic');
}

export function resolveAgenticScopes(request: Request, env: Env): string[] {
  const headerToken = request.headers.get('x-agent-token');
  const bearer = getBearerToken(request);
  const token = headerToken ?? bearer;
  if (!token) return [];

  const primaryCandidates = parseTokenCandidates(env.AGENT_TOKEN);
  if (hasMatchingToken(token, primaryCandidates)) {
    return parseScopeList(env.AGENT_TOKEN_SCOPES);
  }

  const rolloverCandidates = parseTokenCandidates(undefined, env.AGENT_TOKEN_ROLLOVER);
  if (hasMatchingToken(token, rolloverCandidates)) {
    return parseScopeList(env.AGENT_TOKEN_ROLLOVER_SCOPES);
  }

  return [];
}

export function hasAgenticScope(request: Request, env: Env, requiredScope: string): boolean {
  const scopes = resolveAgenticScopes(request, env);
  return scopes.includes('*') || scopes.includes(requiredScope);
}

export function ensureSystemAccess(
  request: Request,
  env: Env,
  source?: string
): AccessDecision {
  const cfWorker = request.headers.get(CF_SERVICE_HEADER);
  if (cfWorker) {
    if (source && source !== TRUSTED_SOURCE) {
      return deny('system', 400, 'Unknown source');
    }
    return allow('system');
  }

  const candidates = parseTokenCandidates(env.SYSTEM_TOKEN, env.SYSTEM_TOKEN_ROLLOVER);
  if (candidates.length === 0) {
    return deny('system', 401, 'Service binding header required');
  }

  const explicitToken = request.headers.get('x-system-token');
  const bearer = getBearerToken(request);
  const token = explicitToken ?? bearer;
  if (!token) return deny('system', 401, 'System token required');
  if (!hasMatchingToken(token, candidates)) return deny('system', 401, 'Invalid system token');

  if (source && source !== TRUSTED_SOURCE) {
    return deny('system', 400, 'Unknown source');
  }

  return allow('system');
}

/**
 * A brand proves itself with the key issued to it, and can only report its own
 * events. Being another of our workers is not enough, and Visibility keeps using
 * the system lane.
 */
export async function ensureBrandAccess(request: Request, env: Env): Promise<AccessDecision> {
  const slug = BRAND_EVENTS_PATH.exec(new URL(request.url).pathname)?.[1] ?? '';
  const token = getBearerToken(request);
  if (!token) return deny('brand', 401, 'Brand key required');

  const row = isDefaultBrand(slug) ? null : await getBrandRow(env, slug);
  // One answer for a wrong key and an unknown brand, so neither can be probed.
  if (!row?.event_token_hash || !timingSafeEqual(await sha256Hex(token), row.event_token_hash)) {
    return deny('brand', 401, 'Invalid brand key');
  }
  return allow('brand');
}

/**
 * Who may post to a webhook endpoint.
 *
 * The token may come in a header, or in the URL as ?token=. The URL is there
 * because some senders cannot set a header at all: Brevo's webhook settings take
 * a URL and nothing else, so with a header-only check every event it sent was
 * refused — delivery, bounces, spam reports, the lot — and the endpoint looked
 * configured while reporting nothing. A secret in a URL is weaker than one in a
 * header: it is written in the sender's dashboard and may appear in logs along
 * the way. That is the trade this makes, and it is the same trade every receiver
 * of Brevo's webhooks makes. It is a shared secret either way, never a
 * capability on its own.
 *
 * Do not read that as "the signature still covers it". Brevo signs nothing, and
 * verifyWebhookSignature deliberately lets an unsigned payload through when a
 * token is configured, so for Brevo this token is the whole of the check. What
 * it guards is bounded: these endpoints record what became of an email we
 * already sent. Someone holding the token could report a delivery or a bounce
 * that did not happen, and nothing else.
 */
export function ensureWebhookAccess(request: Request, env: Env): AccessDecision {
  const candidates = parseTokenCandidates(env.WEBHOOK_TOKEN, env.WEBHOOK_TOKEN_ROLLOVER);
  // Backward compatible mode: if no webhook token is configured, keep endpoint open.
  if (candidates.length === 0) return allow('webhook');

  const token = request.headers.get('x-webhook-token')
    ?? getBearerToken(request)
    ?? new URL(request.url).searchParams.get('token');
  if (!token) return deny('webhook', 401, 'Webhook token required');
  if (!hasMatchingToken(token, candidates)) return deny('webhook', 401, 'Invalid webhook token');
  return allow('webhook');
}

export async function ensureUserAccess(request: Request, env: Env): Promise<AccessDecision> {
  // /api/unsubscribe remains intentionally public and rate-limited.
  const path = new URL(request.url).pathname;
  if (path === '/api/unsubscribe' || path === '/api/affiliate/session') return allow('user');

  // If no affiliate auth secret is configured, keep legacy query-param auth path.
  if (!env.AFFILIATE_AUTH_SECRET) return allow('user');

  const identity = await resolveAffiliateIdentity(request, env);
  if (!identity) {
    return deny('user', 401, 'Affiliate bearer token required');
  }
  return allow('user');
}

/**
 * Detect agentic token credentials on a non-agentic route.
 * Returns a denied decision when an agent token is presented against a lane
 * that isn't `agentic` — prevents privilege escalation via token reuse.
 */
export function detectAgenticTokenMisuse(
  request: Request,
  env: Env,
  resolvedLane: AccessLane,
): AccessDecision | null {
  if (resolvedLane === 'agentic') return null; // correct lane, no issue

  const candidates = parseTokenCandidates(env.AGENT_TOKEN, env.AGENT_TOKEN_ROLLOVER);
  if (candidates.length === 0) return null; // agentic not configured

  const headerToken = request.headers.get('x-agent-token');
  const bearer = getBearerToken(request);
  const token = headerToken ?? bearer;
  if (!token) return null;
  if (!hasMatchingToken(token, candidates)) return null;

  // Agentic token presented on a non-agentic route — explicit deny.
  return deny('agentic', 403, 'Agentic token not permitted on this route');
}

/**
 * Emit an audit record for every successful agentic access.
 * Stored in KV so operators can query the agentic activity log.
 */
export async function auditAgenticAccess(
  env: Env,
  request: Request,
  operation: string,
): Promise<void> {
  try {
    const now = Date.now();
    const key = `${KV_PREFIX.AUTH_NONCE}agent-access:${now}:${Math.random().toString(36).slice(2, 8)}`;
    const record = {
      at: new Date(now).toISOString(),
      operation,
      fingerprint: requestFingerprint(request),
    };
    await env.KV_MARKETING.put(key, JSON.stringify(record), { expirationTtl: TTL.DAYS_30 });
  } catch {
    // Non-fatal — never block the request for an audit write failure.
  }
}

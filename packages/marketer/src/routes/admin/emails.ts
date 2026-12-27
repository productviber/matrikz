import type { Env } from '../../types';
import { badRequest, ok, serverError } from '../../lib/response';
import { query } from '../../lib/db';
import { processDueEmails } from '../../lib/email';
import { copyResultsPage, CopyResultsError } from '../../lib/email/copy-results';
import { loadPastOutcomes, PastOutcomesError } from '../../lib/email/outcomes';
import { DEFAULT_BRAND } from '../../lib/brands';
import { KV_PREFIX, PAGINATION, MESSAGES } from '../../constants';
import { parsePositiveIntParam } from './admin-lib';

export async function handleListSequences(
  request: Request,
  env: Env
): Promise<Response> {
  const sequences = await query<{
    id: number;
    name: string;
    trigger_event: string;
    is_active: number;
    step_count: number;
    created_at: number;
  }>(
    env.DB,
    `SELECT es.*, COUNT(est.id) as step_count
     FROM email_sequences es
     LEFT JOIN email_steps est ON es.id = est.sequence_id
     GROUP BY es.id
     ORDER BY es.id`
  );

  return ok({ sequences });
}

export async function handleListEmailSends(
  request: Request,
  env: Env
): Promise<Response> {
  const url = new URL(request.url);
  const status = url.searchParams.get('status');
  const brand = url.searchParams.get('brand');
  const limit = parsePositiveIntParam(
    url.searchParams.get('limit'),
    PAGINATION.DEFAULT_PAGE_SIZE,
    PAGINATION.MAX_PAGE_SIZE
  );

  // Prefer the actually-rendered subject (set by processDueEmails after
  // variant selection + interpolation). Falls back to the template string on
  // email_steps.subject for legacy rows sent before migration 0011.
  let sql = `SELECT es.*,
                    COALESCE(es.rendered_subject, est.subject) AS subject,
                    est.subject AS template_subject,
                    est.template_key,
                    seq.name AS sequence_name,
                    seq.brand
     FROM email_sends es
     JOIN email_steps est ON es.step_id = est.id
     JOIN email_sequences seq ON es.sequence_id = seq.id`;
  const params: unknown[] = [];

  const filters: string[] = [];
  if (status) {
    filters.push('es.status = ?');
    params.push(status);
  }
  if (brand) {
    filters.push('seq.brand = ?');
    params.push(brand);
  }
  if (filters.length > 0) sql += ` WHERE ${filters.join(' AND ')}`;

  sql += ` ORDER BY es.created_at DESC LIMIT ?`;
  params.push(limit);

  const sends = await query(env.DB, sql, params);

  return ok({ sends, limit });
}

/**
 * POST /api/admin/emails/history  { cursor }
 *
 * Reads one page of what Brevo knows about emails already sent. Start without a
 * cursor, then pass back the one returned until it is null.
 */
export async function handleLoadEmailHistory(
  request: Request,
  env: Env
): Promise<Response> {
  const body = await request.json().catch(() => null) as { cursor?: unknown; brand?: unknown } | null;
  // A brand that sends on its own provider account has its own log to read.
  const brand = typeof body?.brand === 'string' && /^[a-z0-9-]{1,32}$/.test(body.brand) ? body.brand : DEFAULT_BRAND;
  try {
    const page = await loadPastOutcomes(env, typeof body?.cursor === 'string' ? body.cursor : null, brand);
    // Visibility keeps the unsuffixed key: it is already set in production, and
    // changing it would report that history had never been loaded.
    if (page.cursor === null) {
      const key = `${KV_PREFIX.EMAIL_HISTORY}loaded-at${brand === DEFAULT_BRAND ? '' : `:${brand}`}`;
      await env.KV_MARKETING.put(key, new Date().toISOString());
    }
    return ok(page);
  } catch (err) {
    if (err instanceof PastOutcomesError) return badRequest(err.message);
    throw err;
  }
}

/**
 * POST /api/admin/emails/history/copy  { cursor }
 *
 * Copies one page of past results to the Copilot in visibility-analytics. Start
 * without a cursor, then pass back the one returned until it is null.
 */
export async function handleCopyEmailHistory(
  request: Request,
  env: Env
): Promise<Response> {
  const body = await request.json().catch(() => null) as { cursor?: unknown } | null;
  try {
    const page = await copyResultsPage(env, typeof body?.cursor === 'string' ? body.cursor : null);
    if (page.cursor === null) await env.KV_MARKETING.put(`${KV_PREFIX.EMAIL_HISTORY}copied-at`, new Date().toISOString());
    return ok(page);
  } catch (err) {
    if (err instanceof CopyResultsError) return badRequest(err.message);
    throw err;
  }
}

export async function handleProcessEmails(
  request: Request,
  env: Env
): Promise<Response> {
  try {
    const url = new URL(request.url);
    const force = url.searchParams.get('force') === 'true';
    const sent = await processDueEmails(env, undefined, { force });
    return ok({ processed: sent, force, message: MESSAGES.success.processedEmails(sent) });
  } catch (err) {
    console.error('[Admin:ProcessEmails] Error:', err);
    return serverError(MESSAGES.errors.failedProcessEmails);
  }
}

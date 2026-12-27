/**
 * Admin API for brands: who an email is from, where its links go, and what it says.
 * The page that uses it is brands-screen.ts.
 *
 *   GET  POST        /api/admin/brands
 *   GET  PUT         /api/admin/brands/:slug
 *   POST             /api/admin/brands/:slug/event-key          new key for its events, shown once
 *   GET              /api/admin/brands/:slug/results            see brand-results.ts
 *   GET              /api/admin/brands/:slug/contacts
 *   GET  POST        /api/admin/brands/:slug/sequences
 *   PUT  DELETE      /api/admin/brands/:slug/sequences/:id      { active }; delete only if never used
 *   GET              /api/admin/brands/:slug/emails
 *   GET  PUT  DELETE /api/admin/brands/:slug/emails/:key        read, edit, go back
 *   POST             /api/admin/brands/:slug/emails/:key/preview
 *   POST             /api/admin/brands/:slug/emails/:key/test   { to }
 */

import type { Env } from '../../types';
import { PATTERNS, unsubscribeUrl } from '../../constants';
import { DEFAULT_BRAND, emailApiKeyFor, getBrandRow, isDefaultBrand, isUnsubscribeHost, toBrand, unsubscribeHosts, type Brand, type BrandRow, type BrandStatus } from '../../lib/brands';
import { batch, execute, now, query, queryOne } from '../../lib/db';
import { prepareTemplateContext, prepareWarmTemplateContext } from '../../lib/email/context';
import { brandPlaceholders, cleanSubject, composeBrandEmail, placeholdersNeedingValues } from '../../lib/email/brand-email';
import { sendWithProvider } from '../../lib/email/provider';
import { builtInTemplate, findBrokenPlaceholder, interpolate, renderTemplate } from '../../lib/email/renderer';
import { badRequest, created, json, notFound, ok } from '../../lib/response';
import { sha256Hex } from '../../lib/skrip/signing';
import { isSuppressed } from '../../lib/suppression';
import { isUnsubscribed } from '../gdpr';
import { parsePositiveIntParam } from './admin-lib';
import { brandResults } from './brand-results';

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])$/;
const TEMPLATE_KEY = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])$/;
const EVENT_NAME = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/;
const MAX_HTML_CHARS = 100_000;
const MAX_STEPS = 20;
const MAX_DELAY_DAYS = 365;

/** A problem with what the caller sent, in words they can act on. */
class InputError extends Error {}

type Body = Record<string, unknown>;

export async function handleBrandsAdmin(request: Request, env: Env): Promise<Response> {
  const [slug, section, item, action, ...rest] = new URL(request.url).pathname.split('/').slice(4).filter(Boolean);
  const route = [request.method, section, item && ':item', action].filter(Boolean).join(' ');

  try {
    if (rest.length > 0) return notFound();
    if (!slug) {
      if (request.method === 'GET') return await listBrands(request, env);
      if (request.method === 'POST') return await createBrand(env, await readBody(request));
      return notFound();
    }

    const row = await getBrandRow(env, slug);
    if (!row) return notFound('Unknown brand');

    switch (route) {
      case 'GET': return ok(await describeBrand(env, row));
      case 'PUT': return await updateBrand(env, row, await readBody(request));
      case 'POST event-key': return await issueEventKey(env, row);
      case 'GET results': return await brandResults(request, env, row);
      case 'GET contacts': return await listContacts(env, row, request);
      case 'GET sequences': return ok({ sequences: await loadSequences(env, slug) });
      case 'POST sequences': return await createSequence(env, row, await readBody(request));
      case 'PUT sequences :item': return await updateSequence(env, row, Number(item), await readBody(request));
      case 'DELETE sequences :item': return await deleteSequence(env, row, Number(item));
      case 'GET emails': return ok({ emails: await loadEmails(env, slug) });
      case 'GET emails :item': return await readEmail(env, row, item);
      case 'PUT emails :item': return await saveEmail(env, row, item, await readBody(request));
      case 'DELETE emails :item': return await removeEmailEdit(env, row, item);
      case 'POST emails :item preview': return ok(await renderEmail(env, row, item, await readBody(request)));
      case 'POST emails :item test': return await sendTestEmail(env, row, item, await readBody(request));
      default: return notFound();
    }
  } catch (err) {
    if (err instanceof InputError) return badRequest(err.message);
    throw err;
  }
}

async function readBody(request: Request): Promise<Body> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new InputError('Invalid JSON body');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InputError('Expected a JSON object');
  return body as Body;
}

// ─── Brands ─────────────────────────────────────────────────────────────────

const BRAND_FIELDS: Record<string, { column: keyof BrandRow; kind: 'text' | 'email' | 'url' | 'count' }> = {
  name: { column: 'name', kind: 'text' },
  senderName: { column: 'sender_name', kind: 'text' },
  senderEmail: { column: 'sender_email', kind: 'email' },
  replyTo: { column: 'reply_to', kind: 'email' },
  signOff: { column: 'sign_off', kind: 'text' },
  homeUrl: { column: 'home_url', kind: 'url' },
  appUrl: { column: 'app_url', kind: 'url' },
  pricingUrl: { column: 'pricing_url', kind: 'url' },
  unsubscribeBase: { column: 'unsubscribe_base', kind: 'url' },
  dailySendLimit: { column: 'daily_send_limit', kind: 'count' },
};

/** Visibility's own emails have these written into them, so a setting would do nothing there. */
const BUILT_INTO_VISIBILITY = ['signOff', 'homeUrl', 'appUrl', 'pricingUrl', 'unsubscribeBase'];

/** Settings that are a number, not text, and so are read and stored as one. */
const COUNT_MAX = 100_000;

/** Reads the brand settings present in a request. null clears one. */
function readBrandFields(env: Env, body: Body): Map<string, string | number | null> {
  const values = new Map<string, string | number | null>();
  for (const [field, { column, kind }] of Object.entries(BRAND_FIELDS)) {
    const value = body[field];
    if (value === undefined) continue;
    if (value === null && field !== 'name') {
      values.set(column, null);
      continue;
    }
    // A limit of 0 would be indistinguishable from "no limit" once stored, so
    // the way to stop a brand sending is to pause it, not to set 0 here.
    if (kind === 'count') {
      const count = typeof value === 'number' ? value : Number(String(value).trim());
      if (!Number.isInteger(count) || count < 1 || count > COUNT_MAX) {
        throw new InputError(`${field} must be a whole number of at least 1, up to ${COUNT_MAX}, or null for no limit`);
      }
      values.set(column, count);
      continue;
    }
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text || text.length > 200 || /[\r\n<>]/.test(text)) throw new InputError(`${field} must be plain text, up to 200 characters`);
    if (kind === 'email' && !PATTERNS.EMAIL.test(text)) throw new InputError(`${field} must be an email address`);
    if (kind === 'url' && !isHttpsUrl(text)) throw new InputError(`${field} must be a full https:// address`);
    // An unsubscribe page we do not serve is a dead link in every email this
    // brand sends, and nothing would say so until someone tried to get out.
    if (field === 'unsubscribeBase') {
      const host = new URL(text).hostname.toLowerCase();
      if (!isUnsubscribeHost(env, host)) {
        const served = [...unsubscribeHosts(env)].sort().join(', ');
        throw new InputError(`This worker does not serve an unsubscribe page on ${host}. Add a route for it, then list it in UNSUBSCRIBE_HOSTS. It serves: ${served}`);
      }
    }
    values.set(column, kind === 'email' ? text.toLowerCase() : text);
  }
  return values;
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:' && !value.includes('"');
  } catch {
    return false;
  }
}

async function listBrands(request: Request, env: Env): Promise<Response> {
  const rows = await query<BrandRow>(env.DB, `SELECT * FROM brands ORDER BY created_at, slug`);
  return ok({
    // This worker's own address, where brands send their events.
    origin: new URL(request.url).origin,
    brands: await Promise.all(rows.map((row) => describeBrand(env, row))),
  });
}

async function createBrand(env: Env, body: Body): Promise<Response> {
  const slug = typeof body.slug === 'string' ? body.slug : '';
  if (!SLUG.test(slug)) throw new InputError('slug must be 2 to 40 lowercase letters, numbers or hyphens');
  if (await getBrandRow(env, slug)) throw new InputError('A brand with this slug already exists');

  const fields = readBrandFields(env, body);
  if (!fields.has('name')) throw new InputError('name is required');
  const columns = ['slug', ...fields.keys()];
  await execute(
    env.DB,
    `INSERT INTO brands (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    [slug, ...fields.values()],
  );
  return created(await describeBrand(env, (await getBrandRow(env, slug))!));
}

async function updateBrand(env: Env, row: BrandRow, body: Body): Promise<Response> {
  if (isDefaultBrand(row.slug) && BUILT_INTO_VISIBILITY.some((field) => body[field] !== undefined)) {
    throw new InputError("Visibility's links and sign-off are part of its emails. Edit the email instead.");
  }
  const fields = readBrandFields(env, body);
  const status = body.status as BrandStatus | undefined;
  if (status !== undefined && status !== 'active' && status !== 'paused') throw new InputError('status must be "active" or "paused"');

  const next = { ...row, ...Object.fromEntries(fields) } as BrandRow;
  if ((status ?? row.status) === 'active') {
    const missing = await missingBeforeSending(env, next);
    if (missing.length > 0) return json({ ok: false, error: `Not ready to send. Still needed: ${missing.join('; ')}`, missing }, 409);
  }

  const ts = now();
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const columns = [...fields.keys()];
  const values: unknown[] = [...fields.values()];
  if (status && status !== row.status) {
    columns.push('status', 'paused_at');
    values.push(status, status === 'paused' ? ts : null);
    // Shift what was waiting by the length of the pause, so that a paused series
    // carries on at its own pace and does not arrive all at once.
    if (status === 'active' && row.paused_at) {
      statements.push({
        sql: `UPDATE email_sends SET scheduled_at = scheduled_at + ?
               WHERE status = 'scheduled' AND sequence_id IN (SELECT id FROM email_sequences WHERE brand = ?)`,
        params: [ts - row.paused_at, row.slug],
      });
    }
  }
  statements.push({
    sql: `UPDATE brands SET ${[...columns, 'updated_at'].map((column) => `${column} = ?`).join(', ')} WHERE slug = ?`,
    params: [...values, ts, row.slug],
  });
  await batch(env.DB, statements);
  return ok(await describeBrand(env, (await getBrandRow(env, row.slug))!));
}

/** What stops this brand from sending, in plain words. Empty when it is ready. */
async function missingBeforeSending(env: Env, row: BrandRow): Promise<string[]> {
  if (isDefaultBrand(row.slug)) return [];
  const missing: string[] = [];
  if (!row.sender_name) missing.push('sender name');
  if (!row.sender_email) missing.push('sender email');
  if (!row.home_url) missing.push('home page link');
  for (const sequence of await loadSequences(env, row.slug)) {
    if (!sequence.active) continue;
    for (const step of sequence.steps) {
      if (!step.hasEmail) missing.push(`email "${step.emailKey}" for "${sequence.name}"`);
    }
  }
  return missing;
}

async function describeBrand(env: Env, row: BrandRow) {
  const brand = toBrand(env, row);
  const table = brand.isDefault ? 'marketing_contacts WHERE ? = ?' : 'brand_contacts WHERE brand = ?';
  const counts = await query<{ status: string; count: number }>(
    env.DB,
    `SELECT status, COUNT(*) AS count FROM ${table} GROUP BY status`,
    brand.isDefault ? [row.slug, row.slug] : [row.slug],
  );
  return {
    slug: row.slug,
    name: row.name,
    status: row.status,
    sender: brand.sender,
    signOff: brand.signOff,
    homeUrl: brand.homeUrl || null,
    appUrl: brand.appUrl || null,
    pricingUrl: brand.pricingUrl || null,
    unsubscribeBase: brand.unsubscribeBase,
    dailySendLimit: brand.dailySendLimit,
    // As stored, before anything is filled in for a blank one.
    settings: Object.fromEntries(Object.entries(BRAND_FIELDS).map(([field, { column }]) => [field, row[column]])),
    hasEventKey: Boolean(row.event_token_hash),
    contacts: Object.fromEntries(counts.map(({ status, count }) => [status, count])),
    missing: await missingBeforeSending(env, row),
  };
}

async function issueEventKey(env: Env, row: BrandRow): Promise<Response> {
  if (isDefaultBrand(row.slug)) throw new InputError('Visibility sends its events through its own connection and needs no key');
  const random = crypto.getRandomValues(new Uint8Array(32));
  const key = `brand_${Array.from(random, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  await execute(env.DB, `UPDATE brands SET event_token_hash = ?, updated_at = ? WHERE slug = ?`, [await sha256Hex(key), now(), row.slug]);
  return json({
    ok: true,
    data: { key, endpoint: `/api/brands/${row.slug}/events`, note: 'Store this now. It is not shown again, and any earlier key has stopped working.' },
  }, 201, { 'Cache-Control': 'no-store' });
}

async function listContacts(env: Env, row: BrandRow, request: Request): Promise<Response> {
  if (isDefaultBrand(row.slug)) throw new InputError("Visibility's contacts are at /api/admin/contacts");
  const params = new URL(request.url).searchParams;
  const limit = parsePositiveIntParam(params.get('limit'), 50, 200);
  const status = params.get('status');
  const contacts = await query(
    env.DB,
    `SELECT * FROM brand_contacts WHERE brand = ?${status ? ' AND status = ?' : ''} ORDER BY updated_at DESC LIMIT ?`,
    status ? [row.slug, status, limit] : [row.slug, limit],
  );
  return ok({ contacts, limit });
}

// ─── Sequences ──────────────────────────────────────────────────────────────

interface SequenceView {
  id: number;
  name: string;
  event: string;
  active: boolean;
  steps: Array<{ order: number; emailKey: string; subject: string; delayDays: number; hasEmail: boolean }>;
}

async function loadSequences(env: Env, brand: string): Promise<SequenceView[]> {
  const rows = await query<{
    id: number; name: string; trigger_event: string; is_active: number;
    step_order: number | null; template_key: string; subject: string; delay_seconds: number; has_edit: number;
  }>(
    env.DB,
    `SELECT seq.id, seq.name, seq.trigger_event, seq.is_active, est.step_order, est.template_key,
            COALESCE(tpl.subject, est.subject) AS subject, est.delay_seconds, tpl.id IS NOT NULL AS has_edit
       FROM email_sequences seq
  LEFT JOIN email_steps est ON est.sequence_id = seq.id
  LEFT JOIN email_templates tpl ON tpl.brand = seq.brand AND tpl.template_key = est.template_key AND tpl.is_live = 1
      WHERE seq.brand = ?
      ORDER BY seq.id, est.step_order`,
    [brand],
  );
  const sequences = new Map<number, SequenceView>();
  for (const row of rows) {
    const sequence = sequences.get(row.id)
      ?? { id: row.id, name: row.name, event: row.trigger_event, active: row.is_active === 1, steps: [] };
    sequences.set(row.id, sequence);
    if (row.step_order === null) continue;
    sequence.steps.push({
      order: row.step_order,
      emailKey: row.template_key,
      subject: row.subject,
      delayDays: row.delay_seconds / 86_400,
      hasEmail: row.has_edit === 1 || (isDefaultBrand(brand) && builtInTemplate(row.template_key) !== null),
    });
  }
  return [...sequences.values()];
}

/** Visibility's sequences come with the code and are changed there. */
function refuseVisibilitySequences(row: BrandRow): void {
  if (isDefaultBrand(row.slug)) throw new InputError("Visibility's sequences cannot be changed here. Its emails can.");
}

async function createSequence(env: Env, row: BrandRow, body: Body): Promise<Response> {
  refuseVisibilitySequences(row);
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 100) throw new InputError('name is required, up to 100 characters');
  const event = typeof body.event === 'string' ? body.event : '';
  if (event.length > 64 || !EVENT_NAME.test(event)) throw new InputError('event must look like "user.signup"');
  if (!Array.isArray(body.steps) || body.steps.length === 0 || body.steps.length > MAX_STEPS) {
    throw new InputError(`steps must list 1 to ${MAX_STEPS} emails`);
  }
  let previousDelay = 0;
  const steps = (body.steps as Body[]).map((step, index) => {
    const emailKey = typeof step?.emailKey === 'string' ? step.emailKey : '';
    if (!TEMPLATE_KEY.test(emailKey)) throw new InputError(`Step ${index + 1}: emailKey must be lowercase letters, numbers or hyphens`);
    const delayDays = step.delayDays;
    if (typeof delayDays !== 'number' || !(delayDays >= previousDelay && delayDays <= MAX_DELAY_DAYS)) {
      throw new InputError(`Step ${index + 1}: delayDays counts from the event, so it cannot be less than the step before`);
    }
    previousDelay = delayDays;
    return { emailKey, delaySeconds: Math.round(delayDays * 86_400) };
  });

  // Starts switched off, so nothing is sent before someone has looked at it.
  const sequence = await queryOne<{ id: number }>(
    env.DB,
    `INSERT INTO email_sequences (name, trigger_event, description, is_active, brand) VALUES (?, ?, ?, 0, ?) RETURNING id`,
    [name, event, `${row.name}: ${name}`, row.slug],
  );
  // The subject lives with the email's wording; the step column is only a label.
  await batch(env.DB, steps.map((step, index) => ({
    sql: `INSERT INTO email_steps (sequence_id, step_order, subject, template_key, delay_seconds) VALUES (?, ?, ?, ?, ?)`,
    params: [sequence!.id, index + 1, step.emailKey, step.emailKey, step.delaySeconds],
  })));
  return created((await loadSequences(env, row.slug)).find(({ id }) => id === sequence!.id));
}

async function updateSequence(env: Env, row: BrandRow, id: number, body: Body): Promise<Response> {
  refuseVisibilitySequences(row);
  if (typeof body.active !== 'boolean') throw new InputError('active must be true or false');
  const sequence = (await loadSequences(env, row.slug)).find((candidate) => candidate.id === id);
  if (!sequence) return notFound('Unknown sequence');

  const missing = sequence.steps.filter((step) => !step.hasEmail).map((step) => `email "${step.emailKey}"`);
  if (body.active && missing.length > 0) {
    return json({ ok: false, error: `Not ready to send. Still needed: ${missing.join('; ')}`, missing }, 409);
  }
  await execute(env.DB, `UPDATE email_sequences SET is_active = ? WHERE id = ? AND brand = ?`, [body.active ? 1 : 0, id, row.slug]);
  return ok({ ...sequence, active: body.active });
}

/** For one made by mistake. Once it has been used, its emails are part of the record. */
async function deleteSequence(env: Env, row: BrandRow, id: number): Promise<Response> {
  refuseVisibilitySequences(row);
  const sequence = (await loadSequences(env, row.slug)).find((candidate) => candidate.id === id);
  if (!sequence) return notFound('Unknown sequence');
  if (sequence.active) throw new InputError('Switch this series off first');
  if (await queryOne(env.DB, `SELECT id FROM email_sends WHERE sequence_id = ? LIMIT 1`, [id])) {
    throw new InputError('This series has been used, so it can only be switched off');
  }
  await batch(env.DB, [
    { sql: `DELETE FROM email_steps WHERE sequence_id = ?`, params: [id] },
    { sql: `DELETE FROM email_sequences WHERE id = ? AND brand = ?`, params: [id, row.slug] },
  ]);
  return ok({ id, deleted: true });
}

// ─── Emails ─────────────────────────────────────────────────────────────────

interface TemplateRow {
  id: number;
  subject: string | null;
  html: string;
  is_live: number;
  created_at: number;
}

async function loadEmails(env: Env, brand: string) {
  const used = await loadSequences(env, brand);
  const edited = await query<{ template_key: string; subject: string | null; created_at: number }>(
    env.DB,
    `SELECT template_key, subject, created_at FROM email_templates WHERE brand = ? AND is_live = 1`,
    [brand],
  );
  const emails = new Map<string, { key: string; subject: string | null; source: string; editedAt: number | null; usedIn: string[] }>();
  for (const { name, steps } of used) {
    for (const step of steps) {
      const email = emails.get(step.emailKey) ?? {
        key: step.emailKey, subject: step.subject, source: step.hasEmail ? 'built-in' : 'missing', editedAt: null, usedIn: [],
      };
      email.usedIn.push(`${name}, step ${step.order}`);
      emails.set(step.emailKey, email);
    }
  }
  for (const row of edited) {
    const email = emails.get(row.template_key);
    emails.set(row.template_key, {
      key: row.template_key,
      subject: row.subject ?? email?.subject ?? null,
      source: 'edited',
      editedAt: row.created_at,
      usedIn: email?.usedIn ?? [],
    });
  }
  return [...emails.values()];
}

async function findEmail(env: Env, row: BrandRow, key: string) {
  if (!TEMPLATE_KEY.test(key)) throw new InputError('The email key must be lowercase letters, numbers or hyphens');
  const live = await queryOne<TemplateRow>(
    env.DB,
    `SELECT * FROM email_templates WHERE brand = ? AND template_key = ? AND is_live = 1`,
    [row.slug, key],
  );
  const builtIn = isDefaultBrand(row.slug) ? builtInTemplate(key) : null;
  return { live, builtIn, html: live?.html ?? builtIn };
}

async function stepSubject(env: Env, brand: string, key: string): Promise<string | null> {
  const step = await queryOne<{ subject: string }>(
    env.DB,
    `SELECT est.subject FROM email_steps est JOIN email_sequences seq ON seq.id = est.sequence_id
      WHERE seq.brand = ? AND est.template_key = ? LIMIT 1`,
    [brand, key],
  );
  return step?.subject ?? null;
}

async function readEmail(env: Env, row: BrandRow, key: string): Promise<Response> {
  const { live, builtIn, html } = await findEmail(env, row, key);
  if (!html) return notFound('This email has not been written yet');
  const earlier = await query<TemplateRow>(
    env.DB,
    `SELECT * FROM email_templates WHERE brand = ? AND template_key = ? AND is_live = 0 ORDER BY id DESC LIMIT 10`,
    [row.slug, key],
  );
  return ok({
    key,
    source: live ? 'edited' : 'built-in',
    subject: live?.subject ?? (builtIn ? await stepSubject(env, row.slug, key) : null),
    subjectEdited: Boolean(live?.subject),
    // Some of Visibility's emails try out several subjects. Setting one ends that.
    subjectVaries: Boolean(builtIn && !live?.subject && visibilityValues(key, SAMPLE_VALUES).variantSubject),
    html,
    hasBuiltIn: builtIn !== null,
    placeholders: [...Object.keys(brandPlaceholders(toBrand(env, row), '')), 'unsubscribe'],
    earlier: earlier.map(({ subject, html: earlierHtml, created_at }) => ({ subject, html: earlierHtml, savedAt: created_at })),
  });
}

function checkWording(subject: unknown, html: unknown, subjectRequired: boolean): { subject: string | null; html: string } {
  if (typeof html !== 'string' || !html.trim()) throw new InputError('html is required');
  if (html.length > MAX_HTML_CHARS) throw new InputError('The email is too long');
  if (/<\s*script/i.test(html)) throw new InputError('Emails cannot contain scripts');
  if (subject !== undefined && subject !== null && typeof subject !== 'string') throw new InputError('subject must be text');
  const cleaned = cleanSubject((subject as string | null | undefined) ?? '');
  if (subjectRequired && !cleaned) throw new InputError('subject is required');
  const broken = findBrokenPlaceholder(`${cleaned}\n${html}`);
  if (broken) throw new InputError(`This placeholder is not written correctly: ${broken}. Use {{name}} or {{name|there}}.`);
  return { subject: cleaned || null, html };
}

async function saveEmail(env: Env, row: BrandRow, key: string, body: Body): Promise<Response> {
  const { builtIn } = await findEmail(env, row, key);
  if (isDefaultBrand(row.slug) && !builtIn) throw new InputError('Visibility has no email with this key');
  const { subject, html } = checkWording(body.subject, body.html, !isDefaultBrand(row.slug));

  await batch(env.DB, [
    { sql: `UPDATE email_templates SET is_live = 0 WHERE brand = ? AND template_key = ? AND is_live = 1`, params: [row.slug, key] },
    { sql: `INSERT INTO email_templates (brand, template_key, subject, html) VALUES (?, ?, ?, ?)`, params: [row.slug, key, subject, html] },
  ]);
  return ok({
    key,
    source: 'edited',
    subject,
    html,
    // An event has to supply these. Without them the email is cancelled, not sent with gaps.
    needsValues: isDefaultBrand(row.slug) ? [] : placeholdersNeedingValues(toBrand(env, row), subject ?? '', html),
  });
}

async function removeEmailEdit(env: Env, row: BrandRow, key: string): Promise<Response> {
  const { live, builtIn } = await findEmail(env, row, key);
  if (!live) return notFound('This email has not been edited');
  if (!builtIn) {
    const used = (await loadSequences(env, row.slug)).filter((sequence) => sequence.active && sequence.steps.some((step) => step.emailKey === key));
    if (used.length > 0) throw new InputError(`"${used[0].name}" still sends this email. Switch it off first.`);
  }
  await execute(env.DB, `UPDATE email_templates SET is_live = 0 WHERE id = ?`, [live.id]);
  return ok({ key, source: builtIn ? 'built-in' : 'missing' });
}

const SAMPLE_VALUES = {
  firstName: 'Sam', contactName: 'Sam Lee', companyName: 'Example Co', domain: 'example.com', plan: 'monthly', primaryTopic: 'your field',
  auditScore: 62, auditGrade: 'C', issueCount: 7, passCount: 11,
};

function visibilityValues(key: string, context: Record<string, unknown>): Record<string, unknown> {
  return (key.startsWith('cold-outreach-') ? prepareTemplateContext : prepareWarmTemplateContext)(context, key);
}

/** Renders saved wording, or unsaved `subject` / `html` from the request, with made-up values. */
/**
 * Render one of a brand's emails. `recipient` is who it is addressed to, which
 * a preview does not have and a test send does: a test is a real email to a real
 * person, and the way out inside it has to be theirs. Rendered against the
 * sample address, a test send carries an unsubscribe link for sam@example.com —
 * clicking it would report success while leaving the reader subscribed, which is
 * the one thing a test send exists to prove.
 */
async function renderEmail(env: Env, row: BrandRow, key: string, body: Body, recipient?: string) {
  const { live, html: savedHtml } = await findEmail(env, row, key);
  const brand: Brand = toBrand(env, row);
  const edited = body.html !== undefined ? checkWording(body.subject, body.html, !brand.isDefault) : null;
  const html = edited?.html ?? savedHtml;
  if (!html) throw new InputError('This email has not been written yet');

  const to = recipient ?? 'sam@example.com';
  const sample = body.sample && typeof body.sample === 'object' ? body.sample as Body : {};
  const context = { ...SAMPLE_VALUES, ...sample, contactEmail: to };
  const subject = edited ? edited.subject : live?.subject ?? null;

  if (!brand.isDefault) {
    return composeBrandEmail(brand, { to, subject: subject ?? '', html, templateKey: key, campaignSlug: 'preview', context });
  }
  const prepared: Record<string, unknown> = { ...visibilityValues(key, context), ...brandPlaceholders(brand, to) };
  const finalSubject = subject
    ? cleanSubject(interpolate(subject, prepared))
    : String(prepared.variantSubject ?? await stepSubject(env, DEFAULT_BRAND, key) ?? '');
  return {
    subject: finalSubject,
    html: await renderTemplate(env, key, { ...prepared, subject: finalSubject, to, campaignSlug: 'preview' }, edited?.html ?? live?.html),
    missing: [],
  };
}

async function sendTestEmail(env: Env, row: BrandRow, key: string, body: Body): Promise<Response> {
  const to = typeof body.to === 'string' ? body.to.trim().toLowerCase() : '';
  if (!PATTERNS.EMAIL.test(to)) throw new InputError('to must be an email address');
  if (await isUnsubscribed(env, to) || await isSuppressed(env.DB, to)) throw new InputError('This address is on the do-not-contact list');

  const { sender, unsubscribeBase } = toBrand(env, row);
  if (!sender) throw new InputError('Set a sender name and email first');
  const email = await renderEmail(env, row, key, body, to);
  if (email.missing.length > 0) throw new InputError(`No sample value for: ${email.missing.join(', ')}. Add them under "sample".`);
  if (env.ENVIRONMENT === 'development' || !emailApiKeyFor(env, row.slug)) return ok({ sent: false, reason: 'Sending is off in this environment' });

  try {
    await sendWithProvider(env, to, `[Test] ${email.subject}`, email.html, {
      sender,
      templateKey: key,
      unsubscribeUrl: unsubscribeUrl(unsubscribeBase, to),
      brandSlug: row.slug,
    });
  } catch (err) {
    // Usually a sender that the provider has not verified yet.
    return json({ ok: false, error: `The email provider refused it: ${err instanceof Error ? err.message : err}` }, 502);
  }
  return ok({ sent: true, to, from: sender.email });
}

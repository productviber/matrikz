/**
 * Email sequence orchestration.
 *
 * This module keeps scheduling and delivery orchestration in one place,
 * while rendering/provider/context helpers live in submodules under `lib/email/*`.
 */

import type { Env, EmailSendRow } from '../types';
import {
  KV_PREFIX,
  TTL,
  EMAIL_STATUS,
  PAGINATION,
  TLD_UTC_OFFSET,
  SEND_WINDOW,
  CRON_EMAIL_TIME_BUDGET_MS,
  EVENT_TYPES,
  SKRIP_CONFIG,
  cleanCompanyName,
  unsubscribeUrl,
} from '../constants';
import { query, queryOne, execute, now } from './db';
import { runWithConcurrency } from './concurrency';
import { isUnsubscribed } from '../routes/gdpr';
import { addSuppression, hasOnlyEverBounced, isSuppressed } from './suppression';
import { loadDailyDeliverability } from './deliverability';
import { executeSecondaryChannels } from './channel-orchestrator';
import { getSubjectAllActiveChannels } from './growth/context';
import {
  pickWeightedIndex,
  recordVariantEngagement,
  loadVariantWeights,
  resolvePersistentVariantAssignment,
} from './email/ab';
import {
  prepareTemplateContext as prepareTemplateContextV2,
  prepareWarmTemplateContext,
  MISSING_SUBJECT_KEYS,
} from './email/context';
import { builtInTemplate, interpolate, listPlaceholders, renderTemplate } from './email/renderer';
import { brandPlaceholders, cleanSubject, composeBrandEmail } from './email/brand-email';
import { ProviderError, sendWithProvider } from './email/provider';
import { isResting, lastTrouble, noteTrouble } from './email/provider-trouble';
import { LISTING_INVITE, getBrandContact } from './brand-contacts';
import { coldSendCountKey, DEFAULT_BRAND, isDefaultBrand, listActiveBrands, type Brand } from './brands';
import { emitTelemetryEvent } from './telemetry';
import {
  checkThrottle,
  checkDomainGap,
  incrementSendCounter,
  recordDomainSend,
  todayDateKey,
  parseCampaignSchedule,
  COMPLIANCE,
} from './warmup';
import { findAddressProblem, listBadAddress } from './email/address-check';
import { countSentToday, pickInvitations } from './email/invitations';
import type { WarmupStep } from './warmup';
import { createAiEngineClient } from './ai-engine/client';

const WARM_EMAIL_CONCURRENCY = 4;

/** How long a run may hold an email before another may try it. A run lasts minutes at most. */
const CLAIM_SECONDS = 3600;

/**
 * Take an email for this run, so that nothing else sends it too. False when
 * another run has it, or when it was cancelled after this run read the queue.
 *
 * It works by moving the due time, which only one of two runs can do, and only
 * while the email is still waiting. A run that dies in the middle leaves it to
 * come up again later, unless the provider has reported on it by then: any
 * report marks it as sent (see recordOutcomes).
 */
async function claimSend(env: Env, send: EmailSendRow): Promise<boolean> {
  const result = await execute(
    env.DB,
    `UPDATE email_sends SET scheduled_at = ? WHERE id = ? AND status = '${EMAIL_STATUS.SCHEDULED}' AND scheduled_at = ?`,
    [now() + CLAIM_SECONDS, send.id, send.scheduled_at],
  );
  return (result.meta?.changes ?? 0) === 1;
}

/** Try a write a few times, because losing this one could send someone the same email twice. */
async function insist(write: () => Promise<unknown>): Promise<void> {
  for (const pause of [200, 1000]) {
    try {
      await write();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }
  await write();
}

/** Attempts at one email before giving up. The last ones are an hour apart, so this takes most of a day. */
const MOST_TRIES = 24;
/** The wait after a first attempt. It grows by as much each time, up to an hour. */
const RETRY_SECONDS = 300;

/**
 * What becomes of an email that did not go out. Nothing sends a failed one again,
 * so that is only for when another attempt is pointless, or could put the same
 * email in someone's inbox twice.
 */
async function settleUnsent(env: Env, send: EmailSendRow, held: boolean, about: ProviderError['about'] | 'us', reason: string): Promise<void> {
  const tries = Number(/\(try (\d+)\)$/.exec(send.error ?? '')?.[1] ?? 0) + 1;
  const note = reason.slice(0, 300);

  let set = `status = '${EMAIL_STATUS.FAILED}', error = ?, scheduled_at = ?`;
  let params: unknown[] = [note, send.scheduled_at];
  if (about === 'account') {
    // It has nothing to do with this email, which goes back as it was.
    set = 'scheduled_at = ?';
    params = [send.scheduled_at];
  } else if (about !== 'address' && tries < (about === 'unclear' ? 2 : MOST_TRIES)) {
    // If the provider did take it, a report within the hour will mark it as sent.
    set = 'error = ?, scheduled_at = ?';
    params = [`${note} (try ${tries})`, now() + (about === 'unclear' ? CLAIM_SECONDS : Math.min(tries * RETRY_SECONDS, CLAIM_SECONDS))];
  }

  // Only while it is waiting: a report may have marked it as sent by now. And unless this
  // run holds it, only while no other run does, which may be sending it at this moment.
  await execute(
    env.DB,
    `UPDATE email_sends SET ${set} WHERE id = ? AND status = '${EMAIL_STATUS.SCHEDULED}' AND (? OR scheduled_at = ?)`,
    [...params, send.id, held ? 1 : 0, send.scheduled_at],
  ).catch((err) => console.error(`[Email] Could not note what became of ${send.id}, which comes up again:`, err));
}

const CAMPAIGN_CHANNELS = ['email', 'push', 'whatsapp', 'sms', 'telegram', 'contact_form'] as const;

/**
 * Resolve recipient UTC offset from email domain TLD with compound-TLD support.
 */
function resolveRecipientUtcOffset(email: string): number {
  const domain = email.split('@')[1]?.toLowerCase() ?? '';
  const parts = domain.split('.');
  const tld2 = parts.length >= 3 ? `${parts[parts.length - 2]}.${parts[parts.length - 1]}` : '';
  const tld1 = parts[parts.length - 1] ?? '';
  return TLD_UTC_OFFSET[tld2] ?? TLD_UTC_OFFSET[tld1] ?? 0;
}

/**
 * Align a UTC timestamp to the recipient's local weekday send window.
 * Keeps cadence semantics by never scheduling earlier than `earliestUtcTs`.
 */
function alignToRecipientSendWindow(earliestUtcTs: number, email: string): number {
  const offsetHours = resolveRecipientUtcOffset(email);
  const offsetSeconds = offsetHours * 3600;

  // Convert to "synthetic local time" by applying the UTC offset.
  const local = new Date((earliestUtcTs + offsetSeconds) * 1000);

  // Push weekend sends to Monday 09:00 local.
  const localDay = local.getUTCDay();
  if (localDay === 0 || localDay === 6) {
    const daysToMonday = localDay === 0 ? 1 : 2;
    local.setUTCDate(local.getUTCDate() + daysToMonday);
    local.setUTCHours(SEND_WINDOW.IDEAL_START, 0, 0, 0);
  }

  const localHour = local.getUTCHours();
  if (localHour < SEND_WINDOW.IDEAL_START) {
    local.setUTCHours(SEND_WINDOW.IDEAL_START, 0, 0, 0);
  } else if (localHour >= SEND_WINDOW.IDEAL_END) {
    local.setUTCDate(local.getUTCDate() + 1);
    local.setUTCHours(SEND_WINDOW.IDEAL_START, 0, 0, 0);

    // If we rolled into weekend, jump to Monday.
    const rolledDay = local.getUTCDay();
    if (rolledDay === 0 || rolledDay === 6) {
      const daysToMonday = rolledDay === 0 ? 1 : 2;
      local.setUTCDate(local.getUTCDate() + daysToMonday);
      local.setUTCHours(SEND_WINDOW.IDEAL_START, 0, 0, 0);
    }
  }

  const alignedUtcTs = Math.floor(local.getTime() / 1000) - offsetSeconds;
  return Math.max(alignedUtcTs, earliestUtcTs);
}

/**
 * True when `utcTs` falls on a weekday inside the recipient's local send window.
 * Weekday and hour are both local: 09:00 Monday in Sydney is still Sunday in UTC.
 */
export function isInRecipientSendWindow(utcTs: number, email: string): boolean {
  const local = new Date((utcTs + resolveRecipientUtcOffset(email) * 3600) * 1000);
  const localDay = local.getUTCDay();
  const localHour = local.getUTCHours();
  return localDay >= 1 && localDay <= 5
    && localHour >= SEND_WINDOW.IDEAL_START && localHour < SEND_WINDOW.IDEAL_END;
}

export { pickWeightedIndex, recordVariantEngagement, loadVariantWeights };
export { prepareWarmTemplateContext };
export { injectUtmParams } from './email/renderer';

export function prepareTemplateContext(
  context: Record<string, unknown>,
  templateKey: string,
  variantWeights?: Record<string, number[]> | null,
): Record<string, unknown> {
  return prepareTemplateContextV2(context, templateKey, variantWeights);
}

function sanitizeSubjectLine(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!trimmed) return null;
  if (trimmed.length > 160) return trimmed.slice(0, 160).trim();
  return trimmed;
}

function parseCampaignChannelsJson(value: string | null | undefined): string[] | null {
  if (!value) return null;

  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return null;
    const normalized = Array.from(
      new Set(
        parsed
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim().toLowerCase())
          .filter((item) => (CAMPAIGN_CHANNELS as readonly string[]).includes(item)),
      ),
    );
    return normalized.length > 0 ? normalized : null;
  } catch {
    return null;
  }
}

function sanitizePersonalizationCopy(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(/[<>]/g, '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.length > 500 ? cleaned.slice(0, 500).trim() : cleaned;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function applyAiPersonalizationForOutbound(
  env: Env,
  input: {
    to: string;
    templateKey: string;
    subject: string;
    context: Record<string, unknown>;
    activeCampaignSlug: string;
  },
): Promise<{ subject: string; context: Record<string, unknown>; source: 'ai' | 'fallback'; reason?: string }> {
  const hints = Array.isArray(input.context.personalizationHints)
    ? input.context.personalizationHints.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : [];
  if (hints.length === 0) {
    return { subject: input.subject, context: input.context, source: 'fallback', reason: 'no_hints' };
  }

  const governanceMode = (env.GOVERNANCE_EXECUTION_MODE ?? 'off').toLowerCase();
  if (governanceMode === 'enforce' && !env.AI_ENGINE) {
    return { subject: input.subject, context: input.context, source: 'fallback', reason: 'enforce_mode_ai_unavailable' };
  }

  const aiClient = createAiEngineClient(env);
  if (!aiClient.configured) {
    return { subject: input.subject, context: input.context, source: 'fallback', reason: 'ai_binding_unavailable' };
  }

  try {
    const response = await aiClient.messageBrief({
      tenantId: 'default',
      subjectId: input.to,
      objective: input.templateKey,
      channelHints: ['email'],
      personalizationHints: hints,
      evidence: {
        campaignSlug: input.activeCampaignSlug,
        domain: input.context.domain ?? null,
        companyName: input.context.companyName ?? null,
      },
      policy: {
        suppressionChecked: true,
        throttleChecked: true,
        warmupChecked: true,
      },
    });

    if (!response.ok || !response.data || typeof response.data !== 'object') {
      return { subject: input.subject, context: input.context, source: 'fallback', reason: response.error ?? 'ai_error' };
    }

    const envelope = response.data as Record<string, unknown>;
    const candidate = (typeof envelope.data === 'object' && envelope.data !== null)
      ? envelope.data as Record<string, unknown>
      : envelope;

    const aiSubject = sanitizeSubjectLine(candidate.headline);
    const aiOpening = sanitizePersonalizationCopy(candidate.bodyIntent);

    const nextContext = { ...input.context };
    if (aiOpening) {
      nextContext.aiPersonalizationOpening = aiOpening;
      nextContext.aiPersonalizationHintsUsed = hints;
    }

    return {
      subject: aiSubject ?? input.subject,
      context: nextContext,
      source: aiSubject || aiOpening ? 'ai' : 'fallback',
      reason: aiSubject || aiOpening ? undefined : 'ai_empty_payload',
    };
  } catch (err) {
    return {
      subject: input.subject,
      context: input.context,
      source: 'fallback',
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

function injectAiPersonalizationBlock(htmlBody: string, opening: string): string {
  const block = `<p style="background:#f8fafc;border-left:3px solid #0ea5e9;padding:10px 14px;border-radius:4px;margin:0 0 16px 0;">${escapeHtml(opening)}</p>`;
  const containerOpen = /<div[^>]*>/i;
  if (!containerOpen.test(htmlBody)) {
    return `${block}${htmlBody}`;
  }
  return htmlBody.replace(containerOpen, (m) => `${m}${block}`);
}

/**
 * Enroll a contact in all active sequences matching an event type.
 *
 * @param capabilityHookId Optional attribution tag persisted onto each
 *   email_sends row (see migration 0010). Lets the admin metrics dashboard
 *   group opens / clicks / replies by capability hook. Pass `undefined` when
 *   the caller does not have a hook for this contact — the column is NULL.
 * @param brand Whose sequences to use. Two brands can react to the same event.
 */
export async function enrollInSequences(
  env: Env,
  contactEmail: string,
  triggerEvent: string,
  contextData?: Record<string, unknown>,
  capabilityHookId?: string | null,
  brand: string = DEFAULT_BRAND,
): Promise<number> {
  const isOutboundTrigger = triggerEvent.startsWith('outbound.');
  // Push and WhatsApp sign-ups are Visibility's, so they say nothing about other brands.
  if (isOutboundTrigger && isDefaultBrand(brand)) {
    const activeChannels = await getSubjectAllActiveChannels(env, 'default', contactEmail);
    if (activeChannels.length > 0) {
      await cancelPendingEmails(env, contactEmail, triggerEvent);
      console.log(
        `[Email] Suppressed cold outreach enrollment for ${contactEmail} because warmer channels are active: ${activeChannels.map((channel) => channel.channel).join(', ')}`,
      );
      return 0;
    }
  }

  const sequences = await query<{ id: number; name: string }>(
    env.DB,
    `SELECT id, name FROM email_sequences WHERE trigger_event = ? AND is_active = 1 AND brand = ?`,
    [triggerEvent, brand]
  );

  if (sequences.length === 0) return 0;

  let totalScheduled = 0;
  const baseTime = now();
  const hookIdParam = capabilityHookId && capabilityHookId.length > 0 ? capabilityHookId : null;

  for (const seq of sequences) {
    const existing = await queryOne(
      env.DB,
      `SELECT id FROM email_sends WHERE contact_email = ? AND sequence_id = ? AND status IN ('${EMAIL_STATUS.SCHEDULED}', '${EMAIL_STATUS.SENT}') LIMIT 1`,
      [contactEmail, seq.id]
    );
    if (existing) {
      console.log(`[Email] ${contactEmail} already enrolled in sequence ${seq.name}, skipping`);
      continue;
    }

    const steps = await query<{ id: number; step_order: number; delay_seconds: number }>(
      env.DB,
      `SELECT id, step_order, delay_seconds FROM email_steps WHERE sequence_id = ? AND is_active = 1 ORDER BY step_order`,
      [seq.id]
    );

    for (const step of steps) {
      const earliestAt = baseTime + step.delay_seconds;
      const scheduledAt = isOutboundTrigger
        ? alignToRecipientSendWindow(earliestAt, contactEmail)
        : earliestAt;
      await execute(
        env.DB,
        `INSERT INTO email_sends (contact_email, sequence_id, step_id, status, scheduled_at, capability_hook_id)
         VALUES (?, ?, ?, '${EMAIL_STATUS.SCHEDULED}', ?, ?)`,
        [contactEmail, seq.id, step.id, scheduledAt, hookIdParam]
      );
      totalScheduled++;
    }

    if (contextData) {
      await env.KV_MARKETING.put(
        `${KV_PREFIX.EMAIL_CONTEXT}${contactEmail}:${seq.id}`,
        JSON.stringify(contextData),
        { expirationTtl: TTL.DAYS_30 }
      );
    }

    console.log(`[Email] Enrolled ${contactEmail} in "${seq.name}" - ${steps.length} steps scheduled`);
  }

  return totalScheduled;
}

// ─── Campaign Metrics ───────────────────────────────────────────────────────

/**
 * Increment a metric counter on the active outbound campaign.
 * Non-throwing — metric tracking must never block email delivery.
 */
export async function incrementCampaignMetric(
  db: Env['DB'],
  campaignSlug: string,
  metric: 'total_sent' | 'total_opened' | 'total_clicked' | 'total_replied' | 'total_bounced' | 'total_unsub',
): Promise<void> {
  try {
    await execute(
      db,
      `UPDATE outbound_campaigns SET ${metric} = ${metric} + 1, updated_at = ? WHERE slug = ? AND status IN ('active', 'paused')`,
      [Math.floor(Date.now() / 1000), campaignSlug],
    );
  } catch (err) {
    console.warn(`[Campaign] Failed to increment ${metric} on ${campaignSlug}:`, err instanceof Error ? err.message : err);
  }
}

type DueSend = EmailSendRow & {
  subject: string;
  template_key: string;
  step_order: number;
  sequence_name: string;
  trigger_event: string;
  /** The brand's own copy, or null to use what ships with the code (Visibility only). */
  edited_subject: string | null;
  edited_html: string | null;
};

/**
 * Placeholders a template is allowed to render as nothing.
 *
 * Either the renderer fills them in itself, or the copy is written so the
 * sentence still reads when they are absent — an optional block on its own line,
 * not a value quoted mid-sentence.
 */
const MAY_BE_EMPTY: ReadonlySet<string> = new Set([
  // Supplied by renderTemplate, not by the prospect context.
  'unsubscribe', 'unsubscribeUrl', 'unsubscribeLink', 'planIntro', 'subject', 'to', 'email',
  // Blocks that stand alone, so an empty one simply does not appear.
  'capabilityHookBlock', 'auditedPagesHeadline', 'contactNameGreeting', 'aiPersonalizationOpening',
]);

/**
 * Placeholders this email would send empty, or values it should not state.
 * A non-empty result means the email must not go out as it stands.
 */
export function visibilityEmailGaps(
  templateKey: string,
  isColdOutreach: boolean,
  context: Record<string, unknown>,
): string[] {
  const gaps = new Set<string>();
  const isEmpty = (value: unknown) =>
    value === undefined || value === null || String(value).trim() === '';

  // A hole in the subject line, recorded when the variant was filled in.
  for (const key of (context[MISSING_SUBJECT_KEYS] as string[] | undefined) ?? []) {
    gaps.add(key);
  }

  // What the body states, read off the template rather than kept in a list
  // beside it: a list drifts, and the templates are what actually goes out.
  const template = builtInTemplate(templateKey);
  if (template) {
    for (const { key, hasFallback } of listPlaceholders(template)) {
      if (hasFallback || MAY_BE_EMPTY.has(key)) continue;
      if (isEmpty(context[key])) gaps.add(key);
    }
  }

  // Belt and braces: discovery is gated too, but a name can also arrive from a
  // KV context stored before that gate existed.
  if (isColdOutreach && context.companyName !== undefined && cleanCompanyName(context.companyName) === null) {
    gaps.add('companyName');
  }

  return [...gaps];
}

/** Works out Visibility's subject and template values, including A/B variants and AI personalisation. */
async function composeVisibilityEmail(
  env: Env,
  send: DueSend,
  isColdOutreach: boolean,
  baseContext: Record<string, unknown>,
  campaignSlug: string,
  brand: Brand,
): Promise<{ subject: string; context: Record<string, unknown>; missing: string[] }> {
  const variantWeights = await loadVariantWeights(env.KV_MARKETING, send.template_key);
  let context = isColdOutreach
    ? prepareTemplateContext(baseContext, send.template_key, variantWeights)
    : prepareWarmTemplateContext(baseContext, send.template_key, variantWeights);

  if (isColdOutreach) {
    const subjectPoolSize = typeof context._subjectPoolSize === 'number' ? context._subjectPoolSize : 0;
    const bodyPoolSize = typeof context._bodyPoolSize === 'number' ? context._bodyPoolSize : 0;
    const subjectWeightsKey = typeof context._subjectWeightsKey === 'string' ? context._subjectWeightsKey : null;
    const bodyWeightsKey = typeof context._bodyWeightsKey === 'string' ? context._bodyWeightsKey : null;

    let forcedSubjectIdx: number | null = null;
    let forcedBodyIdx: number | null = null;

    if (subjectPoolSize > 0) {
      forcedSubjectIdx = await resolvePersistentVariantAssignment(env.KV_MARKETING, {
        campaignSlug,
        contactEmail: send.contact_email,
        templateKey: send.template_key,
        variantType: 'subject',
        poolSize: subjectPoolSize,
        weights: subjectWeightsKey ? variantWeights?.[subjectWeightsKey]?.slice(0, subjectPoolSize) : undefined,
      });
    }

    if (bodyPoolSize > 0) {
      forcedBodyIdx = await resolvePersistentVariantAssignment(env.KV_MARKETING, {
        campaignSlug,
        contactEmail: send.contact_email,
        templateKey: send.template_key,
        variantType: 'body',
        poolSize: bodyPoolSize,
        weights: bodyWeightsKey ? variantWeights?.[bodyWeightsKey]?.slice(0, bodyPoolSize) : undefined,
      });
    }

    if (forcedSubjectIdx !== null || forcedBodyIdx !== null) {
      const forcedContext = {
        ...baseContext,
        ...(forcedSubjectIdx !== null ? { _subjectVariantIdxForced: forcedSubjectIdx } : {}),
        ...(forcedBodyIdx !== null ? { _bodyVariantIdxForced: forcedBodyIdx } : {}),
      };
      context = prepareTemplateContext(forcedContext, send.template_key, variantWeights);
    }
  }

  let subject = (context.variantSubject)
    ? String(context.variantSubject)
    : send.subject;

  if (isColdOutreach) {
    const personalized = await applyAiPersonalizationForOutbound(env, {
      to: send.contact_email,
      templateKey: send.template_key,
      subject,
      context,
      activeCampaignSlug: campaignSlug,
    });
    context = personalized.context;
    subject = personalized.subject;
  }

  // An edited subject is final. Leave it out of the A/B results, which are about our own variants.
  if (send.edited_subject) {
    subject = cleanSubject(interpolate(send.edited_subject, { ...context, ...brandPlaceholders(brand, send.contact_email) }));
    delete context._subjectVariantIdx;
  }
  if (send.edited_html && !send.edited_html.includes('bodyVariant')) {
    delete context._bodyVariantIdx;
  }

  // Collapses the double space an absent value used to leave behind. The gap
  // check below is what stops the email; this only tidies what does go out.
  return { subject: cleanSubject(subject), context, missing: visibilityEmailGaps(send.template_key, isColdOutreach, context) };
}

/**
 * Process all currently due scheduled emails, up to `batchSize` per brand so one
 * brand's backlog cannot hold up another's.
 */
export async function processDueEmails(
  env: Env,
  batchSize: number = PAGINATION.DEFAULT_PAGE_SIZE,
  options: { force?: boolean } = {}
): Promise<number> {
  const brands = await listActiveBrands(env);
  const startedAt = Date.now();
  // Cold sends share one time budget per run, so take turns going first.
  const first = brands.length > 0 ? Math.floor(startedAt / 300_000) % brands.length : 0;

  let sent = 0;
  let failure: unknown = null;
  for (const brand of [...brands.slice(first), ...brands.slice(0, first)]) {
    try {
      sent += await processDueEmailsForBrand(env, brand, batchSize, options, startedAt);
    } catch (err) {
      console.error(`[Email] Processing failed for ${brand.slug}: ${err instanceof Error ? err.message : err}`);
      failure ??= err;
    }
  }
  if (failure) throw failure;
  return sent;
}

async function processDueEmailsForBrand(
  env: Env,
  brand: Brand,
  batchSize: number,
  options: { force?: boolean },
  loopStartedAt: number,
): Promise<number> {
  // Without a sender or its own copy, a brand's emails wait. They never go out
  // under Visibility's name or wording.
  if (!brand.sender) return 0;
  const currentTime = now();

  const loadDue = (which: string, param: string) => query<DueSend>(
    env.DB,
    `SELECT es.*, est.subject, est.template_key, est.step_order, seq.name as sequence_name, seq.trigger_event,
            tpl.subject AS edited_subject, tpl.html AS edited_html
     FROM email_sends es
     JOIN email_steps est ON es.step_id = est.id
     JOIN email_sequences seq ON es.sequence_id = seq.id
     ${brand.isDefault ? 'LEFT JOIN' : 'JOIN'} email_templates tpl
       ON tpl.brand = seq.brand AND tpl.template_key = est.template_key AND tpl.is_live = 1
     WHERE es.status = '${EMAIL_STATUS.SCHEDULED}' AND es.scheduled_at <= ? AND seq.brand = ? AND ${which}
     ORDER BY es.scheduled_at ASC
     LIMIT ?`,
    [currentTime, brand.slug, param, batchSize]
  );

  // Listing invitations are read apart and come last. Hundreds can be waiting, and
  // in one queue they would fill every batch and keep back a welcome email.
  const dueSends = await loadDue('seq.trigger_event <> ?', LISTING_INVITE);
  const invitations = await pickInvitations(env, brand, currentTime, { force: options.force, most: batchSize });
  if (invitations.length > 0) {
    dueSends.push(...await loadDue('es.id IN (SELECT value FROM json_each(?))', JSON.stringify(invitations)));
  }

  if (dueSends.length === 0) return 0;

  const trouble = await lastTrouble(env, brand.slug);
  if (!options.force && isResting(trouble, currentTime)) {
    console.warn(`[Email] ${brand.slug}: ${dueSends.length} due emails wait, because the provider took none a moment ago (${trouble?.message})`);
    return 0;
  }
  /** Set when the provider takes nothing from us, so that the rest of this run leaves it alone. */
  let turnedAway = false;

  const dateKey = coldSendCountKey(env, brand, todayDateKey());
  let coldBudgetExhausted = false;
  let coldThrottleChecked = false;

  let activeCampaignSlug = brand.isDefault ? 'cold-outreach-v1' : `${brand.slug}-outreach`;
  let activeCampaignSchedule: ReadonlyArray<WarmupStep> | undefined;
  let activeCampaignChannels: string[] | null = null;
  let activeCampaignFallbackChain: string[] | null = null;
  {
    let campaign: {
      slug: string;
      warmup_schedule: string | null;
      channels_json?: string | null;
      fallback_chain_json?: string | null;
    } | null = null;

    try {
      campaign = await queryOne<{
        slug: string;
        warmup_schedule: string | null;
        channels_json: string | null;
        fallback_chain_json: string | null;
      }>(
        env.DB,
        `SELECT slug, warmup_schedule, channels_json, fallback_chain_json
           FROM outbound_campaigns
          WHERE status = 'active' AND brand = ?
          ORDER BY started_at DESC
          LIMIT 1`,
        [brand.slug],
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!message.toLowerCase().includes('no such column')) {
        throw err;
      }

      campaign = await queryOne<{ slug: string; warmup_schedule: string | null }>(
        env.DB,
        `SELECT slug, warmup_schedule
           FROM outbound_campaigns
          WHERE status = 'active' AND brand = ?
          ORDER BY started_at DESC
          LIMIT 1`,
        [brand.slug],
      );
    }

    if (campaign) {
      activeCampaignSlug = campaign.slug;
      activeCampaignSchedule = parseCampaignSchedule(campaign.warmup_schedule);
      activeCampaignChannels = parseCampaignChannelsJson(campaign.channels_json);
      activeCampaignFallbackChain = parseCampaignChannelsJson(campaign.fallback_chain_json);
    }
  }

  const nowDate = new Date(currentTime * 1000);

  let coldAutoPaused = false;
  {
    const yesterday = new Date(nowDate);
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);
    const yesterdayKey = yesterday.toISOString().slice(0, 10);
    const m = await loadDailyDeliverability(env, yesterdayKey);
    const totalSent = m.delivered + m.bounced;
    if (totalSent >= 10) {
      const bounceRate = m.bounced / totalSent;
      const complaintRate = m.complained / totalSent;
      if (bounceRate > COMPLIANCE.MAX_BOUNCE_RATE) {
        console.error(`[Email] AUTO-PAUSE: bounce rate ${(bounceRate * 100).toFixed(1)}% exceeds ${COMPLIANCE.MAX_BOUNCE_RATE * 100}% threshold`);
        coldAutoPaused = true;
      }
      if (complaintRate > COMPLIANCE.MAX_COMPLAINT_RATE) {
        console.error(`[Email] AUTO-PAUSE: complaint rate ${(complaintRate * 100).toFixed(2)}% exceeds ${COMPLIANCE.MAX_COMPLAINT_RATE * 100}% threshold`);
        coldAutoPaused = true;
      }
    }
  }

  let sentCount = 0;
  let skippedThrottle = 0;
  let skippedDomainGap = 0;
  let coldSendIndex = 0;

  const coldSends = dueSends.filter((send) => send.trigger_event?.startsWith('outbound.'));
  const warmSends = dueSends.filter((send) => !send.trigger_event?.startsWith('outbound.'));

  const processSingleSend = async (
    send: DueSend,
    isColdOutreach: boolean,
  ): Promise<boolean> => {
    if (turnedAway) return false;
    /** Whether this run has taken the email. Until then another run may be sending it. */
    let held = false;
    /** Set once the provider has the email. From then on nothing may record it as failed. */
    let left: { at: number; localMessageId: string; messageId: string | null } | null = null;
    try {
      if (await isUnsubscribed(env, send.contact_email) || await isSuppressed(env.DB, send.contact_email)) {
        await execute(
          env.DB,
          `UPDATE email_sends SET status = '${EMAIL_STATUS.CANCELLED}', error = 'suppressed' WHERE id = ? AND status = '${EMAIL_STATUS.SCHEDULED}'`,
          [send.id],
        );
        return false;
      }

      // An address that has only ever refused us does not start accepting mail
      // because we tried again: 2,262 of the sends to date went to one that had
      // bounced, and 2,248 bounced a second time. Suppress it and stop. One that
      // has taken delivery before is left alone — that bounce was transient.
      if (await hasOnlyEverBounced(env.DB, send.contact_email)) {
        console.log(`[Email] Not sending ${send.id}: ${send.contact_email} has bounced before`);
        await addSuppression(env.DB, send.contact_email, 'hard_bounce', 'admin', { via: 'prior_bounce_on_send' });
        await execute(
          env.DB,
          `UPDATE email_sends SET status = '${EMAIL_STATUS.CANCELLED}', error = 'bounced_before'
            WHERE contact_email = ? AND status = '${EMAIL_STATUS.SCHEDULED}'`,
          [send.contact_email],
        );
        return false;
      }

      if (isColdOutreach || send.trigger_event === LISTING_INVITE) {
        const problem = await findAddressProblem(env, send.contact_email);
        if (problem) {
          console.log(`[Email] Not sending ${send.id}: ${problem.why}`);
          if (problem.forGood) await listBadAddress(env, send.contact_email, problem.why);
          else await execute(
            env.DB,
            `UPDATE email_sends SET status = '${EMAIL_STATUS.CANCELLED}', error = ? WHERE contact_email = ? AND sequence_id = ? AND status = '${EMAIL_STATUS.SCHEDULED}'`,
            [problem.why, send.contact_email, send.sequence_id],
          );
          return false;
        }
      }

      const contextJson = await env.KV_MARKETING.get(`${KV_PREFIX.EMAIL_CONTEXT}${send.contact_email}:${send.sequence_id}`);
      let baseContext = contextJson ? JSON.parse(contextJson) as Record<string, unknown> : {};
      if (!brand.isDefault && !contextJson) {
        // The KV copy expires after 30 days, and a series can run longer than that.
        const contact = await getBrandContact(env, brand.slug, send.contact_email);
        baseContext = contact?.metadata ? JSON.parse(contact.metadata) as Record<string, unknown> : {};
      }

      if (brand.isDefault && isColdOutreach && Object.keys(baseContext).length <= 1) {
        const coldCtxJson = await env.KV_MARKETING.get(`${KV_PREFIX.EMAIL_CONTEXT}${send.contact_email}:cold-outreach`);
        if (coldCtxJson) {
          baseContext = { ...baseContext, ...(JSON.parse(coldCtxJson) as Record<string, unknown>) };
        }
      }

      // Prospect context expires from KV. Without it the templates render blank
      // names and scores, so hold the send (still scheduled) instead.
      if (brand.isDefault && isColdOutreach && !baseContext.domain) {
        console.warn(`[Email] Holding send ${send.id}: prospect context missing or expired`);
        return false;
      }

      // Keep campaign slug in context so outbound analytics and AI personalization
      // can attribute generated copy back to the active experiment.
      baseContext = {
        ...baseContext,
        campaignSlug: activeCampaignSlug,
        contactEmail: send.contact_email,
      };

      let context = baseContext;
      let subject: string;
      let html: string | undefined;
      let missing: string[];
      if (brand.isDefault) {
        ({ context, subject, missing } = await composeVisibilityEmail(env, send, isColdOutreach, baseContext, activeCampaignSlug, brand));
      } else {
        const composed = composeBrandEmail(brand, {
          to: send.contact_email,
          subject: send.edited_subject ?? send.subject,
          html: send.edited_html ?? '',
          templateKey: send.template_key,
          campaignSlug: activeCampaignSlug,
          context: baseContext,
        });
        ({ subject, html, missing } = composed);
      }

      // Every brand, Visibility included: an email with a hole in it does not go
      // out. Until now this ran only for the other brands, so the 10,923 cold
      // sends were never checked.
      if (missing.length > 0) {
        // Not "failed", which the reputation report counts as a bounce.
        const reason = `No value for ${missing.map((key) => `{{${key}}}`).join(', ')}`;
        console.error(`[Email] Not sending ${send.id} (${brand.slug}, ${send.template_key}): ${reason}`);
        await execute(
          env.DB,
          `UPDATE email_sends SET status = '${EMAIL_STATUS.CANCELLED}', error = ? WHERE id = ? AND status = '${EMAIL_STATUS.SCHEDULED}'`,
          [reason, send.id],
        );
        return false;
      }

      // Extract variant indices set by prepareTemplateContext / prepareWarmTemplateContext.
      // Stored as numbers (null if the template has no variant pool).
      const subjectVariantIdx = typeof context._subjectVariantIdx === 'number'
        ? context._subjectVariantIdx
        : null;
      const bodyVariantIdx = typeof context._bodyVariantIdx === 'number'
        ? context._bodyVariantIdx
        : null;
      // Framing tier drives score-band copy selection AND A/B learning partition.
      const framingTier = typeof context._framingTier === 'string'
        ? context._framingTier
        : null;

      held = await claimSend(env, send);
      if (!held) {
        console.log(`[Email] Not sending ${send.id}: another run has it, or it is no longer waiting`);
        return false;
      }

      const providerResult = await sendEmail(env, {
        to: send.contact_email,
        subject,
        templateKey: send.template_key,
        context,
        sendId: send.id,
        messageId: crypto.randomUUID(),
        brand,
        html,
        editedHtml: send.edited_html,
      });

      const localMessageId = providerResult.localMessageId;
      const sentAt = now();
      left = { at: sentAt, localMessageId, messageId: providerResult.messageId };

      // Persist engagement correlator for webhook (see constants.KV_PREFIX.AB_SEND).
      // Best-effort — webhook has a fallback query path if this KV write fails.
      try {
        await env.KV_MARKETING.put(
          `${KV_PREFIX.AB_SEND}${send.contact_email}:${send.id}`,
          JSON.stringify({
            templateKey: send.template_key,
            subIdx: subjectVariantIdx,
            bodyIdx: bodyVariantIdx,
            tier: framingTier,
            sentAt: now(),
          }),
          { expirationTtl: TTL.DAYS_90 },
        );
      } catch (kvErr) {
        console.warn(
          `[Email] ab:send KV write failed for send ${send.id}:`,
          kvErr instanceof Error ? kvErr.message : kvErr,
        );
      }

      await execute(
        env.DB,
        `UPDATE email_sends
            SET status = '${EMAIL_STATUS.SENT}',
                sent_at = ?,
                message_id = ?,
                rendered_subject = ?,
                subject_variant_idx = ?,
                body_variant_idx = ?,
                brevo_message_id = ?,
                framing_tier = ?,
                scheduled_at = ?,
                error = NULL
          WHERE id = ?`,
        [
          sentAt,
          localMessageId,
          subject,
          subjectVariantIdx,
          bodyVariantIdx,
          providerResult.messageId,
          framingTier,
          send.scheduled_at,
          send.id,
        ],
      );

      // The denominator for the A/B weights. Without it a variant's weight was
      // a bare count of reactions, so whichever had been sent most won.
      try {
        if (subjectVariantIdx !== null) {
          await recordVariantEngagement(env.KV_MARKETING, send.template_key, 'subject', subjectVariantIdx, 'send', framingTier);
        }
        if (bodyVariantIdx !== null) {
          await recordVariantEngagement(env.KV_MARKETING, send.template_key, 'body', bodyVariantIdx, 'send', framingTier);
        }
      } catch (abErr) {
        console.warn(`[Email] Variant send tally failed for ${send.id}:`, abErr instanceof Error ? abErr.message : abErr);
      }

      const tenantId = typeof context.tenantId === 'string' && context.tenantId.trim().length > 0
        ? context.tenantId.trim()
        : SKRIP_CONFIG.DEFAULT_TENANT_ID;
      const campaignId = typeof context.campaignSlug === 'string' && context.campaignSlug.trim().length > 0
        ? context.campaignSlug.trim()
        : activeCampaignSlug;
      const journeyId = typeof context.journeyId === 'string' && context.journeyId.trim().length > 0
        ? context.journeyId.trim()
        : null;
      const stepId = send.template_key;

      await execute(
        env.DB,
        `INSERT INTO channel_message_lineage
          (tenant_id, campaign_id, journey_id, step_id, contact_id, channel, message_id, skrip_outbound_id, provider_ref, idempotency_key, latest_status, first_sent_at, last_outcome_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'email', ?, NULL, ?, ?, 'sent', ?, NULL, ?, ?)
         ON CONFLICT(message_id) DO UPDATE SET
           provider_ref = COALESCE(excluded.provider_ref, channel_message_lineage.provider_ref),
           latest_status = 'sent',
           first_sent_at = COALESCE(channel_message_lineage.first_sent_at, excluded.first_sent_at),
           updated_at = excluded.updated_at`,
        [
          tenantId,
          campaignId,
          journeyId,
          stepId,
          send.contact_email,
          localMessageId,
          providerResult.messageId,
          `email:${send.id}`,
          sentAt,
          sentAt,
          sentAt,
        ],
      );

      const variantLabel = (subjectVariantIdx != null || bodyVariantIdx != null)
        ? `s${subjectVariantIdx ?? 'na'}-b${bodyVariantIdx ?? 'na'}`
        : null;
      // Analytics keeps Visibility's prospect records, so only Visibility's sends go there.
      if (brand.isDefault) await emitTelemetryEvent(env, {
        type: EVENT_TYPES.OUTBOUND_EMAIL_SENT,
        tenantId,
        messageId: localMessageId,
        correlationId: localMessageId,
        channel: 'email',
        timestamp: sentAt,
        sendTimestamp: sentAt,
        prospectEmail: send.contact_email,
        providerMessageId: providerResult.messageId,
        aBVariant: variantLabel,
        campaignId,
        stepId,
        contactId: send.contact_email,
        metadata: {
          sendId: send.id,
          sequenceId: send.sequence_id,
          templateKey: send.template_key,
          subjectVariantIdx,
          bodyVariantIdx,
          framingTier,
        },
      });

      if (isColdOutreach) {
        await incrementSendCounter(env.KV_MARKETING, dateKey);
        await incrementCampaignMetric(env.DB, activeCampaignSlug, 'total_sent');

        const domain = send.contact_email.split('@')[1]?.toLowerCase();
        if (domain) {
          await recordDomainSend(env.KV_MARKETING, domain, now());
        }

        // Push, WhatsApp and contact forms are worded for Visibility.
        const prospectDomain = brand.isDefault ? String(context.domain ?? domain ?? '') : '';
        if (prospectDomain) {
          try {
            const secondaryChannels = await executeSecondaryChannels(
              env,
              prospectDomain,
              send.contact_email,
              context,
              send.template_key,
              activeCampaignSlug,
              {
                tenantId,
                messageId: localMessageId,
                allowedSkripChannels: activeCampaignChannels,
                fallbackChain: activeCampaignFallbackChain,
              },
            );
            if (secondaryChannels.length > 0) {
              console.log(`[Email] Secondary channels used for ${send.contact_email}: ${secondaryChannels.join(', ')}`);
            }
          } catch (chErr) {
            console.log(`[Email] Channel orchestration error for ${send.contact_email}: ${chErr instanceof Error ? chErr.message : chErr}`);
          }
        }

        const updated = await checkThrottle(
          env.KV_MARKETING,
          activeCampaignSlug,
          dateKey,
          now(),
          activeCampaignSchedule
        );
        coldBudgetExhausted = !updated.allowed;
        coldSendIndex++;
      }

      return true;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      if (left) {
        // Only the notes about it went wrong. Calling it failed is how 5,853 emails that
        // had gone out came to read as unsent, and someone unsent can be written to again.
        console.error(`[Email] ${send.id} went out, but not everything about it was recorded: ${errorMsg}`);
        const { at, localMessageId, messageId } = left;
        // First that it left, with nothing beside it that could fail once more: what
        // stopped the note about those 5,853 was a missing column for the message id.
        await insist(() => execute(
          env.DB,
          `UPDATE email_sends SET status = '${EMAIL_STATUS.SENT}', sent_at = COALESCE(sent_at, ?), scheduled_at = ?, error = NULL WHERE id = ?`,
          [at, send.scheduled_at, send.id],
        )).then(() => execute(
          env.DB,
          `UPDATE email_sends SET message_id = COALESCE(message_id, ?), brevo_message_id = COALESCE(brevo_message_id, ?) WHERE id = ?`,
          [localMessageId, messageId, send.id],
        )).catch((again) => console.error(`[Email] ${send.id} is still not fully recorded:`, again));
        return true;
      }
      console.error(`[Email] Failed to send ${send.id} to ${send.contact_email}: ${errorMsg}`);
      const about = err instanceof ProviderError ? err.about : 'us';
      if (err instanceof ProviderError && (about === 'account' || about === 'unclear')) {
        turnedAway = true;
        await noteTrouble(env, brand.slug, err);
      }
      await settleUnsent(env, send, held, about, errorMsg);
      return false;
    }
  };

  for (const send of coldSends) {
    if (turnedAway) break;
    const isColdOutreach = true;

    // Time-budget guard: stop claiming new cold sends if the cron is near its
    // wall-clock limit. Deferred sends are picked up cleanly on the next run.
    if (Date.now() - loopStartedAt > CRON_EMAIL_TIME_BUDGET_MS) {
      console.log('[Email] Cron time budget reached, deferring remaining cold sends');
      break;
    }

    if (isColdOutreach) {
      // Per-prospect send window: skip if it's outside their estimated local business hours
      if (!options.force && !isInRecipientSendWindow(currentTime, send.contact_email)) {
        continue; // Silently defer — will be picked up next cron run when their window aligns
      }

      if (coldAutoPaused) {
        skippedThrottle++;
        continue;
      }

      if (coldSendIndex > 0) {
        const delayMs = 2000 + Math.floor(Math.random() * 4000);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }

      if (!coldThrottleChecked) {
        const throttle = await checkThrottle(
          env.KV_MARKETING,
          activeCampaignSlug,
          dateKey,
          currentTime,
          activeCampaignSchedule
        );
        coldBudgetExhausted = !throttle.allowed;
        coldThrottleChecked = true;
        if (coldBudgetExhausted) {
          console.log(`[Email] Cold outreach throttled: ${throttle.reason}`);
        }
      }

      if (coldBudgetExhausted) {
        skippedThrottle++;
        continue;
      }

      const domain = send.contact_email.split('@')[1]?.toLowerCase();
      if (domain) {
        const domainOk = await checkDomainGap(env.KV_MARKETING, domain, currentTime);
        if (!domainOk) {
          console.log(`[Email] Domain gap not met for ${domain}, deferring send ${send.id}`);
          skippedDomainGap++;
          continue;
        }
      }
    }

    const sent = await processSingleSend(send, true);
    if (sent) {
      sentCount++;
    }
  }

  // Everything that is not cold outreach has been sent as fast as the cron could
  // push it, which is right for one person waiting on a welcome email and wrong
  // for a brand telling thousands of businesses something at once. A brand with
  // a daily limit stops at it. The count covers every email the brand has sent
  // today, cold included, so the limit is a ceiling on the brand and not on one
  // path through it; what is over the limit stays scheduled, oldest first, and
  // goes out on a later day.
  let warmDue = warmSends;
  if (brand.dailySendLimit !== null && warmSends.length > 0) {
    const remaining = Math.max(0, brand.dailySendLimit - await countSentToday(env, brand.slug, currentTime));
    if (remaining < warmSends.length) {
      console.log(`[Email] ${brand.slug} daily limit ${brand.dailySendLimit}: sending ${remaining} of ${warmSends.length} due, rest stays scheduled`);
      warmDue = warmSends.slice(0, remaining);
    }
  }

  await runWithConcurrency(warmDue, WARM_EMAIL_CONCURRENCY, async (send) => {
    const sent = await processSingleSend(send, false);
    if (sent) sentCount++;
  });

  const throttleInfo = (skippedThrottle + skippedDomainGap) > 0
    ? ` (${skippedThrottle} throttled, ${skippedDomainGap} domain-gapped)`
    : '';
  console.log(`[Email] Processed ${dueSends.length} due emails, ${sentCount} sent${throttleInfo}`);
  return sentCount;
}

/**
 * Cancel one brand's pending scheduled emails for a contact. `triggerEvent` limits
 * it to one event's sequences, or to a family of them: `outbound.*`.
 */
export async function cancelPendingEmails(
  env: Env,
  contactEmail: string,
  triggerEvent?: string,
  brand: string = DEFAULT_BRAND,
): Promise<number> {
  let filter = 'brand = ?';
  const params: unknown[] = [contactEmail, brand];

  if (triggerEvent?.endsWith('.*')) {
    filter += ' AND substr(trigger_event, 1, ?) = ?';
    params.push(triggerEvent.length - 1, triggerEvent.slice(0, -1));
  } else if (triggerEvent) {
    filter += ' AND trigger_event = ?';
    params.push(triggerEvent);
  }

  const sql = `UPDATE email_sends SET status = '${EMAIL_STATUS.CANCELLED}' WHERE contact_email = ? AND status = '${EMAIL_STATUS.SCHEDULED}'
     AND sequence_id IN (SELECT id FROM email_sequences WHERE ${filter})`;

  const result = await execute(env.DB, sql, params);
  return result.meta?.changes ?? 0;
}

interface EmailPayload {
  to: string;
  subject: string;
  templateKey: string;
  context: Record<string, unknown>;
  /** email_sends.id threaded to the provider as a tag for webhook correlation. */
  sendId?: number;
  /** Canonical local message id persisted on email_sends.message_id. */
  messageId: string;
  brand: Brand;
  /** Finished body for brands other than Visibility, whose copy is rendered here. */
  html?: string;
  editedHtml?: string | null;
}

/**
 * Send one email via configured provider.
 *
 * Returns the provider's message id (or `null` if in dev mode / provider did
 * not surface one). Callers persist the id onto the email_sends
 * row so webhooks can correlate opens, clicks, bounces, and complaints.
 */
async function sendEmail(
  env: Env,
  payload: EmailPayload,
): Promise<{ messageId: string | null; localMessageId: string }> {
  const { to, subject, templateKey, context, sendId, messageId, brand } = payload;

  let htmlBody = payload.html ?? await renderTemplate(env, templateKey, {
    ...context,
    ...(payload.editedHtml ? brandPlaceholders(brand, to) : {}),
    subject,
    to,
  }, payload.editedHtml);

  const personalizationOpening = typeof context.aiPersonalizationOpening === 'string'
    ? context.aiPersonalizationOpening
    : null;
  if (personalizationOpening) {
    htmlBody = injectAiPersonalizationBlock(htmlBody, personalizationOpening);
  }

  // Only here. In production a missing key is an error, or a whole queue would
  // read as sent without a single email leaving.
  if (env.ENVIRONMENT === 'development') {
    console.log(`[Email:Dev] Would send to ${to}: "${subject}" (template: ${templateKey})`);
    return { messageId: null, localMessageId: messageId };
  }

  // Cold outreach used to skip List-Unsubscribe to read as a personal note. It
  // is the one place it matters most: 421 people hunted for the footer link and
  // the complaint rate is what decides whether any of this reaches an inbox.
  // One-click opt-out now goes on every email.
  const providerResult = await sendWithProvider(env, to, subject, htmlBody, {
    sendId,
    messageId,
    templateKey,
    sender: brand.sender ?? undefined,
    unsubscribeUrl: unsubscribeUrl(brand.unsubscribeBase, to),
    brandSlug: brand.slug,
  });
  return {
    messageId: providerResult.messageId,
    localMessageId: messageId,
  };
}

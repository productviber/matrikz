#!/usr/bin/env node
/**
 * Point Brevo's transactional webhook at the production worker.
 *
 *   node scripts/setup-brevo-webhook.mjs           show current webhooks
 *   node scripts/setup-brevo-webhook.mjs --apply   create or update ours
 *
 * Reads EMAIL_API_KEY and WEBHOOK_TOKEN from the environment or .dev.vars.
 * Brevo rejects API calls from IP addresses that are not authorised:
 * https://app.brevo.com/security/authorised_ips
 */
import { readFileSync } from 'node:fs';

const NOTIFY_URL = 'https://visibility-marketing.wetechfounders.workers.dev/webhooks/brevo';
// `opened` already covers first opens, so `uniqueOpened` would count them twice.
const EVENTS = ['delivered', 'hardBounce', 'softBounce', 'blocked', 'spam', 'invalid', 'deferred', 'click', 'opened', 'unsubscribed'];

function loadDevVars() {
  try {
    return Object.fromEntries(
      readFileSync(new URL('../.dev.vars', import.meta.url), 'utf8')
        .split(/\r?\n/)
        .map((line) => line.match(/^([A-Z_]+)=(.*)$/))
        .filter(Boolean)
        .map(([, key, value]) => [key, value.trim().replace(/^(["'])(.*)\1$/, '$2')]),
    );
  } catch {
    return {};
  }
}

const vars = { ...loadDevVars(), ...process.env };
for (const key of ['EMAIL_API_KEY', 'WEBHOOK_TOKEN']) {
  if (!vars[key]) throw new Error(`${key} is not set`);
}

async function brevo(method, path, body) {
  const res = await fetch(`https://api.brevo.com/v3${path}`, {
    method,
    headers: { 'api-key': vars.EMAIL_API_KEY, accept: 'application/json', 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  // Brevo answers 400 document_not_found, not an empty list, when none exist.
  if (method === 'GET' && text.includes('document_not_found')) return {};
  if (!res.ok) throw new Error(`Brevo ${method} ${path} -> ${res.status}: ${text}`);
  return text ? JSON.parse(text) : {};
}

/** Webhook URLs can embed credentials, so print only the host and path. */
function displayUrl(value) {
  const url = new URL(value);
  return `${url.origin}${url.pathname}`;
}

const { webhooks = [] } = await brevo('GET', '/webhooks?type=transactional');
console.log(`${webhooks.length} transactional webhook(s):`);
for (const hook of webhooks) {
  console.log(`  #${hook.id} ${displayUrl(hook.url)} auth=${hook.auth?.type ?? 'none'} events=${hook.events?.join(',')}`);
}

if (process.argv.includes('--apply')) {
  const ours = webhooks.find((hook) => displayUrl(hook.url) === NOTIFY_URL);
  const config = {
    description: 'visibility-marketing delivery feedback',
    url: NOTIFY_URL,
    events: EVENTS,
    auth: { type: 'bearer', token: vars.WEBHOOK_TOKEN },
  };
  if (ours) {
    await brevo('PUT', `/webhooks/${ours.id}`, config);
    console.log(`Updated webhook #${ours.id}`);
  } else {
    const created = await brevo('POST', '/webhooks', { ...config, type: 'transactional' });
    console.log(`Created webhook #${created.id}`);
  }
}

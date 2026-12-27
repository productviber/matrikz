#!/usr/bin/env node
/**
 * Point Brevo's webhooks at the production worker.
 *
 *   node scripts/setup-brevo-webhook.mjs           show current webhooks
 *   node scripts/setup-brevo-webhook.mjs --apply   create or update ours
 *
 * Two webhooks, because they are two different feeds:
 *   transactional  what became of an email we sent (delivery, bounce, open)
 *   inbound        an email somebody sent back
 *
 * The inbound one was never registered. The worker has handled replies at
 * /webhooks/brevo/inbound all along, which is why replied_at is null on all
 * 10,979 sends to date: nothing was ever delivered to it.
 *
 * Inbound also needs a domain in Brevo whose MX records point at Brevo, under
 * Senders & Domains -> Inbound parsing. Without that there is nothing for Brevo
 * to forward, and this script will register a webhook that never fires.
 *
 * Reads EMAIL_API_KEY and WEBHOOK_TOKEN from the environment or .dev.vars.
 * Brevo rejects API calls from IP addresses that are not authorised:
 * https://app.brevo.com/security/authorised_ips
 */
import { readFileSync } from 'node:fs';

const WORKER = 'https://visibility-marketing.wetechfounders.workers.dev';
const NOTIFY_URL = `${WORKER}/webhooks/brevo`;
const INBOUND_URL = `${WORKER}/webhooks/brevo/inbound`;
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

/** Show what is registered, and create or update ours when --apply is given. */
async function reconcile({ type, url, events, description }) {
  const { webhooks = [] } = await brevo('GET', `/webhooks?type=${type}`);
  console.log(`${webhooks.length} ${type} webhook(s):`);
  for (const hook of webhooks) {
    console.log(`  #${hook.id} ${displayUrl(hook.url)} auth=${hook.auth?.type ?? 'none'} events=${hook.events?.join(',') ?? '-'}`);
  }

  if (!process.argv.includes('--apply')) return;

  const ours = webhooks.find((hook) => displayUrl(hook.url) === url);
  const config = { description, url, auth: { type: 'bearer', token: vars.WEBHOOK_TOKEN } };
  if (events) config.events = events;

  if (ours) {
    await brevo('PUT', `/webhooks/${ours.id}`, config);
    console.log(`Updated ${type} webhook #${ours.id}`);
  } else {
    const created = await brevo('POST', '/webhooks', { ...config, type });
    console.log(`Created ${type} webhook #${created.id}`);
  }
}

await reconcile({
  type: 'transactional',
  url: NOTIFY_URL,
  events: EVENTS,
  description: 'visibility-marketing delivery feedback',
});

// Inbound is off unless asked for. Brevo rejects it without an events list, and
// it only ever fires for a domain whose MX records point at Brevo. tryklaros.com
// points at Cloudflare Email Routing, which forwards replies to a person's
// inbox — which is where the Glitr campaign's replies have to land, since a
// reply is how a shop claims its page. Registering an inbound webhook for that
// domain would create something that cannot fire and suggests replies are being
// handled when a human is handling them.
if (process.argv.includes('--with-inbound')) {
  await reconcile({
    type: 'inbound',
    url: INBOUND_URL,
    events: ['inboundEmailProcessed'],
    description: 'visibility-marketing replies',
  });
} else {
  console.log('\nInbound not touched. Pass --with-inbound for an account whose MX points at Brevo.');
}

if (!process.argv.includes('--apply')) {
  console.log('\nNothing changed. Re-run with --apply to create or update them.');
}

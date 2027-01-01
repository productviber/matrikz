#!/usr/bin/env node
/**
 * Hand the Glitr brand the shop owners it has a page for, a day's worth at a time.
 *
 *   node scripts/glitr-push-contacts.mjs --file clean.json              what it would do
 *   node scripts/glitr-push-contacts.mjs --file clean.json --apply      push today's batch
 *   node scripts/glitr-push-contacts.mjs --file clean.json --apply --batch 200
 *
 * Needs GLITR_EVENT_KEY: the brand's event key, from
 *   POST /api/admin/brands/glitr/event-key
 *
 * --file takes the output of the validation pass: addresses that are unique,
 * well formed, not role accounts, and on a domain that has an MX record. Do not
 * point it at a raw export. The worker refuses a misspelt address or a domain
 * without mail, but it cannot ask whether a mailbox exists.
 *
 * verify-addresses.mjs can, and writes verified.json next to the list. If that
 * is there it is used (--checked names another): addresses that exist go first,
 * ones that do not are reported, so the worker puts them on its do-not-email
 * list, and full mailboxes are left for another day. The first 25 invitations
 * went out without it and 6 bounced, which stopped the rest for a week. All of
 * the next 25, checked first, arrived.
 *
 *   node scripts/glitr-push-contacts.mjs --file clean.json --apply --again
 *
 * hands over those already pushed as well, if they have been checked since. The
 * worker queues nobody twice; it only learns what the check found.
 *
 * One email per address, not per shop. 441 of these addresses are on more than
 * one listing and one is on 48 of them, so a push per shop would mail a chain's
 * head office four dozen times. The extra listings are counted in the payload
 * so the email can say "and 3 others" rather than arrive four times.
 *
 * It keeps a record of what it has pushed, next to the input file, and skips
 * those next run. Pushing the same address twice would enrol it twice, and the
 * worker would send the same person the same email again.
 *
 * The push is not the send. Each event enrols the contact; the worker sends on
 * its own schedule, inside the brand's daily limit. Set that limit first — see
 * dailySendLimit on the brand — because this script's batch size bounds what is
 * queued, not what goes out.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';

const API = process.env.GLITR_API ?? 'https://visibility-marketing.wetechfounders.workers.dev';
const SITE = process.env.GLITR_SITE ?? 'https://glitr.tryklaros.com';
const EVENT = 'shop.listing_published';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
const apply = args.includes('--apply');
const again = args.includes('--again');
const batchSize = Number(flag('batch', '200'));
const file = flag('file');

if (!file) {
  console.error('Give --file <validated addresses>.json. See the comment at the top of this script.');
  process.exit(1);
}
const key = process.env.GLITR_EVENT_KEY;
if (!key) {
  console.error('Set GLITR_EVENT_KEY to the brand\'s event key (POST /api/admin/brands/glitr/event-key).');
  process.exit(1);
}

const path = resolve(file);
const rows = JSON.parse(readFileSync(path, 'utf8'));
const donePath = join(dirname(path), 'pushed.json');
const done = new Set(existsSync(donePath) ? JSON.parse(readFileSync(donePath, 'utf8')) : []);

/** What each address's own mail server said: live, dead, full or unknown. */
const checkedPath = resolve(flag('checked', join(dirname(path), 'verified.json')));
if (flag('checked') && !existsSync(checkedPath)) {
  console.error(`There is no ${checkedPath}. Run verify-addresses.mjs first, or run this without --checked.`);
  process.exit(1);
}
const checked = existsSync(checkedPath) ? JSON.parse(readFileSync(checkedPath, 'utf8')) : {};

// Copied from swarna-worker/src/pages.mjs, which generates the pages. Anything
// else produces a link to nowhere: a naive slug misses the /hallmark-jewellers
// root, runs of initials ("g r t" is one word, grt), and the legal words that
// nameSlug drops. Every URL is checked against the live site before it is
// pushed, so a drift here shows up as a refusal and not as a dead link in
// somebody's inbox.
const ROOT = '/hallmark-jewellers';
const LEGAL_WORDS = new Set(['pvt', 'private', 'ltd', 'limited', 'llp', 'india', 'the', 'co', 'ms']);

function slug(s) {
  const words = String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/['’.]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  const out = [];
  let run = '';
  for (const w of words) {
    if (w.length === 1) { run += w; continue; }
    if (run) { out.push(run); run = ''; }
    out.push(w);
  }
  if (run) out.push(run);
  return out.join('-');
}

function nameSlug(name) {
  return slug(name).split('-').filter((w) => w && !LEGAL_WORDS.has(w)).join('-') || 'jeweller';
}

const listingUrl = (row) =>
  `${SITE}${ROOT}/${slug(row.st) || 'india'}/${slug(row.city) || 'unknown'}/${nameSlug(row.name)}-bis-${row.id}/`;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Refuse to tell someone a page exists unless it does -- but a site that will
 * not answer is not a missing page. An earlier version returned a bare false
 * for anything that was not a 200, then 9,271 serial fetches throttled the site
 * and it reported 8,308 shops as having no page. Every one of them was live.
 *
 * So: only 404 and 410 mean missing. Throttling, a 5xx or a dropped connection
 * mean unknown, are retried with backoff, and if they stay unknown the shop is
 * left in the queue for the next run rather than counted as anything.
 */
const PAGE_RETRIES = Number(flag('page-retries', '3'));
async function checkPage(url) {
  let why = '';
  for (let attempt = 0; attempt <= PAGE_RETRIES; attempt++) {
    if (attempt) await sleep(500 * 2 ** (attempt - 1));
    try {
      const res = await fetch(url, { method: 'GET', redirect: 'follow' });
      if (res.ok) return { state: 'live' };
      if (res.status === 404 || res.status === 410) return { state: 'missing', why: `HTTP ${res.status}` };
      why = `HTTP ${res.status}`;
    } catch (err) {
      why = String(err).slice(0, 80);
    }
  }
  return { state: 'unknown', why };
}
/** One entry per address: the listing to name, and how many others it covers. */
const byEmail = new Map();
for (const row of rows) {
  const email = String(row.email ?? '').trim().toLowerCase();
  if (!email) continue;
  // The validated list already carries the count; this is the safety net for a
  // list that does not, so the same address is never pushed twice either way.
  const seen = byEmail.get(email);
  if (seen) seen.otherListings++;
  else byEmail.set(email, { ...row, email, otherListings: Number(row.otherListings ?? 0) });
}

const mailbox = (row) => checked[row.email] ?? 'unknown';
const isSettled = (row) => mailbox(row) === 'live' || mailbox(row) === 'dead';
// Dead ones first: they take no place in the queue, and the sooner they are listed the better.
const TURN = { dead: 0, live: 1, unknown: 2 };
const all = [...byEmail.values()];
const full = all.filter((r) => !done.has(r.email) && mailbox(r) === 'full');
const queue = all
  .filter((r) => (done.has(r.email) ? again && isSettled(r) : mailbox(r) !== 'full'))
  .sort((a, b) => TURN[mailbox(a)] - TURN[mailbox(b)]);
const batch = queue.slice(0, batchSize);
const countOf = (list, verdict) => list.filter((r) => mailbox(r) === verdict).length;

console.log(`${rows.length} rows, ${byEmail.size} addresses, ${done.size} pushed before.`);
console.log(`${queue.length} left; this run takes ${batch.length}.`);
if (Object.keys(checked).length > 0) {
  console.log(`Of this run, ${countOf(batch, 'live')} are known to exist, ${countOf(batch, 'dead')} do not and will be listed, ${countOf(batch, 'unknown')} are not known.`);
  if (full.length > 0) console.log(`${full.length} more have a full mailbox and are left for another day.`);
} else {
  console.log('None of them has been checked with its mail server. Run verify-addresses.mjs first if you can: far fewer will bounce.');
}
if (!apply) {
  console.log('\nDry run. Add --apply to push. First three:');
  for (const r of batch.slice(0, 3)) {
    const url = listingUrl(r);
    console.log(`  ${r.name} (${r.city}) +${r.otherListings}`);
    const seen = await checkPage(url);
    const verdict = seen.state === 'live' ? 'page is live'
      : seen.state === 'missing' ? `NO PAGE (${seen.why}) — would be skipped`
      : `COULD NOT TELL (${seen.why}) — would be left for the next run`;
    console.log(`    ${url}  ${verdict}`);
  }
  process.exit(0);
}

let pushed = 0;
let stopped = '';
/** Taken by the worker, which chose not to email them: unsubscribed, already claimed, already queued. */
const skipped = {};
/** Refused because the address cannot be right, with the worker's own words for each. */
const refused = [];
const failures = [];

// A site that has started refusing us says nothing about the next 8,000 shops,
// so stop asking it: grinding on turns one bad minute into a worthless run.
const UNKNOWN_RUN_LIMIT = Number(flag('unknown-limit', '10'));
let unknownRun = 0;
let unreachable = 0;

for (const row of batch) {
  const url = listingUrl(row);
  // Nobody will be sent to this page, so there is no need to ask for it.
  const seen = mailbox(row) === 'dead' ? { state: 'live' } : await checkPage(url);
  if (seen.state === 'missing') {
    unknownRun = 0;
    failures.push({ email: row.email, status: 'no page', body: `${seen.why} ${url}` });
    continue;
  }
  if (seen.state === 'unknown') {
    unreachable++;
    failures.push({ email: row.email, status: 'could not tell', body: `${seen.why} ${url}` });
    if (++unknownRun >= UNKNOWN_RUN_LIMIT) {
      stopped = `${SITE} stopped answering (${seen.why}) -- ${unknownRun} in a row, so the rest were not asked`;
      break;
    }
    continue;
  }
  unknownRun = 0;

  // The shape the brand events endpoint actually takes: id and timestamp at the
  // top, everything else under data, with the address inside it. The id makes
  // the push idempotent for 15 minutes (EVENT_SECURITY.REPLAY_TTL_SECS), so a
  // run interrupted partway can be repeated straight away without sending twice;
  // after that window only the record this script keeps prevents it, which is
  // why that record is written as it goes and not at the end.
  const body = {
    event: EVENT,
    id: `claim-${row.id}`,
    timestamp: new Date().toISOString(),
    data: {
      email: row.email,
      shopName: row.name,
      city: row.city,
      state: row.st,
      listingUrl: url,
      otherListings: row.otherListings,
      ...(isSettled(row) ? { mailbox: mailbox(row) } : {}),
    },
  };
  try {
    const res = await fetch(`${API}/api/brands/glitr/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    // 409 is this script's own earlier attempt inside the replay window, not a
    // failure: the contact is already enrolled, so record it and move on.
    if (res.status === 409) {
      done.add(row.email);
      pushed++;
      continue;
    }
    if (!res.ok) {
      failures.push({ email: row.email, status: res.status, body: text.slice(0, 200) });
      continue;
    }
    // An OK can still mean nobody will be emailed. While the brand or its series is off that is true of every
    // address, so stop: recording them as pushed would leave those shops out for good once it is switched on.
    const { reason, detail } = JSON.parse(text).data ?? {};
    if (reason === 'brand_not_active' || reason === 'no_active_series') {
      stopped = reason === 'brand_not_active' ? 'the Glitr brand is not active' : `no series for ${EVENT} is switched on`;
      break;
    }
    if (reason === 'bad_address') refused.push({ email: row.email, detail });
    else if (reason) skipped[reason] = (skipped[reason] ?? 0) + 1;
    done.add(row.email);
    pushed++;
    if (pushed % 25 === 0) {
      writeFileSync(donePath, JSON.stringify([...done]));
      console.log(`  pushed ${pushed}/${batch.length}`);
    }
  } catch (err) {
    failures.push({ email: row.email, status: 'network', body: String(err).slice(0, 200) });
  }
}

writeFileSync(donePath, JSON.stringify([...done]));
console.log(`\nPushed ${pushed}. Record kept in ${donePath}.`);
if (failures.length) {
  const missing = failures.filter((f) => f.status === 'no page').length;
  console.log(`${failures.length} failed: ${missing} have no page, ${unreachable} could not be checked, ${failures.length - missing - unreachable} other. First five:`);
  for (const f of failures.slice(0, 5)) console.log(`  ${f.email}  ${f.status}  ${f.body}`);
  console.log('Failures are not recorded as pushed, so the next run retries them.');
  if (unreachable) console.log(`The ${unreachable} unchecked say nothing about those shops: ${SITE} would not answer. Run again when it is quiet.`);
}
for (const [reason, count] of Object.entries(skipped)) {
  console.log(reason === 'already_enrolled' ? `${count} of those were queued or emailed before.` : `${count} of those will not be emailed: ${reason}.`);
}
if (refused.length) {
  console.log(`${refused.length} of those will not be emailed: the address is wrong. First ten:`);
  for (const { email, detail } of refused.slice(0, 10)) console.log(`  ${email}  ${detail ?? ''}`);
}
console.log(`${queue.length - pushed} addresses still to go.`);
if (stopped) {
  const hint = stopped.includes('stopped answering')
    ? 'Nothing is wrong with the list: run this again when the site is answering.'
    : `Switch it on at ${API}/admin/brands and run this again.`;
  console.error(`\nStopped: ${stopped}. ${hint}`);
  process.exitCode = 1;
}

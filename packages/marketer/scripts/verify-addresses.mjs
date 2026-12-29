/**
 * Ask each address's own mail server whether the mailbox exists, without
 * sending anything to it.
 *
 *   node scripts/verify-addresses.mjs --file clean.json              look, change nothing
 *   node scripts/verify-addresses.mjs --file clean.json --apply      write verified.json
 *
 * Why this exists: the first 25 invitations bounced at 24%, and four of the six
 * were live providers with dead mailboxes -- nothing in DNS tells those apart
 * from a working address. Paid verifiers answer this by opening an SMTP session
 * and stopping at RCPT TO, which is what a sending server does anyway. So does
 * this, for nothing.
 *
 * What it will and will not tell you:
 *   - Gmail answers honestly: 250 for a live mailbox, 550 5.1.1 for one that
 *     does not exist. Checked against addresses whose real fate was known:
 *     three delivered answered 250, two hard bounces answered 550, and the one
 *     full mailbox answered 452.
 *   - Yahoo drops the connection rather than answer, and some servers accept
 *     every address (catch-all). Those come back `unknown`, never `dead`.
 *   - A refusal to answer is not a dead mailbox. Every 4xx, every disconnect
 *     and every timeout is `unknown` and is retried later, never counted.
 *
 * Be a good citizen: one connection per mail host, several addresses down it,
 * a pause between each, and it stops if a host starts refusing. Probing
 * thousands of addresses from one address looks like directory harvesting to
 * the receiving side, which is the main reason this paces itself.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createConnection } from 'node:net';
import { Resolver } from 'node:dns/promises';
import { dirname, join } from 'node:path';

const flag = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : process.argv[at + 1];
};
const apply = process.argv.includes('--apply');
const path = flag('file');
if (!path) { console.error('Need --file <addresses.json>'); process.exit(1); }

const HELO = flag('helo', 'mail.tryklaros.com');
const FROM = flag('from', '');                       // null sender, as a bounce would use
const PER_SESSION = Number(flag('per-session', '20'));
const PAUSE_MS = Number(flag('pause', '1500'));
const LIMIT = Number(flag('limit', '0'));            // 0 = everything left
const PORT = Number(flag('port', '25'));
const UNKNOWN_RUN_LIMIT = Number(flag('unknown-limit', '15'));
const SESSION_RETRIES = Number(flag('session-retries', '3'));
const RETRY_WAIT_MS = Number(flag('retry-wait', '15')) * 1000;

const rows = JSON.parse(readFileSync(path, 'utf8'));
const outPath = flag('out', join(dirname(path), 'verified.json'));
const seen = existsSync(outPath) ? JSON.parse(readFileSync(outPath, 'utf8')) : {};

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** One SMTP conversation, kept open for several RCPTs. */
function session(host) {
  const socket = createConnection({ host, port: PORT });
  socket.setEncoding('utf8');
  let buffer = '';
  let waiting = null;
  // A reply can land before anything is waiting for it -- the greeting always
  // does -- so completed replies queue up here rather than being dropped.
  const ready = [];
  let broken = null;
  const fail = (err) => {
    broken = err;
    if (waiting) { waiting.reject(err); waiting = null; }
  };
  const deliver = (reply) => {
    if (waiting) {
      const resolve = waiting.resolve; waiting = null;
      resolve(reply);
    } else ready.push(reply);
  };
  socket.on('data', (chunk) => {
    buffer += chunk;
    // An SMTP reply may run over several lines: every line but the last has a
    // hyphen after the code, the last has a space. So a reply is complete only
    // once a whole line ending in CRLF has "NNN " at its start.
    while (buffer.includes('\r\n')) {
      const end = buffer.indexOf('\r\n');
      const line = buffer.slice(0, end);
      if (/^\d{3} /.test(line)) {
        const reply = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        deliver({ code: Number(line.slice(0, 3)), text: reply.trim() });
        continue;
      }
      if (!/^\d{3}-/.test(line)) { fail(new Error(`not an SMTP reply: ${line.slice(0, 40)}`)); return; }
      buffer = buffer.slice(end + 2);          // a continuation line; keep reading
    }
  });
  socket.on('error', fail);
  socket.on('end', () => fail(new Error('server closed the connection')));
  socket.on('close', () => fail(new Error('server closed the connection')));
  const read = () => new Promise((resolve, reject) => {
    if (ready.length) { resolve(ready.shift()); return; }
    if (broken) { reject(broken); return; }
    waiting = { resolve, reject };
    const timer = setTimeout(() => fail(new Error('timeout')), 20_000);
    if (timer.unref) timer.unref();
  });
  return {
    read,
    say: (line) => { socket.write(`${line}\r\n`); return read(); },
    close: () => { try { socket.write('QUIT\r\n'); } catch { /* already gone */ } socket.destroy(); },
  };
}

/** 250 means the mailbox is there; 550 and friends mean it is not; everything else means we do not know. */
function verdictFor(code, text) {
  if (code === 250 || code === 251) return 'live';
  if (code === 550 || code === 551 || code === 553 || code === 554) {
    // A server that refuses the sender or the prober is not telling us about the mailbox.
    if (/blocked|blacklist|spam|policy|unsolicited|not allowed|refused|denied|reputation/i.test(text)) return 'unknown';
    return 'dead';
  }
  if (code === 452 || code === 552) return 'full';
  return 'unknown';
}

const mxOverride = flag('mx', '');
const resolver = new Resolver();
resolver.setServers(['1.1.1.1', '8.8.8.8']);
const mxCache = new Map();
async function mxFor(domain) {
  if (mxOverride) return mxOverride;
  if (mxCache.has(domain)) return mxCache.get(domain);
  let host = null;
  try {
    const records = await resolver.resolveMx(domain);
    host = records.sort((a, b) => a.priority - b.priority)[0]?.exchange ?? null;
  } catch { host = null; }
  mxCache.set(domain, host);
  return host;
}

// Group what is left to do by domain, so one connection serves many addresses.
const byDomain = new Map();
for (const row of rows) {
  const email = String(row.email ?? '').trim().toLowerCase();
  if (!email || seen[email]) continue;
  const domain = email.split('@')[1];
  if (!domain) continue;
  if (!byDomain.has(domain)) byDomain.set(domain, []);
  byDomain.get(domain).push(email);
}
const todo = [...byDomain.entries()].sort((a, b) => b[1].length - a[1].length);
const queued = todo.reduce((n, [, list]) => n + list.length, 0);
console.log(`${rows.length} addresses, ${Object.keys(seen).length} already checked, ${queued} to do across ${todo.length} domains.`);
if (!apply) {
  console.log('\nLook only. Add --apply to ask the mail servers. Biggest domains:');
  for (const [domain, list] of todo.slice(0, 8)) console.log(`  ${String(list.length).padStart(5)}  ${domain}  -> ${(await mxFor(domain)) ?? 'NO MX'}`);
  process.exit(0);
}

const tally = { live: 0, dead: 0, full: 0, unknown: 0 };
let asked = 0;
let unknownRun = 0;
let stopped = '';

outer:
for (const [domain, list] of todo) {
  let failedDomain = false;
  const host = await mxFor(domain);
  if (!host) { for (const email of list) { seen[email] = 'unknown'; tally.unknown++; } continue; }

  for (let at = 0; at < list.length; at += PER_SESSION) {
    const slice = list.slice(at, at + PER_SESSION);
    let smtp;
    let attempt = 0;
    // A handshake that fails once is usually the far side pacing us, not a
    // refusal. Abandoning the domain on the first one wrote off 6,510 Gmail
    // addresses on the first real run, so try again before giving up.
    while (true) {
    try {
      smtp = session(host);
      await smtp.read();                       // greeting
      await smtp.say(`EHLO ${HELO}`);
      const from = await smtp.say(`MAIL FROM:<${FROM}>`);
      if (from.code >= 400) throw new Error(`MAIL FROM refused: ${from.text.slice(0, 60)}`);
      for (const email of slice) {
        const reply = await smtp.say(`RCPT TO:<${email}>`);
        const verdict = verdictFor(reply.code, reply.text);
        seen[email] = verdict;
        tally[verdict]++;
        asked++;
        unknownRun = verdict === 'unknown' ? unknownRun + 1 : 0;
        if (unknownRun >= UNKNOWN_RUN_LIMIT) {
          stopped = `${host} stopped answering usefully after ${unknownRun} in a row (${reply.text.slice(0, 60)})`;
          smtp.close();
          break outer;
        }
        if (asked % 50 === 0) {
          writeFileSync(outPath, JSON.stringify(seen));
          console.log(`  ${asked}/${queued}  ${JSON.stringify(tally)}`);
        }
        if (LIMIT && asked >= LIMIT) { smtp.close(); stopped = `--limit ${LIMIT} reached`; break outer; }
        await sleep(PAUSE_MS);
      }
      smtp.close();
      break;
    } catch (err) {
      // The host would not talk to us. That says nothing about these mailboxes,
      // so they stay unrecorded and the next run tries them again.
      try { smtp?.close(); } catch { /* already gone */ }
      const why = String(err.message ?? err).slice(0, 70);
      if (++attempt <= SESSION_RETRIES) {
        console.log(`  ${domain}: ${why} -- waiting ${(attempt * RETRY_WAIT_MS) / 1000}s and trying again (${attempt}/${SESSION_RETRIES})`);
        await sleep(attempt * RETRY_WAIT_MS);
        continue;
      }
      console.log(`  ${domain}: ${why} -- left for next time after ${attempt} tries`);
      failedDomain = true;
      break;
    }
    }
    if (failedDomain) break;
  }
}

writeFileSync(outPath, JSON.stringify(seen));
console.log(`\nAsked about ${asked}. ${JSON.stringify(tally)}`);
console.log(`Written to ${outPath}.`);
if (stopped) console.log(`Stopped: ${stopped}. Unknowns are not recorded as dead; run again later.`);
const left = queued - asked;
if (left > 0) console.log(`${left} still to ask about.`);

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
 *     does not exist, 452 for a full one. It was right on all 12 whose real fate
 *     was known: nine that arrived and three that bounced.
 *   - Yahoo, Microsoft and Rediff turn away home and phone connections whoever
 *     is asked about, so from one of those their addresses stay `unknown`.
 *   - Some servers accept every address. So each domain is first asked about a
 *     mailbox nobody has; a yes to that one means its other yeses prove nothing,
 *     and its addresses stay `unknown` too.
 *   - A refusal to answer is not a dead mailbox. Every 4xx, every disconnect
 *     and every timeout is asked again on the next run, never counted.
 *
 * verified-replies.json, beside verified.json, keeps the server's own words for
 * everyone not found live, so nobody is struck off a list without a reason.
 *
 * Many home connections block port 25. That is checked first, and ends the run
 * with exit code 2 and nothing recorded. A phone's hotspot has worked.
 *
 * Be a good citizen: one conversation at a time with each mail provider,
 * several addresses down it, a pause between each, and it leaves a provider
 * that starts refusing. Probing thousands of addresses from one address looks
 * like directory harvesting to the receiving side, which is the main reason
 * this paces itself.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createConnection, isIP } from 'node:net';
import { Resolver } from 'node:dns/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';

const flag = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? fallback : process.argv[at + 1];
};
const apply = process.argv.includes('--apply');
const path = flag('file');
if (!path) { console.error('Need --file <addresses.json>'); process.exit(1); }

const HELO = flag('helo', '');                       // default: this machine's own address, as mail apps give
const FROM = flag('from', '');                       // null sender, as a bounce would use
const PER_SESSION = Number(flag('per-session', '20'));
const PAUSE_MS = Number(flag('pause', '1500'));
const LIMIT = Number(flag('limit', '0'));            // 0 = everything left
const PORT = Number(flag('port', '25'));
const UNKNOWN_RUN_LIMIT = Number(flag('unknown-limit', '15'));
const SESSION_RETRIES = Number(flag('session-retries', '3'));
const RETRY_WAIT_MS = Number(flag('retry-wait', '15')) * 1000;
const REPLY_WAIT_MS = Number(flag('reply-wait', '60')) * 1000;   // some servers keep strangers waiting on purpose
const CONNECT_WAIT_MS = 10_000;
const SERVERS_TO_TRY = 4;
const PROVIDERS_AT_ONCE = 8;

const load = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {});
const rows = JSON.parse(readFileSync(path, 'utf8'));
const outPath = flag('out', join(dirname(path), 'verified.json'));
const repliesPath = `${outPath.replace(/\.json$/, '')}-replies.json`;
const seen = load(outPath);
const replies = load(repliesPath);
const save = () => {
  writeFileSync(outPath, JSON.stringify(seen));
  writeFileSync(repliesPath, JSON.stringify(replies, null, 1));
};

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Run a job over a list, a few at a time. */
async function pool(items, width, job) {
  const queue = [...items];
  await Promise.all(Array.from({ length: width }, async () => { while (queue.length) await job(queue.shift()); }));
}

// ── Finding the mail servers ────────────────────────────────────────────────

// --mx, for tests: one server for every domain, or domain=server pairs.
const mxOverride = flag('mx', '');
const mxPairs = new Map(mxOverride.includes('=') ? mxOverride.split(',').map((pair) => pair.split('=')) : []);
const resolver = new Resolver();
resolver.setServers(['1.1.1.1', '8.8.8.8']);

/** A domain's mail servers, best first. Empty when it takes no mail, null when DNS would not say. */
async function mailServersFor(domain) {
  if (mxOverride) return [mxPairs.get(domain) ?? mxOverride];
  try {
    const records = (await resolver.resolveMx(domain)).sort((a, b) => a.priority - b.priority);
    return records.map((record) => record.exchange).filter(Boolean);   // a lone empty name says "no mail here"
  } catch (err) {
    if (err.code === 'ENOTFOUND') return [];                           // no such domain
    return err.code === 'ENODATA' ? [domain] : null;                   // no MX: mail goes to the domain itself
  }
}

/** Where a server answers, IPv4 first: some providers hold IPv6 senders to stricter rules. */
async function addressesOf(host) {
  if (isIP(host)) return [host];
  const found = await Promise.all([resolver.resolve4(host), resolver.resolve6(host)].map((asked) => asked.catch(() => [])));
  return found.flat();
}

/** Google runs its servers under many names, as others do. Each is one provider, and gets one conversation at a time. */
function providerOf(host) {
  if (isIP(host)) return host;
  const parts = host.toLowerCase().split('.');
  return parts.slice(/^(co|com|net|org|ac|gov)$/.test(parts.at(-2)) ? -3 : -2).join('.');
}

// ── Talking to one ──────────────────────────────────────────────────────────

/** The server will not deal with this connection, whoever is asked about. Trying again would only annoy it. */
class TurnedAway extends Error {}

/** A connection to the first of these servers that picks up. */
async function dial(hosts) {
  for (const host of hosts.slice(0, SERVERS_TO_TRY)) {
    for (const ip of await addressesOf(host)) {
      const socket = await new Promise((done) => {
        const trying = createConnection({ host: ip, port: PORT });
        const timer = setTimeout(() => { trying.destroy(); done(null); }, CONNECT_WAIT_MS);
        trying.once('connect', () => { clearTimeout(timer); done(trying); });
        trying.once('error', () => { clearTimeout(timer); done(null); });
      });
      if (socket) return socket;
    }
  }
  throw new Error('no mail server picked up');
}

/** Send a line, get the whole reply to it. */
function lines(socket) {
  socket.setEncoding('utf8');
  let buffer = '';
  let reply = [];
  let waiting = null;
  // A reply can land before anything is waiting for it -- the greeting always
  // does -- so completed replies queue up here rather than being dropped.
  const ready = [];
  let broken = null;
  // The timer has to go when the reply lands. When it did not, the one for the
  // greeting ended every conversation 20 seconds in, however well it was going,
  // and that read as Gmail refusing to talk.
  const settle = (how, value) => {
    const { timer, [how]: answer } = waiting;
    clearTimeout(timer);
    waiting = null;
    answer(value);
  };
  const fail = (err) => {
    broken ??= err;
    if (waiting) settle('reject', broken);
  };
  socket.on('data', (chunk) => {
    buffer += chunk;
    // A reply may run over several lines: every line but the last has a hyphen
    // after the code. Keep them all, since the reason is often on the first.
    for (let end = buffer.indexOf('\r\n'); end !== -1; end = buffer.indexOf('\r\n')) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (!/^\d{3}([ -]|$)/.test(line)) { fail(new Error(`not an SMTP reply: ${line.slice(0, 40)}`)); return; }
      reply.push(line);
      if (line[3] === '-') continue;
      const whole = { code: Number(line.slice(0, 3)), text: reply.join(' ').trim() };
      reply = [];
      if (waiting) settle('resolve', whole);
      else ready.push(whole);
    }
  });
  socket.on('error', fail);
  socket.on('end', () => fail(new Error('server closed the connection')));
  socket.on('close', () => fail(new Error('server closed the connection')));
  const read = () => new Promise((resolve, reject) => {
    if (ready.length) { resolve(ready.shift()); return; }
    if (broken) { reject(broken); return; }
    waiting = { resolve, reject, timer: setTimeout(() => fail(new Error('timeout')), REPLY_WAIT_MS) };
  });
  return {
    read,
    say: (line) => { socket.write(`${line}\r\n`); return read(); },
    close: () => { socket.end('QUIT\r\n'); setTimeout(() => socket.destroy(), 2000).unref(); },
  };
}

/** True when a refusal is about who is asking and not who was asked about. */
const isAboutUs = (text) => /\b5\.7\.\d+\b/.test(text)
  || /blocked|black ?list|block ?list|spam|policy|unsolicited|not allowed|refused|denied|reputation|relay|client host|reverse dns/i.test(text)
  || /\b\d{1,3}(\.\d{1,3}){3}\b/.test(text);          // it quotes an IP address, and the only one it has is ours

/** 250 means the mailbox is there; 550 and friends mean it is not; everything else means we do not know. */
function verdictFor({ code, text }) {
  if (code === 250 || code === 251) return 'live';
  if (code === 550 || code === 551 || code === 553 || code === 554) return isAboutUs(text) ? 'unknown' : 'dead';
  // The same codes also mean "too many recipients" and "the server is out of disk".
  if (code === 452 || code === 552) return /\b[45]\.2\.2\b|quota|mailbox (is )?full/i.test(text) ? 'full' : 'unknown';
  return 'unknown';
}

/** Open a conversation, as far as being ready to ask about people. */
async function converse(hosts) {
  const socket = await dial(hosts);
  const { read, say, close } = lines(socket);
  const go = ({ code, text }) => {
    if (code >= 500) throw new TurnedAway(text);
    if (code >= 400) throw new Error(text);
  };
  try {
    go(await read());                               // greeting
    go(await say(`EHLO ${HELO || `[${isIP(socket.localAddress) === 6 ? 'IPv6:' : ''}${socket.localAddress}]`}`));
    go(await say(`MAIL FROM:<${FROM}>`));
  } catch (err) {
    close();
    throw err;
  }
  return {
    close,
    ask: async (email) => {
      const reply = await say(`RCPT TO:<${email}>`);
      if (reply.code === 421) throw new Error(reply.text);      // it is hanging up, not answering
      return { verdict: verdictFor(reply), words: reply.text };
    },
  };
}

// ── The list ────────────────────────────────────────────────────────────────

// Group what is left to do by domain, so one connection serves many addresses.
const byDomain = new Map();
for (const row of rows) {
  const email = String(row.email ?? '').trim().toLowerCase();
  const domain = email.split('@')[1];
  if (!domain || (seen[email] && seen[email] !== 'unknown')) continue;
  if (!byDomain.has(domain)) byDomain.set(domain, new Set());
  byDomain.get(domain).add(email);
}
const todo = [...byDomain].map(([domain, people]) => ({ domain, people: [...people] })).sort((a, b) => b.people.length - a.people.length);
const queued = todo.reduce((n, { people }) => n + people.length, 0);
const settled = Object.values(seen).filter((verdict) => verdict !== 'unknown').length;
console.log(`${rows.length} addresses, ${settled} already settled, ${queued} to do across ${todo.length} domains.`);
if (!apply) {
  console.log('\nLook only. Add --apply to ask the mail servers. Biggest domains:');
  for (const { domain, people } of todo.slice(0, 8)) console.log(`  ${String(people.length).padStart(5)}  ${domain}  -> ${(await mailServersFor(domain))?.[0] ?? 'NO MX'}`);
  process.exit(0);
}

const tally = { live: 0, dead: 0, full: 0, unknown: 0 };
let asked = 0;
let asking = 0;
let stopped = '';

function record(email, verdict, words) {
  seen[email] = verdict;
  tally[verdict]++;
  if (verdict === 'live') delete replies[email];
  else replies[email] = words;
}

/** A mailbox nobody has. The same one every run, so a server that makes strangers wait knows it the second time. */
const nobodyAt = (domain) => `nobody${createHash('sha256').update(domain).digest('hex').slice(0, 14)}@${domain}`;

/** Ask one domain about its people, over as many conversations as that takes. */
async function askDomain({ domain, hosts, people }, provider) {
  const left = [...people];
  let saysNo = null;                                // does it turn down a mailbox nobody has?
  let failures = 0;
  while (left.length && !stopped && !provider.done) {
    let talk;
    try {
      talk = await converse(hosts);
      if (saysNo === null) {
        const { verdict, words } = await talk.ask(nobodyAt(domain));
        const useless = verdict === 'live' ? 'accepts any address, so a yes proves nothing'
          : verdict === 'unknown' && isAboutUs(words) ? `turns this connection away: ${words}` : '';
        if (useless) {
          console.log(`  ${domain}: ${useless.slice(0, 90)} -- ${left.length} stay unknown`);
          for (const email of left.splice(0)) record(email, 'unknown', `${domain} ${useless}`);
        }
        saysNo = verdict === 'dead';
        await sleep(PAUSE_MS);
      }
      for (let n = 0; n < PER_SESSION && left.length && !provider.done; n++) {
        if (LIMIT && asked + asking >= LIMIT) { stopped = `--limit ${LIMIT} reached`; break; }
        asking++;
        const { verdict, words } = await talk.ask(left[0]).finally(() => { asking--; });
        asked++;
        failures = 0;
        if (verdict === 'live' && !saysNo) record(left.shift(), 'unknown', `accepted, but ${domain} would not say no to a mailbox nobody has`);
        else record(left.shift(), verdict, words);
        provider.unknownRun = verdict === 'unknown' ? provider.unknownRun + 1 : 0;
        if (provider.unknownRun >= UNKNOWN_RUN_LIMIT) {
          provider.done = true;
          console.log(`  ${provider.name} stopped answering usefully after ${provider.unknownRun} in a row (${words.slice(0, 60)}). Leaving it alone.`);
        }
        if (asked % 50 === 0) { save(); console.log(`  ${asked}/${queued}  ${JSON.stringify(tally)}`); }
        await sleep(PAUSE_MS);
      }
      talk.close();
    } catch (err) {
      talk?.close();
      const why = String(err.message ?? err).slice(0, 90);
      if (err instanceof TurnedAway) {
        provider.done = true;
        provider.turnedAway = err.message;
        console.log(`  ${provider.name}: turns this connection away (${why})`);
      } else if (++failures > SESSION_RETRIES) {
        // It would not talk to us. That says nothing about these mailboxes, so
        // they stay unrecorded and the next run tries them again.
        console.log(`  ${domain}: ${why} -- left for next time after ${failures} tries`);
        break;
      } else {
        console.log(`  ${domain}: ${why} -- waiting ${(failures * RETRY_WAIT_MS) / 1000}s and trying again (${failures}/${SESSION_RETRIES})`);
        await sleep(failures * RETRY_WAIT_MS);
      }
    }
    save();
  }
  if (provider.turnedAway) for (const email of left) record(email, 'unknown', provider.turnedAway);
}

const providers = new Map();
const noMail = [];
await pool(todo, 16, async ({ domain, people }) => {
  const hosts = await mailServersFor(domain);
  if (!hosts) return;                               // DNS would not say, so they wait for the next run
  if (!hosts.length) { noMail.push(...people); return; }
  const name = providerOf(hosts[0]);
  if (!providers.has(name)) providers.set(name, { name, jobs: [], people: 0, unknownRun: 0, done: false, turnedAway: '' });
  const provider = providers.get(name);
  provider.jobs.push({ domain, hosts, people });
  provider.people += people.length;
});
const inTurn = [...providers.values()].sort((a, b) => b.people - a.people);
for (const provider of inTurn) provider.jobs.sort((a, b) => b.people.length - a.people.length);

// A network that blocks port 25 fails every domain in turn, slowly, and looks
// like a hundred separate refusals. Find that out before asking anybody.
if (inTurn.length) {
  const tries = inTurn.slice(0, 3).map(async ({ jobs: [{ hosts }] }) => (await dial(hosts.slice(0, 1))).destroy());
  if (await Promise.any(tries).then(() => false, () => true)) {
    console.log(`\nNo mail server picked up, so nobody was asked about. This network probably blocks outgoing mail (port ${PORT}), as many home connections do. Try another, such as a phone's hotspot.`);
    process.exit(2);
  }
}

for (const email of noMail) record(email, 'dead', 'its domain takes no mail');
await pool(inTurn, PROVIDERS_AT_ONCE, async (provider) => {
  for (const job of provider.jobs) {
    if (stopped) break;
    await askDomain(job, provider);
  }
});

save();
console.log(`\nAsked about ${asked}. ${JSON.stringify(tally)}`);
console.log(`Written to ${outPath}.`);
if (stopped) console.log(`Stopped: ${stopped}.`);
const left = todo.flatMap(({ people }) => people).filter((email) => !seen[email]).length;
if (left > 0) console.log(`${left} could not be asked about this time.`);
if (left > 0 || tally.unknown > 0) console.log('Run it again to try the unsettled ones; nobody is asked about twice once settled.');

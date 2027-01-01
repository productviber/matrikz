/** scripts/verify-addresses.mjs, run for real against a stand-in mail server. */
import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../scripts/verify-addresses.mjs', import.meta.url));

/** What the stand-in server answers each RCPT, by address. */
let rcptReply: (addr: string) => string | null;
/** What it answers about the mailbox nobody has, which every domain is asked about first. */
let nobodyReply: string;
let server: Server;
let port: number;
let dir: string;
let seenRcpt: string[];

const standIn = (rcptTo: (addr: string) => string | null, sender = '250 2.1.0 sender ok') =>
  createServer((socket) => {
    socket.setEncoding('utf8');
    socket.write('220 stand-in ESMTP ready\r\n');
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk;
      let line: string;
      while (buf.includes('\r\n')) {
        [line, buf] = [buf.slice(0, buf.indexOf('\r\n')), buf.slice(buf.indexOf('\r\n') + 2)];
        if (/^EHLO/i.test(line)) {
          // Deliberately multi-line, which is where a naive reader goes wrong.
          socket.write('250-stand-in greets you\r\n250-PIPELINING\r\n250 SIZE 10240000\r\n');
        } else if (/^MAIL FROM/i.test(line)) socket.write(`${sender}\r\n`);
        else if (/^RCPT TO/i.test(line)) {
          const addr = line.replace(/^RCPT TO:</i, '').replace(/>$/, '');
          const nobody = /^nobody[0-9a-f]+@/.test(addr);
          if (!nobody) seenRcpt.push(addr);
          const reply = nobody ? nobodyReply : rcptTo(addr);
          if (reply === null) { socket.destroy(); return; }
          socket.write(`${reply}\r\n`);
        } else if (/^QUIT/i.test(line)) { socket.write('221 bye\r\n'); socket.end(); }
        else socket.write('250 ok\r\n');
      }
    });
    socket.on('error', () => { /* the script hanging up is normal */ });
  });

beforeEach(async () => {
  seenRcpt = [];
  rcptReply = () => '250 2.1.5 OK';
  nobodyReply = '550 5.1.1 No such user';
  dir = mkdtempSync(join(tmpdir(), 'verify-'));
  server = standIn((addr) => rcptReply(addr));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  port = (server.address() as AddressInfo).port;
});
afterEach(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });

function writeList(emails: string[]) {
  writeFileSync(join(dir, 'list.json'), JSON.stringify(emails.map((email, i) => ({ id: String(i), email }))));
}
const readOut = (name: string) => (existsSync(join(dir, name)) ? JSON.parse(readFileSync(join(dir, name), 'utf8')) : {});
const verified = () => readOut('verified.json');

// The script resolves MX for real, so point every address at a domain whose MX
// is given on the command line instead. The first of a repeated flag wins, so a
// test's own come first.
const run = (...extra: string[]) => new Promise<{ code: number; out: string }>((done) => {
  execFile(process.execPath, [SCRIPT, '--file', join(dir, 'list.json'), '--apply', ...extra,
    '--port', String(port), '--pause', '0', '--mx', '127.0.0.1'],
    {}, (err, stdout, stderr) => done({ code: err ? Number(err.code) : 0, out: stdout + stderr }));
});

it('tells a live mailbox from a dead one, and reads a multi-line greeting correctly', async () => {
  writeList(['live@shop.test', 'gone@shop.test', 'full@shop.test']);
  rcptReply = (a) => a.startsWith('gone') ? '550 5.1.1 The email account that you tried to reach does not exist'
    : a.startsWith('full') ? '452 4.2.2 over quota'
    : '250 2.1.5 OK';
  const res = await run();
  expect(res.code, res.out).toBe(0);
  expect(seenRcpt.sort()).toEqual(['full@shop.test', 'gone@shop.test', 'live@shop.test']);
  expect(verified()).toEqual({ 'live@shop.test': 'live', 'gone@shop.test': 'dead', 'full@shop.test': 'full' });
  // Nobody is struck off without the server's own words to show for it.
  expect(readOut('verified-replies.json')).toEqual({
    'gone@shop.test': '550 5.1.1 The email account that you tried to reach does not exist',
    'full@shop.test': '452 4.2.2 over quota',
  });
});

it('never calls a mailbox dead because the server refused us', async () => {
  writeList(['a@shop.test', 'b@shop.test']);
  rcptReply = () => '550 5.7.1 Your IP is blocked for spam';
  const res = await run();
  expect(res.code, res.out).toBe(0);
  // Refusing the prober is not a verdict about the mailbox.
  expect(Object.values(verified())).toEqual(['unknown', 'unknown']);
});

it('does not record anything when the server hangs up, so the next run retries', async () => {
  writeList(['a@shop.test', 'b@shop.test']);
  rcptReply = () => null;                       // drop the connection, as Yahoo does
  const res = await run('--session-retries', '0');
  expect(res.code, res.out).toBe(0);
  expect(verified()).toEqual({});
  expect(res.out).toContain('left for next time');
});

// One failed handshake wrote off 6,510 Gmail addresses on the first real run.
it('tries a host again rather than writing off everyone on it', async () => {
  writeList(['a@shop.test', 'b@shop.test']);
  let sessions = 0;
  const original = rcptReply;
  rcptReply = (addr) => (++sessions === 1 ? null : original(addr));
  const res = await run('--session-retries', '2', '--retry-wait', '0');
  expect(res.code, res.out).toBe(0);
  expect(res.out).toContain('trying again (1/2)');
  // Both addresses still got an answer, despite the first session dying.
  expect(Object.keys(verified()).sort()).toEqual(['a@shop.test', 'b@shop.test']);
});

it('picks up where it left off and does not ask twice', async () => {
  writeList(['a@shop.test', 'b@shop.test', 'c@shop.test']);
  await run('--limit', '2');
  expect(Object.keys(verified())).toHaveLength(2);
  const first = [...seenRcpt];
  seenRcpt = [];
  await run();
  expect(seenRcpt).toHaveLength(1);
  expect(first).not.toContain(seenRcpt[0]);
  expect(Object.keys(verified())).toHaveLength(3);
});

// The timer for each reply used to outlive the reply, so the one for the greeting
// ended every conversation 20 seconds in. It looked like Gmail refusing to talk.
it('keeps a healthy conversation going for longer than one reply may take', async () => {
  const people = Array.from({ length: 8 }, (_, i) => `p${i}@shop.test`);
  writeList(people);
  const res = await run('--reply-wait', '1', '--pause', '250', '--session-retries', '0');
  expect(res.code, res.out).toBe(0);
  expect(res.out).not.toContain('timeout');
  expect(Object.keys(verified())).toHaveLength(people.length);
});

it('goes on from where a conversation broke, without asking the same people again', async () => {
  writeList(['a@shop.test', 'b@shop.test', 'c@shop.test']);
  let dropped = false;
  rcptReply = (addr) => {
    if (addr.startsWith('c') && !dropped) { dropped = true; return null; }
    return '250 2.1.5 OK';
  };
  const res = await run('--retry-wait', '0');
  expect(res.code, res.out).toBe(0);
  expect(seenRcpt).toEqual(['a@shop.test', 'b@shop.test', 'c@shop.test', 'c@shop.test']);
  expect(Object.values(verified())).toEqual(['live', 'live', 'live']);
});

it('does not believe a server that says yes to a mailbox nobody has', async () => {
  writeList(['a@shop.test', 'b@shop.test']);
  nobodyReply = '250 2.1.5 OK';
  const res = await run();
  expect(res.code, res.out).toBe(0);
  expect(verified()).toEqual({ 'a@shop.test': 'unknown', 'b@shop.test': 'unknown' });
  expect(seenRcpt).toEqual([]);                 // nothing to learn, so nobody is asked about
});

it('does not call a mailbox full because the server has had enough recipients', async () => {
  writeList(['a@shop.test']);
  rcptReply = () => '452 4.5.3 Too many recipients';
  await run();
  expect(verified()).toEqual({ 'a@shop.test': 'unknown' });
});

it('reads all of a refusal, not only its last line', async () => {
  writeList(['a@shop.test']);
  rcptReply = () => '550-Your address is blocked\r\n550 See https://example.test/why';
  await run();
  expect(verified()).toEqual({ 'a@shop.test': 'unknown' });
});

it('asks again next time about the ones it could not settle', async () => {
  writeList(['settled@shop.test', 'later@shop.test']);
  rcptReply = (addr) => (addr.startsWith('later') ? '450 4.2.0 Try again later' : '250 2.1.5 OK');
  await run();
  expect(verified()).toEqual({ 'settled@shop.test': 'live', 'later@shop.test': 'unknown' });
  seenRcpt = [];
  rcptReply = () => '550 5.1.1 No such user';
  await run();
  expect(seenRcpt).toEqual(['later@shop.test']);
  expect(verified()).toEqual({ 'settled@shop.test': 'live', 'later@shop.test': 'dead' });
});

it('says at once that a network blocks mail, and records nothing', async () => {
  writeList(['a@shop.test']);
  await new Promise((done) => server.close(done));     // nothing listens there any more
  const res = await run();
  expect(res.code, res.out).toBe(2);
  expect(res.out).toContain('port');
  expect(verified()).toEqual({});
});

it('carries on with the others when one provider turns it away', async () => {
  writeList(['a@refuses.test', 'b@refuses.test', 'c@shop.test']);
  const refusing = standIn(() => '250 2.1.5 OK', '550 5.7.25 Forward-confirmed reverse DNS failed');
  await new Promise<void>((done) => refusing.listen(port, '127.0.0.2', done));
  try {
    const res = await run('--mx', 'refuses.test=127.0.0.2,shop.test=127.0.0.1');
    expect(res.code, res.out).toBe(0);
    expect(verified()).toEqual({ 'a@refuses.test': 'unknown', 'b@refuses.test': 'unknown', 'c@shop.test': 'live' });
    expect(readOut('verified-replies.json')['a@refuses.test']).toContain('5.7.25');
  } finally { refusing.close(); }
});

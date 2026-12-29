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
let server: Server;
let port: number;
let dir: string;
let seenRcpt: string[];

beforeEach(async () => {
  seenRcpt = [];
  rcptReply = () => '250 2.1.5 OK';
  dir = mkdtempSync(join(tmpdir(), 'verify-'));
  server = createServer((socket) => {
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
        } else if (/^MAIL FROM/i.test(line)) socket.write('250 2.1.0 sender ok\r\n');
        else if (/^RCPT TO/i.test(line)) {
          const addr = line.replace(/^RCPT TO:</i, '').replace(/>$/, '');
          seenRcpt.push(addr);
          const reply = rcptReply(addr);
          if (reply === null) { socket.destroy(); return; }
          socket.write(`${reply}\r\n`);
        } else if (/^QUIT/i.test(line)) { socket.write('221 bye\r\n'); socket.end(); }
        else socket.write('250 ok\r\n');
      }
    });
    socket.on('error', () => { /* the script hanging up is normal */ });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  port = (server.address() as AddressInfo).port;
});
afterEach(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });

function writeList(emails: string[]) {
  writeFileSync(join(dir, 'list.json'), JSON.stringify(emails.map((email, i) => ({ id: String(i), email }))));
}
const verified = () => (existsSync(join(dir, 'verified.json')) ? JSON.parse(readFileSync(join(dir, 'verified.json'), 'utf8')) : {});

// The script resolves MX for real, so point every address at a domain whose MX
// is given on the command line instead.
const run = (...extra: string[]) => new Promise<{ code: number; out: string }>((done) => {
  execFile(process.execPath, [SCRIPT, '--file', join(dir, 'list.json'), '--apply',
    '--port', String(port), '--pause', '0', '--mx', '127.0.0.1', ...extra],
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

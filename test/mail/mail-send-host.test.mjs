// US-A11.16: the synchronous door around the mail child. `ok: false` only when nothing left, a throw when nobody knows.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MailOutcomeUnknown, readChildLines, sendThroughMailbox } from '../../dist/api/mail-send-host.js';
import { HOST, makeCertificate, PASSWORD, USER } from './smtp-server-helper.mjs';

const url = (p) => new URL(p, import.meta.url).href;
const dir = mkdtempSync(join(tmpdir(), 'till-mail-host-'));
const running = [];
let certificate;
before(() => { certificate = makeCertificate(); });
after(() => {
  for (const c of running) c.kill();
  rmSync(dir, { recursive: true, force: true });
});

const letter = { from: USER, fromName: 'Atelier Muster GmbH', replyTo: null, to: 'kunde@example.test', subject: 'Rechnung', body: 'Guten Tag', attachment: null, claimId: 'dispatch_01', sentAt: new Date('2026-12-27T03:40:00Z') };
const login = { host: HOST, port: 465, username: USER, password: PASSWORD };
let n = 0;
/** The invented server in a process of its own (the door blocks this one), and a child that may reach it. */
async function world(behave, extra = '') {
  n += 1;
  const serverFile = join(dir, `s${n}.mjs`);
  writeFileSync(serverFile, `import { startMailServer } from ${JSON.stringify(url('./smtp-server-helper.mjs'))};
const s = await startMailServer(${JSON.stringify({ certificate, ...behave })});
console.log(s.port); setTimeout(() => process.exit(), 30000);`);
  const server = spawn(process.execPath, [serverFile], { stdio: ['ignore', 'pipe', 'inherit'] });
  running.push(server);
  const port = await new Promise((resolve) => server.stdout.once('data', (d) => resolve(Number(String(d)))));
  const file = join(dir, `c${n}.mjs`);
  writeFileSync(file, `import { runMailChild } from ${JSON.stringify(url('../../dist/api/mail-send-child.js'))};
import { REAL_PORTS } from ${JSON.stringify(url('../../dist/api/mail-smtp-talk.js'))};
await runMailChild({ ...REAL_PORTS, resolve: async () => ['127.0.0.1'], mayConnect: () => true, port: () => ${port}, ca: ${JSON.stringify(certificate.cert)}, untilLetterMs: 4000, letterMs: 4000, afterLetterMs: 500${extra} });`);
  return { file, timeoutMs: 10_000 };
}
const childThat = (code, timeoutMs = 5000) => {
  n += 1;
  const file = join(dir, `x${n}.mjs`);
  writeFileSync(file, code);
  return { file, timeoutMs };
};

test('accepted, refused and unknown come through the child', async () => {
  assert.deepEqual(sendThroughMailbox(login, letter, false, await world({})), { ok: true, messageId: '<dispatch_01@example.test>' });
  assert.deepEqual(sendThroughMailbox(login, letter, false, await world({ answers: { RCPT: '550 kein Postfach' } })), { ok: false, reason: 'recipient_refused', said: 'kein Postfach' });
  const lost = await world({ hangUpAt: 'LETTER' });
  assert.throws(() => sendThroughMailbox(login, letter, false, lost), MailOutcomeUnknown);
});

test('a name lookup that hangs does not hold the door longer than the limit', async () => {
  // `dns.lookup` runs on a thread that a normal exit waits for; the lookup here is one such call on a file nobody writes to.
  const { execFileSync } = await import('node:child_process');
  const pipe = join(dir, 'silent');
  execFileSync('mkfifo', [pipe]);
  const child = await world({}, `, untilLetterMs: 600, resolve: () => import('node:fs').then((fs) => new Promise(() => { fs.open(${JSON.stringify(pipe)}, 'r', () => {}); }))`);
  const from = Date.now();
  assert.deepEqual(sendThroughMailbox(login, letter, false, child), { ok: false, reason: 'unreachable' });
  assert.ok(Date.now() - from < 5000, `${Date.now() - from} ms`);
});

test('a child that breaks off: known before the end, unknown after it', () => {
  assert.deepEqual(sendThroughMailbox(login, letter, false, childThat('process.exit(3)')), { ok: false, reason: 'server_trouble' });
  const from = Date.now();
  assert.deepEqual(sendThroughMailbox(login, letter, false, childThat('setTimeout(() => {}, 60000)', 400)), { ok: false, reason: 'server_trouble' });
  assert.ok(Date.now() - from < 5000, 'the door does not wait for a child that hangs');
  const said = `import { writeSync } from 'node:fs'; writeSync(1, '{"step":"ending"}\\n');`;
  assert.throws(() => sendThroughMailbox(login, letter, false, childThat(`${said} process.kill(process.pid, 'SIGKILL')`)), MailOutcomeUnknown);
  assert.throws(() => sendThroughMailbox(login, letter, false, childThat(`${said} setTimeout(() => {}, 60000)`, 1500)), MailOutcomeUnknown);
});

test('the lines of the child', () => {
  const end = '{"step":"ending"}\n';
  assert.deepEqual(readChildLines(`${end}{"outcome":"accepted"}\n`), { outcome: 'accepted' });
  assert.deepEqual(readChildLines(`${end}{"outcome":"refused","reason":"letter_refused"}\n`), { outcome: 'refused', reason: 'letter_refused' });
  for (const t of [end, `${end}{"outc`, `${end}null\n`, `${end}{"outcome":"refused","reason":"erfunden"}\n`, `${end}{"outcome":"unknown"}\n`]) assert.deepEqual(readChildLines(t), { outcome: 'unknown' }, t);
  // «accepted» without «ending» cannot come from our child: not believed, and not called «nothing left» by a guess either.
  for (const t of ['', 'x', '{"outcome":"refused","reason":"erfunden"}\n']) assert.deepEqual(readChildLines(t), { outcome: 'refused', reason: 'server_trouble' }, t);
  assert.deepEqual(readChildLines('{"outcome":"accepted"}\n'), { outcome: 'unknown' });
});

test('the password stands on stdin only, and nothing of this process reaches the child', () => {
  process.env['TILL_MAIL_TEST_LEAK'] = 'x';
  process.env['NODE_EXTRA_CA_CERTS'] = '/tmp/none.pem';
  try {
    const out = join(dir, 'seen.json');
    sendThroughMailbox(login, letter, true, childThat(`import { writeFileSync } from 'node:fs'; let s = ''; for await (const c of process.stdin) s += c;
writeFileSync(${JSON.stringify(out)}, JSON.stringify({ argv: process.argv, env: process.env, job: JSON.parse(s) }));`));
    return import('node:fs').then(({ readFileSync }) => {
      const seen = JSON.parse(readFileSync(out, 'utf8'));
      assert.equal(JSON.stringify([seen.argv, seen.env]).includes(PASSWORD), false);
      for (const k of ['TILL_MAIL_TEST_LEAK', 'NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS', 'HTTPS_PROXY', 'NODE_TLS_REJECT_UNAUTHORIZED', 'HOME']) assert.equal(seen.env[k], undefined, k);
      assert.equal(seen.job.password, PASSWORD);
      assert.equal(seen.job.copyTo, USER);
    });
  } finally {
    delete process.env['TILL_MAIL_TEST_LEAK'];
    delete process.env['NODE_EXTRA_CA_CERTS'];
  }
});

test('a mailbox or a letter that is not right starts no child', () => {
  const none = { file: fileURLToPath(new URL('./does-not-exist.mjs', import.meta.url)), timeoutMs: 1000 };
  for (const over of [{ host: '127.0.0.1' }, { host: 'localhost' }, { port: 25 }, { port: 2525 }, { username: '' }, { username: 'a\r\nb' }, { password: '' }, { password: 'a\nb' }]) {
    assert.deepEqual(sendThroughMailbox({ ...login, ...over }, letter, false, none), { ok: false, reason: 'bad_mailbox' }, JSON.stringify(over));
  }
  assert.deepEqual(sendThroughMailbox(login, { ...letter, to: 'a@example.test\r\nBcc: b@example.test' }, false, none), { ok: false, reason: 'bad_to' });
});

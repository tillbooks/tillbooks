// US-A11.16: the talk with a mail server. An invented server stands on this machine; nothing goes further.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { isPublicAddress, REAL_PORTS, serverWords, talkToMailServer } from '../../dist/api/mail-smtp-talk.js';
import { HOST, makeCertificate, PASSWORD, startMailServer, USER } from './smtp-server-helper.mjs';

let certificate;
let otherName;
const servers = [];
before(() => {
  certificate = makeCertificate();
  otherName = makeCertificate('other.example.test');
});
after(() => Promise.all(servers.map((s) => s.close())));

const LETTER = 'Subject: x\r\n\r\nerste\r\n.versteckt\r\n..\r\nletzte\r\n';
async function talk(behave = {}, { job = {}, ports = {}, onEnding = () => {} } = {}) {
  const server = await startMailServer({ certificate, ...behave });
  servers.push(server);
  let endings = 0;
  const outcome = await talkToMailServer(
    { host: HOST, port: behave.tls === 'starttls' ? 587 : 465, username: USER, password: PASSWORD, from: USER, to: 'kunde@example.test', copyTo: null, letter: LETTER, ...job },
    () => { endings += 1; onEnding(server); },
    { ...REAL_PORTS, resolve: async () => ['127.0.0.1'], mayConnect: () => true, port: () => server.port, ca: certificate.cert, untilLetterMs: 4000, letterMs: 4000, afterLetterMs: 500, ...ports },
  );
  return { outcome, endings, seen: server.seen };
}
const PLAIN = `AUTH PLAIN ${Buffer.from(`\0${USER}\0${PASSWORD}`).toString('base64')}`;

for (const tls of ['implicit', 'starttls']) {
  test(`${tls}: the letter arrives as it was written, once`, async () => {
    const { outcome, endings, seen } = await talk({ tls });
    assert.deepEqual(outcome, { outcome: 'accepted' });
    assert.equal(endings, 1);
    assert.equal(seen.letter.replace(/^\./gm, ''), LETTER);
    assert.match(seen.letter, /^\.\.versteckt\r\n\.\.\.\r$/m, 'a dot at the start of a line is doubled');
    assert.ok(seen.lines.includes(PLAIN));
    assert.ok(seen.lines.indexOf(PLAIN) >= seen.encryptedFrom, 'the password is said only after the handshake');
    assert.deepEqual(seen.lines.filter((l) => /^(MAIL|RCPT)/.test(l)), [`MAIL FROM:<${USER}> SIZE=${LETTER.length + 2}`, 'RCPT TO:<kunde@example.test>']);
    for (const l of seen.lines.filter((x) => x.startsWith('EHLO'))) assert.equal(l, 'EHLO [127.0.0.1]');
  });
}

test('a server that only knows AUTH LOGIN', async () => {
  const { outcome, seen } = await talk({ offers: ['AUTH LOGIN'] });
  assert.deepEqual(outcome, { outcome: 'accepted' });
  assert.ok(seen.lines.includes(Buffer.from(PASSWORD).toString('base64')));
});

test('nothing is said in clear: no STARTTLS, STARTTLS refused, words slipped in before the handshake', async () => {
  for (const behave of [{ answers: { EHLO_PLAIN: '250-example.test\n250 AUTH PLAIN' } }, { answers: { STARTTLS: '454 heute nicht' } }, { inject: '250 AUTH PLAIN\r\n' }]) {
    const { outcome, endings, seen } = await talk({ tls: 'starttls', ...behave });
    assert.deepEqual(outcome, { outcome: 'refused', reason: 'not_encrypted' });
    assert.equal(endings, 0);
    assert.equal(seen.lines.some((l) => l.startsWith('AUTH')), false);
  }
});

test('a certificate for another name, or by nobody known, ends the talk before the password', async () => {
  for (const [behave, ports] of [[{ certificate: otherName }, { ca: otherName.cert }], [{}, { ca: undefined }]]) {
    for (const tls of ['implicit', 'starttls']) {
      const { outcome, seen } = await talk({ tls, ...behave }, { ports });
      assert.deepEqual(outcome, { outcome: 'refused', reason: 'certificate' });
      assert.equal(seen.lines.some((l) => l.startsWith('AUTH')), false);
    }
  }
});

test('TLS 1.1 is refused', async () => {
  const { outcome, seen } = await talk({ maxVersion: 'TLSv1.1' });
  assert.equal(outcome.outcome, 'refused');
  assert.deepEqual(seen.lines, []);
});

test('a private address is refused like a server that does not answer, and never spoken to', async () => {
  for (const list of [['127.0.0.1'], ['192.168.1.4'], []]) {
    const { outcome, seen } = await talk({}, { ports: { resolve: async () => list, mayConnect: isPublicAddress } });
    assert.deepEqual(outcome, { outcome: 'refused', reason: 'unreachable' });
    assert.equal(seen.connections, 0);
  }
  // One private address beside a public one refuses the whole name: the first would answer here.
  const mixed = await talk({}, { ports: { resolve: async () => ['127.0.0.1', '10.0.0.1'], mayConnect: (a) => a === '127.0.0.1' } });
  assert.deepEqual(mixed.outcome, { outcome: 'refused', reason: 'unreachable' });
  assert.equal(mixed.seen.connections, 0);
  const { outcome } = await talk({}, { ports: { port: () => 1 } });
  assert.deepEqual(outcome, { outcome: 'refused', reason: 'unreachable' });
  const dead = await talk({}, { ports: { resolve: () => Promise.reject(new Error('ENOTFOUND')) } });
  assert.deepEqual(dead.outcome, { outcome: 'refused', reason: 'unreachable' });
});

test('which addresses are of the open internet', () => {
  for (const a of ['93.184.216.34', '1.1.1.1', '2606:2800:220:1::1', '2a00:1450::1', '64:ff9b::5db8:d822', '64:FF9B:0:0::93.184.216.34']) assert.equal(isPublicAddress(a), true, a);
  for (const a of ['0.0.0.0', '10.1.1.1', '100.64.0.1', '127.0.0.53', '169.254.169.254', '172.31.0.1', '192.168.0.1', '198.18.0.1', '224.0.0.1', '255.255.255.255', '::', '::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', '64:ff9b::7f00:1', '64:ff9b::a00:1', '64:ff9b::1', '64:ff9b:1::5db8:d822', 'fc00::1', 'fd12::1', 'fe80::1', 'fe80::1%en0', 'ff02::1', '2001::1', '2001:db8::1', '2002:7f00:1::1', 'name', '']) assert.equal(isPublicAddress(a), false, a);
});

test('a refused login says no word of the server', async () => {
  const echo = { AUTH: (line) => `535 5.7.8 falsch: ${line}` };
  const { outcome, endings } = await talk({ answers: echo });
  assert.deepEqual(outcome, { outcome: 'refused', reason: 'login_refused' });
  assert.equal(endings, 0);
  assert.deepEqual((await talk({ answers: { AUTH: '454 später' } })).outcome, { outcome: 'refused', reason: 'server_trouble' });
  assert.deepEqual((await talk({ offers: ['AUTH CRAM-MD5 XOAUTH2'] })).outcome, { outcome: 'refused', reason: 'login_unsupported' });
  assert.deepEqual((await talk({ offers: ['AUTH LOGIN'], answers: { LOGIN: (l) => (l === Buffer.from(USER).toString('base64') ? '334 UGFzc3dvcmQ6' : '535 nein') } })).outcome, { outcome: 'refused', reason: 'login_refused' });
});

test('refusals before the letter: nothing left, with the words of the server', async () => {
  assert.deepEqual((await talk({ answers: { MAIL: '553 5.7.1 Absender nicht erlaubt' } })).outcome, { outcome: 'refused', reason: 'sender_refused', said: '5.7.1 Absender nicht erlaubt' });
  assert.deepEqual((await talk({ answers: { RCPT: '550-5.1.1 kein\n550 5.1.1 Postfach' } })).outcome, { outcome: 'refused', reason: 'recipient_refused', said: '5.1.1 kein 5.1.1 Postfach' });
  assert.deepEqual((await talk({ answers: { DATA: '451 später' } })).outcome, { outcome: 'refused', reason: 'letter_refused', said: 'später' });
  assert.deepEqual((await talk({ offers: ['AUTH PLAIN', 'SIZE 10'] })).outcome, { outcome: 'refused', reason: 'too_large' });
});

test('a refused copy does not hold back the mail', async () => {
  const { outcome, seen } = await talk({ answers: { RCPT: (l) => (l.includes(USER) ? '550 keine Kopie' : '250 gut') } }, { job: { copyTo: USER } });
  assert.deepEqual(outcome, { outcome: 'accepted' });
  assert.equal(seen.lines.filter((l) => l.startsWith('RCPT')).length, 2);
});

test('a break before the end of the letter: nothing left. After it: only a plain answer is believed', async () => {
  for (const hangUpAt of ['GREETING', 'EHLO', 'AUTH', 'MAIL', 'RCPT', 'DATA']) {
    const { outcome, endings } = await talk({ hangUpAt });
    assert.deepEqual([hangUpAt, outcome.outcome, endings], [hangUpAt, 'refused', 0]);
  }
  for (const behave of [{ hangUpAt: 'LETTER' }, { answers: { LETTER: null } }, { answers: { LETTER: 'was?' } }, { answers: { LETTER: '354 weiter' } }]) {
    const { outcome, endings, seen } = await talk(behave);
    assert.deepEqual(outcome, { outcome: 'unknown' }, JSON.stringify(behave));
    assert.equal(endings, 1);
    assert.notEqual(seen.letter, null);
  }
  assert.deepEqual((await talk({ answers: { LETTER: '554 Inhalt abgelehnt' } })).outcome, { outcome: 'refused', reason: 'letter_refused', said: 'Inhalt abgelehnt' });
});

test('a silent server ends in time, with nothing left', async () => {
  const { outcome, endings } = await talk({ answers: { GREETING: null } }, { ports: { untilLetterMs: 400 } });
  assert.deepEqual(outcome, { outcome: 'refused', reason: 'unreachable' });
  assert.equal(endings, 0);
});

test('a server that never stops talking is cut off', async () => {
  const { outcome } = await talk({ answers: { EHLO: Array.from({ length: 4000 }, () => '250-immer weiter und weiter').join('\n') } });
  assert.equal(outcome.outcome, 'refused');
});

test('the end is reported before the last line goes: a child that dies in between counts as unknown, never as «nothing left»', async () => {
  let atEnding = null;
  await talk({}, { onEnding: (server) => { atEnding = server.seen.letter; } });
  assert.equal(atEnding, null);
  const { outcome, seen } = await talk({}, { onEnding: () => { throw new Error('tot'); } });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(seen.letter, null, 'without the report the last line never goes');
  assert.equal(outcome.outcome, 'refused');
});

test('a server that refuses the letter while it still goes never gets the last line', async () => {
  const { outcome, endings, seen } = await talk({ answers: { DATA: '354 weiter\n552 zu gross' } });
  assert.equal(outcome.outcome, 'refused');
  assert.equal(endings, 0);
  assert.equal(seen.lines.includes('.'), false);
});

test('a plain «later» after the letter: nothing left', async () => {
  assert.deepEqual((await talk({ answers: { LETTER: '451 4.3.0 später' } })).outcome, { outcome: 'refused', reason: 'letter_refused', said: '4.3.0 später' });
});

test('the clock runs out once: no further address, no login afterwards', async () => {
  let asked = 0;
  const from = Date.now();
  const { outcome, seen } = await talk({}, {
    ports: { untilLetterMs: 300, resolve: () => new Promise((resolve) => setTimeout(() => resolve(['127.0.0.1', '127.0.0.1']), 280)), port: () => { asked += 1; const until = Date.now() + 60; while (Date.now() < until); return 1; } },
  });
  assert.deepEqual(outcome, { outcome: 'refused', reason: 'unreachable' });
  assert.equal(seen.connections, 0);
  assert.equal(asked, 1);
  assert.ok(Date.now() - from < 3000);
});

test('a letter that goes too slowly is no broken mailbox', async () => {
  const { outcome, endings } = await talk({ answers: { DATA: () => '354 weiter' }, stopReadingAt: 'DATA' }, { job: { letter: `Subject: x\r\n\r\n${`${'x'.repeat(76)}\r\n`.repeat(100_000)}` }, ports: { letterMs: 400 } });
  assert.deepEqual(outcome, { outcome: 'refused', reason: 'server_trouble' });
  assert.equal(endings, 0);
});

test('a long password goes on a line of its own', async () => {
  const password = 'p'.repeat(500);
  const proof = Buffer.from(`\0${USER}\0${password}`).toString('base64');
  const { outcome, seen } = await talk({ answers: { AUTH: (l) => (l === 'AUTH PLAIN' ? '334 ' : '535 nein'), [proof.toUpperCase()]: '235 angemeldet' } }, { job: { password } });
  assert.deepEqual(outcome, { outcome: 'accepted' });
  assert.ok(seen.lines.includes('AUTH PLAIN'));
  assert.ok(seen.lines.includes(proof));
});

test('after a taken letter the talk is ended properly', async () => {
  const { seen } = await talk();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(seen.lines.at(-1), 'QUIT');
});

test('the words of the server never carry the password, in no spelling', () => {
  const b = (x) => Buffer.from(x);
  const job = { username: USER, password: PASSWORD };
  const proof = b(`\0${USER}\0${PASSWORD}`).toString('base64');
  for (const x of [proof, proof.match(/.{1,12}/g).join(' ')]) assert.equal(serverWords([`a ${x} b`], job), '');
  for (const x of [PASSWORD, PASSWORD.toUpperCase(), encodeURIComponent(PASSWORD), b(PASSWORD).toString('base64'), b(PASSWORD).toString('base64').replace(/=+$/, ''), b(PASSWORD).toString('hex'), b(PASSWORD).toString('hex').toUpperCase(), `${PASSWORD.slice(0, 7)} ${PASSWORD.slice(7)}`]) {
    assert.equal(serverWords([`a ${b(x).toString('latin1')} b`], job), '', x);
  }
  assert.equal(serverWords([`a ${PASSWORD} b`], job), '', 'also where the server writes Latin-1');
  assert.equal(serverWords([PASSWORD.slice(0, 7), PASSWORD.slice(7)].map((x) => b(x).toString('latin1')), job), '');
  for (const x of [b(`${USER}:${PASSWORD}`).toString('base64'), b(`${USER}:${PASSWORD}`).toString('base64url')]) assert.equal(serverWords([`a ${x} b`], job), 'a [...] b');
  assert.equal(serverWords(['5.7.1 Absender nicht erlaubt\u0007'], job), '5.7.1 Absender nicht erlaubt');
  assert.equal(serverWords(['wort '.repeat(200)], job).length, 300);
});

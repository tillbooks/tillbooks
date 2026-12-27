// US-A11.16: the letter as it goes out. Whatever a person or an agent typed, it is one letter to one address.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { composeLetter, mailAddress, mailHostName } from '../../dist/core/mail/outgoing/message.js';

const PDF = Buffer.from('%PDF-1.7 erfunden').toString('base64');
const base = {
  from: 'rechnung@example.test', fromName: 'Atelier Muster GmbH', replyTo: null, to: 'kunde@example.test', subject: 'Rechnung 2027-0001', body: 'Guten Tag\n\nFreundliche Grüsse',
  attachment: { fileName: 'Rechnung 2027-0001.pdf', pdfBase64: PDF }, claimId: 'dispatch_01', sentAt: new Date('2026-12-27T03:40:00Z'),
};
const built = (over = {}) => {
  const r = composeLetter({ ...base, ...over });
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.text;
};
const headOf = (text) => text.slice(0, text.indexOf('\r\n\r\n')).replace(/\r\n /g, ' ').split('\r\n');
const header = (text, name) => headOf(text).filter((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`)).map((l) => l.slice(name.length + 2));
const decode = (v) => v.replace(/\?= =\?/g, '?==?').replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_, b) => Buffer.from(b, 'base64').toString('utf8'));

test('a plain letter: headers, text and paper', () => {
  const text = built();
  assert.deepEqual(headOf(text).map((l) => l.split(':')[0]), ['Date', 'From', 'To', 'Subject', 'Message-ID', 'MIME-Version', 'Content-Type']);
  assert.deepEqual(header(text, 'Date'), ['Sun, 27 Dec 2026 03:40:00 +0000']);
  assert.deepEqual(header(text, 'From'), ['Atelier Muster GmbH <rechnung@example.test>']);
  assert.deepEqual(header(text, 'Message-ID'), ['<dispatch_01@example.test>']);
  const boundary = /boundary="([^"]+)"/.exec(text)[1];
  const parts = text.split(`--${boundary}`);
  assert.equal(parts.length, 4);
  assert.equal(parts[3], '--\r\n');
  assert.equal(Buffer.from(parts[1].split('\r\n\r\n')[1], 'base64').toString('utf8'), 'Guten Tag\r\n\r\nFreundliche Grüsse');
  assert.equal(parts[2].split('\r\n\r\n')[1].replace(/\s/g, ''), PDF);
  assert.match(parts[2], /filename="Rechnung 2027-0001\.pdf";\r\n filename\*=UTF-8''Rechnung%202027-0001\.pdf/);
});

test('every line ends with CRLF, is ASCII and short enough', () => {
  const text = built({ subject: `Offerte für «Überbauung Süd» ${'sehr lang '.repeat(30)}`, fromName: 'Müller & Söhne, Zürich', body: 'x'.repeat(5000), attachment: { fileName: `${'Übersicht😀'.repeat(20)}.pdf`, pdfBase64: PDF } });
  assert.equal(/(^|[^\r])\n|\r(?!\n)/.test(text), false);
  assert.equal(/[^\x00-\x7f]/.test(text), false);
  for (const l of text.split('\r\n')) assert.ok(l.length <= 998, `${l.length}`);
  for (const l of text.slice(0, text.indexOf('MIME-Version')).split('\r\n')) assert.ok(l.length <= 76, l);
  for (const w of text.match(/=\?UTF-8\?B\?[^?]*\?=/g)) assert.ok(w.length <= 75);
});

test('names and subjects come back as they were written', () => {
  const subject = 'Rechnung für «Café Zoë» 😀 mit einem langen Betreff, der über mehrere Wörter geht und umbricht';
  const text = built({ subject, fromName: 'Müller, "Söhne" <x@example.test>' });
  assert.equal(decode(header(text, 'Subject')[0]), subject);
  assert.equal(decode(header(text, 'From')[0]), 'Müller, "Söhne" <x@example.test> <rechnung@example.test>');
  assert.equal((header(text, 'From')[0].match(/@/g) ?? []).length, 1, 'the typed name shows no second address');
});

test('a line break in the subject, the name or the file name makes no header', () => {
  for (const nl of ['\r\n', '\n', '\r', '\u2028', '\u0085', '\0']) {
    const text = built({ subject: `Rechnung${nl}Bcc: fremd@example.test`, fromName: `Muster${nl}Reply-To: fremd@example.test`, attachment: { fileName: `a${nl}Content-Type: text/html.pdf`, pdfBase64: PDF } });
    assert.deepEqual(header(text, 'Bcc'), []);
    assert.deepEqual(header(text, 'Reply-To'), []);
    assert.equal(/^Content-Type: text\/html/m.test(text), false);
  }
});

test('an address is one plain address, or the letter is not built', () => {
  for (const good of ['a@example.test', "o'hara+rechnung@sub.example.test", 'x_y-z.1@xn--mller-kva.example']) assert.equal(mailAddress(good), good);
  const bad = ['', 'a', '@example.test', 'a@localhost', 'a@example.test ', ' a@example.test', 'a@example.test\r\nRCPT TO:<b@example.test>', 'a@example.test,b@example.test', 'A <a@example.test>', '"a b"@example.test', 'a@b@example.test', 'a..b@example.test', '.a@example.test', 'a@-x.test', 'a@127.0.0.1', 'a@[127.0.0.1]', 'müller@example.test', 'a@müller.test', 'a\u0000@example.test', `${'a'.repeat(65)}@example.test`, `a@${'b'.repeat(250)}.test`, null, 7, ['a@example.test']];
  for (const b of bad) assert.equal(mailAddress(b), null, JSON.stringify(b));
  for (const b of bad.filter((x) => x !== null)) {
    assert.deepEqual(composeLetter({ ...base, to: b }), { ok: false, problem: 'bad_to' });
    assert.deepEqual(composeLetter({ ...base, from: b }), { ok: false, problem: 'bad_from' });
    assert.deepEqual(composeLetter({ ...base, replyTo: b }), { ok: false, problem: 'bad_reply_to' });
  }
});

test('a paper that is no base64 and a claim that is no id are refused', () => {
  for (const pdfBase64 of ['', 'abc', 'ab\r\n', 'ab=c', '--x-']) assert.deepEqual(composeLetter({ ...base, attachment: { fileName: 'a.pdf', pdfBase64 } }), { ok: false, problem: 'bad_attachment' });
  for (const claimId of ['', 'a@b', 'a b', 'a>\r\nX: y']) assert.deepEqual(composeLetter({ ...base, claimId }), { ok: false, problem: 'bad_claim' });
  assert.deepEqual(composeLetter({ ...base, sentAt: new Date('x') }), { ok: false, problem: 'bad_date' });
});

test('the same claim gives the same letter', () => {
  assert.equal(built(), built());
  assert.notEqual(built(), built({ claimId: 'dispatch_02' }));
});

test('a mail host is a name with a dot, never an address', () => {
  assert.equal(mailHostName('Mail.Example.test'), 'mail.example.test');
  for (const b of ['localhost', '127.0.0.1', '[::1]', '::1', 'mail.example.test:25', 'mail example.test', 'mail.example.test/x', '-a.example', 'a..b', '1.2', '0x7f.1', '', null]) assert.equal(mailHostName(b), null, String(b));
});

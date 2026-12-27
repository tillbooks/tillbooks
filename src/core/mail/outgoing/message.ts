/**
 * US-A11.16, THE MAIL ITSELF: one letter with one PDF, written as RFC 5322 text. Pure, no transport, no clock.
 *
 * NOTHING A CALLER TYPED CAN BECOME A HEADER.
 *  - An address passes `mailAddress` or the letter is not built: exactly one, ASCII only, no space, bracket,
 *    comma, quotation mark or control character.
 *  - A name, a subject and a file name lose their control characters and are encoded (RFC 2047, RFC 2231).
 *  - The text and the paper travel as base64, so no line of theirs can end the letter or start a new part.
 *
 * Every line ends with CRLF. The doubling of a leading dot belongs to the SMTP talk, not here.
 */

import { createHash } from 'node:crypto';

const CRLF = '\r\n';
const LOCAL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** C0, DEL, C1, the line and paragraph separators, and the marks that turn the reading direction. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g;

export interface OutgoingLetter {
  /** The address of the mailbox that sends. */
  from: string;
  fromName: string | null;
  replyTo: string | null;
  to: string;
  subject: string;
  /** Plain text. */
  body: string;
  attachment: { fileName: string; pdfBase64: string } | null;
  /** The id of the claim this mail belongs to: the same claim always gives the same Message-ID. */
  claimId: string;
  sentAt: Date;
}

export type LetterProblem = 'bad_from' | 'bad_reply_to' | 'bad_to' | 'bad_claim' | 'bad_attachment' | 'bad_date';

/** The host name as DNS knows it, in lower case, or null. An IP address is no name. */
export function mailHostName(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 253) return null;
  const labels = value.split('.');
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return null;
  if (/^[0-9]+$/.test(labels[labels.length - 1] ?? '')) return null;
  return value.toLowerCase();
}

/** One plain address, or null. Nothing is trimmed or repaired: what does not pass is not sent to. */
export function mailAddress(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 254) return null;
  const at = value.lastIndexOf('@');
  if (at < 1 || at > 64) return null;
  const local = value.slice(0, at);
  if (!LOCAL.test(local) || mailHostName(value.slice(at + 1)) === null) return null;
  return value;
}

const plainText = (s: string): string => s.replace(CONTROL, ' ').replace(/ {2,}/g, ' ').trim();

/** RFC 2047: words of at most 75 characters in lines of at most 76, never cut inside a character, one per line. */
function encodedWords(s: string): string {
  const words: string[] = [];
  let part = '';
  for (const ch of s) {
    // `=?UTF-8?B?` and `?=` are 12 characters; 45 bytes give 60 of base64: 72 in all. The first line also holds the header's name.
    if (Buffer.byteLength(part + ch, 'utf8') > (words.length === 0 ? 36 : 45)) {
      words.push(part);
      part = '';
    }
    part += ch;
  }
  if (part !== '') words.push(part);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join(`${CRLF} `);
}

const headerText = (s: string, safe: RegExp): string => (s.length <= 60 && safe.test(s) ? s : encodedWords(s));
const mailbox = (name: string | null, address: string): string => {
  const n = name === null ? '' : plainText(name);
  return n === '' ? address : `${headerText(n, /^[A-Za-z0-9 ]+$/)}${CRLF} <${address}>`;
};
const wrapped = (b64: string): string => (b64.match(/.{1,76}/g) ?? []).join(CRLF);

/** RFC 2231, with a plain name beside it for a program that does not know it. */
function fileNameParameter(name: string): string {
  const clean = [...plainText(name).replace(/[\\/:]/g, '-')].slice(0, 60).join('') || 'Dokument.pdf';
  const plain = clean.replace(/[^A-Za-z0-9 ._-]/g, '_');
  const exact = [...Buffer.from(clean, 'utf8')].map((b) => (/[A-Za-z0-9._-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`)).join('');
  return `filename="${plain}";${CRLF} filename*=UTF-8''${exact}`;
}

/** `Sun, 27 Dec 2026 03:40:00 +0000`: always UTC, so the letter does not say where the computer stands. */
const mailDate = (d: Date): string => d.toUTCString().replace(/GMT$/, '+0000');

export function composeLetter(l: OutgoingLetter): { ok: true; text: string; messageId: string } | { ok: false; problem: LetterProblem } {
  const from = mailAddress(l.from);
  if (from === null) return { ok: false, problem: 'bad_from' };
  const to = mailAddress(l.to);
  if (to === null) return { ok: false, problem: 'bad_to' };
  const replyTo = l.replyTo === null ? null : mailAddress(l.replyTo);
  if (l.replyTo !== null && replyTo === null) return { ok: false, problem: 'bad_reply_to' };
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(l.claimId)) return { ok: false, problem: 'bad_claim' };
  if (Number.isNaN(l.sentAt.getTime())) return { ok: false, problem: 'bad_date' };
  const pdf = l.attachment?.pdfBase64 ?? null;
  if (pdf !== null && (pdf.length % 4 !== 0 || !BASE64.test(pdf))) return { ok: false, problem: 'bad_attachment' };

  const messageId = `<${l.claimId}@${from.slice(from.lastIndexOf('@') + 1).toLowerCase()}>`;
  const head = [
    `Date: ${mailDate(l.sentAt)}`,
    `From: ${mailbox(l.fromName, from)}`,
    `To: ${to}`,
    ...(replyTo === null ? [] : [`Reply-To: ${replyTo}`]),
    `Subject: ${headerText(plainText(l.subject), /^[A-Za-z0-9 .,:()/-]*$/)}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
  ];
  const words = l.body.replace(/\r\n|\r|\n/g, CRLF);
  const textPart = ['Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', wrapped(Buffer.from(words, 'utf8').toString('base64'))];
  if (l.attachment === null) return { ok: true, messageId, text: [...head, ...textPart, ''].join(CRLF) };
  // `=_` cannot stand in base64, so no part can hold the line that divides them.
  const boundary = `=_till_${createHash('sha256').update(messageId).digest('hex').slice(0, 32)}`;
  return {
    ok: true,
    messageId,
    text: [
      ...head,
      `Content-Type: multipart/mixed;${CRLF} boundary="${boundary}"`,
      '',
      `--${boundary}`,
      ...textPart,
      `--${boundary}`,
      'Content-Type: application/pdf',
      `Content-Disposition: attachment;${CRLF} ${fileNameParameter(l.attachment.fileName)}`,
      'Content-Transfer-Encoding: base64',
      '',
      wrapped(l.attachment.pdfBase64),
      `--${boundary}--`,
      '',
    ].join(CRLF),
  };
}

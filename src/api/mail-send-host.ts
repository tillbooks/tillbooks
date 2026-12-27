/**
 * US-A11.16: send one letter through one mailbox, from a synchronous door. NOT WIRED YET: no host hands it to
 * `ctx.emailRelay` before the mailbox can be set up on a screen, so TILL sends nothing with it.
 *
 * It keeps the contract of `EmailRelayPort`: `ok: true` only when the server took the letter, `ok: false` only when
 * nothing left, and a THROW for everything that cannot be told. The child says «ending» before the last line:
 * a child that broke, was stopped or cannot be read is «nothing left» without that word and «unknown» with it.
 *
 * The calling process waits: at most 30 seconds until the letter, 60 for the letter and 120 for the answer to it.
 */

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { composeLetter, mailAddress, mailHostName, type OutgoingLetter } from '../core/mail/outgoing/message.js';
import type { MailRefusal, MailSendAnswer } from '../core/mail/outgoing/port.js';
import type { MailOutcome, MailTalkJob } from './mail-smtp-talk.js';
import { nodeChildEnv } from './node-child-env.js';

export interface MailboxLogin {
  host: string;
  port: number;
  username: string;
  password: string;
}

/** Nobody knows whether the letter left. Never sent again by itself. */
export class MailOutcomeUnknown extends Error {
  constructor() {
    super('mail_outcome_unknown');
    this.name = 'MailOutcomeUnknown';
  }
}

const REFUSALS: ReadonlySet<string> = new Set<MailRefusal>([
  'unreachable', 'not_encrypted', 'certificate', 'login_refused', 'login_unsupported', 'sender_refused', 'recipient_refused', 'too_large', 'letter_refused', 'server_trouble',
]);
/** Failures of the mailbox and not of this one letter: a run of many letters ends at the first of them. */
export const MAILBOX_FAILURES: ReadonlySet<string> = new Set<MailRefusal>(['unreachable', 'not_encrypted', 'certificate', 'login_refused', 'login_unsupported']);

const CHILD = fileURLToPath(new URL('./mail-send-main.js', import.meta.url));
const CHILD_LIMIT_MS = 220_000;
/** No line of a login may be broken by what a person typed. */
const typed = (s: unknown, max: number): s is string => typeof s === 'string' && s.length > 0 && s.length <= max && !/[\u0000-\u001f\u007f]/.test(s);

/** What the child's lines say. Exported for the test of every way it can break off. */
export function readChildLines(stdout: string): MailOutcome {
  let ending = false;
  for (const line of stdout.split('\n')) {
    if (line === '') continue;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line) as Record<string, unknown>;
    } catch {
      break;
    }
    if (o === null || typeof o !== 'object') break;
    if (o['step'] === 'ending') ending = true;
    else if (o['outcome'] === 'accepted') return ending ? { outcome: 'accepted' } : { outcome: 'unknown' };
    else if (o['outcome'] === 'refused' && REFUSALS.has(String(o['reason']))) {
      return { outcome: 'refused', reason: o['reason'] as MailRefusal, ...(typeof o['said'] === 'string' ? { said: o['said'] } : {}) };
    } else break;
  }
  return ending ? { outcome: 'unknown' } : { outcome: 'refused', reason: 'server_trouble' };
}

export function sendThroughMailbox(login: MailboxLogin, letter: OutgoingLetter, copyToSelf: boolean, child: { file: string; timeoutMs: number } = { file: CHILD, timeoutMs: CHILD_LIMIT_MS }): MailSendAnswer {
  const host = mailHostName(login.host);
  if (host === null || (login.port !== 465 && login.port !== 587) || !typed(login.username, 320) || !typed(login.password, 512)) return { ok: false, reason: 'bad_mailbox' };
  const composed = composeLetter(letter);
  if (!composed.ok) return { ok: false, reason: composed.problem };
  const job: MailTalkJob = {
    host,
    port: login.port,
    username: login.username,
    password: login.password,
    from: letter.from,
    to: letter.to,
    copyTo: copyToSelf && mailAddress(letter.from) !== letter.to ? letter.from : null,
    letter: composed.text,
  };
  const r = spawnSync(process.execPath, [child.file], {
    input: JSON.stringify(job),
    encoding: 'utf8',
    timeout: child.timeoutMs,
    maxBuffer: 65_536,
    stdio: ['pipe', 'pipe', 'ignore'],
    // No proxy, no extra certificates, no NODE_OPTIONS: nothing outside decides whom this child trusts.
    env: nodeChildEnv({}),
  });
  const o = readChildLines(r.stdout ?? '');
  if (o.outcome === 'accepted') return { ok: true, messageId: composed.messageId };
  if (o.outcome === 'refused') return { ok: false, reason: o.reason, ...(o.said !== undefined ? { said: o.said } : {}) };
  throw new MailOutcomeUnknown();
}

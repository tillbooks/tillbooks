/**
 * US-A11.16: what the host gives the stored mailbox (`connection.ts`). The password goes IN here and never comes
 * out: the engine can keep it, ask whether it is there, let it go and send with it, but not read it.
 */

import type { LetterProblem, OutgoingLetter } from './message.js';

/** Fixed words of ours. The server's own text travels beside them (`said`), never instead. */
export type MailRefusal =
  | 'unreachable'
  | 'not_encrypted'
  | 'certificate'
  | 'login_refused'
  | 'login_unsupported'
  | 'sender_refused'
  | 'recipient_refused'
  | 'too_large'
  | 'letter_refused'
  | 'server_trouble';

export type MailSendAnswer = { ok: true; messageId: string } | { ok: false; reason: MailRefusal | LetterProblem | 'bad_mailbox'; said?: string };

/** What a password is for. It is stored with the password, and one that was given for anything else is never used. */
export interface MailboxBinding {
  workspaceId: string;
  /** The file this book is open from. A copy or a moved file is another book. */
  bookPath: string;
  address: string;
  host: string;
  port: number;
  username: string;
}

export interface MailHostPort {
  /** Keeps a password under a new locator. `refused`: it is not kept and nothing stayed. `left_behind`: not usable, and the keychain could not let it go. */
  keep(locator: string, binding: MailboxBinding, password: string): 'kept' | 'refused' | 'left_behind';
  /** Is there a password under this locator that was given for exactly this? */
  holds(locator: string, binding: MailboxBinding): boolean;
  /** Lets a password go if it was given for this company and this book. `false`: something still stands there. */
  forget(locator: string, owner: Pick<MailboxBinding, 'workspaceId' | 'bookPath'>): boolean;
  /** One letter. `needs_password`: `holds` would say no. A THROW means that nobody knows whether it left. */
  send(locator: string, binding: MailboxBinding, letter: OutgoingLetter, copyToSelf: boolean): MailSendAnswer | { ok: false; reason: 'needs_password' };
}

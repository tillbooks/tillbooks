/**
 * US-A11.16: the password of the mailbox in the macOS login keychain, service `till-mail`. NOT WIRED YET: nothing
 * imports this module before the mailbox can be set up on a screen.
 *
 *  - Written through `security -i`, the command on STDIN, so the password never stands in a list of processes. Every
 *    part is base64url, so nothing a person typed can end the command or start another.
 *  - The entry holds the password TOGETHER WITH WHAT IT IS FOR: company, book file, address, server, port and user
 *    name. All of them are compared before it is used. A row that names others, a copied or a moved book sends nothing.
 *  - An entry is deleted only if it names this company and this book, so a copy never takes the original's password.
 *  - Only on macOS. Elsewhere there is no port and no second way: no file, no environment.
 *
 * Accepted: a program that runs as the same person on this Mac can ask the keychain for the entry too.
 */

import { spawnSync as nodeSpawnSync } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';

import { compareLedgerFiles } from '../core/landscape/ledgerIdentity.js';
import type { MailboxBinding, MailHostPort, MailSendAnswer } from '../core/mail/outgoing/port.js';
import { MAIL_KEYCHAIN_SERVICE } from '../core/secrets/grammar.js';
import { sendThroughMailbox } from './mail-send-host.js';

type Spawn = typeof nodeSpawnSync;
type Sender = typeof sendThroughMailbox;

const LOCATOR = /^mbx-[0-9a-f]{32}$/;
/** `security -i` reads a line of bounded length; a longer one would be cut and its rest read as a command. */
const LONGEST_ENTRY = 1800;

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64url');
const text = (s: string): string => Buffer.from(s, 'base64url').toString('utf8');
const serverOf = (b: MailboxBinding): string => createHash('sha256').update(JSON.stringify([b.address, b.host, b.port, b.username])).digest('hex');
const same = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

interface Entry {
  workspaceId: string;
  bookPath: string;
  server: string;
  password: string;
}

function readEntry(value: string | null): Entry | null {
  const m = value === null ? null : /^v1\.([\w-]+)\.([\w-]+)\.([0-9a-f]{64})\.([\w-]+)$/.exec(value);
  if (m === null) return null;
  const [, workspaceId = '', bookPath = '', server = '', password = ''] = m;
  return { workspaceId: text(workspaceId), bookPath: text(bookPath), server, password: text(password) };
}

/** `unknown` (a file nobody can look at) is not this book. */
const ownedBy = (e: Entry, o: Pick<MailboxBinding, 'workspaceId' | 'bookPath'>): boolean => e.workspaceId === o.workspaceId && compareLedgerFiles(e.bookPath, o.bookPath) === 'same';

export function keychainMailHost(spawn: Spawn = nodeSpawnSync, sendNow: Sender = sendThroughMailbox): MailHostPort {
  const read = (locator: string): string | null => {
    if (!LOCATOR.test(locator)) return null;
    const r = spawn('/usr/bin/security', ['find-generic-password', '-a', locator, '-s', MAIL_KEYCHAIN_SERVICE, '-w'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
    return r.status === 0 ? String(r.stdout ?? '').replace(/\n$/, '') : null;
  };
  /** Status 44 is the keychain's «there is no such entry». Any other failure (locked, refused) does not say that it is gone. */
  const absent = (locator: string): boolean =>
    spawn('/usr/bin/security', ['find-generic-password', '-a', locator, '-s', MAIL_KEYCHAIN_SERVICE], { timeout: 10_000, stdio: ['ignore', 'ignore', 'ignore'] }).status === 44;
  const erase = (locator: string): boolean => {
    spawn('/usr/bin/security', ['delete-generic-password', '-a', locator, '-s', MAIL_KEYCHAIN_SERVICE], { timeout: 10_000, stdio: ['ignore', 'ignore', 'ignore'] });
    return absent(locator);
  };
  const passwordFor = (locator: string, b: MailboxBinding): string | null => {
    const e = readEntry(read(locator));
    return e !== null && ownedBy(e, b) && same(e.server, serverOf(b)) ? e.password : null;
  };
  return {
    keep(locator, binding, password) {
      const value = `v1.${b64(binding.workspaceId)}.${b64(binding.bookPath)}.${serverOf(binding)}.${b64(password)}`;
      if (!LOCATOR.test(locator) || value.length > LONGEST_ENTRY || readEntry(value)?.password !== password) return 'refused';
      const r = spawn('/usr/bin/security', ['-i'], {
        // Without `-U`: an entry that is already there is never written over.
        input: `add-generic-password -a "${locator}" -s "${MAIL_KEYCHAIN_SERVICE}" -l "TILL Mail" -w "${value}"\n`,
        encoding: 'utf8',
        timeout: 10_000,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      if (r.status === 0 && read(locator) === value) return 'kept';
      return erase(locator) ? 'refused' : 'left_behind';
    },
    holds: (locator, binding) => passwordFor(locator, binding) !== null,
    forget(locator, owner) {
      if (!LOCATOR.test(locator)) return false;
      const e = readEntry(read(locator));
      if (e === null) return absent(locator);
      return ownedBy(e, owner) && erase(locator);
    },
    send(locator, binding, letter, copyToSelf): MailSendAnswer | { ok: false; reason: 'needs_password' } {
      const password = passwordFor(locator, binding);
      if (password === null) return { ok: false, reason: 'needs_password' };
      return sendNow({ host: binding.host, port: binding.port, username: binding.username, password }, letter, copyToSelf);
    },
  };
}

export function resolveMailHost(): MailHostPort | undefined {
  return process.platform === 'darwin' ? keychainMailHost() : undefined;
}

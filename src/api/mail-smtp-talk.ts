/**
 * US-A11.16, ONE TALK WITH A MAIL SERVER: sign in, hand over one letter, say exactly what is known afterwards.
 *
 * Runs in a child process of its own (`mail-send-child.ts`); no dependency beyond Node's `net`, `tls`, `dns`.
 *
 * ALWAYS ENCRYPTED. Port 465 is TLS from the first byte, port 587 turns to TLS with STARTTLS before a name or a
 * password is said. No other port, no switch: the certificate must be valid for the name, TLS 1.2 at least. What
 * a server said before the handshake is forgotten, and bytes that arrived with its answer to STARTTLS end the
 * talk (they were said by somebody without the certificate).
 *
 * THE NAME IS LOOKED UP ONCE. A private, local or reserved address is refused, and the socket goes to the very
 * address that was checked. The answer is `unreachable` like for every other server that does not answer, so
 * the talk is no probe for what stands in the network of this computer.
 *
 * WHAT LEFT IS NEVER GUESSED. A server has the letter only once it read the line with the single dot.
 * `onEnding` is called before that line goes. Before it every failure is `refused` (nothing left). After it only a
 * plain answer decides: 2xx is `accepted`, 4xx or 5xx is `refused`, everything else is `unknown`.
 */

import { lookup } from 'node:dns/promises';
import { BlockList, connect as netConnect, isIP, isIPv4, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { containsText } from '../core/search/contains.js';

import type { MailRefusal } from '../core/mail/outgoing/port.js';

export interface MailTalkJob {
  /** A name, never an address (`mailHostName`). */
  host: string;
  port: 465 | 587;
  username: string;
  password: string;
  from: string;
  to: string;
  /** The mailbox itself, where the person wants a copy. A refused copy never fails the mail. */
  copyTo: string | null;
  /** The letter of `composeLetter`. */
  letter: string;
}

export type MailOutcome =
  | { outcome: 'accepted' }
  | { outcome: 'refused'; reason: MailRefusal; said?: string }
  | { outcome: 'unknown' };

/** What a test replaces. The child passes none of it: a caller of TILL cannot reach these. */
export interface MailTalkPorts {
  resolve(host: string): Promise<string[]>;
  mayConnect(address: string): boolean;
  port(asked: number): number;
  ca: string | undefined;
  /** Name, connection, handshake, login, addresses. */
  untilLetterMs: number;
  /** The letter itself going out: a paper of 10 MB on a slow line needs it. */
  letterMs: number;
  afterLetterMs: number;
}

const reserved = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) reserved.addSubnet(net, bits, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const reservedV6 = new BlockList();
// Teredo and the other special blocks, documentation (two blocks), 6to4 (it carries an IPv4 address inside).
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) reservedV6.addSubnet(net, bits, 'ipv6');

/** An address of the open internet. IPv6: only what is handed out there (2000::/3), so mapped and local ones fall away. */
export function isPublicAddress(address: string): boolean {
  if (isIPv4(address)) return !reserved.check(address, 'ipv4');
  if (isIP(address) !== 6 || address.includes('%')) return false;
  // A network that only speaks IPv6 reaches an IPv4 server through 64:ff9b::/96 (RFC 6052): the address inside counts.
  const inside = /^64:ff9b::(?:([0-9a-f]{1,4}):)?([0-9a-f]{1,4})$/.exec(new URL(`http://[${address}]`).hostname.slice(1, -1));
  if (inside !== null) {
    const high = parseInt(inside[1] ?? '0', 16);
    const low = parseInt(inside[2] ?? '0', 16);
    return !reserved.check([high >> 8, high & 255, low >> 8, low & 255].join('.'), 'ipv4');
  }
  return globalV6.check(address, 'ipv6') && !reservedV6.check(address, 'ipv6');
}

export const REAL_PORTS: MailTalkPorts = {
  resolve: async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address),
  mayConnect: isPublicAddress,
  port: (asked) => asked,
  ca: undefined,
  untilLetterMs: 30_000,
  letterMs: 60_000,
  afterLetterMs: 120_000,
};

const MAX_ANSWER = 65_536;

class Refused extends Error {
  constructor(readonly reason: MailRefusal, readonly said?: string) {
    super(reason);
  }
}

interface Answer { code: number; lines: string[] }

/** The lines of one socket, as answers. A socket that ends or fails wakes whoever waits. */
class Lines {
  #buffer = '';
  #lines: string[] = [];
  #size = 0;
  #gone = false;
  #wake: (() => void) | null = null;
  readonly #onData = (chunk: Buffer): void => {
    this.#size += chunk.length;
    this.#buffer += chunk.toString('latin1');
    for (let i = this.#buffer.indexOf('\n'); i >= 0; i = this.#buffer.indexOf('\n')) {
      this.#lines.push(this.#buffer.slice(0, i).replace(/\r$/, ''));
      this.#buffer = this.#buffer.slice(i + 1);
    }
    if (this.#size > MAX_ANSWER) this.socket.destroy();
    this.#call();
  };
  readonly #onGone = (): void => {
    this.#gone = true;
    this.#call();
  };

  constructor(readonly socket: Socket) {
    socket.on('data', this.#onData);
    for (const e of ['error', 'end', 'close'] as const) socket.on(e, this.#onGone);
  }

  #call(): void {
    const w = this.#wake;
    this.#wake = null;
    w?.();
  }

  /** Bytes nobody asked for. */
  get pending(): boolean {
    return this.#lines.length > 0 || this.#buffer !== '';
  }

  /** Hand the socket over to the handshake: nothing more is read here. */
  release(): void {
    this.socket.off('data', this.#onData);
  }

  /** The next answer, or null when the socket is gone or speaks something else than SMTP. */
  async answer(): Promise<Answer | null> {
    const lines: string[] = [];
    let code = 0;
    for (;;) {
      const line = this.#lines.shift();
      if (line === undefined) {
        if (this.#gone) return null;
        await new Promise<void>((resolve) => {
          this.#wake = resolve;
        });
        continue;
      }
      const m = /^([2-5][0-9]{2})(?:([ -])(.*))?$/.exec(line);
      if (m === null || (code !== 0 && Number(m[1]) !== code)) return null;
      code = Number(m[1]);
      lines.push(m[3] ?? '');
      if (m[2] !== '-') {
        this.#size = 0;
        return { code, lines };
      }
    }
  }
}

/**
 * The server's words for a person: one line, short, and never a spelling of the password. Every long run that is not a
 * plain word (base64, hex, an id) is taken out; where the password itself still stands, in one piece or
 * broken up, in any case and either character set, nothing of the text is passed on.
 */
export function serverWords(lines: readonly string[], job: Pick<MailTalkJob, 'username' | 'password'>): string {
  const raw = lines.join(' ');
  const text = Buffer.from(raw, 'latin1').toString('utf8');
  const bare = (s: string): string => s.replace(/\s/g, '').toLowerCase();
  const p = job.password;
  const spellings = [p, encodeURIComponent(p), Buffer.from(p, 'utf8').toString('base64'), Buffer.from(p, 'utf8').toString('hex'), Buffer.from(`\0${job.username}\0${p}`, 'utf8').toString('base64')].map((x) => bare(x).replace(/={1,2}$/, ''));
  if ([raw, text].some((t) => spellings.some((x) => x !== '' && containsText(bare(t), x)))) return '';
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .split(' ')
    .map((w) => (w.length >= 16 && /[0-9+/=%_]/.test(w) ? '[...]' : w))
    .join(' ')
    .trim()
    .slice(0, 300);
}

/** Open a socket to the first address that answers. */
async function reach(job: MailTalkJob, ports: MailTalkPorts, track: (s: Socket) => void, tooLate: () => boolean): Promise<Socket> {
  const addresses = await Promise.race([
    ports.resolve(job.host).catch(() => []),
    new Promise<string[]>((resolve) => setTimeout(() => resolve([]), ports.untilLetterMs).unref()),
  ]);
  // One refused address refuses the name: a server whose name also points into this network is no mail server of the open internet.
  if (addresses.length === 0 || !addresses.every((a) => ports.mayConnect(a))) throw new Refused('unreachable');
  for (const host of addresses.slice(0, 4)) {
    // The clock runs out once. After that no further address is tried and nobody signs in.
    if (tooLate()) break;
    const socket = netConnect({ host, port: ports.port(job.port) });
    track(socket);
    const open = await Promise.race([
      new Promise<boolean>((resolve) => {
        socket.once('connect', () => resolve(true));
        socket.once('error', () => resolve(false));
        socket.once('close', () => resolve(false));
      }),
      // An address that does not answer leaves time for the next one.
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ports.untilLetterMs / 3).unref()),
    ]);
    if (open && !tooLate()) return socket;
    socket.destroy();
  }
  throw new Refused('unreachable');
}

async function encrypt(plain: Socket, job: MailTalkJob, ports: MailTalkPorts, track: (s: Socket) => void): Promise<Socket> {
  const secure = tlsConnect({ socket: plain, servername: job.host, minVersion: 'TLSv1.2', rejectUnauthorized: true, ...(ports.ca === undefined ? {} : { ca: ports.ca }) });
  track(secure);
  const failed = await new Promise<string | null>((resolve) => {
    secure.once('secureConnect', () => resolve(null));
    secure.once('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? 'error'));
    secure.once('close', () => resolve('closed'));
  });
  if (failed === null) return secure;
  secure.destroy();
  throw new Refused(/CERT|ALTNAME|SELF_SIGNED|ISSUER|SIGNATURE/.test(failed) ? 'certificate' : failed === 'closed' || failed === 'ECONNRESET' ? 'unreachable' : 'not_encrypted');
}

export async function talkToMailServer(job: MailTalkJob, onEnding: () => void, ports: MailTalkPorts = REAL_PORTS): Promise<MailOutcome> {
  let socket: Socket | null = null;
  const track = (s: Socket): void => {
    socket = s;
    s.on('error', () => undefined);
  };
  let ending = false;
  let late = false;
  let inLetter = false;
  const stop = (ms: number): NodeJS.Timeout =>
    setTimeout(() => {
      late = true;
      socket?.destroy();
    }, ms);
  let timer = stop(ports.untilLetterMs);
  const deadline = Date.now() + ports.untilLetterMs;

  const words = (a: Answer): string => serverWords(a.lines, job);
  try {
    const plain = await reach(job, ports, track, () => late || Date.now() >= deadline);
    let lines: Lines;
    const heard = async (reason: MailRefusal, good: (code: number) => boolean): Promise<Answer> => {
      const a = await lines.answer();
      if (a === null) throw new Refused('server_trouble');
      if (!good(a.code)) throw new Refused(reason, words(a));
      return a;
    };
    const say = (line: string): void => {
      lines.socket.write(`${line}\r\n`, 'utf8');
    };
    const hello = async (): Promise<Map<string, string>> => {
      // An address literal of the loopback: the name of this computer stays here.
      say('EHLO [127.0.0.1]');
      const a = await heard('server_trouble', (c) => c === 250);
      return new Map(a.lines.slice(1).map((l) => {
        const [word = '', ...rest] = l.trim().split(/[ =]+/);
        return [word.toUpperCase(), rest.join(' ').toUpperCase()];
      }));
    };

    let offers: Map<string, string>;
    if (job.port === 465) {
      lines = new Lines(await encrypt(plain, job, ports, track));
      await heard('server_trouble', (c) => c === 220);
      offers = await hello();
    } else {
      lines = new Lines(plain);
      await heard('server_trouble', (c) => c === 220);
      if (!(await hello()).has('STARTTLS')) throw new Refused('not_encrypted');
      say('STARTTLS');
      const go = await lines.answer();
      if (go === null || go.code !== 220 || lines.pending) throw new Refused('not_encrypted');
      lines.release();
      lines = new Lines(await encrypt(plain, job, ports, track));
      offers = await hello();
    }

    // The answer to a login may repeat what was sent: it is never passed on, not even blanked.
    const ways = (offers.get('AUTH') ?? '').split(' ');
    const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');
    const signedIn = async (): Promise<void> => {
      const a = await lines.answer();
      if (a === null) throw new Refused('server_trouble');
      if (a.code !== 235) throw new Refused(a.code >= 500 ? 'login_refused' : 'server_trouble');
    };
    if (ways.includes('PLAIN')) {
      const proof = b64(`\0${job.username}\0${job.password}`);
      // A line of a command holds 512 characters (RFC 5321); a longer proof goes on its own line (RFC 4954).
      if (proof.length > 480) {
        say('AUTH PLAIN');
        const a = await lines.answer();
        if (a === null) throw new Refused('server_trouble');
        if (a.code !== 334) throw new Refused(a.code >= 500 ? 'login_refused' : 'server_trouble');
        say(proof);
      } else say(`AUTH PLAIN ${proof}`);
      await signedIn();
    } else if (ways.includes('LOGIN')) {
      for (const line of ['AUTH LOGIN', b64(job.username)]) {
        say(line);
        const a = await lines.answer();
        if (a === null) throw new Refused('server_trouble');
        if (a.code !== 334) throw new Refused(a.code >= 500 ? 'login_refused' : 'server_trouble');
      }
      say(b64(job.password));
      await signedIn();
    } else throw new Refused('login_unsupported');

    const letter = `${job.letter.replace(/^\./gm, '..')}${job.letter.endsWith('\r\n') ? '' : '\r\n'}`;
    const size = Buffer.byteLength(letter, 'utf8');
    const limit = Number(offers.get('SIZE') ?? '0');
    if (limit > 0 && size > limit) throw new Refused('too_large');
    say(`MAIL FROM:<${job.from}>${offers.has('SIZE') ? ` SIZE=${size}` : ''}`);
    const taken = await lines.answer();
    if (taken === null) throw new Refused('server_trouble');
    if (taken.code !== 250) throw new Refused(taken.code === 552 ? 'too_large' : 'sender_refused', words(taken));
    say(`RCPT TO:<${job.to}>`);
    await heard('recipient_refused', (c) => c === 250 || c === 251);
    if (job.copyTo !== null) {
      say(`RCPT TO:<${job.copyTo}>`);
      if ((await lines.answer()) === null) throw new Refused('server_trouble');
    }
    say('DATA');
    await heard('letter_refused', (c) => c === 354);
    clearTimeout(timer);
    timer = stop(ports.letterMs);
    inLetter = true;
    // The whole letter is out of this process before the end is reported, so a break in it is a plain «nothing left».
    const written = await new Promise<boolean>((resolve) => {
      lines.socket.once('close', () => resolve(false));
      lines.socket.write(letter, 'utf8', (e) => resolve(e === undefined || e === null));
    });
    // A server that already spoke here refused the letter in the middle: the dot is not sent.
    if (!written || late || lines.pending) throw new Refused('server_trouble');

    clearTimeout(timer);
    timer = stop(ports.afterLetterMs);
    onEnding();
    ending = true;
    say('.');
    const last = await lines.answer();
    if (last === null) return { outcome: 'unknown' };
    if (last.code >= 200 && last.code < 300) {
      say('QUIT');
      lines.socket.end();
      return { outcome: 'accepted' };
    }
    return last.code >= 400 ? { outcome: 'refused', reason: last.code === 552 ? 'too_large' : 'letter_refused', said: words(last) } : { outcome: 'unknown' };
  } catch (e) {
    if (ending) return { outcome: 'unknown' };
    // A server that signed us in and then took the letter too slowly is no broken mailbox.
    if (late) return { outcome: 'refused', reason: inLetter ? 'server_trouble' : 'unreachable' };
    if (e instanceof Refused) return { outcome: 'refused', reason: e.reason, ...(e.said ? { said: e.said } : {}) };
    return { outcome: 'refused', reason: 'server_trouble' };
  } finally {
    clearTimeout(timer);
    const open = socket as Socket | null;
    // Give a QUIT that was just written the moment it needs; the child ends right after.
    if (open !== null) setTimeout(() => open.destroy(), 200).unref();
  }
}

// An invented mail server for the tests of the sender (US-A11.16). It speaks just enough SMTP, records what it was
// told, and breaks off or answers wrongly where a test asks for it. Every name, address and password is invented.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSecureContext, createServer as createTlsServer, TLSSocket } from 'node:tls';

export const HOST = 'mail.example.test';
export const USER = 'rechnung@example.test';
export const PASSWORD = 'Erfunden+Pass/wort=1ü';

/** A certificate made for this run only: nothing of it is kept or shipped. */
export function makeCertificate(name = HOST) {
  const dir = mkdtempSync(join(tmpdir(), 'till-mail-cert-'));
  try {
    writeFileSync(join(dir, 'c.cnf'), `[req]\ndistinguished_name=d\nx509_extensions=v\nprompt=no\n[d]\nCN=${name}\n[v]\nsubjectAltName=DNS:${name}\nbasicConstraints=critical,CA:TRUE\n`);
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-config', join(dir, 'c.cnf'), '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')], { stdio: 'ignore' });
    return { key: readFileSync(join(dir, 'k.pem'), 'utf8'), cert: readFileSync(join(dir, 'c.pem'), 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * `behave`: tls ('implicit' | 'starttls'), offers (EHLO lines), answers per command word (`{ RCPT: '550 no' }`, a function gets
 * the line and may return null for silence), hangUpAt (command word, or 'LETTER' for the end of the letter),
 * stopReadingAt (a line after which the server takes nothing more), inject (text sent in one piece with the answer to STARTTLS).
 */
export async function startMailServer({ tls = 'implicit', certificate, offers = ['AUTH PLAIN LOGIN', 'SIZE 10000000'], answers = {}, hangUpAt = null, inject = '', stopReadingAt = null, maxVersion } = {}) {
  const seen = { lines: [], letter: null, encryptedFrom: tls === 'implicit' ? 0 : null, connections: 0 };
  const open = new Set();
  const talk = (socket, encrypted) => {
    let buffer = '';
    let inLetter = false;
    let login = 0;
    const reply = (word, line, normal) => {
      if (hangUpAt === word) return void socket.destroy();
      const a = answers[word];
      const text = a === undefined ? normal : typeof a === 'function' ? a(line) : a;
      if (text !== null) socket.write(text.split('\n').map((l) => `${l}\r\n`).join(''));
    };
    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        if (inLetter) {
          const end = buffer.startsWith('.\r\n') ? 0 : buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          seen.letter = buffer.slice(0, end === 0 ? 0 : end + 2);
          buffer = buffer.slice(end === 0 ? 3 : end + 5);
          inLetter = false;
          reply('LETTER', '', '250 2.0.0 angenommen');
          continue;
        }
        const i = buffer.indexOf('\r\n');
        if (i < 0) return;
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        seen.lines.push(line);
        if (stopReadingAt !== null && line === stopReadingAt) socket.pause();
        const word = login > 0 ? 'LOGIN' : line.split(' ')[0].toUpperCase();
        if (word === 'EHLO') reply(encrypted ? 'EHLO' : 'EHLO_PLAIN', line, ['250-example.test', ...(encrypted ? offers : ['STARTTLS']), 'x'].map((l, n, all) => (n === 0 ? l : `250${n === all.length - 1 ? ' ' : '-'}${l}`)).join('\n'));
        else if (word === 'STARTTLS') {
          if (answers.STARTTLS !== undefined) reply(word, line);
          else {
            socket.off('data', onData);
            socket.write(`220 los\r\n${inject}`, () => {
              seen.encryptedFrom = seen.lines.length;
              const secure = new TLSSocket(socket, { isServer: true, secureContext: createSecureContext(certificate) });
              secure.on('error', () => {});
              talk(secure, true);
            });
            return;
          }
        } else if (word === 'AUTH' && line === 'AUTH LOGIN') { login = 1; reply('AUTH', line, '334 VXNlcm5hbWU6'); }
        else if (word === 'AUTH') reply('AUTH', line, '235 2.7.0 angemeldet');
        else if (word === 'LOGIN') { login = login === 1 ? 2 : 0; reply('LOGIN', line, login === 2 ? '334 UGFzc3dvcmQ6' : '235 2.7.0 angemeldet'); }
        else if (word === 'DATA') { inLetter = answers.DATA === undefined; reply('DATA', line, '354 weiter'); }
        else if (word === 'QUIT') socket.end('221 tschüss\r\n');
        else reply(word, line, '250 2.1.0 gut');
      }
    };
    socket.on('data', onData);
  };
  const greet = (socket, encrypted) => {
    seen.connections += 1;
    open.add(socket);
    socket.on('error', () => {});
    if (hangUpAt === 'GREETING') return void socket.destroy();
    talk(socket, encrypted);
    if (answers.GREETING !== null) socket.write(`${answers.GREETING ?? '220-example.test\n220 bereit'}`.split('\n').map((l) => `${l}\r\n`).join(''));
  };
  const server = tls === 'implicit' ? createTlsServer({ ...certificate, ...(maxVersion ? { maxVersion, minVersion: 'TLSv1', ciphers: 'DEFAULT@SECLEVEL=0' } : {}) }, (s) => greet(s, true)) : createServer((s) => greet(s, false));
  server.on('tlsClientError', () => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { port: server.address().port, seen, close: () => { for (const s of open) s.destroy(); return new Promise((resolve) => server.close(resolve)); } };
}

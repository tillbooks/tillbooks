/**
 * The desktop app for Windows and Linux (packaging/desktop) ports TillApp.swift. Its pure parts live in
 * packaging/desktop/lib.mjs and are held here to the Swift contract: the app.json shape and defaults,
 * the lock and key reading rules, the ticket and proof HMACs (golden vectors computed independently with
 * `openssl dgst -sha256 -hmac`, the same bytes CommonCrypto's CCHmac signs in Swift), the navigation
 * policy and the listener parsers. All values are synthetic.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  classifyNavigation,
  isAgentLink,
  AGENT_LINKS,
  defaultLogFile,
  deriveTicket,
  expandTilde,
  expectedProof,
  isGerman,
  isStudioUrl,
  isTrustedSender,
  looksLikeNodeChildArgv,
  messageHtml,
  parseConfig,
  parseLock,
  parseLsofPids,
  parseNetstatPids,
  parseSsPids,
  proofMatches,
  readLiveLock,
  readStudioKey,
  shellQuote,
  uniqueDownloadPath,
} from '../../packaging/desktop/lib.mjs';

const HOME = '/home/someone';
const KEY = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcdefgh';
const LOCK = { pid: 4242, startedAt: '2026-12-15T10:00:00.000Z' };

test('config: defaults equal the Mac app (port 8788, ~/.till, no command)', () => {
  const c = parseConfig(null, { platform: 'linux', env: {}, home: HOME });
  assert.equal(c.command, null);
  assert.equal(c.port, 8788);
  assert.equal(c.supportDir, join(HOME, '.till'));
  assert.equal(c.logFile, join(HOME, '.local', 'state', 'TILL', 'TILL.log'));
});

test('config: the four keys are read, ~ expanded, wrong types and ranges ignored', () => {
  const c = parseConfig(JSON.stringify({ command: '~/run.sh', port: 8799, supportDir: '~/books', logFile: '~/l.log' }), { platform: 'linux', env: {}, home: HOME });
  assert.deepEqual(c, { command: join(HOME, 'run.sh'), port: 8799, supportDir: join(HOME, 'books'), logFile: join(HOME, 'l.log') });
  const bad = parseConfig(JSON.stringify({ command: '', port: 70000, supportDir: 5, logFile: null }), { platform: 'linux', env: {}, home: HOME });
  assert.equal(bad.command, null);
  assert.equal(bad.port, 8788);
  assert.equal(bad.supportDir, join(HOME, '.till'));
  assert.equal(parseConfig('{not json', { platform: 'linux', env: {}, home: HOME }).port, 8788);
  assert.equal(parseConfig('[1,2]', { platform: 'linux', env: {}, home: HOME }).port, 8788);
  assert.equal(parseConfig('{"port":"8799"}', { platform: 'linux', env: {}, home: HOME }).port, 8788);
});

test('config: log defaults per platform', () => {
  assert.equal(defaultLogFile('darwin', {}, HOME), join(HOME, 'Library', 'Logs', 'TILL.log'));
  assert.equal(defaultLogFile('win32', { LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' }, HOME), join('C:\\Users\\x\\AppData\\Local', 'TILL', 'TILL.log'));
  assert.equal(defaultLogFile('linux', { XDG_STATE_HOME: '/xdg' }, HOME), join('/xdg', 'TILL', 'TILL.log'));
  assert.equal(expandTilde('~', HOME), HOME);
  assert.equal(expandTilde('/abs', HOME), '/abs');
});

test('language: German when the first preferred language is German', () => {
  assert.equal(isGerman(['de-CH', 'en-US']), true);
  assert.equal(isGerman(['en-GB', 'de-CH']), false);
  assert.equal(isGerman([]), true); // the Swift default is "de"
});

test('ticket: the HMAC matches the golden vector (Swift deriveTicket, src/api/studio-devices.ts)', () => {
  const ticket = deriveTicket(KEY, LOCK, 1765792800000, 'nonceNONCEnonce123456');
  assert.equal(ticket, 'd.1765792800000.nonceNONCEnonce123456.GDyIcoHB7mSt6yUvl6pYq3jFcbl4peCiSkWoZy3YrXs');
  assert.match(deriveTicket(KEY, LOCK), /^d\.\d{13}\.[A-Za-z0-9_-]{24}\.[A-Za-z0-9_-]{43}$/);
});

test('proof: the expected server proof matches the golden vector, compared in full', () => {
  const expected = expectedProof(KEY, LOCK, 'provenonce');
  assert.equal(expected, 'KNg-JCnMInMFPTL8EcmQrHkRtprxifLzd1lDdTQL-pY');
  assert.equal(proofMatches(expected, expected), true);
  assert.equal(proofMatches(expected.slice(0, -1) + 'X', expected), false);
  assert.equal(proofMatches(expected.slice(0, -1), expected), false);
  assert.equal(proofMatches(undefined, expected), false);
});

test('ticket: agrees with the engine deriveTicket when dist is built', async (t) => {
  const engine = new URL('../../dist/api/studio-devices.js', import.meta.url);
  if (!existsSync(engine)) return t.skip('dist not built');
  const { deriveTicket: engineTicket, instanceIdOf } = await import(engine);
  assert.equal(deriveTicket(KEY, LOCK, 1765792800000, 'n0nce'), engineTicket(KEY, instanceIdOf(LOCK.pid, LOCK.startedAt), 1765792800000, 'n0nce'));
});

test('lock: only a lock for OUR port with a pid and startedAt counts, and only while alive', () => {
  const text = JSON.stringify({ pid: 4242, port: 8799, startedAt: LOCK.startedAt, host: '127.0.0.1', url: 'http://127.0.0.1:8799' });
  assert.deepEqual(parseLock(text, 8799), LOCK);
  assert.equal(parseLock(text, 8788), null);
  assert.equal(parseLock('{"pid":"4242","port":8799,"startedAt":"x"}', 8799), null);
  assert.equal(parseLock('{"pid":4242,"port":8799}', 8799), null);
  assert.equal(parseLock('garbage', 8799), null);

  const dir = mkdtempSync(join(tmpdir(), 'till-desktop-lock-'));
  try {
    writeFileSync(join(dir, 'up.lock'), text);
    assert.deepEqual(readLiveLock({ supportDir: dir, port: 8799 }, () => true), LOCK);
    assert.equal(readLiveLock({ supportDir: dir, port: 8799 }, () => false), null);
    assert.equal(readLiveLock({ supportDir: join(dir, 'missing'), port: 8799 }, () => true), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('key: owner-only plain file of 43+ base64url characters, never a symlink', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-desktop-key-'));
  try {
    const file = join(dir, 'studio.key');
    writeFileSync(file, `${KEY}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
    assert.equal(readStudioKey(dir), KEY);
    chmodSync(file, 0o644);
    assert.equal(readStudioKey(dir), null, 'readable by others');
    chmodSync(file, 0o600);
    writeFileSync(file, 'short');
    assert.equal(readStudioKey(dir), null, 'too short');
    writeFileSync(file, `${KEY}!`);
    assert.equal(readStudioKey(dir), null, 'not base64url');
    writeFileSync(file, KEY);
    const other = join(dir, 'other');
    mkdirSync(other);
    symlinkSync(file, join(other, 'studio.key'));
    assert.equal(readStudioKey(other), null, 'a symlink is never followed');
    assert.equal(readStudioKey(join(dir, 'missing')), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('navigation: only http on 127.0.0.1/localhost and our port is the Studio', () => {
  assert.equal(isStudioUrl('http://127.0.0.1:8799/#t=x', 8799), true);
  assert.equal(isStudioUrl('http://localhost:8799/x', 8799), true);
  assert.equal(isStudioUrl('https://127.0.0.1:8799/', 8799), false);
  assert.equal(isStudioUrl('http://127.0.0.1:8790/', 8799), false);
  assert.equal(isStudioUrl('http://127.0.0.2:8799/', 8799), false);
  assert.equal(isStudioUrl('http://127.0.0.1.evil.example:8799/', 8799), false);
  assert.equal(isStudioUrl('not a url', 8799), false);
});

test('navigation: the Swift policy, scheme by scheme', () => {
  const p = 8799;
  assert.equal(classifyNavigation('http://127.0.0.1:8799/books', p), 'studio');
  assert.equal(classifyNavigation('https://tillbooks.ch/docs', p), 'external');
  assert.equal(classifyNavigation('http://127.0.0.1:8790/', p), 'external');
  assert.equal(classifyNavigation('mailto:hello@example.com', p), 'external');
  assert.equal(classifyNavigation('till-app://restart', p), 'restart');
  assert.equal(classifyNavigation('till-app://other', p), 'block');
  assert.equal(classifyNavigation('data:text/html,hi', p), 'inline');
  assert.equal(classifyNavigation('blob:http://127.0.0.1:8799/abc', p), 'inline');
  assert.equal(classifyNavigation('about:blank', p), 'inline');
  assert.equal(classifyNavigation('file:///etc/passwd', p), 'block');
  assert.equal(classifyNavigation('ms-settings:privacy', p), 'block');
  assert.equal(classifyNavigation('javascript:alert(1)', p), 'block');
});

test('agent links: the four known ones with a coded question, and nothing beside', () => {
  for (const start of AGENT_LINKS) assert.equal(isAgentLink(`${start}${encodeURIComponent('Was fehlt noch? «Bank» (R-1) & mehr=1#x')}`), true, start);
  for (const bad of [
    'claude://claude.ai/new?q=',
    'claude://claude.ai/new?q=a&file=/etc/passwd',
    'claude://claude.ai/new?q=a#x',
    'claude://claude.ai/new?q=a b',
    'claude://claude.ai/new?q=a\n',
    'claude://claude.ai/new?q=%zz',
    'claude://claude.ai/settings?q=a',
    'claude://evil.example/new?q=a',
    ' claude://claude.ai/new?q=a',
    'codex://threads/new?path=/tmp',
    'cursor://anysphere.cursor-deeplink/mcp/install?name=x',
    'file:///etc/passwd',
    `claude://claude.ai/new?q=${'a'.repeat(13_000)}`,
    null,
    { toString: () => 'claude://claude.ai/new?q=a' },
  ]) assert.equal(isAgentLink(bad), false, String(bad).slice(0, 60));
  for (const start of AGENT_LINKS) assert.equal(classifyNavigation(`${start}a`, 8799), 'block', 'a page that follows such a link by itself is still blocked');
});

test('agent links: the Mac app, the desktop app and the Studio carry the same list', () => {
  const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
  for (const path of ['packaging/macos/TillApp.swift', 'app/src/app/agent/agentApp.ts']) {
    const text = read(path);
    for (const start of AGENT_LINKS) assert.ok(text.includes(`${start}`), `${path}: ${start}`);
  }
});

test('messages: only the Studio main frame on 127.0.0.1 may ask', () => {
  assert.equal(isTrustedSender({ isMainFrame: true, url: 'http://127.0.0.1:8799/' }, 8799), true);
  assert.equal(isTrustedSender({ isMainFrame: false, url: 'http://127.0.0.1:8799/' }, 8799), false);
  assert.equal(isTrustedSender({ isMainFrame: true, url: 'http://localhost:8799/' }, 8799), false);
  assert.equal(isTrustedSender({ isMainFrame: true, url: 'data:text/html,x' }, 8799), false);
  assert.equal(isTrustedSender({ isMainFrame: true, url: 'http://127.0.0.1:8788/' }, 8799), false);
});

test('listeners: lsof, ss and netstat output read for exactly 127.0.0.1:<port>', () => {
  assert.deepEqual(parseLsofPids('123\n456\n\n'), [123, 456]);
  const ss = [
    'LISTEN 0 511 127.0.0.1:8799 0.0.0.0:* users:(("node",pid=1234,fd=20))',
    'LISTEN 0 511 0.0.0.0:87990 0.0.0.0:* users:(("x",pid=9,fd=3))',
    'LISTEN 0 511 127.0.0.1:8790 0.0.0.0:* users:(("node",pid=77,fd=20))',
  ].join('\n');
  assert.deepEqual(parseSsPids(ss, 8799), [1234]);
  const netstat = [
    'Active Connections',
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    127.0.0.1:8799         0.0.0.0:0              LISTENING       5150',
    '  TCP    127.0.0.1:8799         127.0.0.1:50000        ESTABLISHED     5150',
    '  TCP    0.0.0.0:8799           0.0.0.0:0              LISTENING       6000',
    '  TCP    127.0.0.1:87990        0.0.0.0:0              LISTENING       7000',
  ].join('\r\n');
  assert.deepEqual(parseNetstatPids(netstat, 8799), [5150]);
});

test('downloads: the first free name, "name 2.ext" after that', () => {
  const taken = new Set([join('/dl', 'pain.xml'), join('/dl', 'pain 2.xml')]);
  assert.equal(uniqueDownloadPath('/dl', 'pain.xml', (p) => taken.has(p)), join('/dl', 'pain 3.xml'));
  assert.equal(uniqueDownloadPath('/dl', '../../evil.pdf', () => false), join('/dl', 'evil.pdf'));
  assert.equal(uniqueDownloadPath('/dl', 'README', (p) => p === join('/dl', 'README')), join('/dl', 'README 2'));
});

test('a Node child the server spawned without ELECTRON_RUN_AS_NODE is recognised', () => {
  assert.equal(looksLikeNodeChildArgv(['/opt/TILL/till-desktop', '--input-type=commonjs', '-e', 'x']), true);
  assert.equal(looksLikeNodeChildArgv(['/opt/TILL/till-desktop', '--permission', '--allow-fs-read=/x', 'boot.mjs']), true);
  assert.equal(looksLikeNodeChildArgv(['/opt/TILL/till-desktop']), false);
  assert.equal(looksLikeNodeChildArgv(['/x/electron', '.']), false);
});

test('message pages escape their text and allow no script', () => {
  const html = messageHtml('<b>x</b>', 'a & "b"', 'Neu starten');
  assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/);
  assert.match(html, /a &amp; &quot;b&quot;/);
  assert.match(html, /href="till-app:\/\/restart"/);
  assert.match(html, /default-src 'none'/);
  assert.equal(shellQuote("it's"), `'it'\\''s'`);
});

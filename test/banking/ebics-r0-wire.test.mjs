// A36 §7, R0 END TO END: the core, the bundled live wire (`src/ebics-wire`, contract 2) and the wire's
// stateful mock bank over a real loopback TLS socket, attached exactly as `till up` attaches them
// (`host-runtime.ts`). Nothing here is mocked on the core side: the file keystore, the certificates,
// the INI and HIA legs, HPB with the reviewed pin, the authenticated BTD, persist-process-receipt, and
// the durable TransactionID replay refusal (W11) against a genuinely signed answer served again to a
// FRESH wire instance (the wire's replay record lives for one process only).
//
// The wire ships in this package since D266, so this suite always runs, and it attaches the wire the
// way a fresh install does: `TILL_EBICS_RUNTIME` unset (the bundled wire), the keystore under the
// support folder, its passphrase made by TILL and kept on the device (here: the file beside the
// keystore, never a real Keychain). Every key, certificate, identifier and statement here is synthetic
// by construction (the mock bank's own keys, `ebics-support.mjs`); the loopback TLS pair is generated at
// test time (`test/ebics-wire/support/tls.mjs`).
//
// CUSTODY. The first test also proves that no private key byte leaves the keystore. It captures every
// private key the process generates, then searches for the secret numbers of those keys
// (`custodyNeedles`, `expandEncodings`) in: the whole database; every verb result; every HTTP request
// the bank received (request line, headers as sent, raw body) and every body the mock bank parsed;
// everything this process wrote to stdout and stderr through the process streams; and every file under
// the run's own folder, which holds the support folder and is the temp folder for the run. It also
// records every path this thread opened for writing, through `fs` or `fs/promises`, and requires each to be inside that folder. A
// control proves each of these looks where it claims to. What it cannot see: bytes written straight to
// file descriptor 1 or 2, and files written by another thread.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

import { setup } from './support.mjs';
import { loopbackTls } from '../ebics-wire/support/tls.mjs';
import { syntheticIban, chain, container } from './ebics-support.mjs';
import { createBankAccount } from '../../dist/core/banking/index.js';
import { importCamt } from '../../dist/core/banking/camtReconcile.js';
import { connectBankChannel, syncBankChannel, getBankChannelStatus } from '../../dist/core/banking/ebics/index.js';
import { resolveEbicsRuntime, BUNDLED_EBICS_WIRE } from '../../dist/api/host-runtime.js';
import { makeContext } from '../../dist/core/context.js';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const MOCK_BANK = join(REPO, 'test', 'ebics-wire', 'mock-bank', 'mock-bank.mjs');
const { certPath: TLS_CERT, keyPath: TLS_KEY } = loopbackTls();

const SUBSCRIBER = { hostId: 'ZKBKCHZZ', partnerId: 'PARTNER01', userId: 'USER01' };
const ENV_KEYS = [
  'TILL_EBICS_RUNTIME',
  'TILL_EBICS_KEYSTORE_PATH',
  'TILL_EBICS_KEYSTORE_PASSPHRASE',
  'TILL_EBICS_KEYSTORE_UNLOCK',
  'TILL_EBICS_CA_FILE',
  'TILL_SUPPORT_DIR',
];

// Every private key this process generates from here on, for the custody check. The core imports
// `generateKeyPairSync` by name; `syncBuiltinESMExports` makes that binding follow the wrapper. The
// mock bank runs in its own thread and the TLS pair above was made before this line: neither is caught.
const minted = [];
const realGenerateKeyPairSync = crypto.generateKeyPairSync;
crypto.generateKeyPairSync = function generateKeyPairSyncCaptured(...args) {
  const pair = realGenerateKeyPairSync.apply(this, args);
  if (pair.privateKey?.type === 'private') minted.push(pair.privateKey);
  return pair;
};
syncBuiltinESMExports();

// Every path this thread opens for writing, for the custody check. The core and the wire import these
// by name; `syncBuiltinESMExports` (above and below) makes those bindings follow the wrappers.
const written = [];
const WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_TRUNC;
const opensForWriting = (flags) => (typeof flags === 'number' ? (flags & WRITE_FLAGS) !== 0 : typeof flags === 'string' && /[wa+]/.test(flags));
const notePath = (p) => {
  if (typeof p === 'string' || p instanceof URL || Buffer.isBuffer(p)) written.push(resolve(p instanceof URL ? fileURLToPath(p) : p.toString()));
};
for (const name of ['openSync', 'open']) {
  const real = fs[name];
  fs[name] = function openCaptured(path, flags, ...rest) {
    // `open(path, callback)` and `openSync(path)` read.
    if (opensForWriting(flags)) notePath(path);
    return real.call(this, path, flags, ...rest);
  };
}
for (const name of ['writeFileSync', 'appendFileSync', 'writeFile', 'appendFile', 'createWriteStream', 'copyFileSync', 'renameSync', 'linkSync', 'symlinkSync']) {
  const real = fs[name];
  const target = name === 'writeFileSync' || name === 'appendFileSync' || name === 'writeFile' || name === 'appendFile' || name === 'createWriteStream' ? 0 : 1;
  fs[name] = function writeCaptured(...args) {
    notePath(args[target]);
    return real.apply(this, args);
  };
}
// The promise API is a second door to the same files (critic r2 N5). `fs.promises` is the module
// `node:fs/promises` itself, so the wrappers reach an import by name as well.
{
  const realOpen = fs.promises.open;
  fs.promises.open = function openCaptured(path, flags, ...rest) {
    if (opensForWriting(flags)) notePath(path);
    return realOpen.call(this, path, flags, ...rest);
  };
  for (const [name, target] of [['writeFile', 0], ['appendFile', 0], ['copyFile', 1], ['rename', 1], ['link', 1], ['symlink', 1]]) {
    const real = fs.promises[name];
    fs.promises[name] = function writeCaptured(...args) {
      notePath(args[target]);
      return real.apply(this, args);
    };
  }
}
syncBuiltinESMExports();

/**
 * Keep a copy of everything written to stdout and stderr through the process streams (console.*
 * included, and what worker threads print, which Node relays through these streams). Output passes
 * through unchanged, except a chunk that is exactly `swallow`: the control's marker, which is kept
 * out of the test output.
 */
function captureOutput(swallow) {
  const chunks = [];
  const restore = [];
  for (const stream of [process.stdout, process.stderr]) {
    const real = stream.write;
    stream.write = function writeCaptured(chunk, ...rest) {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, typeof rest[0] === 'string' ? rest[0] : 'utf8') : Buffer.from(chunk);
      chunks.push(bytes);
      if (bytes.toString('utf8') === swallow) {
        const done = rest.find((x) => typeof x === 'function');
        if (done !== undefined) done();
        return true;
      }
      return real.call(this, chunk, ...rest);
    };
    restore.push(() => {
      stream.write = real;
    });
  }
  return { chunks, stop: () => restore.forEach((f) => f()) };
}

/** 16-byte windows of each secret number of a private key (d, p, q, dp, dq, qi), as raw bytes. */
function custodyNeedles(privateKey) {
  const jwk = privateKey.export({ format: 'jwk' });
  const needles = [];
  for (const part of ['d', 'p', 'q', 'dp', 'dq', 'qi']) {
    const bytes = Buffer.from(jwk[part], 'base64url');
    for (const at of [0, Math.floor(bytes.length / 2) - 8, bytes.length - 16]) needles.push(bytes.subarray(at, at + 16));
  }
  return needles;
}

/**
 * A buffer and everything it decodes to: each long base64, base64url or hex run is decoded and searched
 * again, three levels deep, so a key inside a PEM inside JSON inside base64 is still found as raw bytes.
 * Line breaks and JSON `\n` escapes are dropped first, so a wrapped PEM body reads as one run; a PEM
 * armour line becomes a separator. A run is decoded at every alignment (four for base64, two for hex),
 * because text printed in front of a key ("debug MIIE...") joins the run once the blanks are gone.
 */
function expandEncodings(buf, depth = 3) {
  const out = [buf];
  if (depth === 0) return out;
  const text = buf
    .toString('latin1')
    .replace(/-----[A-Z ]+-----/g, '|')
    .replace(/\\[nr]/g, '')
    .replace(/\s+/g, '');
  const decodeAt = (run, step, encoding) => {
    for (let at = 0; at < step; at += 1) out.push(...expandEncodings(Buffer.from(run.slice(at), encoding), depth - 1));
  };
  for (const run of text.match(/[A-Za-z0-9+/]{40,}={0,2}/g) ?? []) decodeAt(run, 4, 'base64');
  for (const run of text.match(/[A-Za-z0-9_-]{40,}/g) ?? []) {
    if (/[-_]/.test(run)) decodeAt(run, 4, 'base64url');
  }
  for (const run of text.match(/[0-9a-fA-F]{40,}/g) ?? []) decodeAt(run, 2, 'hex');
  return out;
}

/** The first place a needle shows up in the named haystacks, or null. */
function findPrivateKeyBytes(haystacks, needles) {
  for (const [label, buf] of haystacks) {
    for (const candidate of expandEncodings(buf)) {
      for (const needle of needles) if (candidate.includes(needle)) return label;
    }
  }
  return null;
}

/** Every value of every row of every table, as bytes. */
function databaseHaystacks(db) {
  const out = [];
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  for (const { name } of tables) {
    for (const row of db.prepare(`SELECT * FROM "${name}"`).all()) {
      for (const [column, value] of Object.entries(row)) {
        if (typeof value === 'string') out.push([`${name}.${column}`, Buffer.from(value, 'utf8')]);
        else if (value instanceof Uint8Array) out.push([`${name}.${column}`, Buffer.from(value)]);
      }
    }
  }
  return out;
}

/** Every file under a folder, as bytes. */
function folderHaystacks(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...folderHaystacks(p));
    else out.push([p, readFileSync(p)]);
  }
  return out;
}

function must(res, label) {
  assert.equal(res.ok, true, `${label}: ${JSON.stringify(res)}`);
  return res;
}

/** Start the mock bank behind loopback HTTPS in its own thread; `call(cmd, extra)` controls it. */
async function startBank(opts = {}) {
  const worker = new Worker(new URL('./fixtures/ebics-r0-bank.worker.mjs', import.meta.url), {
    workerData: { mockBankUrl: pathToFileURL(MOCK_BANK).href, certPath: TLS_CERT, keyPath: TLS_KEY, ...SUBSCRIBER, ...opts },
  });
  const port = await new Promise((resolve, reject) => {
    worker.once('error', reject);
    const onReady = (m) => {
      if (m.ready === true) {
        worker.off('message', onReady);
        resolve(m.port);
      }
    };
    worker.on('message', onReady);
  });
  let next = 0;
  const call = (cmd, extra = {}) =>
    new Promise((resolve) => {
      const id = (next += 1);
      const onMsg = (m) => {
        if (m.id === id) {
          worker.off('message', onMsg);
          resolve(m.value);
        }
      };
      worker.on('message', onMsg);
      worker.postMessage({ id, cmd, ...extra });
    });
  return { port, call, stop: () => worker.terminate() };
}

/**
 * Attach the wire exactly as a fresh `till up` does: no runtime named (the bundled wire), the keystore
 * under the support folder, the passphrase kept on the device. The one thing a real install does not
 * set is the extra TLS anchor, which the loopback mock bank needs.
 */
async function attachWire(supportDir) {
  const prior = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, {
    TILL_SUPPORT_DIR: supportDir,
    TILL_EBICS_KEYSTORE_UNLOCK: 'file',
    TILL_EBICS_CA_FILE: TLS_CERT,
  });
  try {
    const ports = await resolveEbicsRuntime();
    assert.equal(ports.recipe.specifier, BUNDLED_EBICS_WIRE, 'the wire that ships with TILL');
    assert.equal(ports.recipe.keystorePath, join(supportDir, 'ebics', 'keystore.v1'));
    assert.equal(ports.recipe.passphrase, undefined, 'no passphrase in the environment');
    return ports;
  } finally {
    for (const k of ENV_KEYS) {
      if (prior[k] === undefined) delete process.env[k];
      else process.env[k] = prior[k];
    }
  }
}

test('R0: ceremony, reviewed pin, download, persist-process-receipt and the replay refusal, core to wire to mock bank over loopback TLS', async () => {
  const bank = await startBank({ requireActivation: true });
  // The run's own folder: the support folder and, for the length of the test, the temp folder too, so a
  // file anything writes "somewhere in temp" lands where the custody check reads.
  const run = mkdtempSync(join(tmpdir(), 'till-a36-r0-'));
  const dir = join(run, 'support');
  mkdirSync(dir);
  mkdirSync(join(run, 'tmp'));
  const priorTmp = process.env.TMPDIR;
  process.env.TMPDIR = join(run, 'tmp');
  const OUTPUT_CONTROL = 'r0-custody-output-control\n';
  const output = captureOutput(OUTPUT_CONTROL);
  const writtenBefore = written.length;
  try {
    assert.equal(tmpdir(), join(run, 'tmp'), 'temp files of this run land in the run folder');
    const t = setup();
    const ports = await attachWire(dir);
    const keystoreFile = join(dir, 'ebics', 'keystore.v1');
    const ctx = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'user_1', clock: t.clock, ids: t.ids, ...ports });
    const results = [];
    // D266: a TILL that has not connected a bank has stored nothing, even after the status was read.
    results.push(must(getBankChannelStatus(ctx, {}), 'status before'));
    assert.deepEqual(readdirSync(dir), [], 'no folder, no keystore, no stored passphrase before the first key');
    const mintedBefore = minted.length;
    const iban = syntheticIban(4711);
    const accountId = must(createBankAccount(t.ctx, { name: 'ZKB Konto', iban, ledgerAccountId: t.acc('1020'), idempotencyKey: 'r0-ba' }), 'account').bankAccountId;
    const days = chain({ iban, firstSeq: 1, firstDate: '2026-10-01', opening: 250000, days: [[{ minor: 1200 }], [{ minor: -4000 }, { minor: 900 }], [{ minor: 10 }]] });
    // The bridge: statement 1 imported by hand before the channel went live.
    must(importCamt(t.ctx, { bankAccountId: accountId, xml: days[0].xml, idempotencyKey: 'r0-bridge' }), 'bridge');

    // §3 step 3: HEV, three certified pairs (the A005 private key dropped), INI, HIA.
    const url = `https://localhost:${bank.port}/ebicsweb`;
    const host = { url, hostId: SUBSCRIBER.hostId, partnerId: SUBSCRIBER.partnerId, userId: SUBSCRIBER.userId };
    const c = must(connectBankChannel(ctx, { host, routeBankAccountIds: [accountId], confirm: true, idempotencyKey: 'r0-connect' }), 'connect');
    assert.equal(c.state, 'pending_bank_activation', 'both legs confirmed by the bank');
    // D266: the passphrase TILL made is on the device, for this user only, and it is not the keystore's content.
    assert.equal(existsSync(keystoreFile), true, 'the keystore file exists once keys exist');
    assert.equal(statSync(keystoreFile).mode & 0o777, 0o600);
    assert.equal(statSync(`${keystoreFile}.pass`).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, 'ebics')).mode & 0o777, 0o700);
    const ownKeys = minted.slice(mintedBefore);
    assert.equal(ownKeys.length, 3, 'the capture saw the three pairs of this connection (A005, X002, E002)');
    // §3 step 5: before ZKB activates the subscriber, "Bankschlüssel abrufen" waits in words.
    const early = connectBankChannel(ctx, { connectionId: c.connectionId, confirm: true });
    assert.equal(early.error, 'pending_bank_activation');
    results.push(c, early);
    await bank.call('activate');
    // §3 step 6: HPB; the hashes shown equal the bank's own (what ZKB's sheet would print); then the pin.
    const fetched = must(connectBankChannel(ctx, { connectionId: c.connectionId, confirm: true }), 'fetch bank keys');
    const published = await bank.call('bankHashes');
    assert.equal(fetched.bankKeyHashes.certificateHashes.authentication, published.certificateHashes.authentication);
    assert.equal(fetched.bankKeyHashes.certificateHashes.encryption, published.certificateHashes.encryption);
    assert.equal(fetched.bankKeyHashes.keyHashes.encryption, published.keyHashes.encryption);
    results.push(fetched, must(connectBankChannel(ctx, { connectionId: c.connectionId, confirm: true, confirmBankKeys: true, expectedBankKeyHashes: fetched.bankKeyHashes }), 'pin'));

    // §3 step 7: ZKB offers statements 1 (already bridged) and 2 and 3; one press.
    await bank.call('offer', { containerBase64: container([days[0].xml, days[1].xml, days[2].xml], { dataDescriptor: true }).toString('base64') });
    const s1 = must(syncBankChannel(ctx, { connectionId: c.connectionId, idempotencyKey: 'r0-press-1' }), 'press 1');
    assert.equal(s1.download.outcome, 'downloaded');
    assert.deepEqual(s1.statements.map((s) => [s.position.number, s.outcome]), [[1, 'already_imported'], [2, 'imported'], [3, 'imported']]);
    assert.equal(s1.receipt, 'positive');
    const receipts = await bank.call('receipts');
    assert.deepEqual(receipts.map((r) => r.receiptCode), [0], 'one positive receipt, sent after the commit');
    assert.equal(receipts[0].transactionId, s1.download.transactionId);
    // The second press: the bank has nothing new.
    const s2 = must(syncBankChannel(ctx, { connectionId: c.connectionId, idempotencyKey: 'r0-press-2' }), 'press 2');
    assert.equal(s2.download.outcome, 'no_data');
    const lines = t.store.db.prepare('SELECT COUNT(*) AS n FROM bank_txn WHERE workspace_id = ?').get(t.workspaceId).n;
    assert.equal(lines, 4, 'statement 1 once (bridged), 2 and 3 once each');

    // W11: the genuine initialisation served again to a FRESH wire (a new process) is refused by the core.
    const replayedId = await bank.call('replayLastInit');
    assert.equal(replayedId, s1.download.transactionId);
    const fresh = await attachWire(dir);
    const ctx2 = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'user_1', clock: t.clock, ids: t.ids, ...fresh });
    const files = () => t.store.db.prepare('SELECT COUNT(*) AS n FROM stored_file WHERE workspace_id = ?').get(t.workspaceId).n;
    const logRows = () => t.store.db.prepare('SELECT COUNT(*) AS n FROM ebics_order_log WHERE workspace_id = ?').get(t.workspaceId).n;
    const before = { files: files(), log: logRows() };
    const replay = syncBankChannel(ctx2, { connectionId: c.connectionId, idempotencyKey: 'r0-replay' });
    assert.equal(replay.ok, false, JSON.stringify(replay));
    assert.equal(replay.error, 'untrusted_response');
    assert.equal(replay.download.detail, 'replayed_transaction');
    assert.deepEqual({ files: files(), log: logRows() }, before, 'nothing persisted, no log row');
    assert.deepEqual((await bank.call('receipts')).length, 1, 'no receipt for the replay');
    const statusAfter = must(getBankChannelStatus(ctx2, {}), 'status');
    assert.equal(statusAfter.channels[0].state, 'active');
    assert.equal(statusAfter.channels[0].keystore.state, 'ready', 'the fresh process opened the keystore with the stored passphrase');

    // CUSTODY: no secret number of any key of this connection is anywhere but inside the encrypted keystore.
    results.push(s1, s2, replay, statusAfter);
    const needles = ownKeys.flatMap(custodyNeedles);
    const received = await bank.call('requests');
    assert.ok(received.length >= 6, 'the bank recorded the ceremony and the download');
    const http = await bank.call('http');
    assert.ok(http.length >= received.length, 'every request the bank parsed also arrived as an HTTP request');
    // Controls for the three haystacks the search did not have before (critic r1 F4): each proves the
    // capture looks where it claims to, before anything is concluded from it.
    const heads = http.map((r) => Buffer.from(r.headBase64, 'base64').toString('utf8'));
    assert.ok(heads.every((h) => /^POST \/ebicsweb HTTP\/1\.1\n/.test(h)), 'the request line is recorded');
    assert.ok(heads.every((h) => /\ncontent-type: text\/xml/i.test(h) && /\nhost: localhost:/i.test(h)), 'and the headers as sent');
    process.stderr.write(OUTPUT_CONTROL);
    console.log(OUTPUT_CONTROL.trimEnd());
    assert.equal(output.chunks.filter((c) => c.toString('utf8') === OUTPUT_CONTROL).length, 2, 'stderr and console output are captured');
    const strayFile = join(tmpdir(), 'r0-custody-file-control.txt');
    writeFileSync(strayFile, 'control');
    const wrote = written.slice(writtenBefore);
    assert.ok(wrote.includes(strayFile), 'a file this thread writes is recorded');
    assert.ok(wrote.includes(keystoreFile) || wrote.some((p) => p.startsWith(`${keystoreFile}.tmp-`)), 'the keystore write was seen');
    assert.deepEqual(wrote.filter((p) => !p.startsWith(`${run}/`)), [], 'nothing was written outside the run folder');
    const haystacks = [
      ...databaseHaystacks(t.store.db),
      ...results.map((r, i) => [`verb result ${i}`, Buffer.from(JSON.stringify(r), 'utf8')]),
      ...folderHaystacks(run),
      ...received.map((r) => [`request to the bank: ${r.kind}`, Buffer.from(r.xmlBase64, 'base64')]),
      ...http.flatMap((r, i) => [
        [`http request ${i}: request line and headers`, Buffer.from(r.headBase64, 'base64')],
        [`http request ${i}: raw body`, Buffer.from(r.bodyBase64, 'base64')],
      ]),
      ['stdout and stderr', Buffer.concat(output.chunks)],
    ];
    assert.ok(haystacks.length > 50, 'the search covers the database, the results, the folder, the wire and the output');
    assert.ok(haystacks.some(([label]) => label === keystoreFile), 'the keystore file itself is searched: it is encrypted');
    assert.ok(haystacks.some(([label]) => label === strayFile), 'a file outside the support folder is searched');
    assert.equal(findPrivateKeyBytes(haystacks, needles), null, 'no private key byte outside the keystore');
    // The control: the same search finds a key that IS there, however it is wrapped.
    const pem = ownKeys[1].export({ type: 'pkcs8', format: 'pem' });
    const planted = [
      ['pem in json', Buffer.from(JSON.stringify({ note: pem }), 'utf8')],
      ['pkcs1 der', ownKeys[1].export({ type: 'pkcs1', format: 'der' })],
      ['jwk', Buffer.from(JSON.stringify(ownKeys[1].export({ format: 'jwk' })), 'utf8')],
      ['pem in json in base64', Buffer.from(Buffer.from(JSON.stringify({ note: pem })).toString('base64'), 'utf8')],
      ['der as hex', Buffer.from(ownKeys[1].export({ type: 'pkcs8', format: 'der' }).toString('hex'), 'utf8')],
    ];
    for (const one of planted) assert.equal(findPrivateKeyBytes([one], needles), one[0], `the search finds a planted key: ${one[0]}`);
    // The same key where the three new haystacks look: an HTTP header, the output, a file in temp.
    const b64 = ownKeys[1].export({ type: 'pkcs8', format: 'der' }).toString('base64');
    assert.equal(findPrivateKeyBytes([['header', Buffer.from(`POST /ebicsweb HTTP/1.1\nx-debug: ${b64}`, 'utf8')]], needles), 'header');
    assert.equal(findPrivateKeyBytes([['output', Buffer.from(`debug ${pem}\n`, 'utf8')]], needles), 'output');
    assert.equal(findPrivateKeyBytes([['output, no armour', Buffer.from(`key ${b64}\n`, 'utf8')]], needles), 'output, no armour');
    assert.equal(findPrivateKeyBytes([['hex after text', Buffer.from(`fade ${ownKeys[1].export({ type: 'pkcs8', format: 'der' }).toString('hex')}`, 'utf8')]], needles), 'hex after text');
  } finally {
    output.stop();
    if (priorTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = priorTmp;
    await bank.stop();
    rmSync(run, { recursive: true, force: true });
  }
});

test('R0: a wrong subscriber answers 091002 on both legs, which the core names init_refused', async () => {
  const bank = await startBank();
  const dir = mkdtempSync(join(tmpdir(), 'till-a36-r0b-'));
  try {
    const t = setup();
    const ports = await attachWire(dir);
    const ctx = makeContext(t.store, { workspaceId: t.workspaceId, actor: 'user_1', clock: t.clock, ids: t.ids, ...ports });
    const accountId = must(createBankAccount(t.ctx, { name: 'K', iban: syntheticIban(4712), ledgerAccountId: t.acc('1020'), idempotencyKey: 'r0b-ba' }), 'account').bankAccountId;
    const host = { url: `https://localhost:${bank.port}/ebicsweb`, hostId: SUBSCRIBER.hostId, partnerId: 'PARTNER99', userId: SUBSCRIBER.userId };
    const r = connectBankChannel(ctx, { host, routeBankAccountIds: [accountId], confirm: true, idempotencyKey: 'r0b' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'init_refused');
    assert.deepEqual(r.legs, { ini: '091002', hia: '091002' });
  } finally {
    await bank.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

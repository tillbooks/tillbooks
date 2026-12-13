// The host live-wire seam (host-runtime.ts, D108, D266): how the packaged `till` runtime attaches an
// EBICS wire without the core ever importing one.
//
// The rules this pins. `TILL_EBICS_RUNTIME` unset attaches the wire that ships with TILL, its keystore
// under the support folder, its passphrase made by TILL and kept on the device, and NOTHING is created
// before the first key. `off` attaches no wire (honest degradation, no keystore, no socket). Any other
// value loads that module, with the keystore path the operator names. A misconfigured wire is LOUD,
// never a silent fallback to offline. A keystore whose stored passphrase is gone stays locked: it is
// never opened with a new passphrase and never overwritten with new keys.
//
// The named-module cases run against a FAKE wire (fixtures/fake-ebics-wire.mjs), so they are hermetic
// and offline. The device cases use the passphrase FILE, never a real Keychain
// (`test/api/ebics-keystore-unlock.test.mjs` drives the Keychain store through a fake command).

import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BUNDLED_EBICS_WIRE,
  defaultEbicsKeystorePath,
  deviceUnlockedKeystore,
  resolveEbicsRuntime,
  untrustedDirFor,
} from '../../dist/api/host-runtime.js';
import { devicePassphraseStore } from '../../dist/api/ebics-keystore-unlock.js';
import { makeApiDeps } from '../../dist/api/mcp.js';
import { fileEbicsKeystore } from '../../dist/core/banking/ebics/keystore-file.js';

const FAKE_WIRE = fileURLToPath(new URL('./fixtures/fake-ebics-wire.mjs', import.meta.url));
const KEYSTORE_PATH = join(mkdtempSync(join(tmpdir(), 'till-ebics-')), 'keystore.json');

const ENV_KEYS = [
  'TILL_EBICS_RUNTIME',
  'TILL_EBICS_KEYSTORE_PATH',
  'TILL_EBICS_KEYSTORE_PASSPHRASE',
  'TILL_EBICS_KEYSTORE_UNLOCK',
  'TILL_EBICS_CA_FILE',
  'TILL_SUPPORT_DIR',
];

/** Run `fn` with a clean set of the EBICS env vars, restored afterwards. */
async function withEnv(overrides, fn) {
  const prior = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, overrides);
  try {
    return await fn();
  } finally {
    for (const k of ENV_KEYS) {
      if (prior[k] === undefined) delete process.env[k];
      else process.env[k] = prior[k];
    }
  }
}

/** A fresh install's environment: nothing set but the support folder, the passphrase kept in a file. */
function freshInstall(extra = {}) {
  const supportDir = mkdtempSync(join(tmpdir(), 'till-ebics-fresh-'));
  const env = { TILL_SUPPORT_DIR: supportDir, TILL_EBICS_KEYSTORE_UNLOCK: 'file', ...extra };
  const keystorePath = join(supportDir, 'ebics', 'keystore.v1');
  return { supportDir, env, keystorePath, passFile: `${keystorePath}.pass` };
}

const TRANSPORT_METHODS = ['hostVersions', 'sendKeyLeg', 'fetchBankKeys', 'download', 'acknowledge'];

test('TILL_EBICS_RUNTIME=off attaches no wire at all (honest degrade, no keystore, no recipe)', async () => {
  for (const value of ['off', 'OFF', ' off ']) {
    const ports = await withEnv({ TILL_EBICS_RUNTIME: value }, () => resolveEbicsRuntime());
    assert.deepEqual(ports, {}, `"${value}" means no ports, so the core degrades honestly`);
  }
});

test('D266: with nothing set, the wire that ships with TILL is attached, its keystore under the support folder', async () => {
  const f = freshInstall();
  try {
    const ports = await withEnv(f.env, () => resolveEbicsRuntime());
    assert.equal(ports.recipe.specifier, BUNDLED_EBICS_WIRE);
    assert.match(BUNDLED_EBICS_WIRE, /\/dist\/ebics-wire\/index\.js$/, 'the bundled wire is the build of this package');
    assert.equal(ports.recipe.keystorePath, f.keystorePath);
    assert.equal(defaultEbicsKeystorePath({ TILL_SUPPORT_DIR: f.supportDir }), f.keystorePath);
    assert.deepEqual({ passphrase: ports.recipe.passphrase, unlock: ports.recipe.unlock }, { passphrase: undefined, unlock: 'file' });
    assert.equal(ports.ebicsKeystore.kind, 'file');
    for (const m of TRANSPORT_METHODS) assert.equal(typeof ports.ebicsTransport[m], 'function');
    // A set keystore path moves the file and nothing else.
    const moved = join(f.supportDir, 'elsewhere', 'keys.v1');
    const other = await withEnv({ ...f.env, TILL_EBICS_KEYSTORE_PATH: moved }, () => resolveEbicsRuntime());
    assert.equal(other.recipe.keystorePath, moved);
    assert.equal(other.recipe.specifier, BUNDLED_EBICS_WIRE);
  } finally {
    rmSync(f.supportDir, { recursive: true, force: true });
  }
});

test('D266: nothing is stored before the first key; the passphrase is on the device before the keystore file is', async () => {
  const f = freshInstall();
  try {
    const ports = await withEnv(f.env, () => resolveEbicsRuntime());
    assert.equal(ports.ebicsKeystore.state(), 'ready', 'a fresh store is usable at once');
    assert.equal(ports.ebicsKeystore.publicHashes('ebicskey-none'), null);
    assert.deepEqual(readdirSync(f.supportDir), [], 'reading the state created no folder, no keystore, no passphrase');

    const { keyRef } = ports.ebicsKeystore.generate({ keyLength: 2048 });
    assert.equal(statSync(f.passFile).mode & 0o777, 0o600);
    assert.equal(statSync(f.keystorePath).mode & 0o777, 0o600);
    assert.equal(statSync(join(f.supportDir, 'ebics')).mode & 0o777, 0o700);
    const stored = readFileSync(f.passFile, 'utf8');
    assert.match(stored, /^[A-Za-z0-9_-]{43}\n$/, 'a passphrase TILL made: 32 random bytes');
    assert.equal(readFileSync(f.keystorePath, 'utf8').includes(stored.trim()), false, 'the keystore file does not carry its own passphrase');

    // A restart: the stored passphrase opens the same keys, and is not replaced.
    const again = await withEnv(f.env, () => resolveEbicsRuntime());
    assert.equal(again.ebicsKeystore.state(), 'ready');
    assert.ok(again.ebicsKeystore.publicHashes(keyRef), 'the same keys after a restart');
    again.ebicsKeystore.generate({ keyLength: 2048 });
    assert.equal(readFileSync(f.passFile, 'utf8'), stored, 'a second key keeps the stored passphrase');
    // The passphrase TILL made opens the file directly: it is the keystore's own passphrase, nothing else.
    assert.ok(fileEbicsKeystore(f.keystorePath, () => stored.trim()).publicHashes(keyRef));
  } finally {
    rmSync(f.supportDir, { recursive: true, force: true });
  }
});

test('D266: a keystore whose stored passphrase is gone stays LOCKED: no new passphrase, no new keys over the file', async () => {
  const f = freshInstall();
  try {
    const first = await withEnv(f.env, () => resolveEbicsRuntime());
    first.ebicsKeystore.generate({ keyLength: 2048 });
    const fileBefore = readFileSync(f.keystorePath);
    rmSync(f.passFile);

    const ports = await withEnv(f.env, () => resolveEbicsRuntime());
    assert.equal(ports.ebicsKeystore.state(), 'locked');
    assert.throws(() => ports.ebicsKeystore.generate({ keyLength: 2048 }), /keystore_locked/);
    assert.equal(existsSync(f.passFile), false, 'no passphrase was made for a file it could not open');
    assert.deepEqual(readFileSync(f.keystorePath), fileBefore, 'the keystore file is untouched');
  } finally {
    rmSync(f.supportDir, { recursive: true, force: true });
  }
});

test('D266: two processes that both start fresh cannot lock each other out (the first stored passphrase stands)', async () => {
  const f = freshInstall();
  try {
    const a = await withEnv(f.env, () => resolveEbicsRuntime());
    const b = await withEnv(f.env, () => resolveEbicsRuntime());
    assert.equal(a.ebicsKeystore.state(), 'ready');
    assert.equal(b.ebicsKeystore.state(), 'ready');
    const { keyRef } = a.ebicsKeystore.generate({ keyLength: 2048 });
    const stored = readFileSync(f.passFile, 'utf8');
    // The second process made a passphrase of its own while it was fresh. It drops it, opens the file
    // with the stored one and writes on top of what the first process wrote.
    const second = b.ebicsKeystore.generate({ keyLength: 2048 });
    assert.equal(readFileSync(f.passFile, 'utf8'), stored, "the second process did not replace the first one's passphrase");
    const restarted = await withEnv(f.env, () => resolveEbicsRuntime());
    assert.ok(restarted.ebicsKeystore.publicHashes(keyRef), "the first process's keys still open");
    assert.ok(restarted.ebicsKeystore.publicHashes(second.keyRef), "and so do the second one's, under the same passphrase");
  } finally {
    rmSync(f.supportDir, { recursive: true, force: true });
  }
});

test("D266: the host closes TILL's own ebics folder to other users and leaves a folder the user named as it is (critic r3 R3-1)", async () => {
  // TILL's own folder, there before with a loose mode (an older TILL, a restored backup).
  const own = freshInstall();
  // A keystore file the user put in a folder of their own, which others may list.
  const named = freshInstall();
  const sharedFolder = join(named.supportDir, 'shared');
  const namedKeystore = join(sharedFolder, 'keystore.v1');
  try {
    mkdirSync(join(own.supportDir, 'ebics'), { mode: 0o755 });
    const a = await withEnv(own.env, () => resolveEbicsRuntime());
    a.ebicsKeystore.generate({ keyLength: 2048 });
    assert.equal(statSync(join(own.supportDir, 'ebics')).mode & 0o777, 0o700, "TILL's own folder is closed to other users");

    mkdirSync(sharedFolder, { mode: 0o755 });
    const b = await withEnv({ ...named.env, TILL_EBICS_KEYSTORE_PATH: namedKeystore }, () => resolveEbicsRuntime());
    assert.equal(b.recipe.keystorePath, namedKeystore);
    b.ebicsKeystore.generate({ keyLength: 2048 });
    assert.equal(statSync(sharedFolder).mode & 0o777, 0o755, 'the folder the user named keeps its mode');
    assert.equal(statSync(`${namedKeystore}.pass`).mode & 0o777, 0o600, 'the passphrase file is this user only');
    assert.equal(statSync(namedKeystore).mode & 0o777, 0o600);
  } finally {
    rmSync(own.supportDir, { recursive: true, force: true });
    rmSync(named.supportDir, { recursive: true, force: true });
  }
});

test('D266: a long-running process sees the keys another process made after it started (the agent host beside the Studio)', async () => {
  const f = freshInstall();
  try {
    // The agent host reads the status first, before any bank is connected: a fresh, open store.
    const agentHost = await withEnv(f.env, () => resolveEbicsRuntime());
    assert.equal(agentHost.ebicsKeystore.state(), 'ready');
    // The person connects the bank in the Studio, which is another process on the same folder.
    const studio = await withEnv(f.env, () => resolveEbicsRuntime());
    const { keyRef } = studio.ebicsKeystore.generate({ keyLength: 2048 });
    assert.equal(agentHost.ebicsKeystore.state(), 'ready');
    assert.ok(agentHost.ebicsKeystore.publicHashes(keyRef), 'the agent host sees the key without a restart');
    assert.ok(agentHost.ebicsKeystore.sign({ keyRef, purpose: 'authentication', data: Buffer.from('x') }), 'and can sign a fetch with it');
    // The Studio retires the connection: the agent host stops serving the key it had read.
    studio.ebicsKeystore.destroy(keyRef);
    assert.equal(agentHost.ebicsKeystore.publicHashes(keyRef), null);
    assert.equal(agentHost.ebicsKeystore.sign({ keyRef, purpose: 'authentication', data: Buffer.from('x') }), null);
  } finally {
    rmSync(f.supportDir, { recursive: true, force: true });
  }
});

test('D266: a bank connected and retired in another process does not strand this one: one refusal, then its own keys (critic r2 N1)', async () => {
  const f = freshInstall();
  try {
    // The agent host reads the status while nothing is stored: it holds a passphrase of its own, in memory.
    const agentHost = await withEnv(f.env, () => resolveEbicsRuntime());
    assert.equal(agentHost.ebicsKeystore.state(), 'ready');
    // The Studio connects a bank (its passphrase is stored) and retires it (the keystore file is gone).
    const studio = await withEnv(f.env, () => resolveEbicsRuntime());
    const gone = studio.ebicsKeystore.generate({ keyLength: 2048 });
    const stored = readFileSync(f.passFile, 'utf8');
    studio.ebicsKeystore.destroy(gone.keyRef);
    assert.equal(existsSync(f.keystorePath), false);
    // The agent host: its own passphrase lost, so this attempt is refused and nothing is written.
    assert.throws(() => agentHost.ebicsKeystore.generate({ keyLength: 2048 }), /keystore_changed_elsewhere/);
    assert.equal(existsSync(f.keystorePath), false);
    // And the one after it works, under the passphrase that is stored.
    const { keyRef } = agentHost.ebicsKeystore.generate({ keyLength: 2048 });
    assert.equal(readFileSync(f.passFile, 'utf8'), stored, 'the stored passphrase was not replaced');
    const restarted = await withEnv(f.env, () => resolveEbicsRuntime());
    assert.ok(restarted.ebicsKeystore.publicHashes(keyRef), 'a fresh process opens the keys with the stored passphrase');
  } finally {
    rmSync(f.supportDir, { recursive: true, force: true });
  }
});

test('D266: two processes that store their first passphrase at the same moment: the second is refused, nothing is replaced', () => {
  const f = freshInstall();
  try {
    // The one window left: both read "nothing stored", then both try to store. The second create finds
    // the first one's passphrase and refuses before it makes a key.
    const real = devicePassphraseStore('file', f.keystorePath);
    let raced = false;
    const racing = {
      mode: real.mode,
      read: () => real.read(),
      create(passphrase) {
        if (!raced) {
          raced = true;
          real.create('k'.repeat(passphrase.length));
        }
        return real.create(passphrase);
      },
    };
    const b = deviceUnlockedKeystore(f.keystorePath, racing);
    assert.equal(b.state(), 'ready');
    assert.throws(() => b.generate({ keyLength: 2048 }), /keystore_changed_elsewhere/);
    assert.equal(real.read(), 'k'.repeat(real.read().length), "the first process's passphrase stands");
    assert.equal(existsSync(f.keystorePath), false, 'no keystore file was written under a passphrase that was not stored');
    // The refusal is not a dead end (critic r2 N1): the process took the stored passphrase, so the
    // next attempt writes under it and a fresh process opens the result.
    const again = b.generate({ keyLength: 2048 });
    assert.equal(real.read(), 'k'.repeat(real.read().length), 'still the first passphrase');
    assert.ok(fileEbicsKeystore(f.keystorePath, () => real.read()).publicHashes(again.keyRef), 'the keystore opens with the stored passphrase');
  } finally {
    rmSync(f.supportDir, { recursive: true, force: true });
  }
});

test('D266: TILL_EBICS_KEYSTORE_PASSPHRASE wins over the device: nothing is stored beside the keystore', async () => {
  const f = freshInstall({ TILL_EBICS_KEYSTORE_PASSPHRASE: 'operator-kept-secret' });
  try {
    const ports = await withEnv(f.env, async () => {
      const p = await resolveEbicsRuntime();
      assert.equal(process.env.TILL_EBICS_KEYSTORE_PASSPHRASE, undefined, 'read once, then gone from the environment');
      return p;
    });
    assert.deepEqual({ passphrase: ports.recipe.passphrase, unlock: ports.recipe.unlock }, { passphrase: 'operator-kept-secret', unlock: undefined });
    const { keyRef } = ports.ebicsKeystore.generate({ keyLength: 2048 });
    assert.equal(existsSync(f.passFile), false);
    assert.ok(fileEbicsKeystore(f.keystorePath, () => 'operator-kept-secret').publicHashes(keyRef));
  } finally {
    rmSync(f.supportDir, { recursive: true, force: true });
  }
});

test('D266: TILL_EBICS_KEYSTORE_UNLOCK=env stores nothing and stays locked without a passphrase; an unknown value is refused', async () => {
  const f = freshInstall({ TILL_EBICS_KEYSTORE_UNLOCK: 'env' });
  try {
    const ports = await withEnv(f.env, () => resolveEbicsRuntime());
    assert.equal(ports.recipe.unlock, undefined);
    assert.equal(ports.ebicsKeystore.state(), 'locked');
    assert.throws(() => ports.ebicsKeystore.generate({ keyLength: 2048 }), /keystore_locked/);
    assert.deepEqual(readdirSync(f.supportDir), []);
    await withEnv({ ...f.env, TILL_EBICS_KEYSTORE_UNLOCK: 'keyring' }, async () => {
      await assert.rejects(() => resolveEbicsRuntime(), /TILL_EBICS_KEYSTORE_UNLOCK is "keyring"/);
    });
  } finally {
    rmSync(f.supportDir, { recursive: true, force: true });
  }
});

test('a wire module the operator names keeps the old default: no passphrase in the environment means locked, nothing stored', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-ebics-named-'));
  const path = join(dir, 'ks.json');
  const ports = await withEnv({ TILL_EBICS_RUNTIME: FAKE_WIRE, TILL_EBICS_KEYSTORE_PATH: path }, () => resolveEbicsRuntime());
  assert.equal(ports.recipe.specifier, FAKE_WIRE);
  assert.equal(ports.recipe.unlock, undefined);
  assert.equal(ports.ebicsKeystore.state(), 'locked');
  assert.deepEqual(readdirSync(dir), []);
});

test('with the runtime set, it builds the keystore, loads the module, and composes a full transport', async () => {
  const ports = await withEnv(
    { TILL_EBICS_RUNTIME: FAKE_WIRE, TILL_EBICS_KEYSTORE_PATH: KEYSTORE_PATH },
    () => resolveEbicsRuntime(),
  );
  assert.ok(ports.ebicsKeystore, 'a keystore port is returned');
  assert.equal(ports.ebicsKeystore.kind, 'file', 'it is the core file keystore, not an in-memory stub');
  assert.ok(ports.ebicsTransport, 'a transport port is returned');
  for (const m of TRANSPORT_METHODS) {
    assert.equal(typeof ports.ebicsTransport[m], 'function', `the composed transport exposes ${m}()`);
  }
  // A36 D-A36.11, D-A36.12: download only. The composed transport has no upload and no SPR.
  assert.equal('upload' in ports.ebicsTransport, false);
  assert.equal('suspend' in ports.ebicsTransport, false);
});

test('the composed fetchBankKeys keeps EVERY hash the wire returns: SPKI, certificate and classic key hashes (W2)', async () => {
  const ports = await withEnv(
    { TILL_EBICS_RUNTIME: FAKE_WIRE, TILL_EBICS_KEYSTORE_PATH: KEYSTORE_PATH },
    () => resolveEbicsRuntime(),
  );
  const conn = { hostUrl: 'https://x/', hostId: 'H', partnerId: 'P', userIdEbics: 'U', protocolVersion: 'H005', keyRef: 'k' };
  const res = ports.ebicsTransport.fetchBankKeys({ connection: conn });
  assert.equal(res.ok, true);
  // Banks publish X002 + E002 on HPB, never an ES key: electronicSignature is carried as ''. The
  // certificate hashes are what a person compares against the bank's published sheet; the wire's pin
  // gate compares every hash the pin holds, so dropping them would pin less than the person reviewed.
  assert.deepEqual(res.bankKeyHashes, {
    electronicSignature: '',
    authentication: 'auth-fingerprint',
    encryption: 'enc-fingerprint',
    keyHashes: { authentication: 'auth-key-hash', encryption: 'enc-key-hash' },
    certificateHashes: { authentication: 'auth-cert-hash', encryption: 'enc-cert-hash' },
  });
});

test('the wire receives the core keystore (custody stays in the core, never the wire)', async () => {
  const fixture = await import(FAKE_WIRE);
  fixture.calls.wire.length = 0;
  const ports = await withEnv(
    { TILL_EBICS_RUNTIME: FAKE_WIRE, TILL_EBICS_KEYSTORE_PATH: KEYSTORE_PATH },
    () => resolveEbicsRuntime(),
  );
  assert.equal(fixture.calls.wire.length, 1, 'createEbicsWire was called exactly once');
  assert.equal(fixture.calls.wire[0].keystore, ports.ebicsKeystore, 'the SAME core keystore is handed to the wire');
  // W2: the untrusted-bytes folder sits beside the keystore file, never inside E00, SQLite or a backup.
  assert.equal(fixture.calls.wire[0].untrustedDir, `${KEYSTORE_PATH}.untrusted`);
  assert.equal(untrustedDirFor(KEYSTORE_PATH), `${KEYSTORE_PATH}.untrusted`);
});

/** A stub wire module as a data: URL, exporting `WIRE_CONTRACT_VERSION` as `versionSource` (or not at all). */
function stubModule(versionSource) {
  const body =
    (versionSource === undefined ? '' : `export const WIRE_CONTRACT_VERSION = ${versionSource};`) +
    'export function createEbicsWire() { return () => ({ ok: true, responseBase64: "" }); }' +
    'export function createEbicsTransport(o) { return { wire: o.wire, fetchBankKeys() { return { ok: false, reason: "stub" }; } }; }';
  return `data:text/javascript,${encodeURIComponent(body)}`;
}

test('W2: the host refuses the wire module unless WIRE_CONTRACT_VERSION === 2 (missing, 1, 3 and the string "2" all throw)', async () => {
  for (const [label, source] of [['missing', undefined], ['1', '1'], ['3', '3'], ["'2'", "'2'"]]) {
    await withEnv({ TILL_EBICS_RUNTIME: stubModule(source), TILL_EBICS_KEYSTORE_PATH: KEYSTORE_PATH }, async () => {
      await assert.rejects(() => resolveEbicsRuntime(), /wire contract/, `a module declaring ${label} is refused at boot`);
    });
  }
  const ports = await withEnv({ TILL_EBICS_RUNTIME: stubModule('2'), TILL_EBICS_KEYSTORE_PATH: KEYSTORE_PATH }, () => resolveEbicsRuntime());
  assert.ok(ports.ebicsTransport && ports.ebicsKeystore, 'exactly 2 loads');
});

test('the keystore passphrase is deleted from the environment once the keystore is unlocked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-ebics-env-'));
  const path = join(dir, 'ks.json');
  await withEnv({ TILL_EBICS_RUNTIME: FAKE_WIRE, TILL_EBICS_KEYSTORE_PATH: path, TILL_EBICS_KEYSTORE_PASSPHRASE: 'launcher-secret' }, async () => {
    const ports = await resolveEbicsRuntime();
    assert.equal(ports.ebicsKeystore.state(), 'ready', 'unlocked with it');
    assert.equal(process.env.TILL_EBICS_KEYSTORE_PASSPHRASE, undefined, 'and gone from process.env for later child processes');
  });
});

test('a named wire module with NO keystore path is a LOUD failure, not a silent offline fallback', async () => {
  await withEnv({ TILL_EBICS_RUNTIME: FAKE_WIRE }, async () => {
    await assert.rejects(() => resolveEbicsRuntime(), /TILL_EBICS_KEYSTORE_PATH is not/);
  });
});

test('a runtime module that does not export the wire contract is rejected loudly', async () => {
  // Point at a module that exists but lacks createEbicsWire/createEbicsTransport (this test file).
  const notAWire = fileURLToPath(import.meta.url);
  await withEnv(
    { TILL_EBICS_RUNTIME: notAWire, TILL_EBICS_KEYSTORE_PATH: KEYSTORE_PATH },
    async () => {
      await assert.rejects(() => resolveEbicsRuntime(), /not a compatible EBICS wire build/);
    },
  );
});

test('an unresolvable runtime module is a loud failure naming the specifier', async () => {
  await withEnv(
    { TILL_EBICS_RUNTIME: '/no/such/ebics-wire.js', TILL_EBICS_KEYSTORE_PATH: KEYSTORE_PATH },
    async () => {
      await assert.rejects(() => resolveEbicsRuntime(), /Failed to load the EBICS wire module/);
    },
  );
});

test('a wrong keystore passphrase is a LOUD boot failure (never mints keys, never silent-offline)', async () => {
  // Seed a REAL passphrase-encrypted keystore, then boot the runtime with the wrong passphrase.
  const dir = mkdtempSync(join(tmpdir(), 'till-ebics-pass-'));
  const path = join(dir, 'ks.json');
  const seed = fileEbicsKeystore(path, () => 'correct-horse');
  seed.generate({ keyLength: 2048 });

  await withEnv(
    { TILL_EBICS_RUNTIME: FAKE_WIRE, TILL_EBICS_KEYSTORE_PATH: path, TILL_EBICS_KEYSTORE_PASSPHRASE: 'wrong' },
    async () => {
      await assert.rejects(() => resolveEbicsRuntime(), /wrong passphrase/);
    },
  );
  // The correct passphrase opens it, proving the throw was the passphrase and not the file.
  const ports = await withEnv(
    { TILL_EBICS_RUNTIME: FAKE_WIRE, TILL_EBICS_KEYSTORE_PATH: path, TILL_EBICS_KEYSTORE_PASSPHRASE: 'correct-horse' },
    () => resolveEbicsRuntime(),
  );
  assert.ok(ports.ebicsKeystore, 'the correct passphrase opens the same file');
});

test('makeApiDeps carries the host ports through to ApiDeps (so ctxOf can reach the A33 verbs)', async () => {
  const ports = await withEnv(
    { TILL_EBICS_RUNTIME: FAKE_WIRE, TILL_EBICS_KEYSTORE_PATH: KEYSTORE_PATH },
    () => resolveEbicsRuntime(),
  );
  const { deps, store } = makeApiDeps(undefined, ports);
  try {
    assert.equal(deps.ebicsTransport, ports.ebicsTransport, 'the transport reaches ApiDeps');
    assert.equal(deps.ebicsKeystore, ports.ebicsKeystore, 'the keystore reaches ApiDeps');
  } finally {
    store.close();
  }
});

test('makeApiDeps with no host ports leaves the EBICS members ABSENT (honest degradation default)', () => {
  const { deps, store } = makeApiDeps();
  try {
    assert.equal('ebicsTransport' in deps, false, 'absent, not an explicit undefined');
    assert.equal('ebicsKeystore' in deps, false);
  } finally {
    store.close();
  }
});

// Where the EBICS keystore passphrase is kept on the device (ebics-keystore-unlock.ts, D266).
//
// The rules this pins: the unlock setting picks the place and refuses what it does not know; a stored
// passphrase is never overwritten (create only); the Keychain write carries the passphrase on stdin,
// never on the command line; a Keychain that does not answer reads as a locked keystore, never as a
// fresh one. The Keychain is a FAKE command here: no suite touches a real Keychain.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  devicePassphraseStore,
  EBICS_KEYCHAIN_SERVICE,
  generateKeystorePassphrase,
  keychainAccountFor,
  passphraseFileFor,
  resolveUnlockMode,
  SECURITY_BIN,
} from '../../dist/api/ebics-keystore-unlock.js';
import { deviceUnlockedKeystore } from '../../dist/api/host-runtime.js';

/** A stand-in for `/usr/bin/security`: an in-memory Keychain that records every call it receives. */
function fakeSecurity({ answers = true } = {}) {
  const items = new Map();
  const calls = [];
  const run = (args, input) => {
    calls.push({ args, input });
    if (!answers) return { status: 36, stdout: '' };
    if (args[0] === 'find-generic-password') {
      const key = `${args[args.indexOf('-s') + 1]}|${args[args.indexOf('-a') + 1]}`;
      return items.has(key) ? { status: 0, stdout: `${items.get(key)}\n` } : { status: 44, stdout: '' };
    }
    if (args[0] === '-i') {
      const m = /^add-generic-password( -U)? -a "([^"]+)" -s "([^"]+)" -l "[^"]+" -w "([^"]+)"\n$/.exec(input ?? '');
      if (m === null) return { status: 2, stdout: '' };
      const key = `${m[3]}|${m[2]}`;
      if (items.has(key) && m[1] === undefined) return { status: 45, stdout: '' };
      items.set(key, m[4]);
      return { status: 0, stdout: '' };
    }
    return { status: 2, stdout: '' };
  };
  return { run, items, calls };
}

test('the unlock setting: the device default per platform, the old default for a named wire, unknown values refused', () => {
  const pick = (raw, external, platform) => resolveUnlockMode(raw, { external, platform });
  assert.equal(pick(undefined, false, 'darwin'), 'keychain');
  assert.equal(pick(undefined, false, 'linux'), 'file');
  assert.equal(pick(undefined, false, 'win32'), 'file');
  assert.equal(pick('', false, 'linux'), 'file');
  assert.equal(pick(undefined, true, 'darwin'), 'env', 'a wire the operator names keeps the behaviour before D266');
  assert.equal(pick('device', true, 'darwin'), 'keychain');
  assert.equal(pick(' File ', false, 'darwin'), 'file');
  assert.equal(pick('env', false, 'darwin'), 'env');
  assert.equal(pick('keychain', false, 'darwin'), 'keychain');
  assert.throws(() => pick('keychain', false, 'linux'), /needs macOS/);
  assert.throws(() => pick('vault', false, 'linux'), /takes "device", "keychain", "file" or "env"/);
});

test('a passphrase TILL makes is 32 random bytes, different every time', () => {
  const a = generateKeystorePassphrase();
  const b = generateKeystorePassphrase();
  assert.match(a, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(a, 'base64url').length, 32);
  assert.notEqual(a, b);
});

test('the file store: created for this user only, create-only, and an empty leftover is not a passphrase', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-ebics-unlock-'));
  try {
    const keystorePath = join(dir, 'ebics', 'keystore.v1');
    const store = devicePassphraseStore('file', keystorePath);
    assert.equal(store.read(), null);
    const first = generateKeystorePassphrase();
    assert.equal(store.create(first), 'created');
    assert.equal(passphraseFileFor(keystorePath), `${keystorePath}.pass`);
    assert.equal(statSync(`${keystorePath}.pass`).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, 'ebics')).mode & 0o777, 0o700);
    assert.equal(store.read(), first);
    assert.equal(store.create(generateKeystorePassphrase()), 'exists');
    assert.equal(store.read(), first, 'a stored passphrase is never overwritten');

    // A write that was cut off before its first byte left an empty file: it is filled, not treated as stored.
    const cut = join(dir, 'cut', 'keystore.v1');
    const cutStore = devicePassphraseStore('file', cut);
    cutStore.create(first);
    writeFileSync(`${cut}.pass`, '');
    assert.equal(cutStore.read(), null);
    const second = generateKeystorePassphrase();
    assert.equal(cutStore.create(second), 'created');
    assert.equal(readFileSync(`${cut}.pass`, 'utf8'), `${second}\n`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the file store: an empty leftover with a loose mode in a loose folder ends up readable by this user only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-ebics-unlock-'));
  try {
    const folder = join(dir, 'ebics');
    const keystorePath = join(folder, 'keystore.v1');
    mkdirSync(folder, { mode: 0o755 });
    writeFileSync(`${keystorePath}.pass`, '', { mode: 0o644 });
    // `tightenFolder`: what the host passes for TILL's own `ebics` folder.
    const store = devicePassphraseStore('file', keystorePath, { tightenFolder: true });
    const passphrase = generateKeystorePassphrase();
    assert.equal(store.create(passphrase), 'created');
    assert.equal(store.read(), passphrase);
    assert.equal(statSync(`${keystorePath}.pass`).mode & 0o777, 0o600, 'the leftover did not keep its mode');
    assert.equal(statSync(folder).mode & 0o777, 0o700, 'the folder that was already there is closed to others');
    assert.deepEqual(readdirSync(folder), ['keystore.v1.pass'], 'nothing is left beside it');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the file store: a folder the user chose keeps its mode; the passphrase file is still this user only (critic r2 N3)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-ebics-unlock-'));
  try {
    // TILL_EBICS_KEYSTORE_PATH may name a file in the home folder or in a shared one.
    const folder = join(dir, 'shared');
    mkdirSync(folder, { mode: 0o755 });
    const keystorePath = join(folder, 'keystore.v1');
    const store = devicePassphraseStore('file', keystorePath);
    assert.equal(store.create(generateKeystorePassphrase()), 'created');
    assert.equal(statSync(folder).mode & 0o777, 0o755, 'the folder is left as the user made it');
    assert.equal(statSync(`${keystorePath}.pass`).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the file store: a passphrase another process writes into the leftover at that moment is put back, never deleted (critic r2 N4)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-ebics-unlock-'));
  const realRename = fs.renameSync;
  try {
    const folder = join(dir, 'ebics');
    const keystorePath = join(folder, 'keystore.v1');
    const passFile = `${keystorePath}.pass`;
    mkdirSync(folder, { mode: 0o700 });
    writeFileSync(passFile, '', { mode: 0o600 });
    const theirs = generateKeystorePassphrase();
    // The other process fills the empty file after this one looked at it and before it moves it aside.
    let moved = 0;
    fs.renameSync = (from, to) => {
      if (from === passFile) {
        moved += 1;
        writeFileSync(passFile, `${theirs}\n`);
      }
      return realRename(from, to);
    };
    syncBuiltinESMExports();
    const store = devicePassphraseStore('file', keystorePath);
    assert.equal(store.create(generateKeystorePassphrase()), 'exists');
    assert.equal(moved, 1, 'the control: the move-aside ran and the other write landed inside it');
    assert.equal(store.read(), theirs, "the other process's passphrase is back in place");
    assert.deepEqual(readdirSync(folder), ['keystore.v1.pass'], 'and nothing is left beside it');
  } finally {
    fs.renameSync = realRename;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the file store: a passphrase file that is a symlink is refused, and nothing is written through it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-ebics-unlock-'));
  try {
    const keystorePath = join(dir, 'keystore.v1');
    const target = join(dir, 'elsewhere.txt');
    writeFileSync(target, '', { mode: 0o644 });
    symlinkSync(target, `${keystorePath}.pass`);
    const store = devicePassphraseStore('file', keystorePath);
    assert.throws(() => store.create(generateKeystorePassphrase()), /not a regular file/);
    assert.equal(readFileSync(target, 'utf8'), '', 'the file the link points to holds no passphrase');
    // With the device store: no key is made when the passphrase cannot be stored.
    const keystore = deviceUnlockedKeystore(keystorePath, store);
    assert.throws(() => keystore.generate({ keyLength: 2048 }), /not a regular file/);
    assert.equal(existsSync(keystorePath), false);
    assert.equal(readFileSync(target, 'utf8'), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the Keychain command is run by its absolute path, never looked up in PATH', () => {
  assert.equal(SECURITY_BIN, '/usr/bin/security');
  const built = readFileSync(new URL('../../dist/api/ebics-keystore-unlock.js', import.meta.url), 'utf8');
  assert.match(built, /spawnSync\(SECURITY_BIN,/);
  assert.doesNotMatch(built, /spawnSync\(['"`]/, 'no command name that PATH would resolve');
});

test('the Keychain store: one item per keystore file, the passphrase on stdin only, never overwritten', () => {
  const fake = fakeSecurity();
  const keystorePath = '/Users/some one/Library/TILL "books"/ebics/keystore.v1';
  const store = devicePassphraseStore('keychain', keystorePath, { security: fake.run });
  assert.equal(store.read(), null);
  const passphrase = generateKeystorePassphrase();
  assert.equal(store.create(passphrase), 'created');
  assert.equal(store.read(), passphrase);

  const account = keychainAccountFor(keystorePath);
  assert.match(account, /^keystore-[0-9a-f]{32}$/, 'the account is a digest: any path is safe to pass on');
  assert.notEqual(account, keychainAccountFor(`${keystorePath}.other`), 'another keystore file has its own item');
  assert.deepEqual([...fake.items.keys()], [`${EBICS_KEYCHAIN_SERVICE}|${account}`]);
  for (const call of fake.calls) {
    assert.equal(call.args.join(' ').includes(passphrase), false, 'the passphrase is never an argument (a process list would show it)');
    assert.equal(call.args.join(' ').includes(keystorePath), false);
  }
  const write = fake.calls.find((c) => c.args[0] === '-i');
  assert.deepEqual(write.args, ['-i']);
  assert.equal(write.input.includes(` -w "${passphrase}"`), true, 'it travels on stdin');
  assert.equal(/ -U /.test(write.input), false, 'no update flag: an item that is there is left alone');

  assert.equal(store.create(generateKeystorePassphrase()), 'exists');
  assert.equal(store.read(), passphrase, 'a stored passphrase is never overwritten');
  assert.throws(() => store.create('has "quotes" and spaces'), /shape the Keychain command cannot carry/);
});

test('a Keychain that does not answer is an error on read, and a locked keystore: never a fresh one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-ebics-unlock-'));
  try {
    const keystorePath = join(dir, 'keystore.v1');
    const dead = fakeSecurity({ answers: false });
    const store = devicePassphraseStore('keychain', keystorePath, { security: dead.run });
    assert.throws(() => store.read(), /Keychain did not answer/);
    const keystore = deviceUnlockedKeystore(keystorePath, store);
    assert.equal(keystore.state(), 'locked');
    assert.throws(() => keystore.generate({ keyLength: 2048 }), /keystore_locked/);
    assert.equal(existsSync(keystorePath), false, 'no key was written under a passphrase that could not be kept');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('with the Keychain: nothing stored before the first key, then the passphrase is stored BEFORE the keystore file exists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-ebics-unlock-'));
  try {
    const keystorePath = join(dir, 'keystore.v1');
    const fake = fakeSecurity();
    // The store sees whether the keystore file exists at the moment the passphrase is written.
    const order = [];
    const run = (args, input) => {
      if (args[0] === '-i') order.push(existsSync(keystorePath) ? 'keystore-first' : 'passphrase-first');
      return fake.run(args, input);
    };
    const keystore = deviceUnlockedKeystore(keystorePath, devicePassphraseStore('keychain', keystorePath, { security: run }));
    assert.equal(keystore.state(), 'ready');
    assert.equal(fake.items.size, 0, 'reading the state stored nothing');
    const { keyRef } = keystore.generate({ keyLength: 2048 });
    assert.deepEqual(order, ['passphrase-first']);
    assert.equal(fake.items.size, 1);
    keystore.generate({ keyLength: 2048 });
    assert.deepEqual(order, ['passphrase-first'], 'the passphrase is written once');

    // A restart with the same Keychain opens the keys; a restart WITHOUT the item is locked.
    const restarted = deviceUnlockedKeystore(keystorePath, devicePassphraseStore('keychain', keystorePath, { security: fake.run }));
    assert.ok(restarted.publicHashes(keyRef));
    const elsewhere = deviceUnlockedKeystore(keystorePath, devicePassphraseStore('keychain', keystorePath, { security: fakeSecurity().run }));
    assert.equal(elsewhere.state(), 'locked', 'a keystore file copied to a machine without its Keychain item');
    assert.equal(elsewhere.publicHashes(keyRef), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a passphrase that cannot be stored means no key is generated (the store fails before the keystore file exists)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-ebics-unlock-'));
  try {
    const keystorePath = join(dir, 'keystore.v1');
    const fake = fakeSecurity();
    // Reads answer "not found"; the write is refused (a Keychain that is read-only for this process).
    const run = (args, input) => (args[0] === '-i' ? { status: 1, stdout: '' } : fake.run(args, input));
    const keystore = deviceUnlockedKeystore(keystorePath, devicePassphraseStore('keychain', keystorePath, { security: run }));
    assert.equal(keystore.state(), 'ready');
    assert.throws(() => keystore.generate({ keyLength: 2048 }), /Keychain did not keep the passphrase/);
    assert.equal(existsSync(keystorePath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

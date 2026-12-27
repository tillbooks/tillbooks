/**
 * ONE ANSWER to "is this the same ledger file?" (`src/core/landscape/ledgerIdentity.ts`), and the acts that lose books
 * without it: a new environment on another one's file, and `env_reset`, `env_delete` or a copy that replaces a ledger
 * another environment shares or the session has open. A path's text answers none of these.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { compareLedgerFiles, ledgerAbsent } from '../../dist/core/landscape/index.js';
import { certainlyOutside } from '../../dist/core/landscape/ledgerIdentity.js';
import { books, foldsCase, key, must, refused, run, world } from './shared-ledger-support.mjs';

const NFC = 'Bücher'.normalize('NFC');
const NFD = 'Bücher'.normalize('NFD');
const asRoot = process.getuid?.() === 0;

function folder(act) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'till-ident-')));
  try {
    return act(dir, (name) => {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), 'x');
      return join(dir, name);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Run with `node:fs` functions replaced, for the disks this machine does not have. */
function withFs(replaced, act) {
  const kept = Object.fromEntries(Object.keys(replaced).map((k) => [k, fs[k]]));
  Object.assign(fs, replaced);
  syncBuiltinESMExports();
  try {
    return act();
  } finally {
    Object.assign(fs, kept);
    syncBuiltinESMExports();
  }
}

// --- the answer itself ----------------------------------------------------------------------------------------------

test('files that are there: one file by a linked folder, a hard link or another spelling is the same; two files are not', () => {
  folder((dir, make) => {
    const a = make('a/till.db');
    const b = make('b/till.db');
    symlinkSync(join(dir, 'a'), join(dir, 'link'));
    linkSync(a, join(dir, 'hard.db'));
    assert.equal(compareLedgerFiles(a, a), 'same');
    assert.equal(compareLedgerFiles(a, join(dir, 'link', 'till.db')), 'same');
    assert.equal(compareLedgerFiles(a, join(dir, 'hard.db')), 'same');
    assert.equal(compareLedgerFiles(a, b), 'different');
    assert.equal(compareLedgerFiles(a, join(dir, 'A', 'till.db')), foldsCase(dir) ? 'same' : 'different');
    assert.equal(compareLedgerFiles(':memory:', ':memory:'), 'different', 'two in-memory books are two books');
  });
});

test('files that are not there yet: judged by where they would be made; a missing ledger is absent, never unknown', () => {
  folder((dir, make) => {
    const a = make('a/till.db');
    mkdirSync(join(dir, 'real'));
    symlinkSync(join(dir, 'real'), join(dir, 'link'));
    symlinkSync(join(dir, 'later', 'till.db'), join(dir, 'dangling.db'));
    assert.equal(compareLedgerFiles(a, join(dir, 'none', 'till.db')), 'different', 'one is there, the other names nothing');
    assert.equal(compareLedgerFiles(join(dir, 'x', 'till.db'), join(dir, 'y', 'till.db')), 'different');
    assert.equal(compareLedgerFiles(join(dir, 'real', 'till.db'), join(dir, 'link', 'till.db')), 'same');
    assert.equal(compareLedgerFiles(join(dir, 'real', 'n', 'till.db'), join(dir, 'link', 'n', 'till.db')), 'same');
    assert.equal(compareLedgerFiles(join(dir, 'dangling.db'), join(dir, 'later', 'till.db')), 'same', 'a link to a file not made yet');
    const folds = foldsCase(dir);
    assert.equal(compareLedgerFiles(join(dir, 'develop', 'till.db'), join(dir, 'Develop', 'till.db')), folds ? 'same' : 'different', 'letter case, both missing');
    assert.notEqual(compareLedgerFiles(join(dir, NFC, 'till.db'), join(dir, NFD, 'till.db')), 'different', 'Unicode form, both missing');
    assert.equal(ledgerAbsent(join(dir, 'x', 'till.db')), true);
    assert.equal(ledgerAbsent(a), false);
  });
});

test('a disk that tells letter case apart keeps `develop` and `Develop` two environments', () => {
  folder((dir) => {
    // Simulated where the disk folds: a name answers only in the spelling its folder lists.
    const exact = (real) => (path, ...rest) => {
      if (String(path).startsWith(dir + '/') && !fs.readdirSync(dirname(path)).includes(basename(path))) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return real(path, ...rest);
    };
    writeFileSync(join(dir, 'environments.json'), '{}');
    const answer = withFs({ statSync: exact(fs.statSync), lstatSync: exact(fs.lstatSync) }, () => compareLedgerFiles(join(dir, 'develop', 'till.db'), join(dir, 'Develop', 'till.db')));
    assert.equal(answer, 'different');
  });
});

test('a ledger nobody may look at is unknown, not different and not absent', { skip: asRoot && 'root may look everywhere' }, () => {
  folder((dir, make) => {
    const a = make('a/till.db');
    const locked = make('locked/till.db');
    chmodSync(join(dir, 'locked'), 0o000);
    try {
      assert.equal(compareLedgerFiles(a, locked), 'unknown');
      assert.equal(compareLedgerFiles(join(dir, 'x', 'till.db'), locked), 'unknown', 'a missing file against it too');
      assert.equal(ledgerAbsent(locked), false);
      assert.equal(compareLedgerFiles(locked, locked), 'same', 'the same words are the same file');
    } finally {
      chmodSync(join(dir, 'locked'), 0o700);
    }
  });
});

test('device and inode 0 are no identity: two files on such a disk are two files', () => {
  folder((dir, make) => {
    const a = make('a/till.db');
    const b = make('b/till.db');
    symlinkSync(join(dir, 'a'), join(dir, 'link'));
    const stat = fs.statSync;
    const none = (path, options) => Object.assign(Object.create(Object.getPrototypeOf(stat(path, options))), stat(path, options), { dev: 0n, ino: 0n });
    withFs({ statSync: none }, () => {
      assert.equal(compareLedgerFiles(a, b), 'different');
      assert.equal(compareLedgerFiles(a, join(dir, 'link', 'till.db')), 'same', 'the real name still tells');
    });
  });
});

// --- a new environment (repair 2) -------------------------------------------------------------------------------------

const create = (w, policy, input, confirmed) =>
  run(w.deps, 'studio', 'env_create', {
    workspaceId: w.a,
    tierRank: 20,
    ...(policy === 'copy' ? { policy, source: 'main', sanitize: 'raw' } : { policy, seed: 'minimal' }),
    ...input,
    confirmed,
    idempotencyKey: key('new'),
  });

for (const policy of ['synthetic', 'copy']) {
  test(`env_create policy=${policy}: another environment's ledger by a linked folder is refused before that ledger exists`, () => {
    const w = world();
    try {
      w.empty('leer');
      mkdirSync(join(w.envs, 'develop'), { recursive: true });
      symlinkSync(join(w.envs, 'develop'), join(w.envs, 'lnk'));
      for (const confirmed of [false, true]) {
        const r = refused(create(w, policy, { name: 'neu', dbPath: join(w.envs, 'lnk', 'till.db') }, confirmed), 'data_root_collision', `confirmed ${confirmed}`);
        assert.equal(r.collidesWith, 'develop');
      }
      assert.equal(w.environments().neu, undefined);
      assert.equal(books(w.envDb('develop')), null, 'nothing written');
    } finally {
      w.done();
    }
  });

  test(`env_create policy=${policy}: a name that differs from another one's by letter case or Unicode form is refused where the disk makes them one`, (t) => {
    const w = world();
    try {
      w.empty('leer');
      if (!foldsCase(w.envs)) return t.skip('this disk tells letter case apart');
      // The tier `develop` is registered from birth and has no ledger yet.
      for (const confirmed of [false, true]) {
        assert.equal(refused(create(w, policy, { name: 'Develop' }, confirmed), 'data_root_collision', 'Develop, develop not made yet').collidesWith, 'develop');
      }
      w.empty(NFC);
      assert.equal(refused(create(w, policy, { name: NFD }, true), 'data_root_collision', 'the other Unicode form').collidesWith, NFC);
      assert.equal(refused(create(w, policy, { name: 'LEER' }, true), 'data_root_collision', 'LEER, leer is there').collidesWith, 'leer');
      assert.deepEqual(Object.keys(w.environments()).sort(), ['main', 'test', 'develop', 'leer', NFC].sort());
    } finally {
      w.done();
    }
  });
}

// --- two environments that already share one file (repair 2) -----------------------------------------------------------

test('an install with two environments on one file: reset, delete and a copy into either refuse and name the other; the books stay', () => {
  const w = world();
  try {
    w.copy('kopie');
    w.empty('quelle', 40);
    w.share('develop', 'kopie');
    const held = books(w.envDb('kopie'));
    assert.deepEqual(held, ['Beispiel GmbH', 'Muster Treuhand AG']);
    for (const [name, other] of [['develop', 'kopie'], ['kopie', 'develop']]) {
      for (const [verb, input] of [
        // `minimal`, so a reset that is let through is quick and visible: the books are gone.
        ['env_reset', { name, ...(name === 'develop' ? { seed: 'minimal' } : {}) }],
        ['env_delete', { name }],
        ['env_copy', { source: 'quelle', target: name, sanitize: 'raw' }],
      ]) {
        for (const confirmed of [false, true]) {
          const r = refused(run(w.deps, 'studio', verb, { workspaceId: w.a, ...input, force: true, confirmed, idempotencyKey: key('act') }), 'data_root_collision', `${verb} ${name}, confirmed ${confirmed}`);
          assert.equal(r.collidesWith, other);
        }
        assert.deepEqual(books(w.envDb('kopie')), held, `${verb} ${name}: the books are still there`);
      }
    }
    // Control: once they are apart, each act goes through.
    rmSync(join(w.envs, 'develop'));
    must(run(w.deps, 'studio', 'env_reset', { workspaceId: w.a, name: 'develop', seed: 'minimal', confirmed: true, force: true, idempotencyKey: key('ok') }), 'reset develop alone');
    must(run(w.deps, 'studio', 'env_delete', { workspaceId: w.a, name: 'kopie', confirmed: true, idempotencyKey: key('ok') }), 'delete kopie alone');
    assert.deepEqual(books(w.envDb('develop')), []);
  } finally {
    w.done();
  }
});

test('an environment whose ledger cannot be looked at stops a reset and a delete; one with no ledger yet does not', { skip: asRoot && 'root may look everywhere' }, () => {
  const w = world();
  const locked = join(w.dir, 'locked');
  try {
    w.copy('kopie');
    mkdirSync(locked);
    symlinkSync(w.envs, join(locked, 'umweg'));
    w.rewrite((e) => ({ ...e, develop: { ...e.develop, db_path: join(locked, 'umweg', 'kopie', 'till.db') } }));
    chmodSync(locked, 0o000);
    for (const verb of ['env_reset', 'env_delete']) {
      const r = refused(run(w.deps, 'studio', verb, { workspaceId: w.a, name: 'kopie', confirmed: true, idempotencyKey: key('u') }), 'data_root_collision', verb);
      assert.deepEqual([r.collidesWith, r.reason], ['develop', 'ledger_unreadable']);
    }
    assert.deepEqual(books(w.envDb('kopie')), ['Beispiel GmbH', 'Muster Treuhand AG']);
  } finally {
    chmodSync(locked, 0o700);
    w.done();
  }
});

test('main or the open ledger out of reach: nobody can tell, so a reset, a delete, a copy into and a create are refused (M7, M8)', { skip: asRoot && 'root may look everywhere' }, () => {
  const w = world();
  const locked = join(w.dir, 'locked');
  try {
    w.empty('leer');
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    // Every registered environment can be looked at; only the book a new session would open cannot.
    const act = (verb, input) => w.at(join(locked, 'till.db'), () => run(w.deps, 'studio', verb, { workspaceId: w.a, ...input, force: true, confirmed: true, idempotencyKey: key('m') }));
    for (const [verb, input, error] of [
      ['env_reset', { name: 'leer', seed: 'minimal' }, 'environment_protected'],
      ['env_delete', { name: 'leer' }, 'environment_protected'],
      ['env_copy', { source: 'main', target: 'leer', sanitize: 'raw' }, 'environment_protected'],
      ['env_create', { name: 'neu', policy: 'synthetic', seed: 'minimal', tierRank: 20 }, 'data_root_is_main'],
      ['env_create', { name: 'neu', policy: 'copy', source: 'main', sanitize: 'raw', tierRank: 20 }, 'data_root_is_main'],
    ]) assert.equal(refused(act(verb, input), error, verb).reason, 'ledger_unreadable', verb);
    assert.deepEqual(books(w.envDb('leer')), []);
    assert.equal(books(w.envDb('neu')), null);
  } finally {
    chmodSync(locked, 0o700);
    w.done();
  }
});

test('a new environment is made although an unrelated one cannot be looked at; if that one led to the same file, no act takes the books', { skip: asRoot && 'root may look everywhere' }, () => {
  const w = world();
  const locked = join(w.dir, 'locked');
  try {
    w.empty('leer');
    mkdirSync(locked);
    // The worst case: a link inside the closed folder leads to the very place the new ledger is made at.
    symlinkSync(w.envs, join(locked, 'umweg'));
    w.rewrite((e) => ({ ...e, develop: { ...e.develop, db_path: join(locked, 'umweg', 'neu', 'till.db') } }));
    const make = (name) => run(w.deps, 'studio', 'env_create', { workspaceId: w.a, name, policy: 'copy', source: 'main', sanitize: 'raw', tierRank: 20, confirmed: true, idempotencyKey: key('n') });
    refused(make('neu'), 'data_root_collision', 'control: while it can be looked at');
    chmodSync(locked, 0o000);
    must(make('neu'), 'nothing is there yet that could be lost');
    refused(make('neu'), 'environment_exists', 'once');
    const held = books(w.envDb('neu'));
    for (const mode of [0o000, 0o700]) {
      chmodSync(locked, mode);
      for (const name of ['neu', 'develop']) {
        for (const verb of ['env_reset', 'env_delete']) {
          const r = run(w.deps, 'studio', verb, { workspaceId: w.a, name, ...(name === 'develop' ? { seed: 'minimal' } : {}), force: true, confirmed: true, idempotencyKey: key('a') });
          assert.equal(r.ok, false, `${verb} ${name} at ${mode}`);
          assert.deepEqual(books(w.envDb('neu')), held);
        }
      }
    }
  } finally {
    chmodSync(locked, 0o700);
    w.done();
  }
});

test('certainly outside a closed folder: only a place that is known and not at or below it', { skip: asRoot && 'root may look everywhere' }, () => {
  folder((dir, make) => {
    const a = make('a/till.db');
    const behind = make('locked/x/till.db');
    chmodSync(join(dir, 'locked'), 0o000);
    symlinkSync(join(dir, 'locked'), join(dir, 'link'));
    symlinkSync(join(dir, 'loop'), join(dir, 'loop'));
    try {
      assert.equal(certainlyOutside(a, behind), true);
      assert.equal(certainlyOutside(join(dir, 'later', 'till.db'), behind), true, 'not made yet');
      assert.equal(certainlyOutside(join(dir, 'locked-too', 'till.db'), behind), true, 'a longer name is another folder');
      assert.equal(certainlyOutside(join(dir, 'locked', 'y.db'), behind), false, 'inside');
      assert.equal(certainlyOutside(join(dir, 'link', 'y.db'), behind), false, 'inside, by a link');
      assert.equal(certainlyOutside(a, join(dir, 'loop', 'till.db')), false, 'beside a link that leads nowhere');
    } finally {
      chmodSync(join(dir, 'locked'), 0o700);
    }
  });
});

// --- the ledger the session has open (repairs 3 and 4) -------------------------------------------------------------------

for (const [how, openAt, nextAt] of [
  ['its recorded path', (w, name) => w.envDb(name), (w, name) => w.envDb(name)],
  ['a linked folder', (w, name) => join(w.dir, 'umweg', name, 'till.db'), (w, name) => join(w.dir, 'umweg', name, 'till.db')],
  ['its recorded path, another book adopted since', (w, name) => w.envDb(name), (w) => w.mainDb],
]) {
  test(`the ledger this session has open, by ${how}: delete, reset and a copy into it are refused before anything is built`, () => {
    const w = world();
    try {
      w.copy('kopie');
      w.empty('leer');
      symlinkSync(w.envs, join(w.dir, 'umweg'));
      const s = w.session(openAt(w, 'kopie'), nextAt(w, 'kopie'));
      const ws = s.store.db.prepare('SELECT id FROM workspace ORDER BY name LIMIT 1').get().id;
      for (const [verb, input] of [
        ['env_delete', { name: 'kopie' }],
        ['env_reset', { name: 'kopie' }],
        ['env_copy', { source: 'main', target: 'kopie', sanitize: 'raw' }],
      ]) {
        refused(run(s, 'studio', verb, { workspaceId: ws, ...input, force: true, confirmed: true, idempotencyKey: key('o') }), 'environment_protected', verb);
      }
      assert.deepEqual(books(w.envDb('kopie')), ['Beispiel GmbH', 'Muster Treuhand AG']);
      // A reset of a synthetic environment has its own code path.
      const other = w.session(openAt(w, 'leer'), nextAt(w, 'leer'));
      must(run(other, 'studio', 'create_workspace', { name: 'Offen GmbH', idempotencyKey: key('w') }), 'a book in it');
      const own = other.store.db.prepare('SELECT id FROM workspace').get().id;
      refused(run(other, 'studio', 'env_reset', { workspaceId: own, name: 'leer', seed: 'minimal', force: true, confirmed: true, idempotencyKey: key('o') }), 'environment_protected', 'env_reset, synthetic');
      // Control: another environment is still reset from here.
      must(run(other, 'studio', 'env_reset', { workspaceId: own, name: 'develop', seed: 'minimal', force: true, confirmed: true, idempotencyKey: key('o') }), 'develop from here');
    } finally {
      w.done();
    }
  });
}

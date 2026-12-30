// Nothing TILL does with its own open book may cost another program's view of it, or a booking.
//
// The error this holds shut (29.12.2026): `env_create` and `env_copy` copied `till.db`, `-wal` and `-shm` as plain
// files in the program that has them open. Closing a plain descriptor drops every POSIX lock the process holds on that
// file, SQLite's too. A second TILL that opened and closed the same book then took itself for the last one and removed
// the `-wal`; what the first one booked afterwards was seen by nobody else, and gone when it was killed.
//
// Each act runs in a program of its own (`open-book-host.mjs`), because locks belong to a process and because that
// program has to be killed. Invented data only.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const HOST = join(dirname(fileURLToPath(import.meta.url)), 'open-book-host.mjs');

function runHost(dir, act) {
  return new Promise((done) => {
    const child = spawn(process.execPath, [HOST, dir, act], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let errors = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (errors += d));
    child.on('close', (code, signal) => done({ out, errors, signal }));
  });
}

const entriesIn = (path) => {
  const db = new Database(path, { fileMustExist: true });
  try {
    return db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
  } finally {
    db.close();
  }
};

const ACTS = [
  ['nothing', 'the comparison: a program that only books'],
  ['env_create_copy', 'a test system made as a copy of the open book'],
  ['env_copy_instance', 'the open book copied over a test system'],
  ['env_copy_mandate', 'one company of the open book copied into a test system'],
  ['create_backup', 'a backup'],
  ['verify_backup', 'a backup verified'],
  ['restore_backup', 'a backup restored beside the company'],
  ['export_workspace', 'an export'],
  ['pre_upgrade_copy', 'the copy before an upgrade'],
];

describe('a booking outlives a second program and a kill', { concurrency: 4 }, () => {
  for (const [act, what] of ACTS) test(`after ${act}: ${what}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'till-open-book-'));
    try {
      const { out, errors, signal } = await runHost(dir, act);
      assert.equal(signal, process.platform === 'win32' ? null : 'SIGKILL', `the program ran to its kill: ${errors.slice(0, 600)}`);
      const seen = JSON.parse(out);
      assert.equal(seen.elsewhere, seen.before, 'the second program saw every booking');
      assert.equal(seen.walKept, true, 'the second program left the -wal the first one still writes to');
      assert.equal(seen.here, seen.before + 1, 'the first program booked once more');
      assert.equal(entriesIn(join(dir, 'till.db')), seen.here, 'every booking is there after the kill');
      if (act.startsWith('env_')) {
        const copies = readdirSync(join(dir, 'environments'), { recursive: true }).map(String).filter((f) => f.endsWith('.db'));
        assert.equal(copies.length, 1, `one test system: ${copies.join(', ')}`);
        // The booking stood only in the -wal when the copy was made.
        assert.equal(entriesIn(join(dir, 'environments', copies[0])), seen.before, 'the copy holds what was booked before it');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

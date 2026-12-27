/**
 * A test file on an install of its own: importing this points `TILL_SUPPORT_DIR` and `TILL_DB_PATH` at an empty temporary
 * folder, so nothing of the machine is read (its control file, the default ledger `~/.till/till.db`) and the file answers
 * alike on a computer that has a book and in an empty container. Both paths are read at call time, so import order does
 * not matter. The ledger at `TILL_DB_PATH` does not exist: that is a fresh machine.
 */
import { after } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'till-own-install-'));
process.env.TILL_SUPPORT_DIR = join(dir, 'support');
process.env.TILL_DB_PATH = join(dir, 'till.db');
after(() => rmSync(dir, { recursive: true, force: true }));

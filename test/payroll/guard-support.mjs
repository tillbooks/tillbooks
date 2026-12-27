// @ts-nocheck
// US-Q00.G1, the D278 guard (D282 points 10 to 12, coordinator ruling `docs/specs/critic/lohn-recut-coordinator-ruling.md`):
// the shared support of `inhouse-guard.test.mjs` and `shadow-census.test.mjs`.
//
// What lives here:
//  - `buildHandoffFixture`: the seeded hand-off fixture book (frozen clock, deterministic ids, five people, one with a
//    salary split and one with a garnishment, a posted wage journal, a net-pay run with `payroll.advances = on` and an
//    open advance, a settlement, an accrual, a reversal and a previous hand-off export), driven only through
//    `handleRest` as a person seat;
//  - `tableChecksums`: a sha256 per table over every row in primary-key order, for EVERY table of `sqlite_master`;
//  - `renderHandoffOutputs` and `referenceChecks`: the golden outputs, each rendered or executed inside a SAVEPOINT
//    that is rolled back;
//  - the checksum walk (`shadowVerbs`, `checksumWalk`) into which slice L2 and later plug their shadow verbs;
//  - the census helpers (schema, ATTACH, database openers, imports, keys), each a pure function of its input so a
//    self-test can feed it a mutant.
//
// SYNTHETIC BY CONSTRUCTION: the five people, their AHV numbers (computed here with a valid EAN-13 check digit
// from invented digits), the IBANs (payout-support.mjs's mod-97 constants on the published clearing number 00762)
// and every amount are invented. Nothing here is derived from a real book or export.
//
// Regenerating the goldens: `TILL_GUARD_RECORD=1 node --test test/payroll/inhouse-guard.test.mjs` writes
// `test/payroll/goldens/*.json`; without the variable the suite compares. Record only where the engine behaves as
// develop does (every L1 default is today's behaviour): a golden that differs from develop's output is a defect.

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve, sep, posix } from 'node:path';
import ts from 'typescript';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { handleRest } from '../../dist/api/rest.js';
import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';
import { cleanGitEnv } from '../lib/git-env.mjs';
import { IBAN_A, IBAN_A2, IBAN_B, IBAN_AMT, DEBTOR_IBAN, makeIban } from './payout-support.mjs';
import { shadowTableNames } from '../../dist/core/payroll/inhouse/schema.js';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const GOLDEN_DIR = join(dirname(fileURLToPath(import.meta.url)), 'goldens');
export const RECORD = process.env.TILL_GUARD_RECORD === '1';

/**
 * The fixture's frozen clock. The book is seeded at three fixed instants (`SEED_AT` before the previous export,
 * `CHANGE_AT` for the profile change after it, so the export's `changes` path has something to show) and then held
 * at `FIXTURE_AT` for every render: each `now` the engine reads is one of these constants, never the wall clock.
 */
export const SEED_AT = '2026-11-30T08:00:00.000Z';
export const CHANGE_AT = '2026-12-01T08:00:00.000Z';
export const FIXTURE_AT = '2026-12-15T09:00:00.000Z';

/** A frozen clock that the fixture builder moves from one fixed instant to the next (`set`); nothing else moves it. */
export function steppedClock(instant) {
  let current = instant;
  return {
    now: () => current,
    set(next) {
      current = next;
    },
  };
}

/** The person seat the guard calls as: a local person, so `runGoverned` is `action.run` and the dispatch adds no row. */
export const PERSON_SEAT = 'studio';

// --- Deterministic ids --------------------------------------------------------------------------------------------

/**
 * `sequenceIdGen` (src/core/ids.ts) with the same output (`<prefix>_<n>`, one counter per prefix) and one addition:
 * its counters can be saved and restored. A render inside a rolled-back savepoint draws ids; restoring the counters
 * afterwards leaves the fixture's id state as it was, so the same render twice gives the same bytes.
 */
export function rewindableIdGen() {
  const counters = new Map();
  return {
    next(prefix) {
      const n = (counters.get(prefix) ?? 0) + 1;
      counters.set(prefix, n);
      return `${prefix}_${n}`;
    },
    snapshot() {
      return new Map(counters);
    },
    restore(snap) {
      counters.clear();
      for (const [k, v] of snap) counters.set(k, v);
    },
  };
}

// --- Invented people ----------------------------------------------------------------------------------------------

/** An AHV number 756.XXXX.XXXX.XC from nine invented digits, with the EAN-13 check digit the engine verifies. */
export function inventedAhv(nineDigits) {
  const digits = `756${nineDigits}`;
  if (!/^\d{12}$/.test(digits)) throw new Error(`nine digits expected, got ${nineDigits}`);
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(digits[i]) * (i % 2 === 0 ? 1 : 3);
  const check = (10 - (sum % 10)) % 10;
  const all = `${digits}${check}`;
  return `${all.slice(0, 3)}.${all.slice(3, 7)}.${all.slice(7, 11)}.${all.slice(11)}`;
}

/**
 * The five invented people of the fixture. p4 splits 40 % of a net of 4'231.33 to a second account and has no advance,
 * so the net-pay preview carries the split transfer of 1'692.53 the Q00 row L1 names; p5 has a Lohnpfändung by share
 * (12.5 % of 4'555.63, a fraction of a Rappen), so the goldens cover a garnishment transfer (critic L1 code M3).
 */
export const PEOPLE = Object.freeze([
  Object.freeze({ key: 'p1', firstName: 'Ilvana', lastName: 'Brennwald', ahvNr: inventedAhv('111122223'), iban: IBAN_A, netMinor: 423133 }),
  Object.freeze({ key: 'p2', firstName: 'Torben', lastName: 'Achermatt', ahvNr: inventedAhv('444455556'), iban: IBAN_B, netMinor: 512050 }),
  Object.freeze({ key: 'p3', firstName: 'Selma', lastName: 'Rüeggisberg', ahvNr: inventedAhv('777788889'), iban: IBAN_A2, netMinor: 389990 }),
  Object.freeze({
    key: 'p4', firstName: 'Jolanda', lastName: 'Furrerhalden', ahvNr: inventedAhv('135792468'), iban: makeIban('00762', '000000100004'), netMinor: 423133,
    payout: Object.freeze({ splitIban: makeIban('00762', '000000100005'), splitShareBp: 4000 }),
  }),
  Object.freeze({
    key: 'p5', firstName: 'Reto', lastName: 'Gasserhubel', ahvNr: inventedAhv('864213579'), iban: makeIban('00762', '000000100006'), netMinor: 455563,
    payout: Object.freeze({ garnishment: Object.freeze({ payeeName: 'Betreibungsamt Musterhausen', iban: IBAN_AMT, shareBp: 1250, reference: 'Pfändung 2026-0417' }) }),
  }),
]);

// --- Calling through the REST door --------------------------------------------------------------------------------

/** One call through `handleRest` as the fixture's seat: `{ status, body }`, exactly what the REST twin answers. */
export function rest(fx, verb, input) {
  const res = handleRest(verb, { workspaceId: fx.workspaceId, ...input }, fx.deps);
  return { status: res.status, body: res.body };
}

/** The body of a call that must succeed (the fixture is built only from answers that are `ok`). */
export function must(fx, verb, input) {
  const { status, body } = rest(fx, verb, input);
  if (status !== 200 || body?.ok !== true) throw new Error(`${verb} failed (${status}): ${JSON.stringify(body)}`);
  return body;
}

// --- The fixture --------------------------------------------------------------------------------------------------

/** The wage journal lines of a month (aggregate, invented, balanced; the cost centre KST-900 on the wage line). */
export function wageJournalLines() {
  return [
    { accountNumber: '5000', debitMinor: 1500000, costCenter: 'KST-900', description: 'Bruttolöhne' },
    { accountNumber: '5700', debitMinor: 150000, description: 'AG-Sozialbeiträge' },
    { accountNumber: '2260', creditMinor: 1650000, description: 'Nettolöhne und Sozialverbindlichkeiten' },
  ];
}

/** The net-pay list of a month: one line per person, the provider's nets. */
export function netPayLines(fx) {
  return PEOPLE.map((p) => ({ employeeId: fx.people[p.key], netMinor: p.netMinor }));
}

/**
 * The seeded hand-off fixture book. Every row is written through `handleRest` as the person seat; nothing is
 * inserted by hand except the Verkauf S1a legacy pin every shared world carries (`pinLegacyIssue`).
 *
 * `location`: a file path for the file-backed variant (WAL), otherwise an in-memory book.
 * `mode`: when given, `payroll.mode` is written to it before anything else is seeded.
 * `settings`: when given, each `key: value` is written through `settings_set` right after the mode, before the seed
 *   (the rounding leg of the goldens sets the engine keys this way: they must change no hand-off output).
 *
 * Returns the fixture and `seed`, the answers of the seeding writes that are themselves hand-off outputs (the
 * advance, the net-pay run, the settlement, the accrual, the reversal, the previous export, the payout profile read).
 */
export function buildHandoffFixture({ location, mode, settings } = {}) {
  const clock = steppedClock(SEED_AT);
  const ids = rewindableIdGen();
  const store = new SqliteStore({ clock, ...(location !== undefined ? { location } : {}) });
  // Clause 5 re-cut 10.2: the suites call the registry in process as a declared embedder (test/api/support.mjs).
  const deps = { store, clock, ids, actor: PERSON_SEAT, embedder: true };
  const created = getAction('create_workspace').run(deps, { name: 'Wächter Muster GmbH', idempotencyKey: 'guard-ws' });
  if (!created.ok) throw new Error(`create_workspace failed: ${JSON.stringify(created)}`);
  const workspaceId = created.workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  const fx = { store, db: store.db, clock, ids, deps, workspaceId, people: {}, refs: {} };
  const accId = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number).id;
  fx.accId = accId;

  if (mode !== undefined) must(fx, 'settings_set', { key: 'payroll.mode', value: mode, idempotencyKey: 'guard-mode' });
  for (const [key, value] of Object.entries(settings ?? {})) must(fx, 'settings_set', { key, value, idempotencyKey: `guard-setting-${key}` });

  // The chart and the bank: 1140 for the advances, the salary account the runs pay from.
  must(fx, 'create_account', { number: '1140', name: 'Vorschüsse und Darlehen', type: 'asset', idempotencyKey: 'guard-acc-1140' });
  fx.bankAccountId = must(fx, 'create_bank_account', {
    name: 'Lohnkonto', iban: DEBTOR_IBAN, currency: 'CHF', ledgerAccountId: accId('1020'), idempotencyKey: 'guard-bank',
  }).bankAccountId;

  // The settings the goldens name: net pay and advances on, the export with every field.
  must(fx, 'settings_set', { key: 'payroll.pay_net', value: 'on', idempotencyKey: 'guard-pay-net' });
  must(fx, 'settings_set', { key: 'payroll.advances', value: 'on', idempotencyKey: 'guard-advances' });
  must(fx, 'settings_set', { key: 'payroll.export_fields', value: 'all', idempotencyKey: 'guard-export-fields' });
  must(fx, 'settings_set', { key: 'payroll.accrue_13th', value: 'on', idempotencyKey: 'guard-accrue-13th' });

  // The reference objects of the reference checks: the cost centre KST-900, the project P-7 with a phase, a file.
  fx.refs.costCenterId = must(fx, 'create_cost_center', { code: 'KST-900', name: 'Werkstatt', idempotencyKey: 'guard-kst' }).costCenterId;
  const client = must(fx, 'create_contact', { partyRole: 'customer', name: 'Auftraggeberin Beispiel AG', idempotencyKey: 'guard-client' }).contact.id;
  fx.refs.projectId = must(fx, 'project_create', { name: 'Umbau Werkhalle', code: 'P-7', contactId: client, idempotencyKey: 'guard-p7' }).project.id;
  fx.refs.phaseId = must(fx, 'project_phase_add', { projectId: fx.refs.projectId, name: 'Rohbau', idempotencyKey: 'guard-p7-phase' }).phase.id;
  fx.refs.fileId = must(fx, 'files_upload', {
    title: 'Arbeitsvertrag Muster', filename: 'arbeitsvertrag.pdf', mime: 'application/pdf',
    contentBase64: Buffer.from('%PDF-1.4 synthetischer Arbeitsvertrag').toString('base64'), idempotencyKey: 'guard-file',
  }).file.id;

  // Five invented people, each with a payout profile (p4 with a split, p5 with a garnishment) and a payroll profile.
  for (const p of PEOPLE) {
    const id = must(fx, 'hr_employee_upsert', {
      employee: { firstName: p.firstName, lastName: p.lastName, ahvNr: p.ahvNr, employmentPct: 100, startsOn: '2026-01-01' },
      idempotencyKey: `guard-emp-${p.key}`,
    }).employeeId;
    fx.people[p.key] = id;
    must(fx, 'payroll_payout_profile_set', { employeeId: id, iban: p.iban, ...(p.payout ?? {}), idempotencyKey: `guard-payout-${p.key}` });
    must(fx, 'payroll_profile_set', {
      employeeId: id, profile: { residenceCanton: 'BE', workCanton: 'BE', workplace: 'Werkhalle', weeklyHours: 42 }, idempotencyKey: `guard-profile-${p.key}`,
    });
  }

  const seed = {};
  // The previous hand-off export, then a change after it, so the golden export runs the `changes` path.
  seed.previousExport = must(fx, 'payroll_handoff_export', { format: 'json', month: '2026-11', idempotencyKey: 'guard-export-prev' });
  clock.set(CHANGE_AT);
  must(fx, 'payroll_profile_set', { employeeId: fx.people.p2, profile: { weeklyHours: 34, workplace: 'Büro' }, idempotencyKey: 'guard-profile-p2-change' });
  must(fx, 'hr_employee_upsert', {
    employee: { id: fx.people.p3, firstName: 'Selma', lastName: 'Rüeggisberg-Imhof', ahvNr: PEOPLE[2].ahvNr, employmentPct: 80, startsOn: '2026-01-01' },
    idempotencyKey: 'guard-emp-p3-change',
  });
  clock.set(FIXTURE_AT);

  // A wage journal posted for October and reversed (the reversal), then November posted and standing.
  const october = must(fx, 'wage_journal_post', { lines: wageJournalLines(), entryDate: '2026-10-25', confirm: true, idempotencyKey: 'guard-wjp-oct' });
  seed.reversal = must(fx, 'wage_journal_reverse', { wageJournalPostId: october.wageJournalPostId, reason: 'Falscher Monat erfasst', idempotencyKey: 'guard-wjr-oct' });
  seed.wageJournal = must(fx, 'wage_journal_post', { lines: wageJournalLines(), entryDate: '2026-11-25', confirm: true, idempotencyKey: 'guard-wjp-nov' });

  // An advance in November, offset by the November net-pay run; a second advance in December stays open.
  seed.advanceNovember = must(fx, 'payroll_advance_post', {
    employeeId: fx.people.p1, amountMinor: 100000, date: '2026-11-10', bankAccountId: fx.bankAccountId, confirm: true, idempotencyKey: 'guard-adv-nov',
  });
  seed.netPayNovember = must(fx, 'payroll_net_pay', {
    runMonth: '2026-11', bankAccountId: fx.bankAccountId, lines: netPayLines(fx), confirm: true, idempotencyKey: 'guard-netpay-nov',
  });
  seed.advanceOpen = must(fx, 'payroll_advance_post', {
    employeeId: fx.people.p1, amountMinor: 300000, date: '2026-12-04', bankAccountId: fx.bankAccountId, confirm: true, idempotencyKey: 'guard-adv-dec',
  });

  // The settlement (an AHV bill against 2270) and the accrual (the 13th salary).
  seed.settlement = must(fx, 'payroll_settlement_post', {
    kind: 'insurer_bill', insurer: 'ak', entryDate: '2026-11-30', contributionsMinor: 120000, allowancesMinor: 43000, adminCostMinor: 2500,
    payableMinor: 79500, confirm: true, idempotencyKey: 'guard-settlement',
  });
  seed.accrual = must(fx, 'payroll_accrual_post', { kind: 'thirteenth', month: '2026-11', basisMinor: 1500000, confirm: true, idempotencyKey: 'guard-accrual' });
  seed.payoutProfile = must(fx, 'payroll_payout_profile_get', { employeeId: fx.people.p1 });
  return { fx, seed };
}

/** The invented person of the second workspace of the two-workspace fixture. */
export const SECOND_PERSON = Object.freeze({ firstName: 'Ueli', lastName: 'Zwahlenried', ahvNr: inventedAhv('246813579'), iban: IBAN_B, netMinor: 401025 });

/**
 * The two-workspace fixture (US-Q00.G1 (a), r6 critic B1): the hand-off fixture's workspace W-A and a second workspace
 * W-B in the SAME book, seeded through `handleRest` with one invented person, a payout profile, a payroll profile, a
 * wage journal and a net-pay run. In L1 the census runs over its book schema; from L2 each workspace's shadow file
 * is filled and the census checks that neither holds a row of the other.
 */
export function buildTwoWorkspaceFixture(opts = {}) {
  const built = buildHandoffFixture(opts);
  const { fx } = built;
  const created = getAction('create_workspace').run(fx.deps, { name: 'Zweitbetrieb Muster AG', idempotencyKey: 'guard-ws-b' });
  if (!created.ok) throw new Error(`create_workspace failed: ${JSON.stringify(created)}`);
  const wsB = created.workspaceId;
  pinLegacyIssue(fx.store.db, wsB);
  const fb = { ...fx, workspaceId: wsB, people: {}, refs: {} };
  const accB = (number) => fx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(wsB, number).id;
  const bankB = must(fb, 'create_bank_account', {
    name: 'Lohnkonto B', iban: DEBTOR_IBAN, currency: 'CHF', ledgerAccountId: accB('1020'), idempotencyKey: 'guard-b-bank',
  }).bankAccountId;
  must(fb, 'settings_set', { key: 'payroll.pay_net', value: 'on', idempotencyKey: 'guard-b-pay-net' });
  const p = SECOND_PERSON;
  const id = must(fb, 'hr_employee_upsert', {
    employee: { firstName: p.firstName, lastName: p.lastName, ahvNr: p.ahvNr, employmentPct: 60, startsOn: '2026-03-01' },
    idempotencyKey: 'guard-b-emp',
  }).employeeId;
  must(fb, 'payroll_payout_profile_set', { employeeId: id, iban: p.iban, idempotencyKey: 'guard-b-payout' });
  must(fb, 'payroll_profile_set', { employeeId: id, profile: { residenceCanton: 'ZH', workCanton: 'ZH', weeklyHours: 25 }, idempotencyKey: 'guard-b-profile' });
  // KST-900 is W-A's cost centre and does not exist in W-B (§H-TENANT): W-B's wage journal carries none.
  const linesB = wageJournalLines().map(({ costCenter, ...line }) => line);
  must(fb, 'wage_journal_post', { lines: linesB, entryDate: '2026-11-25', confirm: true, idempotencyKey: 'guard-b-wjp' });
  must(fb, 'payroll_net_pay', {
    runMonth: '2026-11', bankAccountId: bankB, lines: [{ employeeId: id, netMinor: p.netMinor }], confirm: true, idempotencyKey: 'guard-b-netpay',
  });
  return { ...built, workspaces: [fx.workspaceId, wsB], second: { workspaceId: wsB, personId: id, bankAccountId: bankB } };
}

// --- Table checksums ----------------------------------------------------------------------------------------------

/** A JSON text of a row value that keeps every byte: a BigInt as its digits, a blob as hex. */
function rowText(row) {
  return JSON.stringify(row, (_k, v) => {
    if (typeof v === 'bigint') return `${v}n`;
    if (Buffer.isBuffer(v) || v instanceof Uint8Array) return `x'${Buffer.from(v).toString('hex')}'`;
    return v;
  });
}

const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;

/** Every table of the book's `sqlite_master` (type 'table'), sorted by name. No exclusion. */
export function bookTables(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
}

/** The ORDER BY of a table: its primary-key columns in key order, else rowid. */
function orderOf(db, table) {
  const pk = db
    .prepare(`SELECT name, pk FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk`)
    .all(table)
    .map((c) => quoteIdent(c.name));
  return pk.length > 0 ? pk.join(', ') : 'rowid';
}

/**
 * A sha256 per table over every row in primary-key order (rowid order where the table has no primary key), for
 * EVERY table of `sqlite_master` with type 'table': `audit_log`, `idempotency`, `idempotency_args`,
 * `workspace_setting`, `sqlite_sequence`, the event outbox and every virtual table's own tables included. The key
 * `<schema>` hashes `sqlite_master` itself (every table, index, view and trigger with its SQL), so a new index or
 * trigger counts too. Integers are read as BigInt, so no value is rounded on the way into the hash.
 */
export function tableChecksums(db) {
  const out = {};
  for (const table of bookTables(db)) {
    const stmt = db.prepare(`SELECT * FROM ${quoteIdent(table)} ORDER BY ${orderOf(db, table)}`).raw(true).safeIntegers(true);
    const hash = createHash('sha256');
    let rows = 0;
    for (const row of stmt.iterate()) {
      hash.update(rowText(row));
      hash.update('\n');
      rows++;
    }
    out[table] = `${rows}:${hash.digest('hex')}`;
  }
  const schema = db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').raw(true).all();
  out['<schema>'] = createHash('sha256').update(rowText(schema)).digest('hex');
  return out;
}

/** The tables a settings write itself changes: digested less the keys a variant writes itself (critic r2 N1, r3 L1). */
export const SETTING_TABLES = Object.freeze(['workspace_setting', 'workspace_setting_change']);

/** A sha256 over rows already read (raw, BigInt integers), in the order given. */
function digestRows(rows) {
  const hash = createHash('sha256');
  for (const row of rows) {
    hash.update(rowText(row));
    hash.update('\n');
  }
  return `${rows.length}:${hash.digest('hex')}`;
}

/**
 * What the seeded hand-off book PERSISTS, per table (critic r2 N1, r3 L1), so a book seeded under `off` or under the
 * rounding keys is comparable with the default book byte for byte. `written` names the setting keys the compared
 * variants write THEMSELVES: exactly the trace of those writes is taken out (their rows of `workspace_setting`,
 * `workspace_setting_change`, `config_change` and `audit_log`), so a hand-off verb that stamps ANY other setting row
 * under a variant turns the comparison red. Left out besides: the row ids of the setting traces and of `audit_log`
 * (their counters move with each key written) and the chain's hashes and head; the `settings_set` rows of
 * `idempotency` and `idempotency_args`. Every other table (journal entries and lines, files, the payroll tables, ...)
 * is its full checksum.
 */
export function persistedBookDigest(db, { written = [] } = {}) {
  const out = tableChecksums(db);
  delete out.audit_head;
  const marks = written.map(() => '?').join(', ');
  const read = (sql) => digestRows(db.prepare(sql).raw(true).safeIntegers(true).all(...written));
  const columnsBut = (table, dropped) =>
    db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().map((c) => c.name).filter((c) => !dropped.includes(c)).map(quoteIdent).join(', ');
  out.workspace_setting = read(`SELECT * FROM workspace_setting WHERE key NOT IN (${marks}) ORDER BY workspace_id, key`);
  out.workspace_setting_change = read(`SELECT ${columnsBut('workspace_setting_change', ['id'])} FROM workspace_setting_change WHERE key NOT IN (${marks}) ORDER BY rowid`);
  out.audit_log = read(
    `SELECT workspace_id, entity_kind, entity_id, action, actor, at FROM audit_log WHERE NOT (entity_kind = 'workspace_setting' AND entity_id IN (${marks})) ORDER BY rowid`,
  );
  for (const t of ['idempotency', 'idempotency_args']) {
    out[t] = digestRows(db.prepare(`SELECT * FROM ${t} WHERE verb <> 'settings_set' ORDER BY ${orderOf(db, t)}`).raw(true).safeIntegers(true).all());
  }
  // The G24 configuration ledger copies every settings write into `config_change` (area 'settings', object
  // `settings.<key>`): the variants' own keys leave the same way, every other row of the ledger counts.
  if (out.config_change !== undefined) {
    out.config_change = read(
      `SELECT ${columnsBut('config_change', ['id', 'change_set', 'area_row_id'])} FROM config_change WHERE NOT (area = 'settings' AND substr(object, 10) IN (${marks})) ORDER BY rowid`,
    );
  }
  return out;
}

/** The tables whose checksum differs between two `tableChecksums` answers (a table added or dropped counts). */
export function checksumDiff(before, after) {
  const names = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return names.filter((n) => before[n] !== after[n]);
}

// --- Rolled-back renders --------------------------------------------------------------------------------------------

let savepointSeq = 0;

/**
 * Run `fn` inside a SAVEPOINT that is always rolled back, and put the id counters back afterwards: the book and the
 * fixture's id state are exactly as before, whatever `fn` wrote (an export records itself as the previous export,
 * which would otherwise enter the next checksum and the next export's `changes`).
 */
export function inRolledBackSavepoint(fx, fn) {
  const name = `guard_render_${++savepointSeq}`;
  const snap = fx.ids.snapshot();
  // A savepoint opened outside any transaction IS the transaction: it is ended with a full ROLLBACK. `ROLLBACK TO`
  // then `RELEASE` would COMMIT an empty write transaction, which in WAL mode still rewrites the header's change
  // counter (bytes 24 and 92 of the book file), so the file-backed byte compare (v) would see a write that never was.
  const outermost = !fx.db.inTransaction;
  fx.db.exec(`SAVEPOINT ${name}`);
  try {
    return fn();
  } finally {
    if (outermost) {
      if (fx.db.inTransaction) fx.db.exec('ROLLBACK');
    } else {
      fx.db.exec(`ROLLBACK TO ${name}`);
      fx.db.exec(`RELEASE ${name}`);
    }
    fx.ids.restore(snap);
  }
}

/**
 * The hand-off outputs the goldens hold, each rendered inside its own rolled-back savepoint:
 *  - `payroll_handoff_export` in CSV and JSON for December (`payroll.export_fields = all`, so the `changes` path runs
 *    against the previous export);
 *  - the `payroll_net_pay` preview of December with `lines` (the open advance's offset included);
 *  - the `wage_journal_post` preview of December under `payroll.gl_detail = per_person` and `summary`.
 */
export function renderHandoffOutputs(fx) {
  const out = {};
  for (const format of ['csv', 'json']) {
    out[`export_${format}`] = inRolledBackSavepoint(fx, () => {
      const answer = rest(fx, 'payroll_handoff_export', { format, month: '2026-12', idempotencyKey: `guard-render-export-${format}` });
      const fileId = answer.body?.artifactDocumentId;
      // The artifact's bytes, as text: the file the provider receives.
      const file = typeof fileId === 'string' ? rest(fx, 'files_get_content', { fileId }) : null;
      const artifact = file?.body?.ok === true ? Buffer.from(file.body.contentBase64, 'base64').toString('utf8') : file;
      return { ...answer, artifact };
    });
  }
  out.net_pay_preview = inRolledBackSavepoint(fx, () =>
    rest(fx, 'payroll_net_pay', { runMonth: '2026-12', bankAccountId: fx.bankAccountId, lines: netPayLines(fx), idempotencyKey: 'guard-render-netpay' }),
  );
  for (const detail of ['per_person', 'summary']) {
    out[`wage_journal_${detail}`] = inRolledBackSavepoint(fx, () => {
      const set = rest(fx, 'settings_set', { key: 'payroll.gl_detail', value: detail, reason: 'Wächter-Test', idempotencyKey: `guard-render-gl-${detail}` });
      if (set.body?.ok !== true) return { setting: set };
      return rest(fx, 'wage_journal_post', { lines: wageJournalLines(), entryDate: '2026-12-20', idempotencyKey: `guard-render-wjp-${detail}` });
    });
  }
  return out;
}

/**
 * The hand-off screens' payloads (US-Q00.G1 "the hand-off screens' payloads", critic L1 code L1): the read verbs the
 * Studio's Lohn page calls on a `handoff` book, with the inputs it calls them with (`app/src/surfaces/Hr/PayrollPage.tsx`,
 * `PayrollNetPay.tsx`, `PayrollSettlements.tsx`, `PayrollReports.tsx`, `PayrollColumnMap.tsx`, `PayrollProfile.tsx`,
 * `EmployeesTab.tsx`), each inside a rolled-back savepoint like every render.
 */
export function renderHandoffScreens(fx) {
  const out = {};
  const read = (name, verb, input) => {
    out[name] = inRolledBackSavepoint(fx, () => rest(fx, verb, input));
  };
  read('list_payroll_handoffs', 'list_payroll_handoffs', {});
  read('list_payroll_net_pay_runs', 'list_payroll_net_pay_runs', {});
  read('list_payroll_net_pay_runs_2026_11', 'list_payroll_net_pay_runs', { runMonth: '2026-11' });
  read('payroll_year_2026', 'payroll_year', { year: 2026 });
  read('list_payroll_settlements', 'list_payroll_settlements', {});
  read('list_payroll_settlements_2026', 'list_payroll_settlements', { year: '2026' });
  read('list_payroll_mappings', 'list_payroll_mappings', {});
  read('hr_employee_list', 'hr_employee_list', {});
  for (const key of ['p2', 'p4', 'p5']) {
    read(`payroll_profile_get_${key}`, 'payroll_profile_get', { employeeId: fx.people[key], history: true, includeSensitive: true });
    read(`payroll_payout_profile_get_${key}`, 'payroll_payout_profile_get', { employeeId: fx.people[key] });
  }
  return out;
}

/**
 * The reference checks of the book on the cost centre KST-900, the project P-7, a phase of P-7 and a stored file.
 * `list_cost_centers` is read, and the real delete verbs (`delete_cost_center`, `project_delete`,
 * `project_phase_delete`, `files_delete`) are EXECUTED, each inside its own rolled-back savepoint, and their answers
 * recorded: there is no delete preview to compare (r5 critic N1). None of the four has a dry-run mode, so executing
 * and rolling back is the only way to learn what the book would answer.
 */
export function referenceChecks(fx) {
  const out = {};
  out.list_cost_centers = inRolledBackSavepoint(fx, () => rest(fx, 'list_cost_centers', {}));
  out.delete_cost_center = inRolledBackSavepoint(fx, () => rest(fx, 'delete_cost_center', { costCenterId: fx.refs.costCenterId, idempotencyKey: 'guard-ref-kst' }));
  out.project_phase_delete = inRolledBackSavepoint(fx, () => rest(fx, 'project_phase_delete', { phaseId: fx.refs.phaseId, idempotencyKey: 'guard-ref-phase' }));
  out.project_delete = inRolledBackSavepoint(fx, () => rest(fx, 'project_delete', { projectId: fx.refs.projectId, idempotencyKey: 'guard-ref-p7' }));
  out.files_delete = inRolledBackSavepoint(fx, () => rest(fx, 'files_delete', { fileId: fx.refs.fileId, idempotencyKey: 'guard-ref-file' }));
  return out;
}

// --- Goldens ------------------------------------------------------------------------------------------------------

/** The text a golden file holds for `value`: two-space JSON and a final newline. Compared byte for byte. */
export function goldenText(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Compare `value` with the golden `name` (`test/payroll/goldens/<name>.json`) byte for byte, or write it under
 * `TILL_GUARD_RECORD=1`. Returns `{ recorded, equal, expected, actual }`.
 */
export function checkGolden(name, value) {
  const path = join(GOLDEN_DIR, `${name}.json`);
  const actual = goldenText(value);
  if (RECORD) {
    mkdirSync(GOLDEN_DIR, { recursive: true });
    writeFileSync(path, actual);
    return { recorded: true, equal: true, expected: actual, actual };
  }
  const expected = existsSync(path) ? readFileSync(path, 'utf8') : null;
  return { recorded: false, equal: expected === actual, expected, actual };
}

/** The golden `name`, parsed (null when it has not been recorded). */
export function readGolden(name) {
  const path = join(GOLDEN_DIR, `${name}.json`);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

/** The keys of two output maps whose texts differ. */
export function differingOutputs(a, b) {
  const names = [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].sort();
  return names.filter((n) => JSON.stringify(a?.[n]) !== JSON.stringify(b?.[n]));
}

// --- The checksum walk (US-Q00.G1 (b) and (c)) -------------------------------------------------------------------

/**
 * The shadow verbs: every ActionDef carrying `realm: 'shadow'` (slice L2 adds the field to `ActionDef`). Derived
 * from the registry, never typed; `SHADOW_VERB_SNAPSHOT` is the critic-reviewed list it is held against.
 */
export function shadowVerbs(actions = ACTIONS) {
  return actions.filter((a) => a !== null && typeof a === 'object' && a.realm === 'shadow');
}

/**
 * THE CANARY of US-Q00.G1 (from L2): an invented person whose name, AHV number and IBAN go into every string field of a
 * shadow write, and 987'654.32 into every amount field. Synthetic by construction: the name is invented, the AHV number
 * is built from invented digits (`inventedAhv`), the IBAN is the mod-97 constant of `payout-support.mjs` on an invented
 * account. A trace row, a draft or a book row that holds any of them carried a shadow value out of the shadow.
 */
export const CANARY = Object.freeze({ name: 'Kanarina Vogelsang', ahvNr: inventedAhv('987654321'), iban: makeIban('00762', '000000987654') });
export const CANARY_TEXT = `${CANARY.name} ${CANARY.ahvNr} ${CANARY.iban}`;
export const CANARY_AMOUNT = '987654.32';
/** The canary's needles as they could appear in a stored row (the amount as Rappen and as francs, the IBAN compact). */
export const CANARY_NEEDLES = Object.freeze([CANARY.name, CANARY.ahvNr, CANARY.iban, '98765432', '987654.32']);

/**
 * The critic-reviewed snapshot of the shadow verbs (Q00 "Mode gate per verb", kind "shadow verb"). Empty in L1: no
 * shadow verb exists yet. Every slice that adds a shadow verb adds its name here and its input to
 * `SHADOW_VERB_INPUTS`, in the same commit, and the critic reviews both.
 */
export const SHADOW_VERB_SNAPSHOT = Object.freeze([
  // L2 (US-Q04.23 to .27, .44, US-Q03.4): the wage-type catalogue and the statutory table.
  'list_payroll_statutory', 'list_payroll_wagetypes', 'payroll_statutory_set', 'payroll_wagetype_retire', 'payroll_wagetype_set',
  // L3 (US-Q04.30 to .35, .42): person pay, insurers and the year opening.
  'list_payroll_insurers', 'payroll_insurer_set', 'payroll_person_pay_get', 'payroll_person_pay_set', 'payroll_year_open',
  // L4 (US-Q04.36 to .39, US-Q05.9): the run from draft to release, its correction, the imported year values.
  'list_payroll_runs', 'list_payroll_ytd', 'payroll_run_calculate', 'payroll_run_correct', 'payroll_run_create', 'payroll_run_discard',
  'payroll_run_get', 'payroll_run_release', 'payroll_run_review', 'payroll_ytd_import',
  // L7: a run in the ledger and out of it again.
  'payroll_run_post', 'payroll_run_reverse', 'payroll_run_pay',
  // L5 (paper 5, slice B): what a year's contributions are computed with.
  'payroll_year_choices_get', 'payroll_year_choices_set',
]);

/** The shadow verbs that work only in a book switched to payroll in TILL: `payroll_mode_not_inhouse` under `handoff`. */
export const LIVE_ONLY_VERBS = Object.freeze(['payroll_run_correct', 'payroll_run_pay', 'payroll_run_post', 'payroll_run_release', 'payroll_run_reverse', 'payroll_year_choices_set']);

/** The newest draft of the book, read through the door (creates nothing); an id that names none when there is none. */
const newestDraft = (fx) => rest(fx, 'list_payroll_runs', { all: true }).body.runs?.[0]?.draftId ?? 'psh_draft_none';

/** Year values of the canary person as a provider's CSV, base64. */
const canaryYtd = (fx) => Buffer.from(`employee_id;Name;gross;ahv_base;deductions\n${fx.people.p1};${CANARY.name};987654.32;987654.32;1000.00\n`).toString('base64');

/**
 * One valid input per shadow verb, built against the fixture (`(fx) => input`), with the canary of US-Q00.G1 in its
 * strings and amounts from L2 on. The walk fails a shadow verb without one: a verb nobody says how to call is a verb
 * nobody proved harmless.
 */
export const SHADOW_VERB_INPUTS = Object.freeze({
  payroll_wagetype_set: (fx) => ({
    number: '1000', name: CANARY_TEXT, reason: CANARY_TEXT, laZiffer: '1',
    costCenterId: fx.refs.costCenterId, projectId: fx.refs.projectId, phaseId: fx.refs.phaseId, idempotencyKey: 'canary-wt-1000',
  }),
  payroll_wagetype_retire: () => ({ number: '2200', reason: CANARY_TEXT, idempotencyKey: 'canary-wt-2200' }),
  payroll_statutory_set: (fx) => ({
    key: 'in_kind.car_min_month', year: 2026, value: CANARY_AMOUNT, note: CANARY_TEXT, source: CANARY_TEXT, fileId: fx.refs.fileId, idempotencyKey: 'canary-stat',
  }),
  list_payroll_wagetypes: () => ({ includeRetired: true, history: true }),
  list_payroll_statutory: () => ({ year: 2026 }),
  payroll_person_pay_set: (fx) => ({
    employeeId: fx.people.p1, kind: 'recurring', direction: 'addition', label: CANARY_TEXT, wagetypeNumber: '2000', accountNumber: '5000', amountMinor: 98765432, validFrom: '2026-01-01', reason: CANARY_TEXT,
    costCenterId: fx.refs.costCenterId, projectId: fx.refs.projectId, phaseId: fx.refs.phaseId, idempotencyKey: 'canary-pay',
  }),
  payroll_person_pay_get: (fx) => ({ employeeId: fx.people.p1, history: true }),
  payroll_insurer_set: () => ({ record: 'contract', kind: 'bvg', name: CANARY.name, contractNumber: CANARY.iban, validFrom: '2026-01-01', reason: CANARY_TEXT, idempotencyKey: 'canary-ins' }),
  list_payroll_insurers: () => ({ history: true }),
  payroll_year_open: () => ({ year: 2027, confirm: true, idempotencyKey: 'canary-year' }),
  payroll_run_create: (fx) => ({
    month: '2026-11', entries: [{ employeeId: fx.people.p1, wagetypeNumber: '2000', amountMinor: 98765432, label: CANARY_TEXT }], reason: CANARY_TEXT, idempotencyKey: 'canary-run',
  }),
  payroll_run_calculate: (fx) => ({ draftId: newestDraft(fx), idempotencyKey: 'canary-calc' }),
  payroll_run_review: (fx) => ({ draftId: newestDraft(fx), idempotencyKey: 'canary-review' }),
  payroll_run_release: (fx) => ({ draftId: newestDraft(fx), idempotencyKey: 'canary-release' }),
  payroll_run_correct: (fx) => ({ runId: newestDraft(fx), reason: CANARY_TEXT, idempotencyKey: 'canary-correct' }),
  payroll_run_post: (fx) => ({ runId: newestDraft(fx), confirm: true, idempotencyKey: 'canary-post' }),
  payroll_run_reverse: (fx) => ({ runId: newestDraft(fx), reason: CANARY_TEXT, idempotencyKey: 'canary-reverse' }),
  payroll_run_pay: (fx) => ({ runId: newestDraft(fx), bankAccountId: 'none', confirm: true, idempotencyKey: 'canary-pay' }),
  payroll_run_discard: (fx) => ({ draftId: newestDraft(fx), reason: CANARY_TEXT, idempotencyKey: 'canary-discard' }),
  list_payroll_runs: () => ({ all: true }),
  payroll_run_get: (fx) => ({ draftId: newestDraft(fx), recalculate: true }),
  payroll_ytd_import: (fx) => ({ year: 2026, throughMonth: '2026-06', contentBase64: canaryYtd(fx), fileName: CANARY_TEXT, reason: CANARY_TEXT, confirm: true, idempotencyKey: 'canary-ytd' }),
  list_payroll_ytd: () => ({ history: true }),
  payroll_year_choices_get: () => ({ year: 2026 }),
  payroll_year_choices_set: () => ({ year: 2026, refundOrder: 'oldest_first', reason: CANARY_TEXT, idempotencyKey: 'canary-choices' }),
});

/**
 * Dispatch one verb as the person seat. A registered verb goes through `handleRest` (where `runGoverned` is
 * `action.run` for a person, so the dispatch adds no row). A probe ActionDef that is not in the registry (the
 * self-tests' mutants) goes through the same door `handleRest` calls, `runGoverned`.
 */
export async function personDispatcher() {
  const { runGoverned } = await import('../../dist/api/agent-gate.js');
  return (fx, action, input) => {
    if (getAction(action.name) === action) return rest(fx, action.name, input);
    const body = runGoverned(fx.deps, action, { workspaceId: fx.workspaceId, ...input });
    return { status: body?.ok ? 200 : 422, body };
  };
}

/**
 * THE CHECKSUM WALK. For each action, called twice (with an idempotency key and without one): the sha256 of every
 * book table before and after the call must be equal, and (when `goldenOutputs` is given) the hand-off outputs
 * rendered after the call must equal the goldens byte for byte. Returns the problems; an empty list is green.
 */
export function checksumWalk(fx, { actions, inputs = SHADOW_VERB_INPUTS, dispatch, goldenOutputs }) {
  const problems = [];
  for (const action of actions) {
    const make = inputs[action.name];
    if (typeof make !== 'function') {
      problems.push({ verb: action.name, problem: 'no_input', reason: 'a shadow verb needs its input in SHADOW_VERB_INPUTS' });
      continue;
    }
    for (const keyed of [true, false]) {
      const input = { ...make(fx) };
      if (keyed) input.idempotencyKey ??= `guard-walk-${action.name}`;
      else delete input.idempotencyKey;
      const before = tableChecksums(fx.db);
      const answer = dispatch(fx, action, input);
      const changed = checksumDiff(before, tableChecksums(fx.db));
      if (changed.length > 0) problems.push({ verb: action.name, keyed, problem: 'book_changed', tables: changed, answer: answer?.body?.error ?? 'ok' });
      if (goldenOutputs !== undefined) {
        const differing = differingOutputs(goldenOutputs, renderHandoffOutputs(fx));
        if (differing.length > 0) problems.push({ verb: action.name, keyed, problem: 'handoff_output_changed', outputs: differing });
      }
    }
  }
  return problems;
}

/**
 * The mode walk's L1 leg: a write of `payroll.mode = inhouse` through `settings_set` answers
 * `payroll_inhouse_not_ready` and leaves every table checksum unchanged.
 */
export function inhouseWriteProbe(fx) {
  const before = tableChecksums(fx.db);
  const answer = rest(fx, 'settings_set', { key: 'payroll.mode', value: 'inhouse', reason: 'Wächter-Test', idempotencyKey: 'guard-mode-inhouse' });
  return { answer, changed: checksumDiff(before, tableChecksums(fx.db)) };
}

// --- Source census (US-Q00.G1 (a) and (d)) ------------------------------------------------------------------------

/** Every `.ts` file under `dir` (repo-relative, posix), sorted. */
export function sourceFiles(dir = 'src', root = ROOT) {
  const out = [];
  (function walk(abs) {
    for (const name of readdirSync(abs)) {
      const p = join(abs, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.ts')) out.push(relative(root, p).split(sep).join('/'));
    }
  })(join(root, dir));
  return out.sort();
}

/** `{ path, text }` for every `.ts` file under `src/`. */
export function readSources(root = ROOT) {
  return sourceFiles('src', root).map((path) => ({ path, text: readFileSync(join(root, path), 'utf8') }));
}

const parsed = new WeakMap();

/** The TypeScript syntax tree of a source (cached per source object), so a comment never counts as code. */
function treeOf(source) {
  let sf = parsed.get(source);
  if (sf === undefined) {
    sf = ts.createSourceFile(source.path, source.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    parsed.set(source, sf);
  }
  return sf;
}

/** Every string a source holds in code (string literals, and template literals with each `${...}` as `?`). */
export function stringsOf(source) {
  const out = [];
  (function visit(node) {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.push({ text: node.text, node });
    else if (ts.isTemplateExpression(node)) out.push({ text: [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join('?'), node });
    ts.forEachChild(node, visit);
  })(treeOf(source));
  return out;
}

const lineOf = (source, node) => treeOf(source).getLineAndCharacterOfPosition(node.getStart()).line + 1;

/** SQL that attaches or detaches a database, as it reads inside a string. */
const SQL_ATTACH = [
  /\b(?:attach|detach)\s+database\b/i,
  /\battach\s+(?:'[^']*'|"[^"]*"|\?|[:@$]\w+|[\w./-]+)\s+as\s+["'`[]?\w/i,
  /^\s*detach\s+(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|\w+)\s*;?\s*$/i,
];

/** The files that may attach or detach a database: the shadow store and the switch's promotion (Q00, D282 point 11). */
export const ATTACH_ALLOWED = Object.freeze(['src/core/payroll/inhouse/shadowStore.ts', 'src/core/payroll/inhouse/promote.ts']);

/**
 * Files that held an `ATTACH`/`DETACH` before the shadow existed, each with its reason. None on develop at
 * 20.12.2026 (measured by this census). A new entry needs the reason and a critic's eye: an attach anywhere else is
 * a second door into the book's connection.
 */
export const ATTACH_PINNED = Object.freeze({});

/**
 * A piece of an ASSEMBLED string that ends with the `ATTACH` or `DETACH` keyword (optionally `DATABASE`), the rest
 * to follow at run time (critic L1 code L2, mutant M10: `'ATTACH ' + JSON.stringify(p) + ' AS shadow'`). Token-level:
 * the keyword is a whole word and the last token of the piece, so `'attachment ' + x` and `x + ' AND attach = 0'` are
 * not SQL. Applied only to the operands of a string `+` and to the head and middles of a template with substitutions;
 * a lone literal `'attach'` stays a field name or a step name.
 */
const ASSEMBLED_ATTACH = /(^|[^\w])(attach|detach)(\s+database)?\s*$/i;

/** The string pieces of an assembled string: the literal operands of a `+` chain, and a template's head and middles. */
function assembledPieces(source) {
  const out = [];
  (function visit(node) {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      for (const side of [node.left, node.right]) {
        if (ts.isStringLiteral(side) || ts.isNoSubstitutionTemplateLiteral(side)) out.push({ text: side.text, node: side });
      }
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) {
      if (ts.isStringLiteral(node.right) || ts.isNoSubstitutionTemplateLiteral(node.right)) out.push({ text: node.right.text, node: node.right });
    } else if (ts.isTemplateExpression(node)) {
      out.push({ text: node.head.text, node });
      for (const span of node.templateSpans.slice(0, -1)) out.push({ text: span.literal.text, node });
    }
    ts.forEachChild(node, visit);
  })(treeOf(source));
  return out;
}

/**
 * The `ATTACH`/`DETACH` sites of the sources: a SQL string, an assembled string whose piece ends with the keyword
 * (by concatenation or a template), or a `.attach(` / `.detach(` call.
 */
export function attachSites(sources) {
  const sites = [];
  for (const source of sources) {
    for (const { text, node } of stringsOf(source)) {
      if (SQL_ATTACH.some((re) => re.test(text))) sites.push({ path: source.path, line: lineOf(source, node), what: 'sql', text: text.slice(0, 120) });
    }
    for (const { text, node } of assembledPieces(source)) {
      const line = lineOf(source, node);
      // One site per line: a template already read as SQL is not counted twice.
      if (ASSEMBLED_ATTACH.test(text) && !sites.some((s) => s.path === source.path && s.line === line)) sites.push({ path: source.path, line, what: 'assembled', text: text.slice(0, 120) });
    }
    (function visit(node) {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^(attach|detach)$/i.test(node.expression.name.text)) {
        sites.push({ path: source.path, line: lineOf(source, node), what: 'call', text: node.getText().slice(0, 120) });
      }
      ts.forEachChild(node, visit);
    })(treeOf(source));
  }
  return sites;
}

/** The attach sites outside the allowed and pinned files (an empty list is green). */
export function attachCensus(sources, { allowed = ATTACH_ALLOWED, pinned = ATTACH_PINNED } = {}) {
  return attachSites(sources).filter((s) => !allowed.includes(s.path) && !(s.path in pinned));
}

/** The constructors that open a SQLite connection: the driver's `Database`, the store's guarded one, the store. */
const OPENERS = new Set(['Database', 'GuardedDatabase', 'SqliteStore', 'BetterSqlite3']);

/**
 * The files that open a SQLite connection on develop at 20.12.2026, each with its reason (measured by this census).
 * Only `src/core/payroll/inhouse/shadowStore.ts` may join them for the shadow (Q00 "The shadow file"); any other new
 * opener could open the shadow file beside the book and needs a reason here and a critic's eye.
 */
export const OPENER_PINNED = Object.freeze({
  'src/api/bank-sync-worker.ts': 'D142: the bank sync worker opens its own connection on the same book file',
  'src/api/book-adopt.ts': 'D166 point 8: reads a book the person adopts, read-only, before it becomes the book',
  'src/api/mcp.ts': 'the MCP stdio server opens the book',
  'src/api/repair-install-host.ts': 'O01: the copy before a repair that installs itself opens the book read-only; for writing only its own working copy of that copy',
  'src/core/data/backupTry.ts': 'G04: the try of a backup restores it into a throwaway book and opens the backup\'s own file read-only to compare both',
  'src/core/data/portability.ts': 'G04: export, import and backup read and write whole-book files',
  'src/core/instance/carry.ts': 'M01 critic L1: an instance-scope env_copy opens the TARGET environment\'s previous book read-only (readonly and fileMustExist; only src/core/landscape/copy.ts imports it, with that path; both asserted in shadow-census.test.mjs) to carry its INSTANCE_TABLES into the rebuilt file; never a shadow file',
  'src/core/landscape/copy.ts': 'D126: the environment copies read the source book and write the copy',
  'src/core/landscape/operations.ts': 'D126: the environment operations open the copies they manage',
  'src/core/landscape/seed.ts': 'D126: seeds a new environment book',
  'src/core/store/pre-upgrade-backup.ts': 'the pre-upgrade backup copies the book file',
  'src/core/store/sqlite-store.ts': 'the store itself: the one connection to the book',
});
export const OPENER_ALLOWED = Object.freeze(['src/core/payroll/inhouse/shadowStore.ts']);

/** The files that construct a SQLite connection (`new Database(`, `new GuardedDatabase(`, `new SqliteStore(`). */
export function openerFiles(sources) {
  const files = new Set();
  for (const source of sources) {
    (function visit(node) {
      if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && OPENERS.has(node.expression.text)) files.add(source.path);
      ts.forEachChild(node, visit);
    })(treeOf(source));
  }
  return [...files].sort();
}

/** The openers outside the pinned and allowed files (an empty list is green). */
export function openerCensus(sources, { pinned = OPENER_PINNED, allowed = OPENER_ALLOWED } = {}) {
  return openerFiles(sources).filter((f) => !(f in pinned) && !allowed.includes(f));
}

/** The in-house engine's directory, its two bindings and the one action file that may import them (from L2). */
export const INHOUSE_DIR = 'src/core/payroll/inhouse/';
export const INHOUSE_BINDINGS = Object.freeze(['src/core/payroll/inhouse/realm.ts', 'src/core/payroll/inhouse/shadowStore.ts']);
/** The in-house action file (Q00 "Mode gate per verb"); L2 creates it under this name or renames it here. */
export const INHOUSE_ACTION_FILE = 'src/api/payroll-inhouse-actions.ts';

/**
 * Files outside `src/core/payroll/inhouse/` that may import from it, each with its reason. None on develop at
 * 20.12.2026: `round.ts` (L1) is imported by no engine file (only its test). A pin never covers `realm.ts` or
 * `shadowStore.ts` (rule 1 below has no pins).
 */
export const INHOUSE_IMPORT_PINNED = Object.freeze({});

/** The module specifiers a source imports or re-exports (static, `import()`, `require()`, `import x = require()`). */
export function importsOf(source) {
  const out = [];
  (function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : undefined;
      const names = bindings !== undefined && ts.isNamedImports(bindings) ? bindings.elements.map((el) => (el.propertyName ?? el.name).text) : null;
      out.push({ spec: node.moduleSpecifier.text, reexport: ts.isExportDeclaration(node), names });
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) {
      out.push({ spec: node.moduleReference.expression.text, reexport: false });
    } else if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0])) {
      const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if (isImport || isRequire) out.push({ spec: node.arguments[0].text, reexport: false });
    }
    ts.forEachChild(node, visit);
  })(treeOf(source));
  return out;
}

/** A relative specifier resolved to a repo-relative `.ts` path (`./x.js` -> `x.ts`, a directory -> its index). */
export function resolveSpec(fromPath, spec, known) {
  if (!spec.startsWith('.')) return null;
  const base = posix.normalize(posix.join(posix.dirname(fromPath), spec));
  const candidates = [base.replace(/\.js$/, '.ts'), base.replace(/\.mjs$/, '.mts'), `${base}.ts`, `${base}/index.ts`, base];
  return candidates.find((c) => known.has(c)) ?? candidates[0];
}

const underInhouse = (p) => p.startsWith(INHOUSE_DIR);
const isHandoffFile = (p) => (p.startsWith('src/core/payroll/') && !underInhouse(p)) || (/^src\/api\/payroll-[^/]*\.ts$/.test(p) && p !== INHOUSE_ACTION_FILE);

/**
 * The import census. Three rules, an empty list is green:
 *  1. a file that imports `realm.ts` or `shadowStore.ts`, directly or through a file that re-exports either, lies
 *     under `src/core/payroll/inhouse/` or is the in-house action file (no pins);
 *  2. no hand-off file (`src/core/payroll/` outside `inhouse/`, `src/api/payroll-*.ts` other than the in-house action
 *     file) imports anything from `src/core/payroll/inhouse/` (no pins);
 *  3. no other file outside `inhouse/` imports from it, unless pinned with a reason.
 */
/**
 * Census (a) (4), Q00 "The seam" (r7 M3): the named callers of the seam and the only names each imports from
 * `shadowStore.ts`. A caller importing any other name (or a namespace) fails rule 4.
 */
export const SEAM_CALLERS = Object.freeze({
  // The name only: what a backup folder may hold, so a half-written one can be told from a person's folder.
  'src/core/data/bookScratch.ts': ['SHADOW_BUNDLE_NAME'],
  'src/core/data/portability.ts': ['SHADOW_BUNDLE_NAME', 'shadowExists', 'shadowOrUnread', 'shadowRestore', 'shadowWasRestored', 'shadowSnapshot', 'shadowSnapshotFromFile', 'writeShadowSnapshot', 'ShadowRestoreHandle', 'ShadowSnapshot'],
  'src/core/landscape/copy.ts': ['shadowDeleteAllExcept', 'shadowDiscardStaging', 'shadowExists', 'shadowOrUnread', 'shadowSnapshot', 'ShadowRestoreHandle', 'ShadowSnapshot'],
  // `isShadowFileName` judges a name and opens nothing: no environment's ledger may be made under one.
  'src/core/landscape/operations.ts': ['isShadowFileName', 'shadowDeleteAllExcept', 'shadowFilesOf'],
  'src/core/store/pre-upgrade-backup.ts': ['shadowSnapshotAll'],
  'src/core/migration/testmandant.ts': ['shadowDeleteGone'],
  'src/api/mcp.ts': ['shadowTidy'],
  // The copy before a repair that installs itself: a shadow book goes with it, as before an upgrade.
  'src/api/repair-install-host.ts': ['shadowSnapshotAll'],
  // The same tidy as mcp.ts, once a held start is released.
  'src/api/up.ts': ['shadowTidy'],
});
const SHADOW_STORE_FILE = 'src/core/payroll/inhouse/shadowStore.ts';

export function importCensus(sources, { pinned = INHOUSE_IMPORT_PINNED, bindings = INHOUSE_BINDINGS, seamCallers = SEAM_CALLERS } = {}) {
  const known = new Set(sources.map((s) => s.path));
  const edges = sources.map((s) => ({ path: s.path, imports: importsOf(s).map((i) => ({ ...i, target: resolveSpec(s.path, i.spec, known) })).filter((i) => i.target !== null) }));
  // Rule 1's aliases: a file that re-exports a binding (or an alias) stands for it.
  const aliases = new Set(bindings);
  for (let grew = true; grew; ) {
    grew = false;
    for (const e of edges) {
      if (!aliases.has(e.path) && e.imports.some((i) => i.reexport && aliases.has(i.target))) {
        aliases.add(e.path);
        grew = true;
      }
    }
  }
  const problems = [];
  for (const e of edges) {
    const allowedImporter = underInhouse(e.path) || e.path === INHOUSE_ACTION_FILE;
    for (const i of e.imports) {
      const seam = seamCallers[e.path];
      if (seam !== undefined && i.target === SHADOW_STORE_FILE) {
        const outside = i.names === null || i.reexport ? ['*'] : i.names.filter((n) => !seam.includes(n));
        if (outside.length > 0) problems.push({ rule: 4, file: e.path, imports: i.target, names: outside, reason: 'a seam caller imports only its seam functions' });
        continue;
      }
      if (!allowedImporter && aliases.has(i.target)) problems.push({ rule: 1, file: e.path, imports: i.target, reason: 'only the in-house engine and its action file reach the realm or the shadow store' });
      else if (underInhouse(i.target) && isHandoffFile(e.path)) problems.push({ rule: 2, file: e.path, imports: i.target, reason: 'a hand-off file imports nothing from the in-house engine' });
      else if (underInhouse(i.target) && !allowedImporter && !(e.path in pinned)) problems.push({ rule: 3, file: e.path, imports: i.target, reason: 'an import of the in-house engine from outside it needs a pin with its reason' });
    }
  }
  return problems;
}

// --- Schema census --------------------------------------------------------------------------------------------------

/**
 * The live in-house tables of Q00 "Shadow payroll" (the book side of each twin pair). In L1 no shadow schema function
 * exists, so a live in-house table in the book would be a table without its twin: the census fails any of them. From
 * L2 the slice that creates one also creates its twin from the same column list, and this check compares the two.
 */
export const LIVE_INHOUSE_TABLES = Object.freeze([
  'payroll_wagetypes', 'payroll_statutory_values', 'payroll_insurers', 'payroll_person_pay', 'payroll_years', 'payroll_ytd',
  'payroll_run_drafts', 'payroll_run_draft_lines', 'payroll_qst_tariffs',
]);

/**
 * The schema census of one book connection: no table, index, view or trigger named `payroll_shadow_*` (by name or by
 * the table it belongs to), `PRAGMA database_list` lists `main` only, and no live in-house table without its twin.
 *
 * SQLite lists `temp` as soon as a connection holds one temporary object. A book's connection holds the three triggers of
 * the item history (`itemHistoryLedger.ts`, US-D00.25) and no other: anything else in `temp` is named here.
 */
export const BOOK_TEMP_TRIGGERS = Object.freeze(['item_history_on_delete', 'item_history_on_insert', 'item_history_on_update']);

export function schemaCensus(db, { liveTables = LIVE_INHOUSE_TABLES, twinsOf = shadowTableNames } = {}) {
  const problems = [];
  for (const row of db.prepare('SELECT type, name, tbl_name FROM sqlite_master').all()) {
    if (/^payroll_shadow_/i.test(row.name) || /^payroll_shadow_/i.test(row.tbl_name)) problems.push({ problem: 'shadow_in_book', type: row.type, name: row.name });
  }
  const databases = db.prepare('PRAGMA database_list').all().map((d) => d.name);
  const files = databases.filter((name) => name !== 'temp');
  if (files.length !== 1 || files[0] !== 'main') problems.push({ problem: 'second_database', databases });
  for (const row of db.prepare('SELECT type, name FROM sqlite_temp_master').all()) {
    if (row.type !== 'trigger' || !BOOK_TEMP_TRIGGERS.includes(row.name)) problems.push({ problem: 'temp_object', type: row.type, name: row.name });
  }
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
  const twins = new Set(twinsOf());
  for (const t of liveTables) {
    if (tables.has(t) && !twins.has(t.replace(/^payroll_/, 'payroll_shadow_'))) problems.push({ problem: 'live_table_without_twin', table: t });
  }
  return problems;
}

// --- Key census (US-Q00.G1 (d)) -------------------------------------------------------------------------------------

/** The develop commit the D282 build branched from (`git merge-base origin/develop` of `claude/build-lohn-l1`). */
export const SETTINGS_BASELINE_COMMIT = '9eec60fd6bfb13698656378b444faad07a9a0755';

/**
 * The keys a hand-off path may read by design (Q00 "Lohn settings", US-Q00.G1 (d)): each acts on a `handoff` book's
 * own outputs. Most are registered by a later slice (L1c, L2, L4, L5); a listed key that is not registered yet is
 * simply never read, so the census is green for it (critic L1 code L3).
 */
export const HANDOFF_KEYS = Object.freeze([
  'payroll.negative_net', 'payroll.offset_cap', 'payroll.claim_offset', 'payroll.claim_writeoff_account', 'payroll.claim_only_list',
  'payroll.claim_overpaid', 'payroll.claim_set_off', 'payroll.parallel_run', 'payroll.shadow_in_backup',
  // Lohn L4 (US-Q02.15, R-L72): the limit on salary advances. A hand-off advance reads it (`payout.ts`), default 0.
  'payroll.advance_limit_pct',
  // lohn-8 (US-Q02.21): a transfer the bank sent back is paid again by the hand-off's own pay step (`payout.ts`).
  'payroll.net_pay_resend',
]);

/** The files that define a key (its registry entry and its presentation), which is not a read. */
export const KEY_DEFINITION_FILES = Object.freeze(['src/core/settings/registry.ts', 'src/core/settings/presentation.ts']);

/**
 * The D282 key family: a key whose name carries the token `payroll` (`payroll.*`, `statutory.payroll_values`). Keys
 * other lanes add after the baseline are not the D282 build's and are left to their own guards.
 */
export const isPayrollFamilyKey = (key) => /(^|[._])payroll([._]|$)/.test(key);

/** The payroll-family key-shaped strings (`'payroll.x'`, `"statutory.payroll_values"`) a text quotes, sorted. */
export function quotedFamilyKeysOf(text) {
  return [...new Set([...text.matchAll(/['"`]([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)['"`]/g)].map((m) => m[1]).filter(isPayrollFamilyKey))].sort();
}

/**
 * The payroll-family keys quoted anywhere under `src/` at `SETTINGS_BASELINE_COMMIT` (a key registered then is quoted
 * where it is declared, whichever file declares it), read from git; null when the commit is not in this clone (the
 * public mirror is a squashed snapshot), and the recorded `goldens/settings-keys-baseline.json` stands in then.
 */
export function baselineKeysFromGit(root = ROOT) {
  try {
    const text = execFileSync('git', ['-C', root, 'grep', '-h', '-o', '-E', "['\"`][a-z][a-z0-9_]*(\\.[a-z0-9_]+)+['\"`]", SETTINGS_BASELINE_COMMIT, '--', 'src'], {
      encoding: 'utf8', env: cleanGitEnv(), stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024,
    });
    return quotedFamilyKeysOf(text);
  } catch {
    return null;
  }
}

/** The D282 keys: in the registry now, of the payroll family, and not declared at the baseline. Sorted. */
export function addedPayrollKeys(currentKeys, baselineKeys) {
  const base = new Set(baselineKeys);
  return [...new Set(currentKeys)].filter((k) => isPayrollFamilyKey(k) && !base.has(k)).sort();
}

/** A string that reads a setting row by SQL and names `key` in it. */
const sqlReadsKey = (text, key) => /workspace_setting/i.test(text) && new RegExp(`(^|[^\\w.])${key.replace(/\./g, '\\.')}(?![\\w.])`).test(text);

/**
 * The key census: every read of a key the D282 build added (in the registry now, absent at the baseline), outside
 * `src/core/payroll/inhouse/`, except the hand-off keys. A read is the key as a whole string in code (the argument
 * of `getSetting`, `settingAnswer`, `answeredSetting`, `settingInForce`, a constant later passed to one, a map key)
 * or a SQL string on `workspace_setting` naming it; a comment or a sentence that mentions the key is not a read.
 * The key's own registry entry and presentation are not reads. An empty list is green.
 */
export function keyCensus(
  sources,
  addedKeys,
  { handoffKeys = HANDOFF_KEYS, definitionFiles = KEY_DEFINITION_FILES, dynamicPinned = DYNAMIC_KEY_PINNED } = {},
) {
  const engineKeys = addedKeys.filter((k) => !handoffKeys.includes(k));
  const problems = [];
  for (const source of sources) {
    if (underInhouse(source.path) || definitionFiles.includes(source.path)) continue;
    for (const { text, node } of stringsOf(source)) {
      for (const key of engineKeys) {
        if (text === key || sqlReadsKey(text, key)) problems.push({ file: source.path, line: lineOf(source, node), key });
      }
    }
  }
  return [...problems, ...dynamicKeyCensus(sources, { pinned: dynamicPinned })];
}

// --- Keys assembled at run time (critic L1 code L2, mutant M12) ------------------------------------------------------

/** The settings readers whose second argument is a key. */
const KEY_READERS = new Set(['getSetting', 'settingAnswer', 'answeredSetting', 'settingInForce']);

/** A literal that is the payroll prefix or starts with it (`'payroll'`, `'payroll.'`, `'payroll.round'`). */
const PAYROLL_FRAGMENT = /^payroll(\.|$)/;

/** The files that may assemble a payroll key: its definitions, the mode accessor and the in-house engine. */
const mayAssembleKeys = (p) => underInhouse(p) || KEY_DEFINITION_FILES.includes(p) || p === MODE_ACCESSOR_FILE;

/**
 * Files outside the in-house engine that assemble a payroll key at run time, each with its reason. None on develop at
 * 20.12.2026 (measured by this census). A pin needs a reason and a critic's eye.
 */
export const DYNAMIC_KEY_PINNED = Object.freeze({
  // G04 item 18 (26.12.2026): `GIVES_AGENT_NOTHING` names the section `'payroll.'` among the sections whose settings give the agent nothing.
  // `agentPowerClass` only compares a key it is handed with that word (`startsWith`); the file reads and writes no setting value.
  'src/core/settings/agentPowerSettings.ts': 'names the section in the table of what a restore leaves as it is; compares, never reads',
});

/** The `const` initializer of `name` in the same source (the nearest declaration by text), or null. */
function constInitializerOf(source, name) {
  let found = null;
  (function visit(node) {
    if (found !== null) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) found = node.initializer;
    else ts.forEachChild(node, visit);
  })(treeOf(source));
  return found;
}

/** Whether a node's subtree holds a payroll-prefix literal or a template whose head starts with `payroll`. */
function holdsPayrollFragment(node) {
  let hit = false;
  (function visit(n) {
    if (hit) return;
    if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && PAYROLL_FRAGMENT.test(n.text)) hit = true;
    else if (ts.isTemplateExpression(n) && /^payroll/.test(n.head.text)) hit = true;
    else ts.forEachChild(n, visit);
  })(node);
  return hit;
}

/**
 * A key argument that only CHOOSES between whole literal keys (`zero ? 'payroll.zero_net' : 'payroll.negative_net'`):
 * each key is written out where the static census reads it, so this is not an assembled key.
 */
function isStaticKeyChoice(node) {
  if (ts.isStringLiteralLike(node)) return true;
  if (ts.isParenthesizedExpression(node)) return isStaticKeyChoice(node.expression);
  if (ts.isConditionalExpression(node)) return isStaticKeyChoice(node.whenTrue) && isStaticKeyChoice(node.whenFalse);
  return false;
}

/** The leftmost operand of a `+` chain. */
function leftmostOf(node) {
  let n = node;
  while (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) n = n.left;
  while (ts.isParenthesizedExpression(n)) n = n.expression;
  return n;
}

/**
 * The places a source assembles a payroll key at run time. Conservative, so a red may be a sentence rather than a key
 * (then it is pinned with its reason):
 *  1. a string literal that is exactly `'payroll.'`, or a template with substitutions whose head starts `payroll.`;
 *  2. a `+` chain whose leftmost operand is a string literal starting `payroll.`;
 *  3. a call of `getSetting`, `settingAnswer`, `answeredSetting` or `settingInForce` whose key argument is not a
 *     string literal and holds a `payroll` literal or template (directly, or through a `const` of the same file):
 *     `['payroll', 'rounding'].join('.')`, `prefix + name` with `const prefix = 'payroll.'`. A choice between whole
 *     literal keys (a conditional of two literals) is static and left to the literal census.
 * The limit: a key built in another file and passed in as a parameter is not followed; rule 1 and 2 still see its
 * pieces where they are written.
 */
export function dynamicKeySites(sources) {
  const sites = [];
  for (const source of sources) {
    const push = (node, what) => sites.push({ file: source.path, line: lineOf(source, node), what, text: node.getText().slice(0, 120) });
    (function visit(node) {
      if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === 'payroll.') push(node, 'prefix_literal');
      else if (ts.isTemplateExpression(node) && /^payroll\./.test(node.head.text)) push(node, 'prefix_template');
      else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && !(ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken && node.parent.left === node)) {
        const left = leftmostOf(node);
        if ((ts.isStringLiteral(left) || ts.isNoSubstitutionTemplateLiteral(left)) && /^payroll\./.test(left.text)) push(node, 'concatenation');
      } else if (ts.isCallExpression(node) && node.arguments.length >= 2) {
        const callee = ts.isIdentifier(node.expression) ? node.expression.text : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : '';
        let arg = node.arguments[1];
        if (KEY_READERS.has(callee) && !ts.isStringLiteralLike(arg)) {
          if (ts.isIdentifier(arg)) arg = constInitializerOf(source, arg.text) ?? arg;
          if (!isStaticKeyChoice(arg) && holdsPayrollFragment(arg)) push(node, 'assembled_key_argument');
        }
      }
      ts.forEachChild(node, visit);
    })(treeOf(source));
  }
  return sites;
}

/** The run-time key sites outside the in-house engine, the key definitions and `mode.ts`, unless pinned. */
export function dynamicKeyCensus(sources, { pinned = DYNAMIC_KEY_PINNED } = {}) {
  return dynamicKeySites(sources.filter((s) => !mayAssembleKeys(s.path))).filter((s) => !(s.file in pinned));
}

// --- The one read of payroll.mode (ruling R-L35, critic L1 code M2) --------------------------------------------------

/** The file of `effectivePayrollMode`, the engine's one read of `payroll.mode`. */
export const MODE_ACCESSOR_FILE = 'src/core/payroll/mode.ts';

/**
 * The files that may name `payroll.mode` under `src/`, each with its reason. Any other file reads the mode through
 * `effectivePayrollMode`, so a stored `inhouse` (written by the released build) is never in force (R-L35).
 */
export const MODE_KEY_FILES = Object.freeze({
  'src/core/payroll/mode.ts': 'effectivePayrollMode, the one read, and the write refusal it names',
  'src/core/settings/registry.ts': "the key's definition",
  'src/core/settings/presentation.ts': "the key's presentation",
  'src/core/settings/settings.ts': "binds PAYROLL_MODE_RULE to the key and serves the key's schema (offeredSchema); no engine read",
});

/**
 * Critic r2 N2: an excepted file that is not only definitions (`settings.ts` is one of the engine's most edited files)
 * is excepted SITE BY SITE, not as a whole: each top-level declaration that may name `payroll.mode` with the number of
 * times it does. Any other site in the file (a new `payrollIsInhouse` reading the key, a second read inside
 * `offeredSchema`) is red.
 */
export const MODE_KEY_SITES = Object.freeze({
  'src/core/settings/settings.ts': Object.freeze({
    offeredSchema: 1, // serves the key's schema without `inhouse` (US-Q04.22, R-L37)
    SETTING_RULES: 1, // `'payroll.mode': PAYROLL_MODE_RULE`, the rule binding (R-L34)
  }),
});

/** The name of the top-level declaration (function, class, variable statement) a node sits in, `<top>` otherwise. */
function topLevelNameOf(node) {
  let n = node;
  while (n.parent !== undefined && !ts.isSourceFile(n.parent)) n = n.parent;
  if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) && n.name !== undefined) return n.name.text;
  if (ts.isVariableStatement(n)) return n.declarationList.declarations.map((d) => d.name.getText()).join(',');
  return '<top>';
}

/** The `payroll.mode` sites of one source: the key as a whole string, or a SQL string on `workspace_setting` naming it. */
function modeKeySites(source) {
  return stringsOf(source).filter(({ text }) => text === 'payroll.mode' || sqlReadsKey(text, 'payroll.mode'));
}

/**
 * The census of `payroll.mode`: the key as a whole string in code, or a SQL string on `workspace_setting` naming it,
 * outside `MODE_KEY_FILES`, plus, in a file of `MODE_KEY_SITES`, every site outside its pinned declarations or beyond
 * their pinned count, plus every run-time key site outside the files that may assemble keys. Empty is green.
 */
export function modeReadCensus(sources, { allowed = MODE_KEY_FILES, sites = MODE_KEY_SITES } = {}) {
  const problems = [];
  for (const source of sources) {
    const found = modeKeySites(source);
    if (source.path in sites) {
      const pinned = sites[source.path];
      const seen = {};
      for (const { node } of found) {
        const decl = topLevelNameOf(node);
        seen[decl] = (seen[decl] ?? 0) + 1;
        if (!(decl in pinned) || seen[decl] > pinned[decl]) problems.push({ file: source.path, line: lineOf(source, node), what: `read outside the pinned sites (${decl})` });
      }
      continue;
    }
    if (source.path in allowed) continue;
    for (const { node } of found) problems.push({ file: source.path, line: lineOf(source, node), what: 'read' });
  }
  return [...problems, ...dynamicKeyCensus(sources)];
}

// --- The shadow file suffix (US-Q00.G1 (a) (3)) -----------------------------------------------------------------------

/** The one file that may name the shadow file suffix; `SHADOW_BUNDLE_NAME` is its export for the backup (L2 pins both). */
export const SHADOW_SUFFIX_FILE = 'src/core/payroll/inhouse/shadowStore.ts';

/**
 * The files under `src/` whose text names the shadow file suffix `payroll-shadow` (code or comment, any case), other
 * than `shadowStore.ts`. In L1 no shadow exists and no file names it; L2 creates `shadowStore.ts` and its
 * `SHADOW_BUNDLE_NAME`, so `portability.ts` names no suffix. Empty is green.
 */
export function shadowSuffixCensus(sources, { allowed = [SHADOW_SUFFIX_FILE] } = {}) {
  return sources.filter((s) => !allowed.includes(s.path) && /payroll-shadow/i.test(s.text)).map((s) => s.path);
}

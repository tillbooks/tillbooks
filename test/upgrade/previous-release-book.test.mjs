// UPGRADE SAFETY: a customised book written by a PUBLISHED release opens with this build and keeps everything a
// person chose (spec 04, the continuous-update contract U1 to U5).
//
// The per-migration suites (`test/core/store-*-migration.test.mjs`) build an old book by hand, and the
// compatibility corpus (`test/customization/config-corpus.test.mjs`) applies packages this build wrote. Neither
// opens a book an earlier release really wrote. This suite does: every book under `books/` was written by the
// release its name carries (`scripts/upgrade/build-release-book.mjs` installs that release from npm and drives its
// own verbs), and each one is opened here by the current code. The newest book is the previous published release;
// older books stay, so the migrations between them and today keep running against a real file.
//
// Per book it asserts: the export is the release's book (digest); the open reaches SCHEMA_GENERATION and a second
// open changes nothing; the upgraded book has the shape of a fresh one; every posted entry and line is unchanged
// and the trial balance is the release's; every stored setting resolves to the value the person chose (or to its
// declared retirement); no money-path default moved under the book; fields, views, templates and rules are intact
// and still apply; the configuration export applies cleanly to a fresh book.
//
// SYNTHETIC BY CONSTRUCTION: the books hold the release's own demo company and invented names (see the builder).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import Database from 'better-sqlite3';

import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { RETIRED_VALUES, SETTING_DEFAULT_CHANGES, retiredSetting, settingDef } from '../../dist/core/settings/index.js';
import { isMoneyPathSetting } from '../../dist/core/settings/moneyPath.js';
import { normalisePackage } from '../../dist/core/customization/package/package.js';
import { canonicalize } from '../../dist/core/customization/package/canonical.js';
import { bookDigest, columnNames, restoreBook, tableRows } from './lib/book-sql.mjs';

const BOOKS = new URL('./books/', import.meta.url);
const REPO = new URL('../../', import.meta.url);

/** Compare two release versions: numbers by value, a prerelease below its release. */
function compareVersions(a, b) {
  const parse = (v) => {
    const [core, pre = ''] = v.split('-');
    return { core: core.split('.').map(Number), pre: pre === '' ? null : pre.split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i += 1) if (x.core[i] !== y.core[i]) return x.core[i] - y.core[i];
  if (x.pre === null || y.pre === null) return x.pre === y.pre ? 0 : x.pre === null ? 1 : -1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i += 1) {
    if (x.pre[i] === undefined) return -1;
    if (y.pre[i] === undefined) return 1;
    if (x.pre[i] !== y.pre[i]) return typeof x.pre[i] === 'number' && typeof y.pre[i] === 'number' ? x.pre[i] - y.pre[i] : String(x.pre[i]) < String(y.pre[i]) ? -1 : 1;
  }
  return 0;
}

const FILES = readdirSync(BOOKS);
const RELEASES = FILES.filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -'.json'.length)).sort(compareVersions);

const noteOf = (release) => JSON.parse(readFileSync(new URL(`${release}.json`, BOOKS), 'utf8'));
const sqlOf = (release) => gunzipSync(readFileSync(new URL(`${release}.sql.gz`, BOOKS))).toString('utf8');
const same = (a, b) => JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));

/** The journal as the release stored it: read with the columns the OLD file has, so a later added column cannot hide a change. */
const JOURNAL_TABLES = ['journal_entry', 'journal_line', 'journal_entry_number'];
function journalOf(db, columns) {
  return tableRows(db, Object.fromEntries(JOURNAL_TABLES.map((t) => [t, columns[t]])));
}

/** Debit and credit per workspace and account over every posted entry, straight from the rows. */
function rawTrialBalance(db) {
  return db
    .prepare(
      `SELECT e.workspace_id AS workspaceId, l.account_id AS accountId,
              SUM(l.debit_minor) AS debitMinor, SUM(l.credit_minor) AS creditMinor,
              SUM(l.base_debit_minor) AS baseDebitMinor, SUM(l.base_credit_minor) AS baseCreditMinor
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.status = 'posted'
        GROUP BY e.workspace_id, l.account_id
        ORDER BY e.workspace_id, l.account_id`,
    )
    .all();
}

/**
 * The default changes a book of this release had not met. A key whose default moved twice since is pinned once, at the value the
 * release had: the first of them.
 */
const changesNotMet = (note) =>
  SETTING_DEFAULT_CHANGES.filter((c) => c.generation > note.schemaGeneration).filter((c, i, all) => all.findIndex((x) => x.key === c.key) === i);

/**
 * One release book, rebuilt in a temporary folder: what the file held BEFORE this build touched it, then the same
 * file opened by the current store (which migrates it), with a person at the Studio to call verbs.
 */
function upgraded(t, release) {
  const note = noteOf(release);
  const dir = mkdtempSync(join(tmpdir(), 'till-upgrade-'));
  const file = join(dir, 'book.db');
  const raw = new Database(file);
  restoreBook(raw, sqlOf(release));
  const columns = Object.fromEntries(JOURNAL_TABLES.map((name) => [name, columnNames(raw, name)]));
  const before = {
    generation: Number(raw.pragma('user_version', { simple: true })),
    digest: bookDigest(raw),
    columns,
    journal: journalOf(raw, columns),
    trialBalance: rawTrialBalance(raw),
    storedSettings: raw.prepare('SELECT workspace_id AS workspaceId, key, value_json AS valueJson FROM workspace_setting ORDER BY workspace_id, key').all(),
  };
  raw.close();
  const store = new SqliteStore({ location: file });
  t.after(() => {
    try {
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const deps = { store, clock: fixedClock(`${note.builtOn}T12:00:00.000Z`), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backup') };
  const callIn = (workspaceId, name, input = {}) => getAction(name).run(deps, { workspaceId, ...input });
  const call = (name, input = {}) => callIn(note.workspaces.demo, name, input);
  const must = (name, input = {}) => {
    const r = call(name, input);
    assert.equal(r.ok, true, `${name} on the upgraded ${release} book: ${JSON.stringify(r).slice(0, 400)}`);
    return r;
  };
  return { note, dir, file, before, store, deps, call, callIn, must };
}

/** A fresh book of this build, with a person at the Studio. */
function freshBook(t) {
  const store = new SqliteStore({});
  t.after(() => store.close());
  const dir = mkdtempSync(join(tmpdir(), 'till-upgrade-fresh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const deps = { store, clock: fixedClock('2026-12-10T12:00:00.000Z'), ids: sequenceIdGen(), actor: 'studio', supportDir: join(dir, 'support'), backupDir: join(dir, 'backup') };
  const created = getAction('create_workspace').run(deps, { name: 'Frisch Muster AG', idempotencyKey: 'fresh' });
  assert.equal(created.ok, true, JSON.stringify(created));
  const call = (name, input = {}) => getAction(name).run(deps, { workspaceId: created.workspaceId, ...input });
  return { store, call };
}

/**
 * Critic r1 F3: the note holds null for an answer only where the release did not have the verb. A null from any
 * other cause (a read that failed) must not turn a comparison off.
 */
function answerOf(note, name) {
  const answer = note.answers[name];
  if (answer !== null && answer !== undefined) return answer;
  const step = note.steps.find((x) => x.step === `read ${name}`);
  assert.equal(step?.skipped, 'verb not in this release', `${note.release}.json has no answer for "${name}" and no step saying the release lacks the verb`);
  return null;
}

/** What a value a release stored under `key` is today: the same key and value, or its declared retirement. */
function today(key, value) {
  const retiredValue = RETIRED_VALUES.find((r) => r.key === key && same(r.value, value));
  if (settingDef(key) !== undefined) return { kind: 'live', key, value: retiredValue === undefined ? value : retiredValue.successor };
  const retired = retiredSetting(key);
  if (retired === undefined) return { kind: 'unknown' };
  if (retired.successor === null) return { kind: 'retired', decision: retired.decision };
  const mapped = typeof value === 'string' && retired.mapValue !== undefined && value in retired.mapValue ? retired.mapValue[value] : value;
  return { kind: 'renamed', key: retired.successor, value: mapped };
}

/** The layers of a package as this build reads it (format upgraded, retirements mapped). */
function layersOf(pkg) {
  const read = normalisePackage(pkg);
  assert.ok('normalised' in read, `this build cannot read the package: ${JSON.stringify(read).slice(0, 300)}`);
  const n = read.normalised;
  const fields = {};
  for (const [kind, m] of n.fields) fields[kind] = Object.fromEntries(m);
  return canonicalize({ settings: Object.fromEntries(n.settings), forms: Object.fromEntries(n.forms), fields });
}

/** A second statement of the book's bank account, one debit from the rule's counterparty. */
function secondStatement(note) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
<BkToCstmrStmt><GrpHdr><MsgId>BOOK-STMT-2-msg</MsgId><CreDtTm>${note.builtOn}T09:00:00</CreDtTm></GrpHdr>
<Stmt><Id>BOOK-STMT-2</Id><ElctrncSeqNb>2</ElctrncSeqNb>
<FrToDt><FrDtTm>${note.builtOn}T00:00:00</FrDtTm><ToDtTm>${note.builtOn}T23:59:59</ToDtTm></FrToDt>
<Acct><Id><IBAN>CH9300762011623852957</IBAN></Id></Acct>
<Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">951.40</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal>
<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="CHF">939.10</Amt><CdtDbtInd>CRDT</CdtDbtInd></Bal>
<Ntry><NtryRef>BOOK-NTRY-2</NtryRef><Amt Ccy="CHF">12.30</Amt><CdtDbtInd>DBIT</CdtDbtInd>
<Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>${note.builtOn}</Dt></BookgDt><ValDt><Dt>${note.builtOn}</Dt></ValDt>
<BkTxCd><Domn><Cd>PMNT</Cd><Fmly><Cd>ICDT</Cd><SubFmlyCd>OTHR</SubFmlyCd></Fmly></Domn></BkTxCd>
<NtryDtls><TxDtls><RltdPties><Cdtr><Pty><Nm>Papeterie Lindenhof AG</Nm></Pty></Cdtr><CdtrAcct><Id><IBAN>CH5604835012345678009</IBAN></Id></CdtrAcct></RltdPties></TxDtls></NtryDtls>
</Ntry></Stmt></BkToCstmrStmt></Document>`;
}

// --- the books themselves ---------------------------------------------------------------------------------

test('every release book has its note, and the newest one is the previous published release', () => {
  assert.ok(RELEASES.length > 0, 'test/upgrade/books holds no release book');
  for (const release of RELEASES) {
    assert.ok(FILES.includes(`${release}.sql.gz`), `${release}.json has no ${release}.sql.gz beside it`);
    const note = noteOf(release);
    assert.equal(note.release, release, `${release}.json names another release`);
    assert.ok(note.schemaGeneration <= SCHEMA_GENERATION, `${release} is at generation ${note.schemaGeneration}, above this build`);
  }
  for (const f of FILES.filter((x) => x.endsWith('.sql.gz'))) assert.ok(RELEASES.includes(f.slice(0, -'.sql.gz'.length)), `${f} has no note`);

  // The release step: once a version is on npm, its book is built and committed (`node ops/release.mjs plan`
  // lists the command). `package.json` carries the version being released or the last one released, so the
  // newest book is that version or the one before it in the What's new ledger. A second release without the
  // book of the first reds this.
  const version = JSON.parse(readFileSync(new URL('package.json', REPO), 'utf8')).version;
  const ledger = JSON.parse(readFileSync(new URL('src/core/releases/whats-new.json', REPO), 'utf8'))
    .releases.map((r) => r.version)
    .filter((v) => /^\d/.test(v));
  const at = ledger.indexOf(version);
  const allowed = at === -1 ? [version, ledger[0]] : [version, ledger[at + 1]];
  const newest = RELEASES[RELEASES.length - 1];
  assert.ok(
    allowed.includes(newest),
    `the newest release book is ${newest}, but package.json is at ${version}: build the book of the last published release with "node scripts/upgrade/build-release-book.mjs --release <version>" and commit it`,
  );
});

for (const release of RELEASES) {
  test(`${release}: the export rebuilds the book the release wrote`, (t) => {
    const { note, before } = upgraded(t, release);
    assert.equal(createHash('sha256').update(sqlOf(release), 'utf8').digest('hex'), note.sqlSha256, 'the SQL export is not the one the note describes');
    assert.equal(before.digest, note.bookDigest, 'the rebuilt file is not the book the release wrote');
    assert.equal(before.generation, note.schemaGeneration);
    assert.equal(before.journal.journal_entry.length, note.counts.journalEntries);
    assert.equal(before.journal.journal_line.length, note.counts.journalLines);
    assert.ok(note.counts.journalEntries > 0 && note.counts.journalLines > 0, 'a release book holds posted entries');
  });

  test(`${release}: the open migrates to generation ${SCHEMA_GENERATION}, a second open changes nothing, and the shape is a fresh book's`, (t) => {
    const { file, store } = upgraded(t, release);
    assert.equal(Number(store.db.pragma('user_version', { simple: true })), SCHEMA_GENERATION);

    // the shape of a book this build creates today: every table, column, index, trigger and view
    const shape = (db) => {
      const tables = {};
      for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) {
        tables[name] = db
          .prepare('SELECT name, type, "notnull" AS required, dflt_value AS dflt, pk, hidden FROM pragma_table_xinfo(?)')
          .all(name)
          .map((c) => `${c.name} ${c.type} ${c.required} ${c.dflt} ${c.pk} ${c.hidden}`)
          .sort();
      }
      const others = {};
      for (const o of db.prepare("SELECT type, name, sql FROM sqlite_master WHERE type IN ('index', 'trigger', 'view') AND name NOT LIKE 'sqlite_%'").all()) {
        others[`${o.type} ${o.name}`] = o.sql;
      }
      return { tables, others };
    };
    const fresh = new SqliteStore({});
    t.after(() => fresh.close());
    const want = shape(fresh.db);
    const got = shape(store.db);
    assert.deepEqual(Object.keys(got.tables).sort(), Object.keys(want.tables).sort(), 'the upgraded book and a fresh book hold different tables');
    for (const name of Object.keys(want.tables)) assert.deepEqual(got.tables[name], want.tables[name], `table ${name} differs from a fresh book's`);
    assert.deepEqual(got.others, want.others, 'an index, trigger or view differs from a fresh book');

    // a second open of the upgraded file is a no-op
    store.db.pragma('wal_checkpoint(TRUNCATE)');
    const once = bookDigest(store.db);
    const again = new SqliteStore({ location: file });
    t.after(() => again.close());
    assert.equal(Number(again.db.pragma('user_version', { simple: true })), SCHEMA_GENERATION);
    assert.equal(bookDigest(again.db), once, 'opening the upgraded book a second time changed it');
  });

  test(`${release}: every posted entry and line is unchanged, and the trial balance is the release's`, (t) => {
    const { note, before, store, must } = upgraded(t, release);
    // row for row, on every column the release wrote
    const after = journalOf(store.db, before.columns);
    for (const table of JOURNAL_TABLES) assert.deepEqual(after[table], before.journal[table], `${table} changed under the upgrade`);
    assert.deepEqual(rawTrialBalance(store.db), before.trialBalance, 'the sums over the posted lines changed under the upgrade');
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n, note.counts.journalEntries);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM journal_line').get().n, note.counts.journalLines);

    // and the report a person reads gives the figures the release gave
    const asked = note.answers.trialBalance;
    const figures = (tb) => tb.rows.map((r) => [r.account.number, r.openingMinor, r.debitMinor, r.creditMinor, r.closingMinor]);
    const now = must('trial_balance', { periodStart: asked.period.start, periodEnd: asked.period.end });
    assert.deepEqual(figures(now), figures(asked), 'trial_balance answers other figures than the release did');
    assert.ok(figures(asked).length >= 4, 'the release book has a trial balance worth comparing');
    const listed = must('list_journal', {});
    assert.deepEqual(
      listed.entries.map((e) => [e.id, e.date, e.status, e.total, e.description]).sort(),
      note.answers.journal.entries.map((e) => [e.id, e.date, e.status, e.total, e.description]).sort(),
      'list_journal lists other entries than the release did',
    );
  });

  test(`${release}: every stored setting resolves to what the person chose, or to its declared retirement`, (t) => {
    const { note, before, store, callIn } = upgraded(t, release);
    const seen = { live: 0, renamed: 0, retired: 0 };
    for (const [name, stored] of [['demo', note.settings.demoStored], ['everything', note.settings.everythingStored]]) {
      const workspaceId = note.workspaces[name];
      assert.ok(Object.keys(stored).length > 0, `the ${name} company of ${release} stores settings`);
      for (const [key, value] of Object.entries(stored)) {
        const now = today(key, value);
        assert.notEqual(now.kind, 'unknown', `${release} stored ${key}, which this build neither knows nor lists in RETIRED_SETTINGS (U2: a key is forever)`);
        const got = callIn(workspaceId, 'settings_get', { key });
        if (now.kind === 'retired') {
          // a key retired without a successor: named as retired (never unknown), and the stored row is still the person's
          assert.equal(got.ok, false);
          assert.equal(got.error, 'retired_setting', `${key} must answer as retired: ${JSON.stringify(got)}`);
          const row = store.db.prepare('SELECT value_json AS valueJson FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(workspaceId, key);
          assert.deepEqual(row === undefined ? undefined : JSON.parse(row.valueJson), value, `the stored ${key} was removed or rewritten`);
        } else {
          assert.equal(got.ok, true, `settings_get ${key}: ${JSON.stringify(got).slice(0, 300)}`);
          assert.equal(got.setting.key, now.key);
          assert.deepEqual(got.setting.value, now.value, `${name}: ${key} was ${JSON.stringify(value)} in ${release} and resolves to ${JSON.stringify(got.setting.value)} now`);
          assert.equal(got.setting.overridden, true, `${key} no longer reads as stored`);
          assert.equal(got.setting.stale, false, `this build ignores the stored value of ${key}`);
          if (now.kind === 'renamed') assert.equal(got.aliasOf, key);
        }
        seen[now.kind] += 1;
      }
    }
    assert.ok(seen.live >= 6, 'the book holds live stored settings');

    // U1: the upgrade writes no choice away. Every row the release stored is still there with its value, or moved to its successor.
    for (const row of before.storedSettings) {
      const now = today(row.key, JSON.parse(row.valueJson));
      const key = now.kind === 'renamed' ? now.key : row.key;
      const kept = store.db.prepare('SELECT value_json AS valueJson FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(row.workspaceId, key);
      assert.ok(kept !== undefined, `the stored setting ${row.key} of ${row.workspaceId} is gone after the upgrade`);
      // unchanged, or (for a value this build retired) rewritten to exactly its declared successor
      if (now.kind !== 'renamed' && kept.valueJson !== row.valueJson) {
        assert.deepEqual(JSON.parse(kept.valueJson), now.value, `the stored setting ${row.key} was rewritten by the upgrade`);
      }
    }

    // U1, the other direction (critic r1 F2): the upgrade stores no choice nobody made. A row that is new after
    // the open is a declared default change the book had not met yet, pinned at the OLD default, with its change
    // row written by the migration. A conditional pin that fires on a later book is named here when it appears.
    const had = new Set(before.storedSettings.map((r) => `${r.workspaceId}|${r.key}`));
    const carried = new Set(before.storedSettings.map((r) => {
      const now = today(r.key, JSON.parse(r.valueJson));
      return `${r.workspaceId}|${now.kind === 'renamed' ? now.key : r.key}`;
    }));
    const added = store.db
      .prepare('SELECT workspace_id AS workspaceId, key, value_json AS valueJson FROM workspace_setting ORDER BY workspace_id, key')
      .all()
      .filter((r) => !had.has(`${r.workspaceId}|${r.key}`) && !carried.has(`${r.workspaceId}|${r.key}`));
    for (const row of added) {
      const pin = changesNotMet(note).find((c) => c.key === row.key);
      assert.ok(pin !== undefined, `the upgrade stored ${row.key} = ${row.valueJson} in ${row.workspaceId}, a choice nobody made and no recorded default change explains (U1)`);
      assert.deepEqual(JSON.parse(row.valueJson), pin.from, `${row.key} is pinned at another value than the old default`);
      const change = store.db
        .prepare("SELECT new_value_json AS newValueJson FROM workspace_setting_change WHERE workspace_id = ? AND key = ? AND capability = 'migration'")
        .get(row.workspaceId, row.key);
      assert.ok(change !== undefined, `the pin of ${row.key} in ${row.workspaceId} left no change row`);
      assert.equal(change.newValueJson, row.valueJson);
    }
    // A company that had stored its own value for a key keeps it (the loop above) and gets no pin.
    const pinsDue = Object.values(note.workspaces).flatMap((ws) =>
      changesNotMet(note).filter((c) => !had.has(`${ws}|${c.key}`)).map((c) => `${ws}|${c.key}`),
    );
    assert.deepEqual(added.map((r) => `${r.workspaceId}|${r.key}`).sort(), pinsDue.sort(), 'every company gets every pin it had not met, and nothing else');
  });

  test(`${release}: no money-path default moved under the book`, (t) => {
    const { note, callIn } = upgraded(t, release);
    // The company that changed nothing: every money-path key answers what it answered in the release.
    let money = 0;
    for (const [key, value] of Object.entries(note.settings.plain)) {
      const now = today(key, value);
      assert.notEqual(now.kind, 'unknown', `${release} knew the setting ${key}; this build neither knows it nor lists it in RETIRED_SETTINGS (U2)`);
      if (now.kind !== 'live') continue;
      const def = settingDef(key);
      if (!isMoneyPathSetting(def) || def.askFirst === true) continue;
      const got = callIn(note.workspaces.plain, 'settings_get', { key });
      assert.equal(got.ok, true, JSON.stringify(got).slice(0, 300));
      assert.deepEqual(got.setting.value, now.value, `the money-path setting ${key} answered ${JSON.stringify(value)} in ${release} and answers ${JSON.stringify(got.setting.value)} now, in a book that never changed it (U3)`);
      money += 1;
    }
    assert.ok(money >= 10, `only ${money} money-path settings were compared`);

    // Every recorded default change the book had not met yet: all three companies keep the old behaviour as a stored row.
    for (const change of changesNotMet(note)) {
      if (settingDef(change.key)?.askFirst === true) continue;
      for (const [name, stored] of [['plain', {}], ['demo', note.settings.demoStored], ['everything', note.settings.everythingStored]]) {
        const got = callIn(note.workspaces[name], 'settings_get', { key: change.key });
        assert.equal(got.ok, true, JSON.stringify(got).slice(0, 300));
        const want = change.key in stored ? stored[change.key] : change.from;
        assert.deepEqual(got.setting.value, want, `${name}: ${change.key} must stay ${JSON.stringify(want)} in a book from ${release} (${change.decision}, generation ${change.generation})`);
        assert.equal(got.setting.overridden, true, `${name}: ${change.key} is pinned as a stored row`);
      }
    }
  });

  test(`${release}: custom fields, saved views, templates, rules, forms and preferences are intact`, (t) => {
    const { note, must } = upgraded(t, release);
    const a = note.answers;

    const fieldDef = (d) => [d.fieldDefId, d.key, d.type, d.labelI18n, d.options, d.required, d.defaultValue, d.sort, d.archived];
    assert.deepEqual(must('list_field_defs', { entityKind: 'contact' }).fieldDefs.map(fieldDef), a.fieldDefs.fieldDefs.map(fieldDef));
    assert.ok(a.fieldDefs.fieldDefs.length > 0);
    const fieldValue = (v) => [v.key, v.type, v.value];
    assert.deepEqual(must('list_field_values', { entityKind: 'contact', entityId: note.ids.contactId }).values.map(fieldValue), a.fieldValues.values.map(fieldValue));
    assert.ok(a.fieldValues.values.some((v) => v.value === 'Stammkundschaft'));

    const view = (v) => [v.viewId, v.entityKind, v.name, v.shared, v.filters, v.sort, v.columns, v.layout, v.isDefault];
    assert.deepEqual(must('list_saved_views', { entityKind: 'contact' }).savedViews.map(view), a.savedViews.savedViews.map(view));
    assert.ok(a.savedViews.savedViews.length > 0);

    const template = (x) => [x.templateId, x.documentKind, x.name, x.lineItemColumns, x.footerI18n, x.languageMode, x.fixedLocale, x.isDefault, x.archived];
    assert.deepEqual(template(must('get_document_template', { templateId: note.ids.templateId }).template), template(a.template.template));
    assert.equal(a.template.template.footerI18n['de-CH'], 'Besten Dank für den Auftrag. Zahlbar innert 20 Tagen netto.');

    const standard = (s) => [s.id, s.scope, s.outcome, s.counterpartyKey, s.direction, s.label, s.matchText, s.legs.map((l) => [l.accountNumber, l.taxCode, l.amount])];
    assert.deepEqual(must('list_bank_standards', {}).standards.map(standard), a.bankStandards.standards.map(standard));
    assert.ok(a.bankStandards.standards.some((s) => s.id === note.ids.bankRuleId));

    const rule = (r) => [r.ruleId, r.name, r.trigger.event, r.condition, r.action, r.enabled, r.archived];
    const own = (rules) => rules.filter((r) => !String(r.ruleId).startsWith('builtin:'));
    assert.deepEqual(own(must('list_automation_rules', {}).rules).map(rule), a.automationRules.rules.map(rule));
    assert.ok(a.automationRules.rules.some((r) => r.ruleId === note.ids.automationRuleId && r.enabled === true));

    // what the rule did in the release is still on record
    const run = (r) => [r.runId, r.ruleId, r.event, r.status, r.actionTool];
    const runs = must('list_automation_runs', {}).runs;
    for (const r of a.automationRuns.runs) assert.ok(runs.some((x) => same(run(x), run(r))), `the automation run ${r.runId} is gone`);
    const task = (x) => [x.id, x.title, x.assigneeUserId, x.status];
    const tasks = must('tasks_list', {}).tasks;
    for (const x of a.tasks.tasks) assert.ok(tasks.some((y) => same(task(y), task(x))), `the task ${x.id} is gone`);

    // where the release had them: the form layout and the person's own preference
    const form = answerOf(note, 'form');
    if (form !== null) assert.deepEqual(must('forms_get', { entityKind: 'item' }).form.workspace.layout, form.workspace.layout);
    const preference = answerOf(note, 'preference');
    if (preference !== null) {
      assert.equal(preference.value, 'dark', 'the note records the preference the release read back');
      assert.equal(must('prefs_get', { key: 'appearance.theme' }).pref.value, preference.value);
    }
  });

  test(`${release}: the customisation still applies after the upgrade, and the book keeps working`, (t) => {
    const { note, store, must, call } = upgraded(t, release);
    const accountId = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(note.workspaces.demo, number).id;
    const balanceOf = (number) => {
      const row = must('trial_balance', { periodStart: `${note.builtOn.slice(0, 4)}-01-01`, periodEnd: `${note.builtOn.slice(0, 4)}-12-31` }).rows.find((r) => r.account.number === number);
      return row === undefined ? 0 : row.closingMinor;
    };

    // the saved view still filters. Every contact of the demo company is a customer, so a view that filtered
    // nothing would pass (critic r1 F1): a supplier is added first, and the view must leave it out.
    const supplier = must('create_contact', { partyRole: 'vendor', name: 'Schreinerei Tannwald AG', idempotencyKey: 'upgrade-new-supplier' }).contact;
    const everyone = must('list_contacts', {}).contacts;
    assert.ok(everyone.some((c) => c.id === supplier.id), 'the supplier is in the unfiltered list');
    const viewed = must('list_contacts', { savedViewId: note.ids.viewId }).contacts;
    const customers = must('list_contacts', { partyRole: 'customer' }).contacts;
    assert.ok(viewed.length > 0 && viewed.every((c) => c.partyRole === 'customer'));
    assert.ok(!viewed.some((c) => c.id === supplier.id), 'the saved view no longer filters: it shows a supplier');
    assert.ok(viewed.length < everyone.length, 'the saved view shows every contact');
    assert.deepEqual(viewed.map((c) => c.id).sort(), customers.map((c) => c.id).sort());

    // the template is still the one an invoice takes, and it renders
    const templates = must('list_document_templates', { documentKind: 'invoice' }).templates;
    assert.equal(templates.find((x) => x.isDefault === true)?.templateId, note.ids.templateId);
    must('preview_document_template', { templateId: note.ids.templateId });

    // the automation rule fires for a new customer, and the custom field takes a value on it
    const tasksBefore = must('tasks_list', {}).total;
    const customer = must('create_contact', { partyRole: 'customer', name: 'Malerei Abendrot GmbH', idempotencyKey: 'upgrade-new-customer' }).contact;
    const fired = must('list_automation_runs', {}).runs.find((r) => String(r.eventRef).includes(customer.id));
    assert.ok(fired !== undefined, 'the automation rule did not fire for a contact created after the upgrade');
    assert.equal(fired.ruleId, note.ids.automationRuleId);
    assert.equal(fired.status, 'ok', JSON.stringify(fired));
    assert.equal(must('tasks_list', {}).total, tasksBefore + 1);
    must('set_field_value', { entityKind: 'contact', entityId: customer.id, fieldKey: 'kundensegment', value: 'Neukundschaft', idempotencyKey: 'upgrade-field-value' });
    assert.deepEqual(must('list_field_values', { entityKind: 'contact', entityId: customer.id }).values.map((v) => [v.key, v.value]), [['kundensegment', 'Neukundschaft']]);

    // the bank rule still proposes the line the release left open, and a line imported today
    const proposedByRule = (line) => line.proposal?.reasonCode === 'standard' && line.proposal.reasonParams.standardId === note.ids.bankRuleId;
    const open = must('list_bank_inbox', {}).lines.find((l) => l.entryRef === 'BOOK-NTRY-1');
    assert.ok(open !== undefined && open.state === 'open', 'the release left its bank line open');
    assert.ok(proposedByRule(open), `the rule no longer proposes the open line: ${JSON.stringify(open.proposal)}`);
    must('import_camt', { bankAccountId: note.ids.bankAccountId, xml: secondStatement(note), idempotencyKey: 'upgrade-camt-2' });
    const second = must('list_bank_inbox', {}).lines.find((l) => l.entryRef === 'BOOK-NTRY-2');
    assert.ok(second !== undefined && proposedByRule(second), `the rule does not propose a line imported after the upgrade: ${JSON.stringify(second?.proposal)}`);

    // and booking by the rule posts exactly that line: 48.60 more on 6500, 48.60 less on the bank
    const expense = balanceOf('6500');
    const bankBalance = balanceOf('1020');
    const entries = store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
    const booked = must('book_bank_line', { bankTxnId: open.bankTxnId, target: open.proposal.target, idempotencyKey: 'upgrade-book-line' });
    assert.equal(booked.state, 'booked');
    assert.equal(open.proposal.target.legs[0].accountId, accountId('6500'));
    assert.equal(balanceOf('6500'), expense + 4860);
    assert.equal(balanceOf('1020'), bankBalance - 4860);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n, entries + 1);
    // a replay posts nothing twice
    must('book_bank_line', { bankTxnId: open.bankTxnId, target: open.proposal.target, idempotencyKey: 'upgrade-book-line' });
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n, entries + 1);
    // and a second act on the booked line, under another key, is refused and posts nothing (critic r1 F4)
    const again = call('book_bank_line', { bankTxnId: open.bankTxnId, target: open.proposal.target, idempotencyKey: 'upgrade-book-line-again' });
    assert.equal(again.ok, false, 'a booked line was booked a second time');
    assert.equal(again.error, 'line_not_open', JSON.stringify(again).slice(0, 300));
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n, entries + 1);
    assert.equal(balanceOf('6500'), expense + 4860);
  });

  test(`${release}: the configuration of the upgraded book exports and applies cleanly to a fresh book`, (t) => {
    const { note, callIn } = upgraded(t, release);
    for (const name of ['demo', 'everything']) {
      const exported = callIn(note.workspaces[name], 'config_export', {});
      assert.equal(exported.ok, true, JSON.stringify(exported).slice(0, 300));
      const stored = name === 'demo' ? note.settings.demoStored : note.settings.everythingStored;
      // the only thing the export may leave out is a value stored under a retired name, and it says so
      const leftOut = Object.keys(stored).filter((key) => retiredSetting(key) !== undefined).sort().map((key) => ({ path: `settings.${key}`, why: 'retired' }));
      assert.deepEqual(exported.skipped, leftOut, `${name}: the export must name every stored value it leaves out, and leave out nothing else`);
      const layers = layersOf(exported.package);
      // every stored setting that is live and portable is in the export, at the person's value
      let carried = 0;
      for (const [key, value] of Object.entries(stored)) {
        const now = today(key, value);
        if (now.kind === 'retired' || settingDef(now.key)?.portable !== undefined) continue;
        assert.deepEqual(layers.settings[now.key], now.value, `${name}: the export does not carry ${key}`);
        carried += 1;
      }
      assert.ok(carried >= 5, `${name}: only ${carried} stored settings were looked for in the export`);

      const fresh = freshBook(t);
      const diff = fresh.call('config_diff', { package: exported.package });
      assert.equal(diff.ok, true, JSON.stringify(diff).slice(0, 300));
      assert.deepEqual(diff.refusals, [], `${name}: the upgraded book's configuration is refused by a fresh book`);
      assert.ok(diff.items.length > 0);
      const applied = fresh.call('config_apply', { package: exported.package, expectPreviewSha256: diff.previewSha256, idempotencyKey: `upgrade-apply-${name}` });
      assert.equal(applied.ok, true, JSON.stringify(applied).slice(0, 400));
      // The fresh book holds what the package named. (It may hold more of its own; `kept` in the preview says an apply is an overlay.)
      const after = layersOf(fresh.call('config_export', {}).package);
      for (const [key, value] of Object.entries(layers.settings)) assert.deepEqual(after.settings[key], value, `${name}: ${key} did not arrive in the fresh book`);
      assert.deepEqual(after.forms, layers.forms);
      assert.deepEqual(after.fields, layers.fields);
      for (const [key, value] of Object.entries(layers.settings)) assert.deepEqual(fresh.call('settings_get', { key }).setting.value, value, `${name}: ${key} reads back`);
      assert.equal(fresh.call('config_diff', { package: exported.package }).items.length, 0, 'a second preview has nothing to apply');
    }

    // The package the RELEASE itself exported (where it could): this build reads it as the same setup, and it still applies.
    const released = answerOf(note, 'configPackage');
    if (released !== null) {
      const theirs = released.package;
      const ours = layersOf(callIn(note.workspaces.demo, 'config_export', {}).package);
      // A U3 pin the release had not met yet (a default change at a later generation) is a stored row the upgrade
      // wrote on purpose, at the OLD default: it is the one thing the upgraded export may add (asserted above too).
      for (const change of changesNotMet(note)) {
        if (change.key in note.settings.demoStored || settingDef(change.key)?.askFirst === true) continue;
        assert.deepEqual(ours.settings[change.key], change.from, `the U3 pin of ${change.key} is in the upgraded export at ${JSON.stringify(change.from)}`);
        delete ours.settings[change.key];
      }
      assert.deepEqual(ours, layersOf(theirs), 'the upgraded book exports another setup than the release exported');
      const fresh = freshBook(t);
      const diff = fresh.call('config_diff', { package: theirs });
      assert.equal(diff.ok, true, JSON.stringify(diff).slice(0, 300));
      assert.deepEqual(diff.refusals, [], "the release's own package is refused by this build");
      const applied = fresh.call('config_apply', { package: theirs, expectPreviewSha256: diff.previewSha256, idempotencyKey: 'upgrade-apply-theirs' });
      assert.equal(applied.ok, true, JSON.stringify(applied).slice(0, 400));
    }
  });
}

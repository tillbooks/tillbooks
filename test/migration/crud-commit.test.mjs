/**
 * G09, the five CRUD data classes committed through their OWNING verbs (P3): `items`,
 * `chart_of_accounts`, `tax_codes`, `payment_terms`, `bank_accounts`.
 *
 * What these tests hold true, per class: a mapped source row creates EXACTLY ONE target record
 * through the owning verb; a double-commit (same key, and a whole second plan over the same file)
 * creates ZERO extra rows, because the class's match key classifies an already-present row as
 * `willSkip` (US-G09.9, §H-IDEMPOTENT on ROWS); a key match with differing fields is a CONFLICT that
 * blocks the commit engine-side; and every probe is §H-TENANT scoped, so another workspace's rows
 * neither match nor leak.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { classifyCrudRows } from '../../dist/core/migration/crudCommit.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const call = (deps, name, input) => getAction(name).run(deps, input);
const must = (res, what) => {
  assert.equal(res.ok, true, `${what} failed: ${JSON.stringify(res)}`);
  return res;
};

const count = (deps, wid, table) =>
  deps.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(wid).n;

/** Upload a CSV, link it to a fresh plan, scope ONE class, trial-load: the step is commit-ready. */
function seedCrudStep(deps, wid, seed, dataClass, csv) {
  const up = must(
    call(deps, 'files_upload', {
      workspaceId: wid,
      title: `Import ${seed}`,
      filename: `${seed}.csv`,
      mime: 'text/csv',
      contentBase64: Buffer.from(csv).toString('base64'),
      idempotencyKey: `${seed}-up`,
    }),
    'files_upload',
  );
  const planId = must(
    call(deps, 'migration_create_plan', {
      workspaceId: wid,
      sourceSystem: 'csv',
      cutoverDate: '2026-01-01',
      localePack: 'ch',
      idempotencyKey: `${seed}-plan`,
    }),
    'create_plan',
  ).planId;
  must(call(deps, 'migration_discover_source', { workspaceId: wid, fileIds: [up.file.id], planId }), 'discover');
  const scope = must(
    call(deps, 'migration_set_scope', {
      workspaceId: wid,
      planId,
      classes: [{ dataClass, include: true }],
      idempotencyKey: `${seed}-scope`,
    }),
    'set_scope',
  );
  const stepId = scope.steps[0].stepId;
  must(call(deps, 'migration_trial_load_step', { workspaceId: wid, planId, stepId, idempotencyKey: `${seed}-trial` }), 'trial');
  return { planId, stepId };
}

function ws(seed) {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps, 'Übernahme GmbH', `${seed}-ws`);
  return { deps, wid: workspaceId, accId };
}

// --- items --------------------------------------------------------------------------------------

test('G09 CRUD: items commit through create_item, exactly one item per row, zero extra on re-import', () => {
  const { deps, wid } = ws('items');
  const csv = 'sku,name,price\nW-1,Widget,25.00\nS-1,Beratung,150.50\n';
  const before = count(deps, wid, 'item');

  const { planId, stepId } = seedCrudStep(deps, wid, 'it1', 'items', csv);
  const committed = must(call(deps, 'migration_commit_step', { workspaceId: wid, planId, stepId, idempotencyKey: 'it1-commit' }), 'commit');
  assert.equal(committed.created.length, 2, 'two source rows must create two items');
  assert.equal(count(deps, wid, 'item'), before + 2);

  // The owning verb wrote real, validated rows: the price is the parsed Rappen, never re-rounded.
  const widget = deps.store.db
    .prepare('SELECT name, default_unit_price_minor FROM item WHERE workspace_id = ? AND item_sku = ?')
    .get(wid, 'W-1');
  assert.equal(widget.name, 'Widget');
  assert.equal(widget.default_unit_price_minor, 2500, '25.00 CHF must land as 2500 Rappen');

  // Same key: the idempotent replay writes nothing more.
  must(call(deps, 'migration_commit_step', { workspaceId: wid, planId, stepId, idempotencyKey: 'it1-commit' }), 'replay');
  assert.equal(count(deps, wid, 'item'), before + 2, 'a same-key double-commit duplicated items');

  // A WHOLE SECOND PLAN over the same file: the match key (SKU) classifies every row willSkip.
  const second = seedCrudStep(deps, wid, 'it2', 'items', csv);
  const preview = must(call(deps, 'migration_preview_step', { workspaceId: wid, planId: second.planId, stepId: second.stepId }), 'preview');
  assert.equal(preview.willSkip, 2, 'a re-import must classify already-present rows as willSkip');
  assert.equal(preview.willCreate, 0);
  const recommit = must(call(deps, 'migration_commit_step', { workspaceId: wid, planId: second.planId, stepId: second.stepId, idempotencyKey: 'it2-commit' }), 'recommit');
  assert.equal(recommit.created.length, 0, 'a re-import created rows it should have skipped');
  assert.equal(recommit.skipped.length, 2);
  assert.equal(count(deps, wid, 'item'), before + 2, 'a re-import over a second plan duplicated items');
});

test('G09 CRUD: automatic item numbers are on, a migrated item without a number stays without one (US-D00.71)', () => {
  const { deps, wid } = ws('nonum');
  must(call(deps, 'settings_set', { workspaceId: wid, key: 'items.number.auto', value: 'on', idempotencyKey: 'auto' }), 'auto');
  const { planId, stepId } = seedCrudStep(deps, wid, 'nn', 'items', 'sku,name,price\n,Widget,25.00\nS-1,Beratung,150.50\n');
  must(call(deps, 'migration_commit_step', { workspaceId: wid, planId, stepId, idempotencyKey: 'nn-commit' }), 'commit');
  const got = deps.store.db.prepare('SELECT name, item_sku FROM item WHERE workspace_id = ? ORDER BY name').all(wid);
  assert.deepEqual(got.map((r) => [r.name, r.item_sku]), [['Beratung', 'S-1'], ['Widget', null]]);
  assert.equal(count(deps, wid, 'item_number_given'), 0);
});

// --- chart_of_accounts --------------------------------------------------------------------------

test('G09 CRUD: chart_of_accounts commits through create_account with KMU-derived types; an exact seed match skips; a differing match blocks', () => {
  const { deps, wid } = ws('coa');
  const before = count(deps, wid, 'account');
  // Two NEW accounts plus one row identical to the seeded 1000 (name matches the KMU seed exactly).
  const csv = 'Konto,Bezeichnung\n1021,Postkonto\n6650,Werbedrucksachen\n1000,Kassenbestand\n';

  const { planId, stepId } = seedCrudStep(deps, wid, 'coa1', 'chart_of_accounts', csv);
  const committed = must(call(deps, 'migration_commit_step', { workspaceId: wid, planId, stepId, idempotencyKey: 'coa1-commit' }), 'commit');
  assert.equal(committed.created.length, 2, 'two new numbers must create two accounts');
  assert.equal(committed.skipped.length, 1, 'the exact seed match must skip, not duplicate');
  assert.equal(count(deps, wid, 'account'), before + 2);

  // The type came from the KMU number range, mirroring the seed's own mapping.
  const post = deps.store.db.prepare('SELECT type FROM account WHERE workspace_id = ? AND number = ?').get(wid, '1021');
  assert.equal(post.type, 'asset');
  const werbung = deps.store.db.prepare('SELECT type FROM account WHERE workspace_id = ? AND number = ?').get(wid, '6650');
  assert.equal(werbung.type, 'expense');

  // A number hit with a DIFFERING name is a conflict, and an unresolved conflict blocks engine-side.
  const clash = seedCrudStep(deps, wid, 'coa2', 'chart_of_accounts', 'Konto,Bezeichnung\n1000,Portokasse\n');
  const refused = call(deps, 'migration_commit_step', { workspaceId: wid, planId: clash.planId, stepId: clash.stepId, idempotencyKey: 'coa2-commit' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'unresolved_conflicts');
  assert.equal(count(deps, wid, 'account'), before + 2, 'a blocked commit must write nothing');
});

/** What an import makes of `rows` (number, name, type word): the created types by number, and the refused rows. */
function importChart(deps, wid, seed, rows) {
  const csv = ['Konto,Bezeichnung,Typ', ...rows.map((r) => r.join(',')), ''].join('\n');
  const { planId, stepId } = seedCrudStep(deps, wid, seed, 'chart_of_accounts', csv);
  const res = must(call(deps, 'migration_commit_step', { workspaceId: wid, planId, stepId, idempotencyKey: `${seed}-commit` }), 'commit');
  const typeOf = (number) => deps.store.db.prepare('SELECT type FROM account WHERE workspace_id = ? AND number = ?').get(wid, number)?.type ?? null;
  return { types: Object.fromEntries(rows.map(([number]) => [number, typeOf(number)])), failed: res.failed.map((f) => f.reason) };
}

test('G09 CRUD: the type word «Passiven» leaves debt or equity to the number, an explicit word wins', () => {
  const { deps, wid } = ws('passiven');
  const made = importChart(deps, wid, 'pas1', [
    ['2806', 'Partizipationskapital', 'Passiven'],
    ['2955', 'Reserve Muster', 'Passif'],
    ['2055', 'Lieferanten Muster', 'Passiven'],
    ['2811', 'Kapital a', 'Passivo'],
    ['2812', 'Kapital b', 'Passivkonto'],
    ['2813', 'Kapital c', 'Compte de passif'],
    ['2814', 'Kapital d', 'Fonds propres'],
    ['2060', 'Einlage d', 'Fonds propres'],
    ['2815', 'Darlehen a', 'Capitaux étrangers'.normalize('NFD')],
    ['2816', 'Darlehen b', 'Capitale di terzi'],
    ['2817', 'Darlehen c', 'Langfristiges Fremdkapital'],
    ['2818', 'Darlehen d', 'Kurzfristiges Fremdkapital'],
    ['2057', 'Einlage a', 'Capitaux propres'],
    ['2058', 'Einlage b', 'Capitale proprio'],
    ['2455', 'Darlehen Muster', 'PASSIV'],
    ['2807', 'Darlehen im Eigenkapitalbereich', 'Fremdkapital'],
    ['2056', 'Einlage Muster', 'Eigenkapital'],
    ['2808', 'Darlehen englisch', 'liability'],
  ]);
  assert.deepEqual(made, {
    types: { 2806: 'equity', 2955: 'equity', 2811: 'equity', 2812: 'equity', 2813: 'equity', 2814: 'equity', 2060: 'equity', 2815: 'liability', 2816: 'liability', 2817: 'liability', 2818: 'liability', 2057: 'equity', 2058: 'equity', 2055: 'liability', 2455: 'liability', 2807: 'liability', 2056: 'equity', 2808: 'liability' },
    failed: [],
  });

  // The reproduction: share capital paid in is equity on the Bilanz and no debt.
  const id = (number) => deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(wid, number).id;
  must(call(deps, 'post_entry', { workspaceId: wid, date: '2026-03-01', source: 'manual', idempotencyKey: 'pas-post', lines: [{ account: id('1000'), debit: 10000000 }, { account: id('2806'), credit: 10000000 }] }), 'post_entry');
  const bilanz = must(call(deps, 'balance_sheet', { workspaceId: wid, asOf: '2026-12-31' }), 'balance_sheet');
  assert.equal(bilanz.sections.find((s) => s.key === 'eigenkapital').subtotalMinor, 10000000);
  assert.equal(bilanz.fremdkapitalMinor, 0);
});

test('G09 CRUD: a longer text that only contains such a word leaves the type to the number', () => {
  const { deps, wid } = ws('pas-text');
  const rows = [
    ['2821', 'Kapital', 'Eigen- und Fremdkapital', 'equity'],
    ['2021', 'Lieferanten', 'Fremd- und Eigenkapital', 'liability'],
    ['6921', 'Zins a', 'Zinsaufwand Fremdkapital', 'expense'],
    ['6922', 'Zins b', 'Interessi passivi', 'expense'],
    ['3021', 'Ertrag', 'Ertrag Eigenkapital', 'income'],
    ['1021', 'Kasse a', 'Aktiven und Passiven', 'asset'],
    ['1022', 'Kasse b', 'Aktiv/Passiv', 'asset'],
  ];
  assert.deepEqual(importChart(deps, wid, 'pas-t', rows.map((row) => row.slice(0, 3))), { types: Object.fromEntries(rows.map(([number, , , type]) => [number, type])), failed: [] });
});

test('G09 CRUD: «Passiven» outside class 2 is refused with its reason, and with the setting everywhere', () => {
  const { deps, wid } = ws('pas-out');
  assert.deepEqual(importChart(deps, wid, 'pas2', [['9555', 'Sonstiges Muster', 'Passiven'], ['1055', 'Kasse Muster', 'Aktiven']]), {
    types: { 9555: null, 1055: 'asset' },
    failed: ['account_debt_or_equity_unclear'],
  });
  must(call(deps, 'settings_set', { workspaceId: wid, key: 'migration.passiven_accounts', value: 'refuse', idempotencyKey: 'pas-set' }), 'settings_set');
  assert.deepEqual(importChart(deps, wid, 'pas3', [['2806', 'Partizipationskapital', 'Passivkonto'], ['2807', 'Einlage Muster', 'Eigenkapital']]), {
    types: { 2806: null, 2807: 'equity' },
    failed: ['account_debt_or_equity_unclear'],
  });
  const forms = ['Passiv', 'Passiva', 'Passiven', 'Passivkonto', 'Passivkonten', 'Passif', 'Passifs', 'Compte de passif', 'Passivo', 'Passivi', 'Passività'];
  const all = importChart(deps, wid, 'pas6', forms.map((word, i) => [String(2830 + i), `Kapital ${word}`, word]));
  assert.deepEqual(all.failed, forms.map(() => 'account_debt_or_equity_unclear'));
});

test('G09 CRUD: «Passiven» against an account that exists is a conflict where it cannot be true, never re-typed', () => {
  const { deps, wid } = ws('pas-old');
  importChart(deps, wid, 'pas4', [['2806', 'Kapital', 'Fremdkapital'], ['2807', 'Kapital zwei', 'Eigenkapital'], ['1055', 'Kasse Muster', 'Aktiven'], ['3055', 'Ertrag Muster', 'Ertrag'], ['9555', 'Sonstiges', 'Fremdkapital'], ['9556', 'Sonstiges zwei', 'Eigenkapital']]);
  const typeOf = (number) => deps.store.db.prepare('SELECT type FROM account WHERE workspace_id = ? AND number = ?').get(wid, number).type;
  let n = 0;
  const again = (number, name, word = 'Passiven') => {
    const seed = `pas5-${(n += 1)}`;
    const step = seedCrudStep(deps, wid, seed, 'chart_of_accounts', `Konto,Bezeichnung,Typ\n${number},${name},${word}\n`);
    const res = call(deps, 'migration_commit_step', { workspaceId: wid, planId: step.planId, stepId: step.stepId, idempotencyKey: `${seed}-c` });
    return res.ok ? `skipped ${res.skipped.length}` : res.error;
  };
  for (const value of ['by_number', 'refuse']) {
    must(call(deps, 'settings_set', { workspaceId: wid, key: 'migration.passiven_accounts', value, idempotencyKey: `pas-old-${value}` }), 'settings_set');
    assert.equal(again('2806', 'Kapital'), 'unresolved_conflicts', `${value}: share capital that stands as debt is reported`);
    assert.equal(again('1055', 'Kasse Muster'), 'unresolved_conflicts', `${value}: an asset is not Passiven`);
    assert.equal(again('3055', 'Ertrag Muster'), 'unresolved_conflicts', `${value}: income is not Passiven`);
    assert.equal(again('2807', 'Kapital zwei'), 'skipped 1', value);
    assert.equal(again('9555', 'Sonstiges'), 'skipped 1', `${value}: debt or equity, the number does not say`);
    assert.equal(again('9556', 'Sonstiges zwei'), 'skipped 1', value);
    assert.equal(again('2807', 'Kapital zwei', 'Fremdkapital'), 'unresolved_conflicts', `${value}: an explicit word against the account`);
    assert.equal(again('1055', 'Kasse Muster', 'Aktiven und Passiven'), 'skipped 1', `${value}: the whole Bilanz contradicts nothing`);
  }
  assert.deepEqual(['2806', '2807', '1055', '3055', '9555'].map(typeOf), ['liability', 'equity', 'asset', 'income', 'liability']);
});

test('G09 CRUD: a chart row whose number looks like an existing account is that account, one with a space inside is refused before the commit', () => {
  const { deps, wid } = ws('coalook');
  // Wide digits: the CSV reader cuts spaces itself, so only these show that the number is read as A01 stores it.
  const fresh = seedCrudStep(deps, wid, 'coalook0', 'chart_of_accounts', 'Konto,Bezeichnung\n\uff11\uff10\uff12\uff19,Dritte Bank\n');
  assert.equal(must(call(deps, 'migration_commit_step', { workspaceId: wid, planId: fresh.planId, stepId: fresh.stepId, idempotencyKey: 'coalook0-commit' }), 'commit').created.length, 1);
  assert.ok(deps.store.db.prepare("SELECT 1 FROM account WHERE workspace_id = ? AND number = '1029'").get(wid));
  deps.store.db.prepare("INSERT INTO account (id, workspace_id, number, name, type) VALUES ('old', ?, '10 27', 'Alte Bank', 'asset')").run(wid);
  const before = count(deps, wid, 'account');
  const old = seedCrudStep(deps, wid, 'coalook3', 'chart_of_accounts', 'Konto,Bezeichnung\n1027,Neue Bank\n');
  assert.equal(call(deps, 'migration_commit_step', { workspaceId: wid, planId: old.planId, stepId: old.stepId, idempotencyKey: 'coalook3-commit' }).error, 'unresolved_conflicts');
  const twin = seedCrudStep(deps, wid, 'coalook1', 'chart_of_accounts', 'Konto,Bezeichnung\n\uff11\uff10\uff10\uff10,Portokasse\n');
  const clash = call(deps, 'migration_commit_step', { workspaceId: wid, planId: twin.planId, stepId: twin.stepId, idempotencyKey: 'coalook1-commit' });
  assert.equal(clash.error, 'unresolved_conflicts', JSON.stringify(clash));
  const spaced = seedCrudStep(deps, wid, 'coalook2', 'chart_of_accounts', 'Konto,Bezeichnung\n10 28,Zweite Bank\n');
  const refused = call(deps, 'migration_commit_step', { workspaceId: wid, planId: spaced.planId, stepId: spaced.stepId, idempotencyKey: 'coalook2-commit' });
  assert.match(JSON.stringify(refused), /bad_account_number/);
  assert.equal(count(deps, wid, 'account'), before);
});

// --- tax_codes ----------------------------------------------------------------------------------

test('G09 CRUD: tax_codes commit through vat_code_upsert (percent parsed to bp), idempotent on re-import', () => {
  const { deps, wid } = ws('tax');
  deps.store.db.prepare('UPDATE workspace SET vat_registered = 1 WHERE id = ?').run(wid);
  const before = count(deps, wid, 'tax_code');
  const csv = 'code,satz,art,ziffer\nMIG81,8.1,Umsatz,302\nMIGVS,8.1,Vorsteuer,400\n';

  const { planId, stepId } = seedCrudStep(deps, wid, 'tx1', 'tax_codes', csv);
  const committed = must(call(deps, 'migration_commit_step', { workspaceId: wid, planId, stepId, idempotencyKey: 'tx1-commit' }), 'commit');
  assert.equal(committed.created.length, 2);
  assert.equal(count(deps, wid, 'tax_code'), before + 2);

  const row = deps.store.db.prepare('SELECT kind, rate_bp, esa_form_line FROM tax_code WHERE workspace_id = ? AND code = ?').get(wid, 'MIG81');
  assert.equal(row.kind, 'output', 'the de-CH kind word Umsatz must map onto A05\'s enum');
  assert.equal(row.rate_bp, 810, '8.1 percent must land as 810 basis points, never re-rounded');
  assert.equal(row.esa_form_line, '302');

  // Re-import over a second plan: the code match key classifies both rows willSkip; zero extra.
  const second = seedCrudStep(deps, wid, 'tx2', 'tax_codes', csv);
  const recommit = must(call(deps, 'migration_commit_step', { workspaceId: wid, planId: second.planId, stepId: second.stepId, idempotencyKey: 'tx2-commit' }), 'recommit');
  assert.equal(recommit.created.length, 0);
  assert.equal(recommit.skipped.length, 2);
  assert.equal(count(deps, wid, 'tax_code'), before + 2, 'a tax-code re-import duplicated codes');
});

test('G09 CRUD: the preview of tax_codes names the code the commit refuses, with the same word (A05 US-A05.10)', () => {
  const { deps, wid } = ws('taxform');
  deps.store.db.prepare('UPDATE workspace SET vat_registered = 1 WHERE id = ?').run(wid);
  const csv = 'code,satz,art,ziffer\nALT76,7.6,Umsatz,300\nMIGKORR,8.1,Vorsteuer,415\nMIG12,12.34,Umsatz,303\n';
  const { planId, stepId } = seedCrudStep(deps, wid, 'tf1', 'tax_codes', csv);
  const preview = must(call(deps, 'migration_preview_step', { workspaceId: wid, planId, stepId }), 'preview');
  assert.deepEqual([preview.willCreate, preview.errors.map((e) => e.replace(/^row:\d+:/, ''))], [2, ['tax_code_not_on_form']]);
  const commit = must(call(deps, 'migration_commit_step', { workspaceId: wid, planId, stepId, idempotencyKey: 'tf1-commit' }), 'commit');
  assert.deepEqual([commit.created.length, commit.failed.map((f) => f.reason)], [2, ['tax_code_not_on_form']]);
});

test('G09 CRUD: the start day of a tax code is read as the source writes it, and what is no day is named in the preview (A05 US-A05.11)', () => {
  const { deps, wid } = ws('taxstart');
  deps.store.db.prepare('UPDATE workspace SET vat_registered = 1 WHERE id = ?').run(wid);
  const csv = 'code,satz,art,ziffer,gültig ab\nTAGCH,8.1,Umsatz,303,1.1.2024\nTAGISO,2.6,Umsatz,313,2024-01-01\nTAGOHNE,3.8,Umsatz,343,\nKEINTAG,8.1,Umsatz,303,31.2.2024\n';
  const { planId, stepId } = seedCrudStep(deps, wid, 'ts1', 'tax_codes', csv);
  const preview = must(call(deps, 'migration_preview_step', { workspaceId: wid, planId, stepId }), 'preview');
  assert.deepEqual([preview.willCreate, preview.errors.map((e) => e.replace(/^row:\d+:/, ''))], [3, ['invalid_valid_from']]);
  const commit = must(call(deps, 'migration_commit_step', { workspaceId: wid, planId, stepId, idempotencyKey: 'ts1-commit' }), 'commit');
  assert.deepEqual([commit.created.length, commit.failed.map((f) => f.reason)], [3, ['invalid_valid_from']]);
  const day = (code) => deps.store.db.prepare('SELECT valid_from AS d FROM tax_code WHERE workspace_id = ? AND code = ?').get(wid, code)?.d;
  assert.deepEqual(['TAGCH', 'TAGISO', 'TAGOHNE', 'KEINTAG'].map(day), ['2024-01-01', '2024-01-01', null, undefined]);

  // A cell of blanks (a workbook keeps them) is no day given.
  const [blank] = classifyCrudRows({ store: deps.store, workspaceId: wid }, 'tax_codes', [{ code: 'LEER', satz: '8.1', art: 'Umsatz', ziffer: '303', 'gültig ab': '   ' }], [], () => 'row:0');
  assert.deepEqual([blank.outcome, 'validFrom' in blank.normalized], ['create', false]);
});

// --- payment_terms ------------------------------------------------------------------------------

test('G09 CRUD: payment_terms commit through update_contact; a missing contact fails its row, never invents a party', () => {
  const { deps, wid } = ws('terms');
  must(call(deps, 'create_contact', { workspaceId: wid, name: 'Muster AG', partyRole: 'customer', idempotencyKey: 'c-1' }), 'create_contact');
  const contactsBefore = count(deps, wid, 'contact');
  const csv = 'kunde,tage\nMuster AG,30\nUnbekannt GmbH,60\n';

  const { planId, stepId } = seedCrudStep(deps, wid, 'pt1', 'payment_terms', csv);
  const committed = must(call(deps, 'migration_commit_step', { workspaceId: wid, planId, stepId, idempotencyKey: 'pt1-commit' }), 'commit');
  assert.equal(committed.created.length, 1, 'the known contact must take the imported terms');
  assert.equal(committed.failed.length, 1, 'the unknown contact must fail its row');
  assert.equal(committed.failed[0].reason, 'contact_not_found');
  assert.equal(count(deps, wid, 'contact'), contactsBefore, 'a payment-terms import must never create a contact');

  const c = deps.store.db.prepare('SELECT payment_terms_days FROM contact WHERE workspace_id = ? AND name = ?').get(wid, 'Muster AG');
  assert.equal(c.payment_terms_days, 30);

  // Re-import: contact+days now match exactly, so the row skips and nothing changes.
  const second = seedCrudStep(deps, wid, 'pt2', 'payment_terms', 'kunde,tage\nMuster AG,30\n');
  const recommit = must(call(deps, 'migration_commit_step', { workspaceId: wid, planId: second.planId, stepId: second.stepId, idempotencyKey: 'pt2-commit' }), 'recommit');
  assert.equal(recommit.created.length, 0);
  assert.equal(recommit.skipped.length, 1);
});

test('G09 CRUD (A00 §12): a payment-terms row may say how its days are counted; other terms on the contact are a conflict, never a skip', () => {
  const { deps, wid } = ws('terms-rule');
  must(call(deps, 'create_contact', { workspaceId: wid, name: 'Muster AG', partyRole: 'customer', idempotencyKey: 'c-1' }), 'create_contact');
  const stored = () => ({ ...deps.store.db.prepare('SELECT payment_terms_days AS days, payment_terms_rule AS rule FROM contact WHERE workspace_id = ?').get(wid) });
  const run = (seed, csv) => {
    const s = seedCrudStep(deps, wid, seed, 'payment_terms', csv);
    return call(deps, 'migration_commit_step', { workspaceId: wid, planId: s.planId, stepId: s.stepId, idempotencyKey: `${seed}-commit` });
  };
  assert.equal(must(run('r1', 'kunde,tage,regel\nMuster AG,30,month_end_days\n'), 'commit').created.length, 1);
  assert.deepEqual(stored(), { days: 30, rule: 'month_end_days' });
  assert.equal(must(run('r2', 'kunde,tage,regel\nMuster AG,30,month_end_days\n'), 'again').skipped.length, 1);
  // The same days counted otherwise are other terms: a file without the column means plain days.
  assert.equal(run('r3', 'kunde,tage\nMuster AG,30\n').ok, false);
  assert.deepEqual(stored(), { days: 30, rule: 'month_end_days' });
  assert.equal(must(run('r4', 'kunde,tage,regel\nMuster AG,30,ultimo\n'), 'bad rule').failed[0].reason, 'invalid_rule');
});

test('G09 CRUD (critic M1): a payment-terms row over 365 days is invalid, never committed', () => {
  const { deps, wid } = ws('terms-bound');
  must(call(deps, 'create_contact', { workspaceId: wid, name: 'Muster AG', partyRole: 'customer', idempotencyKey: 'c-1' }), 'create_contact');
  const { planId, stepId } = seedCrudStep(deps, wid, 'ptb', 'payment_terms', 'kunde,tage\nMuster AG,400\n');
  const committed = must(call(deps, 'migration_commit_step', { workspaceId: wid, planId, stepId, idempotencyKey: 'ptb-commit' }), 'commit');
  assert.equal(committed.created.length, 0);
  assert.equal(committed.failed.length, 1);
  assert.equal(committed.failed[0].reason, 'invalid_days');
  const c = deps.store.db.prepare('SELECT payment_terms_days FROM contact WHERE workspace_id = ? AND name = ?').get(wid, 'Muster AG');
  assert.equal(c.payment_terms_days, null, 'the refused row left the contact without terms of its own');
});

// --- bank_accounts ------------------------------------------------------------------------------

test('G09 CRUD: bank_accounts commit through create_bank_account keyed on IBAN; a missing ledger account fails honestly', () => {
  const { deps, wid, accId } = ws('bank');
  const before = count(deps, wid, 'bank_account');
  // The KMU seed carries 1020 (asset): the row names it as the ledger link.
  const csv = 'name,iban,währung,konto\nUBS Geschäftskonto,CH9300762011623852957,CHF,1020\n';

  const { planId, stepId } = seedCrudStep(deps, wid, 'bk1', 'bank_accounts', csv);
  const committed = must(call(deps, 'migration_commit_step', { workspaceId: wid, planId, stepId, idempotencyKey: 'bk1-commit' }), 'commit');
  assert.equal(committed.created.length, 1);
  assert.equal(count(deps, wid, 'bank_account'), before + 1);
  const row = deps.store.db
    .prepare('SELECT name, iban, currency, ledger_account_id FROM bank_account WHERE workspace_id = ?')
    .get(wid);
  assert.equal(row.iban, 'CH9300762011623852957');
  assert.equal(row.currency, 'CHF');
  assert.equal(row.ledger_account_id, accId('1020'), 'the ledger link must resolve the mapped account NUMBER to its id');

  // Re-import: the IBAN match key skips; zero extra.
  const second = seedCrudStep(deps, wid, 'bk2', 'bank_accounts', csv);
  const recommit = must(call(deps, 'migration_commit_step', { workspaceId: wid, planId: second.planId, stepId: second.stepId, idempotencyKey: 'bk2-commit' }), 'recommit');
  assert.equal(recommit.created.length, 0);
  assert.equal(recommit.skipped.length, 1);
  assert.equal(count(deps, wid, 'bank_account'), before + 1, 'a bank-account re-import duplicated the account');

  // A row naming NO usable ledger account fails with the reason named, never a guessed link.
  const bad = seedCrudStep(deps, wid, 'bk3', 'bank_accounts', 'name,iban,währung\nZweitkonto,CH5604835012345678009,CHF\n');
  const failedCommit = must(call(deps, 'migration_commit_step', { workspaceId: wid, planId: bad.planId, stepId: bad.stepId, idempotencyKey: 'bk3-commit' }), 'commit');
  assert.equal(failedCommit.created.length, 0);
  assert.equal(failedCommit.failed.length, 1);
  assert.equal(failedCommit.failed[0].reason, 'needs_ledger_account');
  assert.equal(count(deps, wid, 'bank_account'), before + 1, 'a failed row must write nothing');
});

// --- §H-TENANT ----------------------------------------------------------------------------------

test('G09 CRUD: the match-key probe is workspace-scoped, so another tenant\'s rows neither match nor block (§H-TENANT)', () => {
  const deps = freshDeps();
  const { workspaceId: a } = mintWorkspace(deps, 'Mandant A', 'crud-a');
  const { workspaceId: b } = mintWorkspace(deps, 'Mandant B', 'crud-b');
  // Workspace B already owns an item with the same SKU and name the import carries.
  must(call(deps, 'create_item', { workspaceId: b, name: 'Widget', sku: 'W-1', defaultUnitPriceMinor: 2500, idempotencyKey: 'b-item' }), 'b item');
  const bItems = count(deps, b, 'item');

  const csv = 'sku,name,price\nW-1,Widget,25.00\n';
  const seedIn = (wid, seed) => seedCrudStep(deps, wid, seed, 'items', csv);
  const { planId, stepId } = seedIn(a, 'tenant');
  const preview = must(call(deps, 'migration_preview_step', { workspaceId: a, planId, stepId }), 'preview');
  assert.equal(preview.willCreate, 1, "B's identical item must not make A's row a skip: the probe crossed the fence");
  const committed = must(call(deps, 'migration_commit_step', { workspaceId: a, planId, stepId, idempotencyKey: 'tenant-commit' }), 'commit');
  assert.equal(committed.created.length, 1);
  assert.equal(count(deps, a, 'item'), 1, "the import must land in A");
  assert.equal(count(deps, b, 'item'), bItems, "the import must not touch B");
});

// --- The G10 applied column map drives the row shape --------------------------------------------

test('G09 CRUD: the applied column map (G10) translates arbitrary source headers before the alias fallback', () => {
  const { deps, wid } = ws('map');
  const before = count(deps, wid, 'item');
  // Headers no alias knows: only the plan's column map can decode them.
  const csv = 'ColA,ColB,ColC\nP-9,Spezialteil,12.35\n';
  const { planId, stepId } = seedCrudStep(deps, wid, 'map1', 'items', csv);
  must(
    call(deps, 'migration_set_map', {
      workspaceId: wid,
      planId,
      kind: 'column',
      entries: [
        { source: 'ColA', target: 'sku' },
        { source: 'ColB', target: 'name' },
        { source: 'ColC', target: 'price' },
      ],
      idempotencyKey: 'map1-map',
    }),
    'set_map',
  );
  const committed = must(call(deps, 'migration_commit_step', { workspaceId: wid, planId, stepId, idempotencyKey: 'map1-commit' }), 'commit');
  assert.equal(committed.created.length, 1);
  assert.equal(count(deps, wid, 'item'), before + 1);
  const item = deps.store.db.prepare('SELECT name, default_unit_price_minor FROM item WHERE workspace_id = ? AND item_sku = ?').get(wid, 'P-9');
  assert.equal(item.name, 'Spezialteil');
  assert.equal(item.default_unit_price_minor, 1235);
});

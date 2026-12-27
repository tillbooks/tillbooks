// @ts-check
/**
 * O01 §2d, the comparison with the picked page (26.12.2026): what a condition can say about its records (the value of
 * a row, any number of pairs, the place it is repaired, a sum with its unit and word, the sentence of the agent sheet,
 * «cannot tell» with things to look at), and the two FIXTURES that return the page's example exactly. A fixture is no
 * condition of TILL: a warning text reaches it only in a process that injected it. Every name and figure is invented.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { channelOf, writeUpdateCache } from '../../dist/core/releases/updateCheck.js';
import { WARNING_CHECKS, WARNING_FIXTURE_PREFIX, injectWarningChecks, money, vatReturnsAfter, vatReturnsTodo, vatReturnsTold } from '../../dist/core/releases/warningChecks.js';
import { FIXTURE_OWN_TEMPLATES, FIXTURE_VAT_DISCOUNT, WARNING_FIXTURES, injectWarningFixtures } from '../../dist/core/releases/warningFixtures.js';
import { TILL_PACKAGE_VERSION } from '../../dist/core/version.js';
import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const T0 = '2026-12-28T08:00:00.000Z';
const FIX = `${TILL_PACKAGE_VERSION}.1`;
const SAID = FIX.replace(/^\d+\.\d+\.\d+-/, '');
const VAT_TEXT = 'Skonto wird in der MWST-Abrechnung doppelt abgezogen.';
const TPL_TEXT = 'Rechnungen aus einer eigenen Vorlage können eine falsche QR-Referenz tragen.';

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'till-warn-fixture-'));
  /** @type {any} */
  const deps = { ...freshDeps(T0), supportDir: dir, actor: 'studio' };
  const { workspaceId } = mintWorkspace(deps);
  /** @param {string} name @param {Record<string, unknown>} [input] @param {string} [actor] */
  const must = (name, input = {}, actor = 'studio') => {
    const r = /** @type {any} */ (getAction(name)?.run({ ...deps, actor }, { workspaceId, ...input }));
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  must('settings_set', { key: 'releases.update_check', value: 'on', reason: 'Test', idempotencyKey: 'on-1' });
  return {
    deps, workspaceId, must,
    /** A warning about the TILL that runs; `repair` puts the version that repairs it on the list. */
    warn: (/** @type {string} */ text, repair = true) =>
      writeUpdateCache(dir, { installed: TILL_PACKAGE_VERSION, channel: channelOf(TILL_PACKAGE_VERSION), attemptedAt: T0, checkedAt: T0, latest: repair ? FIX : TILL_PACKAGE_VERSION, bookGeneration: null, securityVersion: null, warnings: { [TILL_PACKAGE_VERSION]: text }, warningsCheckedAt: T0 }),
    status: (/** @type {Record<string, unknown>} */ input = {}, actor = 'studio') => must('get_update_status', input, actor),
    done: () => { injectWarningChecks(null); deps.store.close?.(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('a fixture is no condition of TILL: its name answers «cannot tell» until a test or a comparison injects it', () => {
  const w = world();
  try {
    assert.equal(WARNING_CHECKS.some((name) => name.startsWith(WARNING_FIXTURE_PREFIX)), false, 'no fixture stands in the list TILL carries');
    for (const name of Object.keys(WARNING_FIXTURES)) assert.equal(name.startsWith(WARNING_FIXTURE_PREFIX), true, name);
    for (const name of [FIXTURE_VAT_DISCOUNT, FIXTURE_OWN_TEMPLATES]) {
      w.warn(`${VAT_TEXT} [till check=${name} fix=${FIX}]`);
      const said = w.status().warning;
      assert.deepEqual([said.affected, said.count, said.records, said.hit, said.sum, said.told, said.todo], ['unknown', null, null, null, null, null, null], `${name}: a warning text alone reaches no fixture`);
    }
    injectWarningFixtures();
    w.warn(`${VAT_TEXT} [till check=${FIXTURE_VAT_DISCOUNT} fix=${FIX}]`);
    assert.equal(w.status().warning.affected, 'yes');
    injectWarningChecks(null);
    assert.equal(w.status().warning.affected, 'unknown', 'taken away again');
    // Nothing but a fixture name can be injected, and never over a condition TILL carries.
    const none = () => ({ needs: /** @type {const} */ ('read_vat'), hits: 0, records: [] });
    assert.throws(() => injectWarningChecks({ own_check: none }), /not a fixture name/);
    assert.throws(() => injectWarningChecks({ vat_returns: none }), /not a fixture name/);
  } finally { w.done(); }
});

test('fixture_vat_discount returns the page\'s example: two returns, four pairs each, every figure computed, the sum of the rows', () => {
  const w = world();
  try {
    injectWarningFixtures();
    w.warn(`${VAT_TEXT} [till check=${FIXTURE_VAT_DISCOUNT} fix=${FIX}]`);
    const said = w.status({ locale: 'de-CH' }).warning;
    assert.deepEqual([said.sentence, said.affected, said.count, said.withheld], [VAT_TEXT, 'yes', 2, null]);
    assert.equal(said.hit, '2 MWST-Abrechnungen betroffen');
    assert.equal(said.sum, 'CHF 332.50 zu wenig');
    assert.equal(said.told, 'Bei dir sind 2 Abrechnungen betroffen, zusammen CHF 332.50 zu wenig MWST.');
    assert.equal(said.todo, `${SAID} behebt den Fehler und rechnet die offene Abrechnung neu. Die eingereichte braucht danach eine Korrekturabrechnung.`);
    assert.deepEqual(said.after, { done: '1 Abrechnung neu gerechnet', open: '1 Abrechnung ist eingereicht: Korrektur über CHF 134.75 nötig', lead: '1 Abrechnung braucht dich noch' });
    const [open, filed] = said.records;
    assert.deepEqual([open.name, open.value, open.target], ['MWST-Abrechnung 2. Quartal 2026', 'CHF 197.75 zu wenig', { route: '/mwst?period=2026-Q2', label: 'Abrechnung öffnen' }]);
    assert.deepEqual(open.details, [
      { label: 'Jetzt in der Abrechnung', value: 'CHF 4’577.85' },
      { label: 'Richtig', value: 'CHF 4’775.60' },
      { label: 'Skonto doppelt abgezogen', value: '2 Zahlungen, CHF 197.75' },
      { label: 'Stand', value: 'Noch nicht eingereicht' },
    ]);
    assert.deepEqual([filed.name, filed.value], ['MWST-Abrechnung 3. Quartal 2026', 'CHF 134.75 zu wenig']);
    assert.deepEqual(filed.details, [
      { label: 'Jetzt in der Abrechnung', value: 'CHF 3’790.05' },
      { label: 'Richtig', value: 'CHF 3’924.80' },
      { label: 'Skonto doppelt abgezogen', value: '2 Zahlungen, CHF 134.75' },
      { label: 'Stand', value: 'Eingereicht am 28.10.2026' },
    ]);
    // The figures hang together: «Richtig» is the figure in the return plus the difference, the sum is the sum of the rows.
    const minor = (/** @type {string} */ s) => Number(/CHF ([\d’]+)\.(\d\d)/.exec(s)?.slice(1).join('').replaceAll('’', ''));
    for (const r of said.records) assert.equal(minor(r.details[1].value), minor(r.details[0].value) + minor(r.value), r.name);
    assert.equal(minor(said.sum), minor(open.value) + minor(filed.value));
    // After the repair: the open return reads right (it is computed from the book), the filed one needs its correction.
    assert.deepEqual([open.after.value, open.after.needsYou, open.after.target.label, open.after.details[0].value], ['Neu gerechnet', false, 'Abrechnung öffnen', 'CHF 4’775.60']);
    assert.deepEqual([filed.after.value, filed.after.needsYou, filed.after.target.label, filed.after.details], ['Eingereicht, Korrektur nötig', true, 'Korrekturabrechnung öffnen', undefined]);
    // No repair out yet: what to leave until then.
    w.warn(`${VAT_TEXT} [till check=${FIXTURE_VAT_DISCOUNT}]`, false);
    assert.equal(w.status().warning.todo, 'Die Korrektur ist in Arbeit. Reiche bis dahin keine MWST-Abrechnung ein.');
    // The other language.
    w.warn(`${VAT_TEXT} [till check=${FIXTURE_VAT_DISCOUNT} fix=${FIX}]`);
    const en = w.status({ locale: 'en' }).warning;
    assert.deepEqual([en.hit, en.sum, en.records[0].value], ['2 VAT returns affected', 'CHF 332.50 too little', 'CHF 197.75 too little']);
  } finally { w.done(); }
});

test('fixture_own_templates: «cannot tell» WITH the things to look at, three templates, the count of the invoices summed', () => {
  const w = world();
  try {
    injectWarningFixtures();
    w.warn(`${TPL_TEXT} [till check=${FIXTURE_OWN_TEMPLATES} fix=${FIX}]`);
    const said = w.status().warning;
    assert.deepEqual([said.affected, said.count, said.hit, said.sum], ['unknown', 3, '3 eigene Vorlagen zu prüfen', null]);
    assert.deepEqual(said.records.map((/** @type {any} */ r) => [r.name, r.value]), [['Rechnung mit Logo', '27 Rechnungen'], ['Rechnung Englisch', '9 Rechnungen'], ['Akonto', '5 Rechnungen']]);
    assert.deepEqual(said.records[1].details, [{ label: 'Vorlage', value: 'Rechnung Englisch' }, { label: 'Rechnungen daraus', value: '9' }, { label: 'Geprüft', value: 'Noch nicht' }]);
    assert.equal(said.records[1].target.label, 'Rechnungen öffnen');
    assert.equal(said.records[1].after.details[2].value, 'Alle Referenzen richtig');
    assert.equal(said.todo, `TILL kann das nicht selbst erkennen. ${SAID} behebt den Fehler und prüft die Rechnungen.`);
    assert.equal(said.told, `Du hast 3 eigene Vorlagen mit zusammen 41 Rechnungen. Ob eine Referenz falsch ist, sehe ich erst mit ${SAID}.`);
    assert.deepEqual(said.after, { done: '41 Rechnungen geprüft, alle Referenzen richtig', open: null, lead: 'Rechnungen geprüft' });
    // «Cannot tell» is never left out for an agent.
    const brief = /** @type {any} */ (getAction('workspace_brief')?.run({ ...w.deps, actor: 'agent' }, { workspaceId: w.workspaceId }));
    assert.equal(brief.tillWarning.affected, 'unknown');
  } finally { w.done(); }
});

test('a condition says only what it knows: the words about VAT returns without a sum and without an amount', () => {
  assert.equal(vatReturnsTold(8, null, 'de-CH'), 'Bei dir sind 8 Abrechnungen betroffen.');
  assert.equal(vatReturnsTold(1, null, 'de-CH'), 'Bei dir ist 1 Abrechnung betroffen.');
  assert.equal(vatReturnsTold(2, 'CHF 332.50 zu wenig', 'de-CH'), 'Bei dir sind 2 Abrechnungen betroffen, zusammen CHF 332.50 zu wenig MWST.');
  assert.equal(vatReturnsAfter(2, 6, null, 'de-CH').open, '6 Abrechnungen sind eingereicht: Korrektur nötig');
  assert.equal(vatReturnsAfter(1, 1, money(13475, 'CHF'), 'de-CH').open, '1 Abrechnung ist eingereicht: Korrektur über CHF 134.75 nötig');
  assert.equal(vatReturnsAfter(2, 0, null, 'de-CH').lead, 'Abrechnungen neu gerechnet');
  assert.equal(vatReturnsTodo(2, 0, 'beta.9', 'de-CH'), 'beta.9 behebt den Fehler und rechnet die offenen Abrechnungen neu.');
  assert.equal(money(457785, 'CHF'), 'CHF 4’577.85');
});

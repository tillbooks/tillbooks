// G24 K1 (K1C-6): A REFUSED CONFIGURATION WRITE WRITES NOTHING. The census of the ledgered writers.
//
// Every verb that writes the configuration ledger (the list below; `config-ledger-scenarios.test.mjs` proves it is
// the complete list of write scenarios that add a ledger row) is driven into refusals, each on a book where the
// objects it acts on exist. A refusal must leave the WHOLE book as it was: its own table, `config_change`, and every
// other table, except the bookkeeping of the call itself (the idempotency memo and the argument claim, which record
// that a key answered a refusal). The K1 code critic found a refusal that came after a write (a template INSERT
// followed by a logo link E00 refuses) and committed the write without its ledger row; `configWriteTx` now rolls any
// refused write back, and this census keeps the class closed.
//
// SYNTHETIC BY CONSTRUCTION: every workspace, name and value here is invented.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { getAction } from '../../dist/api/registry.js';
import { fixture } from '../api/conformance-contract.mjs';
import { manualPost } from '../api/support.mjs';
import { LEDGERED_VERBS } from './config-ledger-verbs.mjs';

/** The call's own bookkeeping: a refusal under a key is memoised, so a retry answers the same. */
const BOOKKEEPING = new Set(['idempotency', 'idempotency_args']);

function world() {
  const fx = fixture();
  const db = fx.deps.store.db;
  const person = (name, input = {}) => getAction(name).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input });
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name)
    .filter((n) => !BOOKKEEPING.has(n));
  const digest = () => {
    const out = {};
    for (const t of tables) {
      const rows = db.prepare(`SELECT * FROM "${t}"`).all();
      out[t] = createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16);
    }
    return out;
  };
  return { fx, db, person, digest };
}

const okOf = (res) => {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res;
};

const RULE = { trigger: { event: 'invoice.issued' }, action: { tool: 'create_item', inputTemplate: { name: 'X', defaultUnitPriceMinor: 0 } } };
const FIELD = { entityKind: 'contact', key: 'segment', labelI18n: { 'de-CH': 'Segment', en: 'Segment' }, type: 'text' };
const PKG = { format: 'till.config', formatVersion: 1, layers: { settings: { 'checklists.attention_window_days': 21 }, forms: {}, fields: {}, plugins: [] } };

/** A stored logo whose first version is no longer the head (E00 links only a head). */
function oldLogo(w) {
  const png = okOf(w.person('files_upload', { title: 'logo.png', mime: 'image/png', contentBase64: Buffer.from('PROBEPNG1').toString('base64'), idempotencyKey: 'png1' }));
  okOf(w.person('files_new_version', { fileId: png.file.id, contentBase64: Buffer.from('PROBEPNG2').toString('base64'), mime: 'image/png', idempotencyKey: 'png2' }));
  return png.file.id;
}

/** Per verb: refusals, each `[label, (w) => input]`; the setup inside runs before the digest is taken. */
const CASES = {
  settings_set: [
    ['unknown key', () => ({ key: 'no.such_key', value: 1, idempotencyKey: 'r1' })],
    ['value outside the schema', () => ({ key: 'checklists.attention_window_days', value: 'viele', idempotencyKey: 'r2' })],
    ['the key\'s own rule (an archived account)', (w) => {
      okOf(w.person('archive_account', { accountId: w.fx.accId('3400') }));
      return { key: 'invoices.default_revenue_account', value: '3400', idempotencyKey: 'r3' };
    }],
  ],
  settings_reset: [['unknown key', () => ({ key: 'no.such_key', idempotencyKey: 'r1' })]],
  forms_set: [['unknown form member', () => ({ entityKind: 'item', layout: { hidden: ['no_such_group'] }, idempotencyKey: 'r1' })]],
  forms_reset: [['unknown form', () => ({ entityKind: 'no_such_kind', idempotencyKey: 'r1' })]],
  define_field: [
    ['unknown type', () => ({ ...FIELD, type: 'no_such_type', idempotencyKey: 'r1' })],
    ['a redefinition without a label', (w) => {
      okOf(w.person('define_field', { ...FIELD, idempotencyKey: 'd0' }));
      return { ...FIELD, labelI18n: {}, idempotencyKey: 'r2' };
    }],
  ],
  confirm_field: [['unknown field', () => ({ fieldDefId: 'cfd_nope', idempotencyKey: 'r1' })]],
  archive_field: [['unknown field', () => ({ fieldDefId: 'cfd_nope', idempotencyKey: 'r1' })]],
  restore_field: [['unknown field', () => ({ fieldDefId: 'cfd_nope', idempotencyKey: 'r1' })]],
  update_field: [
    ['unknown field', () => ({ fieldDefId: 'cfd_nope', required: true, idempotencyKey: 'r1' })],
    ['a name another field has', (w) => {
      okOf(w.person('define_field', { entityKind: 'contact', labelI18n: { 'de-CH': 'Gebiet' }, type: 'text', idempotencyKey: 'u0' }));
      const f = okOf(w.person('define_field', { entityKind: 'contact', labelI18n: { 'de-CH': 'Gruppe' }, type: 'text', idempotencyKey: 'u1' }));
      return { fieldDefId: f.fieldDef.fieldDefId, labelI18n: { 'de-CH': 'gebiet' }, idempotencyKey: 'u2' };
    }],
  ],
  create_saved_view: [['unknown kind', () => ({ entityKind: 'no_such_kind', name: 'X', shared: true, idempotencyKey: 'r1' })]],
  update_saved_view: [
    ['unknown view', () => ({ viewId: 'sv_nope', patch: { name: 'Y' }, idempotencyKey: 'r1' })],
    ['an empty name on a shared view', (w) => {
      const v = okOf(w.person('create_saved_view', { entityKind: 'contact', name: 'Geteilt', shared: true, idempotencyKey: 'v0' }));
      return { viewId: v.savedView.viewId, patch: { name: '' }, idempotencyKey: 'r2' };
    }],
  ],
  delete_saved_view: [['unknown view', () => ({ viewId: 'sv_nope', idempotencyKey: 'r1' })]],
  create_automation_rule: [['unknown trigger', () => ({ name: 'R', ...RULE, trigger: { event: 'no.such_event' }, idempotencyKey: 'r1' })]],
  update_automation_rule: [
    ['unknown rule', () => ({ ruleId: 'rule_nope', patch: { name: 'Y' }, idempotencyKey: 'r1' })],
    ['an unknown trigger in the patch', (w) => {
      const r = okOf(w.person('create_automation_rule', { name: 'R', ...RULE, idempotencyKey: 'ar0' }));
      return { ruleId: r.rule.ruleId, patch: { name: 'Neu', trigger: { event: 'no.such_event' } }, idempotencyKey: 'r2' };
    }],
  ],
  enable_automation_rule: [['unknown rule', () => ({ ruleId: 'rule_nope' })]],
  disable_automation_rule: [['unknown rule', () => ({ ruleId: 'rule_nope' })]],
  archive_automation_rule: [['unknown rule', () => ({ ruleId: 'rule_nope' })]],
  create_document_template: [
    ['unknown kind', () => ({ documentKind: 'no_such_kind', name: 'T', idempotencyKey: 'r1' })],
    ['a logo that is not the head of its version chain', (w) => ({ documentKind: 'invoice', name: 'Alt', logoDocumentId: oldLogo(w), idempotencyKey: 'r2' })],
  ],
  update_document_template: [
    ['unknown template', () => ({ templateId: 'doctpl_nope', patch: { name: 'Y' }, idempotencyKey: 'r1' })],
    ['a rename with a logo that is not the head', (w) => {
      const t = okOf(w.person('create_document_template', { documentKind: 'quote', name: 'Probe', idempotencyKey: 't0' }));
      return { templateId: t.template.templateId, patch: { name: 'Umbenannt', logoDocumentId: oldLogo(w) }, idempotencyKey: 'r2' };
    }],
  ],
  set_default_document_template: [['a template of another kind', (w) => {
    const t = okOf(w.person('create_document_template', { documentKind: 'quote', name: 'Probe', idempotencyKey: 't0' }));
    return { documentKind: 'invoice', templateId: t.template.templateId, idempotencyKey: 'r1' };
  }]],
  archive_document_template: [['unknown template', () => ({ templateId: 'doctpl_nope', idempotencyKey: 'r1' })]],
  config_apply: [
    ['a stale preview', () => ({ package: PKG, expectPreviewSha256: '0'.repeat(64), idempotencyKey: 'r1' })],
    ['a package with one refused item', () => {
      const pkg = { ...PKG, layers: { ...PKG.layers, settings: { 'checklists.attention_window_days': 21, 'no.such_key': 1 } } };
      return { package: pkg, expectPreviewSha256: '0'.repeat(64), idempotencyKey: 'r2' };
    }],
  ],
  config_revert: [
    ['unknown change set', () => ({ changeSet: 'cs_nope', idempotencyKey: 'r1' })],
    ['nothing restorable (moved since)', (w) => {
      okOf(w.person('settings_set', { key: 'checklists.attention_window_days', value: 9, idempotencyKey: 's1' }));
      const cs = w.db.prepare('SELECT change_set FROM config_change ORDER BY rowid DESC LIMIT 1').get().change_set;
      okOf(w.person('settings_set', { key: 'checklists.attention_window_days', value: 12, idempotencyKey: 's2' }));
      return { changeSet: cs, idempotencyKey: 'r2' };
    }],
  ],
  goods_receipt_set_config: [['a percentage out of range', () => ({ allowOverReceipt: true, overReceiptPct: -5, idempotencyKey: 'r1' })]],
  // S2: the company's own facts (setup/companyTrace.ts).
  set_creditor_profile: [
    ['a good name beside an IBAN that fails its check digits', () => ({ creditorName: 'Probe Neu', iban: 'CH0000000000000000000' })],
    ['a partial address', () => ({ iban: 'CH9300762011623852957', address: { street: 'Probeweg' } })],
  ],
  set_invoice_account: [['an account nobody knows', () => ({ currency: 'CHF', bankAccountId: 'bank_nope', idempotencyKey: 'r1' })]],
  update_company_profile: [['a good name beside a UID out of shape', () => ({ name: 'Probe Neu', uid: 'CHE-1' })]],
  set_fiscal_config: [
    ['a currency nobody uses', () => ({ legalForm: 'gmbh', baseCurrency: 'XXX' })],
    ['a currency once the ledger holds entries', (w) => {
      okOf(w.person('post_entry', manualPost(w.fx.accId, 'pe-1')));
      return { legalForm: 'gmbh', baseCurrency: 'EUR' };
    }],
  ],
  set_vat_method: [['unknown timing', () => ({ vatMethod: 'effektiv', vatAccounting: 'nie' })]],
  vat_configure: [['Saldo without a rate', () => ({ method: 'saldo', timing: 'soll', registered: true, idempotencyKey: 'r1' })]],
  onboard_client: [['an empty name', () => ({ name: ' ', vatMethod: 'effektiv', vatAccounting: 'soll', idempotencyKey: 'r1' })]],
  create_demo_workspace: [['no key', () => ({})]],
};

test('the census covers every ledgered verb, with at least one refusal each', () => {
  assert.deepEqual(Object.keys(CASES).sort(), [...LEDGERED_VERBS].sort());
});

for (const [verb, cases] of Object.entries(CASES)) {
  for (const [label, make] of cases) {
    test(`K1C-6: ${verb} refused (${label}) writes nothing anywhere, config_change included`, () => {
      const w = world();
      const input = make(w);
      const before = w.digest();
      const res = w.person(verb, input);
      assert.equal(res.ok, false, `the case must be a refusal: ${JSON.stringify(res).slice(0, 300)}`);
      const after = w.digest();
      const moved = Object.keys(before).filter((t) => before[t] !== after[t]);
      assert.deepEqual(moved, [], `${verb} answered ${res.error} yet changed ${moved.join(', ')}`);
      w.fx.deps.store.close();
    });
  }
}

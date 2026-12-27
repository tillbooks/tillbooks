/**
 * D309 critic, round 2: every row an approval leaves, as JSON, for the build under `<root>` (argv 2). Run once on this
 * branch and once on 7b8982b9d and compare: `node critic-d309-r2-dump.mjs <root> > x.json`. Invented data only.
 */
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.argv[2];
const at = (p) => import(pathToFileURL(join(root, p)).href);
const { getAction } = await at('dist/api/registry.js');
const { handleRest } = await at('dist/api/rest.js');
const { SCENARIOS, fixture } = await at('test/api/conformance-contract.mjs');
const { AUTOMATION_EVENTS } = await at('dist/core/automation/events.js');

export const VERBS = ['post_vendor_bill', 'approve_vendor_bill', 'correct_vendor_bill_vat', 'post_vendor_credit', 'record_expense', 'resolve_bill_series_missed', 'expense_claim_approve', 'account_axis_rule_set', 'wage_journal_post', 'asset_capitalise_from_bill', 'asset_private_share_post', 'book_cash_entry', 'post_cash_takings', 'sell_voucher', 'record_cash_count', 'close_cash_day'];
const rowsOf = (db) => {
  const out = {};
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name").all()) {
    let rows;
    try { rows = db.prepare(`SELECT rowid AS _r, * FROM "${name}" ORDER BY rowid`).all(); } catch { rows = db.prepare(`SELECT * FROM "${name}"`).all(); }
    if (rows.length > 0) out[name] = rows.map((r) => JSON.stringify(r, (_k, v) => (v?.type === 'Buffer' ? 'blob' : v)));
  }
  return out;
};
const result = {};
for (const verb of VERBS) {
  for (const shape of ['plain', 'rules', 'allowFuture', 'twice', 'crashed']) {
    const fx = fixture();
    const db = fx.deps.store.db;
    const input = SCENARIOS[verb](fx);
    const S = (v, i = {}) => getAction(v).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...i });
    if (['post_cash_takings', 'sell_voucher', 'correct_vendor_bill_vat'].includes(verb)) {
      S('vat_seed_defaults'); S('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
      S('update_company_profile', { mwstNo: 'CHE-116.281.710 MWST' });
      db.prepare('UPDATE workspace SET vat_registered = 1 WHERE id = ?').run(fx.workspaceId);
    }
    let rules = 0;
    if (shape === 'rules') {
      const events = [...(AUTOMATION_EVENTS ?? [])].filter((e) => e.emittedBy === verb || (verb === 'asset_capitalise_from_bill' && e.emittedBy === 'asset_acquire') || e.event === 'document.status_changed' || e.event === 'agent_action.executed');
      for (const e of events) for (const n of ['A', 'B']) {
        const r = S('create_automation_rule', { name: `${e.event} ${n}`, trigger: { event: e.event }, action: { tool: 'create_item', inputTemplate: { name: `Folge ${e.event} ${n}`, defaultUnitPriceMinor: 0 } }, idempotencyKey: `rule-${e.event}-${n}` });
        if (r.ok) rules += 1;
      }
    }
    const d = handleRest(verb, { workspaceId: fx.workspaceId, ...input }, { ...fx.deps, actor: 'agent' }).body;
    if (d.drafted !== true) { result[`${verb}/${shape}`] = { notDrafted: d }; continue; }
    const go = (over = {}) => S('approve_drafted_action', { actionId: d.actionId, ...over });
    const answers = [go(shape === 'allowFuture' ? { allowFuture: true } : {})];
    if (shape === 'crashed') db.prepare("UPDATE agent_action SET status = 'pending', result_json = NULL, resolved_at = NULL, resolved_by = NULL WHERE id = ?").run(d.actionId);
    if (shape === 'twice' || shape === 'crashed') answers.push(go());
    result[`${verb}/${shape}`] = { ok: answers.map((a) => a.ok), rules, answers: JSON.stringify(answers), rows: rowsOf(db) };
    fx.deps.store.close();
  }
}
process.stdout.write(JSON.stringify(result));

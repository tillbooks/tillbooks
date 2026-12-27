// A23 US-A23.15 (firmen-u-1): one line of figures per company, asked in each company with the caller's own rights there. The
// figures are held against that company's own answers, the separation against the whole answer as text. All names invented.
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { withBothGates } from '../../dist/core/access/accessGate.js';
import { manualPost, mintWorkspace } from './support.mjs';
import { camt } from '../banking/bank-inbox-support.mjs';
import { fixture } from './conformance-contract.mjs';

const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r).slice(0, 600)), r);

/** One computer with three companies; `leserin` is seated by hand where a test says so. */
function computer() {
  const fx = fixture();
  let at = '2026-07-15T08:00:00.000Z';
  let n = 0;
  const deps = { ...fx.deps, clock: { now: () => at } };
  const db = deps.store.db;
  const books = { alpha: mintWorkspace(deps, 'Alpha Velo GmbH', 'ws-a'), beta: mintWorkspace(deps, 'Beta Holz AG', 'ws-b'), gamma: mintWorkspace(deps, 'Gamma Geheim AG', 'ws-c') };
  const run = (verb, input = {}, actor = 'studio', more = {}) => getAction(verb).run({ ...deps, ...more, actor }, input);
  const spend = (book, amount) => ok(run('post_entry', { workspaceId: book.workspaceId, ...manualPost(book.accId, `co-${++n}`, amount) }));
  withBothGates(db, 'backup_snapshot', () => {
    db.prepare("INSERT INTO user (id, actor_id, email, display_name, kind, created_at) VALUES ('u-l', 'leserin', 'leserin@example.test', 'Leserin', 'human', '2026-01-01')").run();
    db.prepare("INSERT INTO user (id, actor_id, email, display_name, kind, created_at) VALUES ('u-x', 'fremd', 'fremd@example.test', 'Fremd', 'human', '2026-01-01')").run();
  });
  const seat = (book, user, role) =>
    withBothGates(db, 'backup_snapshot', () =>
      db.prepare("INSERT INTO workspace_member (id, workspace_id, user_id, role, invited_at, accepted_at, created_by) VALUES (?, ?, ?, ?, '2026-01-01', '2026-01-01', 'studio')").run(`m-${++n}`, book.workspaceId, user, role),
    );
  const all = (input = {}, actor, more) => ok(run('companies_overview', { companies: Object.values(books).map((b) => b.workspaceId), ...input }, actor, more));
  const trail = (book) => db.prepare("SELECT actor, at FROM audit_log WHERE workspace_id = ? AND action = 'companies_read' ORDER BY rowid").all(book.workspaceId);
  return { deps, db, books, run, spend, seat, all, trail, at: (iso) => (at = iso), n: () => ++n };
}

test('each line is what that company answers itself, and the totals add the lines', () => {
  const c = computer();
  c.spend(c.books.alpha, 5000);
  c.spend(c.books.beta, 700);
  c.spend(c.books.beta, 1100);
  const answer = c.all();
  assert.deepEqual(answer.companies.map((x) => [x.name, x.figures.result.minor]), [['Alpha Velo GmbH', -5000], ['Beta Holz AG', -1800], ['Gamma Geheim AG', 0]]);
  for (const line of answer.companies) {
    const tile = (name) => ok(c.run('dashboard_tile', { workspaceId: line.workspaceId, tile: name, from: '2026-01-01', to: '2026-07-15' })).tile;
    assert.deepEqual([line.figures.result.minor, line.figures.receivables.minor, line.figures.payables.minor, line.figures.bank.minor], ['result', 'ar_aging', 'ap_aging', 'bank_balance'].map((t) => tile(t).valueRappen));
    assert.equal(line.figures.waiting.count, ok(c.run('attention_summary', { workspaceId: line.workspaceId })).total);
    assert.deepEqual(line.year, { from: '2026-01-01', to: '2026-07-15' });
  }
  assert.deepEqual(answer.totals.map((t) => [t.currency, t.companies, t.figures.result]), [['CHF', 3, { minor: -6800, companies: 3 }]]);
});

test('a company the caller may not open is not there, is not counted and leaves no trace, also when it is asked for by its id', () => {
  const c = computer();
  c.seat(c.books.alpha, 'u-l', 'owner');
  c.seat(c.books.beta, 'u-l', 'owner');
  c.seat(c.books.gamma, 'u-x', 'owner');
  const answer = c.all({}, 'leserin');
  assert.deepEqual([answer.companies.map((x) => x.name), answer.count], [['Alpha Velo GmbH', 'Beta Holz AG'], 2]);
  const text = JSON.stringify(answer);
  assert.equal(text.includes('Gamma') || text.includes(c.books.gamma.workspaceId), false);
  assert.deepEqual(c.trail(c.books.gamma), []);
  assert.deepEqual(ok(c.run('companies_overview', { companies: ['gibt-es-nicht'] }, 'leserin')).companies, [], 'an unknown id reads exactly like a hidden one');
  const after = c.run('companies_overview', { after: c.books.gamma.workspaceId }, 'leserin');
  assert.deepEqual([after.error, after.field], ['invalid_input', 'after']);
  // A paused seat opens nothing.
  withBothGates(c.db, 'backup_snapshot', () => c.db.prepare("UPDATE workspace_member SET suspended_at = '2026-02-01' WHERE workspace_id = ? AND user_id = 'u-l'").run(c.books.beta.workspaceId));
  assert.deepEqual(c.all({}, 'leserin').companies.map((x) => x.name), ['Alpha Velo GmbH']);
});

test('a served stranger sees no company, not even one without a member list', () => {
  const c = computer();
  assert.deepEqual(c.all({}, 'fremd', { identitySource: 'served_subject' }).companies, []);
});

test('a figure the caller may not read in one company is named there and stays out of the total', () => {
  const c = computer();
  c.spend(c.books.alpha, 5000);
  c.spend(c.books.beta, 1800);
  c.seat(c.books.alpha, 'u-l', 'owner');
  c.seat(c.books.gamma, 'u-x', 'owner');
  // In the second company a role that reads the sales side only.
  ok(c.run('define_role', { workspaceId: c.books.beta.workspaceId, name: 'Verkauf', capabilities: ['read_sales', 'read_master_data'], idempotencyKey: 'co-role' }));
  const role = c.db.prepare("SELECT id FROM role_def WHERE workspace_id = ? AND is_builtin = 0").get(c.books.beta.workspaceId).id;
  c.seat(c.books.beta, 'u-l', role);
  const answer = c.all({}, 'leserin');
  const beta = answer.companies.find((x) => x.name === 'Beta Holz AG');
  assert.deepEqual([beta.notShown, Object.keys(beta.figures)], [['bank', 'payables', 'result'], ['receivables', 'waiting']]);
  assert.deepEqual(answer.totals[0].figures.result, { minor: -5000, companies: 1 });
  assert.equal(JSON.stringify(answer).includes('1800'), false);
});

test('the trail: one line per company, person and day by default; each and never are settings of the company; one company alone leaves none', () => {
  const c = computer();
  c.all();
  c.all();
  assert.deepEqual([c.trail(c.books.alpha).length, c.trail(c.books.beta).length], [1, 1]);
  c.at('2026-07-15T21:59:00.000Z');
  c.all();
  assert.equal(c.trail(c.books.alpha).length, 1, 'still the same day in Zurich');
  c.at('2026-07-15T22:01:00.000Z');
  c.all();
  assert.equal(c.trail(c.books.alpha).length, 2);
  for (const [book, value] of [[c.books.alpha, 'each'], [c.books.beta, 'off']]) ok(c.run('settings_set', { workspaceId: book.workspaceId, key: 'access.overview_trail', value, idempotencyKey: `co-t-${c.n()}` }));
  c.all();
  c.all();
  assert.deepEqual([c.trail(c.books.alpha).length, c.trail(c.books.beta).length, c.trail(c.books.gamma).length], [4, 2, 2]);
  ok(c.run('companies_overview', { companies: [c.books.gamma.workspaceId] }));
  assert.equal(c.trail(c.books.gamma).length, 2);
  assert.equal(ok(c.run('get_audit_log', { workspaceId: c.books.alpha.workspaceId })).chainVerified, true);
});

test('pages by name hold every company once, archived ones are left out, each company counts its own business year', () => {
  const c = computer();
  const seen = [];
  let after;
  do {
    const page = c.all({ limit: 1, ...(after === undefined ? {} : { after }) });
    seen.push(...page.companies.map((x) => x.name));
    after = page.next ?? undefined;
  } while (after !== undefined);
  assert.deepEqual(seen, ['Alpha Velo GmbH', 'Beta Holz AG', 'Gamma Geheim AG']);
  ok(c.run('set_fiscal_config', { workspaceId: c.books.beta.workspaceId, fiscalYearStart: '10-01', idempotencyKey: 'co-fy' }));
  ok(c.run('archive_workspace', { workspaceId: c.books.gamma.workspaceId, archived: true, idempotencyKey: 'co-arch' }));
  const answer = c.all({ figures: ['result'] });
  assert.deepEqual(answer.companies.map((x) => [x.name, x.year.from, Object.keys(x.figures)]), [['Alpha Velo GmbH', '2026-01-01', ['result']], ['Beta Holz AG', '2025-10-01', ['result']]]);
  assert.deepEqual([c.run('companies_overview', { figures: ['lohn'] }), c.run('companies_overview', { limit: 0 })].map((r) => r.field), ['figures', 'limit']);
});

test('money in another currency is named beside the bank figure, which is then not complete, on the line and in the total', () => {
  const c = computer();
  const IBANS = ['CH9300762011623852957', 'CH5604835012345678009'];
  for (const [i, book] of [c.books.alpha, c.books.beta].entries()) {
    const workspaceId = book.workspaceId;
    const { bankAccountId } = ok(c.run('create_bank_account', { workspaceId, name: 'Franken', iban: IBANS[i], currency: 'CHF', ledgerAccountId: book.accId('1020'), idempotencyKey: `co-b-${c.n()}` }));
    const xml = camt({ statementId: `CO-${i}`, iban: IBANS[i], entries: [{ ref: `R${i}`, amountMinor: 3000, cd: 'CRDT', date: '2026-07-05', name: 'Beispiel AG', ustrd: 'Zahlung' }] });
    ok(c.run('import_camt', { workspaceId, bankAccountId, xml, idempotencyKey: `co-i-${c.n()}` }));
  }
  const read = () => {
    const answer = c.all({ companies: [c.books.alpha.workspaceId, c.books.beta.workspaceId], figures: ['bank'] });
    return [answer.companies.map((x) => x.figures.bank), answer.totals[0].figures.bank];
  };
  const [before, sum] = read();
  assert.deepEqual([before.map((b) => [b.minor, b.complete, b.leftOut]), sum], [[[3000, true, undefined], [3000, true, undefined]], { minor: 6000, companies: 2, complete: true }]);
  // Alpha's line is the first of the two: a complete one after it must not make the total complete again.
  ok(c.run('create_bank_account', { workspaceId: c.books.alpha.workspaceId, name: 'Euro', iban: IBANS[1], currency: 'EUR', ledgerAccountId: c.books.alpha.accId('1020'), idempotencyKey: `co-b-${c.n()}` }));
  const [after, total] = read();
  assert.deepEqual([after.map((b) => [b.minor, b.complete, b.leftOut?.map((x) => [x.currency, x.accounts])]), total], [[[3000, false, [['EUR', 1]]], [3000, true, undefined]], { minor: 6000, companies: 2, complete: false }]);
});

test('two currencies never meet in one total, and overdue money is added up beside the open', () => {
  const c = computer();
  c.db.prepare("UPDATE workspace SET base_currency = 'EUR' WHERE id = ?").run(c.books.gamma.workspaceId);
  for (const [book, amount] of [[c.books.alpha, 32000], [c.books.beta, 5000]]) {
    const vendorId = ok(c.run('create_contact', { workspaceId: book.workspaceId, partyRole: 'vendor', name: 'Beispiel AG', idempotencyKey: `co-v-${c.n()}` })).contact.id;
    const vendorBillId = ok(c.run('create_vendor_bill', { workspaceId: book.workspaceId, vendorId, billDate: '2026-03-05', dueDate: '2026-04-05', amountMinor: amount, expenseAccountId: book.accId('6500'), idempotencyKey: `co-vb-${c.n()}` })).vendorBillId;
    ok(c.run('post_vendor_bill', { workspaceId: book.workspaceId, vendorBillId, idempotencyKey: `co-vp-${c.n()}` }));
  }
  const answer = c.all({ figures: ['payables'] });
  assert.deepEqual(answer.totals.map((t) => [t.currency, t.companies, t.figures.payables]), [['CHF', 2, { minor: 37000, companies: 2, overdueMinor: 37000 }], ['EUR', 1, { minor: 0, companies: 1, overdueMinor: 0 }]]);
});

test('a test company has its line and its kind, and is in no total', () => {
  const c = computer();
  c.spend(c.books.alpha, 5000);
  c.spend(c.books.beta, 1800);
  c.db.prepare("UPDATE workspace SET kind = 'sandbox' WHERE id = ?").run(c.books.beta.workspaceId);
  const answer = c.all({ figures: ['result'] });
  assert.deepEqual(answer.companies.map((x) => [x.kind, x.figures.result.minor]), [['live', -5000], ['sandbox', -1800], ['live', 0]]);
  assert.deepEqual([answer.totals[0].companies, answer.totals[0].figures.result], [2, { minor: -5000, companies: 2 }]);
});

test('the trail: one company alone leaves no line even where each reading is logged, reading them page by page does, and all lines are written or none', () => {
  const c = computer();
  for (const book of Object.values(c.books)) ok(c.run('settings_set', { workspaceId: book.workspaceId, key: 'access.overview_trail', value: 'each', idempotencyKey: `co-e-${c.n()}` }));
  ok(c.run('companies_overview', { companies: [c.books.alpha.workspaceId] }));
  assert.equal(c.trail(c.books.alpha).length, 0);
  c.all({ limit: 1 });
  assert.deepEqual(Object.values(c.books).map((b) => c.trail(b).length), [1, 0, 0]);
  c.db.exec(`CREATE TRIGGER co_full BEFORE INSERT ON audit_log WHEN NEW.workspace_id = '${c.books.gamma.workspaceId}' AND NEW.action = 'companies_read' BEGIN SELECT RAISE(ABORT, 'voll'); END`);
  assert.equal(c.run('companies_overview', { companies: Object.values(c.books).map((b) => b.workspaceId) }).ok, false);
  assert.deepEqual(Object.values(c.books).map((b) => c.trail(b).length), [1, 0, 0], 'nobody got an answer, so nobody says it was read');
});

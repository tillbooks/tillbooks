// @ts-nocheck
/**
 * D309 round 1, the author's side of `critic-d309-r1.test.mjs`: what a pin counts as «not given» is what the verb counts
 * as not given (R1-2), the check and the act of a book-only verb are one transaction (R1-1), and a card without a pin
 * says so (R1-3). Every company, person, amount and key is invented (CHF, Rappen). Money path on ROWS.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import child_process from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { afterCommit, holdingAfterCommit } from '../../dist/core/agent/afterCommit.js';
import { ONE_TRANSACTION_APPROVALS } from '../../dist/core/agent/draftedActions.js';
import { PIN_FOR_VERB, pinFor } from '../../dist/core/agent/vorschlagPin.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { SCENARIOS, fixture } from '../api/conformance-contract.mjs';

const STALE = 'vorschlag_stale';
const ok = (r, what = 'call') => {
  assert.equal(r.ok, true, `${what}: ${JSON.stringify(r).slice(0, 600)}`);
  return r;
};
const entries = (db) => db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;

function book(fx = fixture()) {
  const db = fx.deps.store.db;
  const S = (verb, input = {}) => getAction(verb).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input });
  const A = (verb, input = {}) => handleRest(verb, { workspaceId: fx.workspaceId, ...input }, { ...fx.deps, actor: 'agent' }).body;
  let n = 0;
  const key = () => `r1-${(n += 1)}`;
  const acc = (number) => db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(fx.workspaceId, number).id;
  const drafted = (verb, input) => {
    const d = A(verb, { ...input, idempotencyKey: input.idempotencyKey ?? key() });
    assert.equal(d.drafted, true, `${verb}: ${JSON.stringify(d).slice(0, 600)}`);
    return d.actionId;
  };
  const free = (verb, input) => {
    const r = ok(A(verb, { idempotencyKey: key(), ...input }), `the agent's ${verb}`);
    assert.equal(r.drafted, undefined, `${verb} runs at once`);
    return r;
  };
  const approve = (actionId, store = fx.deps.store) => getAction('approve_drafted_action').run({ ...fx.deps, store, actor: 'studio' }, { workspaceId: fx.workspaceId, actionId });
  const row = (actionId) => db.prepare('SELECT status, committed_at AS mark, result_json AS result FROM agent_action WHERE id = ?').get(actionId);
  const pin = (verb, payload) => pinFor(makeContext(fx.deps.store, { workspaceId: fx.workspaceId, actor: 'studio', clock: fx.deps.clock, ids: fx.deps.ids }), verb, { workspaceId: fx.workspaceId, ...payload })?.digest;
  return { fx, db, ws: fx.workspaceId, S, A, key, acc, drafted, free, approve, row, pin };
}
const vat = (w) => {
  w.S('vat_seed_defaults', {});
  w.S('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  // The probes change a code to a rate its box does not have, on purpose (US-A05.10 would refuse it).
  ok(w.S('settings_set', { key: 'vat.code_check', value: 'accept', idempotencyKey: w.key() }));
};
const bill = (w, verb = 'post_vendor_bill') =>
  ok((verb === 'approve_vendor_bill' ? w.A : w.S)('create_vendor_bill', {
    vendorId: ok(w.S('create_contact', { partyRole: 'vendor', name: `Synthetica ${w.key()}`, idempotencyKey: w.key() })).contact.id,
    billDate: '2026-07-01', dueDate: '2026-07-31', amountMinor: 10810, taxCode: 'VST-M', expenseAccountId: w.acc('6500'), idempotencyKey: w.key(),
  })).vendorBillId;

// --- R1-2: «not given» to the pin is «not given» to the verb -------------------------------------------------------

test('R1-2: every field an `unless` names is «not given» when it is null, as when it is left out', () => {
  const w = book();
  let seen = 0;
  for (const [verb, fields] of Object.entries(PIN_FOR_VERB)) {
    for (const f of fields.filter((x) => x.unless !== undefined)) {
      const base = { [f.field ?? 'runId']: 'x_1', ...(f.alongside !== undefined ? { [f.alongside]: 'x_1' } : {}) };
      assert.notEqual(w.pin(verb, base), undefined, verb);
      assert.equal(w.pin(verb, { ...base, [f.unless]: null }), w.pin(verb, base), `${verb}.${f.unless}`);
      seen += 1;
    }
  }
  assert.ok(seen >= 8, `${seen} conditions`);
});
test('R1-2: an inventory transfer whose cost is sent as null reads the item\'s cost, so the item is pinned', () => {
  const fx = fixture();
  const { unitCostMinor: _c, ...input } = SCENARIOS.inventory_transfer(fx);
  const w = book(fx);
  const before = w.pin('inventory_transfer', { ...input, unitCostMinor: null });
  w.db.prepare('UPDATE item SET cost_price_minor = COALESCE(cost_price_minor, 0) + 700 WHERE id = ?').run(input.itemId);
  assert.notEqual(w.pin('inventory_transfer', { ...input, unitCostMinor: null }), before);
  assert.notEqual(before, undefined);
});
const cash = (w, over) => ({ direction: 'in', amountMinor: 108100, date: '2026-07-05', reasonId: 'bareinnahme_verkauf', ...over });
const taxed = (w) => {
  vat(w);
  ok(w.S('update_company_profile', { mwstNo: 'CHE-116.281.710 MWST' }));
  w.db.prepare('UPDATE workspace SET vat_registered = 1 WHERE id = ?').run(w.ws);
};
const recode = (w) => {
  const m = w.db.prepare("SELECT kind, esa_form_line AS formLine FROM tax_code WHERE code = 'UST81'").get();
  w.free('vat_code_upsert', { ifExists: 'replace', code: 'UST81', ...m, rateBp: 260, label: 'Normalsatz' });
};
for (const vatCode of ['', 'none']) {
  test(`R1-2: a cash entry that says «no VAT» (vatCode ${JSON.stringify(vatCode)}) books none and does not ask again when a code changes`, () => {
    const w = book();
    taxed(w);
    const v = w.drafted('book_cash_entry', cash(w, { vatCode }));
    recode(w);
    ok(w.approve(v));
    assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM journal_line WHERE tax_code IS NOT NULL').get().n, 0);
  });
}
const own = { reasonId: 'office_supplies' };
for (const [what, slip, code] of [
  ['each part its Grund', { parts: [own, own] }, 'VST-I'],
  ['the Grund on top', { reasonId: 'office_supplies', parts: [{}, {}] }, 'VST-I'],
  ['a code on top, each part its Grund', { vatCode: 'VST-M', parts: [own, own] }, 'VST-I'],
  ['«none» on top, each part its Grund', { vatCode: 'none', parts: [own, own] }, 'VST-I'],
  ['Grund and code on top, one part its own Grund', { ...own, vatCode: 'VST-M', parts: [own, {}] }, 'VST-I'],
  ['Grund and code on top, parts bare', { ...own, vatCode: 'VST-M', parts: [{}, {}] }, 'VST-M'],
  ['each part its own code', { ...own, parts: [{ vatCode: 'VST-M' }, { vatCode: 'VST-M' }] }, 'VST-M'],
]) {
  test(`R1-2: a slip in parts, ${what}: the approver never books another VAT than the card showed`, () => {
    for (const change of [false, true]) {
      const w = book();
      taxed(w);
      const parts = slip.parts.map((p, i) => ({ amountMinor: [10810, 5130][i], ...p }));
      const v = w.drafted('book_cash_entry', { direction: 'out', amountMinor: 15940, date: '2026-07-05', ...slip, parts });
      const before = entries(w.db);
      if (!change) {
        ok(w.approve(v));
        assert.equal(entries(w.db), before + 1);
        const vat = w.db.prepare("SELECT l.debit_minor AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.number IN ('1170', '1171') AND l.debit_minor > 0 ORDER BY n DESC").all().map((r) => r.n);
        assert.ok(vat.length > 0 && vat.reduce((a, b) => a + b, 0) === 810 + 384, JSON.stringify(vat));
        continue;
      }
      const m = w.db.prepare('SELECT kind, esa_form_line AS formLine FROM tax_code WHERE code = ?').get(code);
      w.free('vat_code_upsert', { ifExists: 'replace', code, ...m, rateBp: 260, label: 'Vorsteuer' });
      assert.equal(w.approve(v).error, STALE);
      assert.equal(entries(w.db), before);
    }
  });
}
test('R1-2: a cash entry with an empty Grund names none: only the account of the call books, and nothing is pinned', () => {
  const w = book();
  taxed(w);
  const v = w.drafted('book_cash_entry', cash(w, { reasonId: '', counterAccountId: w.acc('3200') }));
  recode(w);
  ok(w.approve(v));
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM journal_line WHERE tax_code IS NOT NULL').get().n, 0);
});
test('R1-2: a field the import does not know (costCenterId) never drops the cost centre of the Kasse from its pin', () => {
  const fx = fixture();
  const w = book(fx);
  const [a, b] = ['410', '420'].map((code) => ok(w.S('create_cost_center', { code, name: `Kostenstelle ${code}`, idempotencyKey: w.key() })).costCenterId);
  ok(w.S('book_cash_entry', { ...SCENARIOS.book_cash_entry(fx), idempotencyKey: w.key() }));
  ok(w.S('settings_set', { key: 'cash.register_cc_default', value: 'on', idempotencyKey: w.key() }));
  w.db.prepare('UPDATE cash_register SET cost_center_id = ?').run(a);
  const v = w.drafted('import_cash_book', { ...SCENARIOS.import_cash_book(fx), costCenterId: null });
  const u = w.drafted('import_cash_book', { ...SCENARIOS.import_cash_book(fx), costCenterId: 'egal', idempotencyKey: 'zweite' });
  w.free('archive_cost_center', { costCenterId: a, replaceWithCostCenterId: b });
  assert.deepEqual([w.approve(v).error, w.approve(u).error], [STALE, STALE]);
});
for (const verb of ['match_three_way_create', 'match_three_way_override']) {
  for (const [what, shape] of Object.entries({
    'named in poIds': (i) => ({ poIds: [i.evaluation.poId] }),
    'named in poId': (i) => ({ poId: i.evaluation.poId }),
    'picked by the verb': () => ({}),
  })) {
    test(`R1-2: ${verb}: the order ${what} is pinned, and the untouched card runs`, () => {
      const world = () => {
        const fx = fixture();
        const input = SCENARIOS[verb](fx);
        const w = book(fx);
        return { w, input, v: w.drafted(verb, { ...input, ...shape(input) }) };
      };
      const t = world();
      t.w.db.prepare('UPDATE purchase_order SET supplier_reference = ? WHERE id = ?').run('Andere Bestellung', t.input.evaluation.poId);
      assert.equal(t.w.approve(t.v).error, STALE);
      const u = world();
      ok(u.w.approve(u.v), 'untouched');
    });
  }
}
test('R1-2: quotes_accept by token pins the quote the token names, whatever quoteId rides beside it', () => {
  const fx = fixture();
  const input = SCENARIOS.quotes_accept(fx);
  const w = book(fx);
  const other = ok(w.S('quotes_create', { contactId: w.db.prepare('SELECT contact_id AS c FROM document WHERE id = ?').get(input.quoteId).c, validUntil: '2027-01-31', lines: [{ description: 'Andere', unitPriceMinor: 900 }], idempotencyKey: w.key() })).document.id;
  const token = 'invented-token';
  return import('../../dist/core/sales/quoteToken.js').then(({ hashQuoteToken }) => {
    w.db.prepare('UPDATE document SET accept_token_hash = ? WHERE id = ?').run(hashQuoteToken(token), input.quoteId);
    assert.equal(w.pin('quotes_accept', { token, quoteId: other }), w.pin('quotes_accept', { quoteId: input.quoteId }));
    assert.equal(w.pin('quotes_accept', { token }), w.pin('quotes_accept', { quoteId: input.quoteId }));
    // A token that names nothing still pins (a missing record), so an accept that ran before a crash settles.
    assert.notEqual(w.pin('quotes_accept', { token: 'spent' }), undefined);
    assert.equal(w.pin('quotes_accept', {}), undefined);
  });
});

// --- R1-1: the check and the act are one transaction ---------------------------------------------------------------

/** The same book on a file, with as many connections as the test opens (each its own store, as another process has). */
async function onFile(run) {
  const dir = mkdtempSync(join(tmpdir(), 'till-pin-r1-'));
  const location = join(dir, 'book.db');
  const opened = [];
  try {
    const fx = fixture();
    const open = (over = {}) => {
      const s = new SqliteStore({ location, clock: fx.deps.clock, holdFile: null, ...over });
      opened.push(s);
      return s;
    };
    fx.deps.store = open();
    // Random ids: two processes that both count from 1 would collide, which no real pair does.
    fx.deps.ids = { next: (kind) => `${kind}_${randomUUID()}` };
    fx.workspaceId = ok(getAction('create_workspace').run({ ...fx.deps, actor: 'studio' }, { name: 'Zwei Prozesse GmbH', idempotencyKey: 'ws' })).workspaceId;
    const w = book(fx);
    vat(w);
    return await run({ w, location, open });
  } finally {
    for (const s of opened) s.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
/** Enough: without the one transaction a quarter or more of them book the other figure (measured 22.12.2026). */
const ATTEMPTS = 12;
/** A verb answers the retryable `store_busy` when the peer holds the file: asked again, a fixed number of times. */
const patient = (call) => {
  let r = call();
  for (let i = 0; i < 20 && r.ok !== true && r.error === 'store_busy'; i += 1) r = call();
  return r;
};
for (const verb of ['post_vendor_bill', 'approve_vendor_bill']) {
  test(`R1-1 ${verb}: a second process edits the bill without a pause while a person approves: never a figure the card did not show`, async () => {
    await onFile(async ({ w, location }) => {
      const vendorId = ok(w.S('create_contact', { partyRole: 'vendor', name: 'Synthetica Druck', idempotencyKey: 'v' })).contact.id;
      const peer = spawn(process.execPath, [fileURLToPath(new URL('./approval-race-peer.mjs', import.meta.url)), location, w.ws], { stdio: ['ignore', 'pipe', 'inherit'] });
      const wrong = [];
      const seen = { booked: 0, refused: 0, skipped: 0 };
      try {
        await new Promise((resolve, reject) => {
          peer.stdout.once('data', resolve);
          peer.once('exit', () => reject(new Error('the peer ended before it was ready')));
        });
        const by = verb === 'approve_vendor_bill' ? w.A : w.S;
        for (let i = 0; i < ATTEMPTS; i += 1) {
          const made = patient(() => by('create_vendor_bill', { vendorId, billDate: '2026-07-01', dueDate: '2026-07-31', amountMinor: 10810, taxCode: 'VST-M', expenseAccountId: w.acc('6500'), idempotencyKey: `bill-${i}` }));
          const card = made.ok === true ? patient(() => w.A(verb, { vendorBillId: made.vendorBillId, idempotencyKey: `card-${i}` })) : made;
          if (card.drafted !== true) {
            seen.skipped += 1;
            continue;
          }
          const shown = JSON.parse(w.db.prepare('SELECT pin_json AS p FROM agent_action WHERE id = ?').get(card.actionId).p).grossMinor;
          // The click comes while the peer is at it: after it was seen to edit the bill (a bounded number of reads, no
          // clock) and, where possible, at a moment when the bill reads as the card shows it.
          const gross = () => w.db.prepare('SELECT gross_minor AS g FROM vendor_bill WHERE id = ?').get(made.vendorBillId).g;
          for (let n = 0, edited = false; n < 20000 && !(edited && gross() === shown); n += 1) edited ||= gross() !== shown;
          const r = patient(() => w.approve(card.actionId));
          const posted = w.db.prepare("SELECT SUM(l.credit_minor) AS n FROM vendor_bill b JOIN journal_line l ON l.entry_id = b.entry_id WHERE b.id = ? AND b.status = 'posted'").get(made.vendorBillId).n;
          if (posted === null) seen.refused += 1;
          else seen.booked += 1;
          if (posted !== null && posted !== shown) wrong.push({ i, shown, posted, r: r.ok });
        }
      } finally {
        peer.kill('SIGKILL');
      }
      // What the race did is information; the one claim is that no booking differs from its card.
      console.log(`RACE ${verb}: ${JSON.stringify(seen)}`);
      assert.deepEqual(wrong, []);
    });
  });
}
test('R1-1: another process that holds the file: the approver hears store_busy, the card waits, and the next click books once', async () => {
  await onFile(({ w, open }) => {
    const v = w.drafted('post_vendor_bill', { vendorBillId: bill(w) });
    const impatient = open({ busyTimeoutMs: 50 });
    const other = open();
    const before = entries(w.db);
    other.tx(() => {
      other.db.prepare('UPDATE workspace SET name = name').run();
      const busy = w.approve(v, impatient);
      assert.deepEqual([busy.ok, busy.error, busy.retryable, busy.partial], [false, 'store_busy', true, false]);
    });
    assert.deepEqual([w.row(v).status, w.row(v).mark, entries(w.db)], ['pending', null, before]);
    const first = ok(w.approve(v, impatient));
    // The second approver, on another connection: the stored answer, nothing more booked.
    const second = ok(w.approve(v, other));
    assert.equal(second.entryId ?? second.result?.entryId, first.result.entryId);
    assert.equal(entries(w.db), before + 1);
  });
});
test('R1-1: a verb that refuses: its answer reaches the person, nothing is booked, the card stays theirs to approve or reject', () => {
  const w = book();
  vat(w);
  const id = bill(w);
  const v = w.drafted('post_vendor_bill', { vendorBillId: id });
  ok(w.S('lock_period', { period: '2026-07', kind: 'hard', idempotencyKey: w.key() }));
  const before = entries(w.db);
  const r = w.approve(v);
  assert.equal(r.ok, false);
  assert.notEqual(r.error, STALE);
  assert.deepEqual([w.row(v).status, w.row(v).mark, entries(w.db)], ['pending', null, before]);
  ok(w.S('reject_drafted_action', { actionId: v }));
});
test('R1-1: the refusal of a changed card is recorded on it, and a second click says the same', () => {
  const w = book();
  vat(w);
  const id = bill(w);
  const v = w.drafted('post_vendor_bill', { vendorBillId: id });
  w.free('update_vendor_bill_draft', { vendorBillId: id, amountMinor: 540500 });
  assert.deepEqual([w.approve(v).error, w.row(v).status, w.approve(v).error], [STALE, 'stale', STALE]);
});
test('R1-1: the booking and «approved» land together: when the card cannot be settled, nothing is booked and no rule runs', () => {
  const w = book();
  vat(w);
  rule(w);
  const v = w.drafted('post_vendor_bill', { vendorBillId: bill(w) });
  w.db.exec("CREATE TRIGGER r1_no_flip BEFORE UPDATE ON agent_action WHEN NEW.status = 'executed' BEGIN SELECT RAISE(ABORT, 'no'); END");
  const before = entries(w.db);
  assert.equal(w.approve(v).ok, false);
  assert.deepEqual([entries(w.db), w.row(v).status, w.row(v).mark, runs(w)], [before, 'pending', null, 0]);
  w.db.exec('DROP TRIGGER r1_no_flip');
  ok(w.approve(v));
  assert.deepEqual([entries(w.db), w.row(v).status, runs(w)], [before + 1, 'executed', 1]);
});
const rule = (w) =>
  ok(w.S('create_automation_rule', { name: 'Gebuchte Rechnung', trigger: { event: 'vendor_bill.posted' }, action: { tool: 'create_item', inputTemplate: { name: 'Folge', defaultUnitPriceMinor: 0 } }, idempotencyKey: w.key() }));
const runs = (w) => w.db.prepare("SELECT COUNT(*) AS n FROM item WHERE name = 'Folge'").get().n;
test('R1-1: a rule that reacts to the booking runs after its COMMIT, never inside the approval\'s transaction', () => {
  const w = book();
  vat(w);
  rule(w);
  const v = w.drafted('post_vendor_bill', { vendorBillId: bill(w) });
  const store = w.fx.deps.store;
  const real = store.tx.bind(store);
  const firings = [];
  store.tx = (fn) => {
    // The frame that opens a firing's own transaction (`automationInvokerFor` in the registry), and only that one.
    if (/registry\.js/.test(new Error().stack.split('\n')[2] ?? '')) firings.push(store.db.inTransaction);
    return real(fn);
  };
  ok(w.approve(v));
  assert.deepEqual(firings, [false]);
  assert.equal(runs(w), 1);
});
test('R1-1: afterCommit: at once outside, in order after the act inside, dropped with an act that threw', () => {
  const said = [];
  const say = (x) => () => said.push(x);
  afterCommit(say('at once'));
  holdingAfterCommit(() => {
    afterCommit(() => { said.push('one'); afterCommit(say('one\'s own')); });
    afterCommit(say('two'));
    said.push('act');
  });
  assert.throws(() => holdingAfterCommit(() => { afterCommit(say('never')); throw new Error('rolled back'); }));
  afterCommit(say('later'));
  assert.deepEqual(said, ['at once', 'act', 'one', 'one\'s own', 'two', 'later']);
});

/** Everything that leaves the book: a file written, a process started, a connection opened. */
const OUTSIDE = [
  [fs, ['writeFileSync', 'appendFileSync', 'writeSync', 'renameSync', 'copyFileSync', 'unlinkSync', 'rmSync', 'mkdirSync', 'createWriteStream', 'writeFile', 'appendFile']],
  [child_process, ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']],
  [net, ['connect', 'createConnection']],
  [http, ['request', 'get']],
  [https, ['request', 'get']],
];
for (const verb of ONE_TRANSACTION_APPROVALS) {
  test(`R1-1 ${verb}: approved in one transaction, it books and writes nothing outside the book`, () => {
    const fx = fixture();
    const input = SCENARIOS[verb](fx);
    const w = book(fx);
    if (['post_cash_takings', 'sell_voucher', 'correct_vendor_bill_vat'].includes(verb)) taxed(w);
    const v = w.drafted(verb, input);
    const outside = [];
    const undo = [];
    for (const [mod, names] of OUTSIDE) {
      for (const name of names) {
        const real = mod[name];
        mod[name] = () => { outside.push(name); throw new Error(`outside the book: ${name}`); };
        undo.push(() => { mod[name] = real; });
      }
    }
    const realFetch = globalThis.fetch;
    globalThis.fetch = () => { outside.push('fetch'); throw new Error('outside the book: fetch'); };
    syncBuiltinESMExports();
    const store = fx.deps.store;
    const real = store.tx.bind(store);
    let outer = 0;
    store.tx = (fn) => {
      if (!store.db.inTransaction) outer += 1;
      return real(fn);
    };
    let r;
    try {
      r = w.approve(v);
    } finally {
      for (const back of undo) back();
      globalThis.fetch = realFetch;
      syncBuiltinESMExports();
    }
    assert.deepEqual(outside, []);
    ok(r, verb);
    assert.equal(w.row(v).status, 'executed');
    assert.equal(outer, 1, 'one outermost transaction');
  });
}

// --- R1-3: a card with no stored pin ---------------------------------------------------------------------------------

test('R1-3: a card older than a check TILL makes now says that, in both languages, on the list, the refusal and afterwards', () => {
  const w = book();
  vat(w);
  const v = w.drafted('post_vendor_bill', { vendorBillId: bill(w) });
  w.db.prepare('UPDATE agent_action SET pin_digest = NULL, pin_json = NULL').run();
  const card = () => ok(w.S('list_drafted_actions', { status: w.row(v).status })).actions.find((a) => a.actionId === v);
  assert.deepEqual([card().changedSinceProposal, card().staleReason], [true, 'no_pin']);
  const hub = ok(w.S('attention_list', { groupBy: 'area' }));
  assert.match(JSON.stringify(hub), /"staleReason":"no_pin"/);
  for (const r of [w.approve(v), w.approve(v)]) {
    assert.deepEqual([r.error, r.reason], [STALE, 'no_pin']);
    assert.equal(r.message['de-CH'], 'Dieser Vorschlag ist älter als eine Prüfung, die TILL jetzt macht. Lass ihn neu vorschlagen.');
    assert.equal(r.message.en, 'This proposal is older than a check TILL now makes. Have it proposed again.');
  }
  assert.equal(card().staleReason, 'no_pin');
});
test('R1-3: a card whose record changed keeps its own sentence, and carries no such reason', () => {
  const w = book();
  vat(w);
  const id = bill(w);
  const v = w.drafted('post_vendor_bill', { vendorBillId: id });
  w.free('update_vendor_bill_draft', { vendorBillId: id, amountMinor: 540500 });
  const r = w.approve(v);
  assert.deepEqual([r.error, r.reason], [STALE, undefined]);
  assert.match(r.message['de-CH'], /haben sich geändert/);
});

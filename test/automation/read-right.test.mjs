// @ts-nocheck
/**
 * G01 US-G01.8 (owner, 24.12.2026: «Ask for the reading right too»): A RULE ONLY USES DATA ITS AUTHOR MAY READ.
 *
 *  1. every event names registered read verbs, and each of them asks for a right;
 *  2. asked when the rule is saved, changed and switched on, with the right by name;
 *  3. asked at the firing, on the day a waiting run acts and at a retry, for a right lost in between;
 *  4. a condition does not answer either, an id counts as reading, and a rule that reads nothing keeps running;
 *  5. a part another area shows and a call the event carries ask for that area's right;
 *  6. the run log shows what was copied only to who may read it, and the right is asked in the rule's own company.
 *
 * What was copied is counted on the task rows, never on the answer alone. SYNTHETIC BY CONSTRUCTION: invented names, amounts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

import { callTool } from '../../dist/api/mcp.js';
import { ACTIONS } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { requiredCapabilitiesFor } from '../../dist/core/access/actionCapabilities.js';
import { AUTOMATION_EVENTS, eventsEmittedBy } from '../../dist/core/automation/events.js';
import { EVENT_READS, STATUS_FAMILY_READS, rightsKnownToRead, rightsToRead } from '../../dist/core/automation/eventReads.js';
import { CAPABILITY_IDS } from '../../dist/core/access/capabilities.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { storeLegacyRule } from '../agent/legacy-rule.mjs';

import { CONTACTS, FIRST, NAME, RULES, SALES, book, call, company, invoice, key, must } from './read-right-support.mjs';

test('every event names registered read verbs, and each of them asks for a right', () => {
  const reads = new Map(ACTIONS.filter((a) => a.kind === 'read').map((a) => [a.name, a]));
  const rows = [...Object.entries(EVENT_READS), ...Object.entries(STATUS_FAMILY_READS)];
  assert.deepEqual(Object.keys(EVENT_READS).sort(), [...new Set(AUTOMATION_EVENTS.map((e) => e.event))].sort());
  const silent = [];
  for (const [event, row] of rows) {
    // A part may name a right itself, where no read verb stands for it.
    const verbs = [...row.shownBy, ...Object.values(row.inputParts ?? {}).flat()].filter((name) => !CAPABILITY_IDS.includes(name) && !['every_right', 'all_claims'].includes(name));
    if (verbs.length === 0) silent.push(event);
    for (const verb of verbs) {
      assert.ok(reads.has(verb), `${event}: ${verb} is no read verb`);
      assert.ok(requiredCapabilitiesFor(verb, {}).length > 0, `${event}: ${verb} asks nothing`);
    }
  }
  // The only rows that ask nothing: a cadence, the claims D320 judges by their own right, and the status door, which asks its family.
  assert.deepEqual(silent.filter((e) => !e.startsWith('schedule.') && !e.startsWith('expense_claim.')), ['document.status_changed']);
});

test('saved, changed and switched on: refused with the right by name, for whoever is the author then', () => {
  const b = book('Speichern AG');
  const without = b.seat('ohne', RULES);
  const reader = b.seat('liest', CONTACTS);
  const refused = b.save(without, 'contact.created', NAME);
  assert.deepEqual([refused.error, refused.needs, refused.author, refused.event], ['template_withheld', 'read_master_data', without.actor, 'contact.created']);
  assert.equal(b.save(without, 'contact.created', 'fest', { all: [{ field: 'result.contact.name', op: 'contains', value: 'x' }] }).error, 'template_withheld', 'a condition reads too');
  assert.equal(b.save(without, 'contact.created', '{{result.contact.id}}').error, 'template_withheld', 'and so does an id');
  assert.equal(b.save(without, 'schedule.daily', 'täglich').ok, true, 'a cadence says only when');
  assert.equal(b.save(without, 'contact.created', 'fest').ok, true, 'a rule that reads nothing');
  assert.equal(b.save(b.owner, 'contact.created', `${NAME} Inhaber`).ok, true);

  const { ruleId } = must(b.save(reader, 'contact.created', NAME)).rule;
  const change = (who, title) => call(who, 'update_automation_rule', { workspaceId: b.workspaceId, ruleId, patch: { action: { inputTemplate: { title, assigneeUserId: 'studio' } } }, idempotencyKey: key() });
  assert.deepEqual([change(without, `Neu ${NAME}`).error, b.rule(ruleId).createdBy], ['template_withheld', reader.actor], 'the edit would make it their rule');
  must(call(without, 'update_automation_rule', { workspaceId: b.workspaceId, ruleId, patch: { name: 'Nur der Name' }, idempotencyKey: key() }), 'a rename is not authorship');
  assert.equal(b.rule(ruleId).missingRight, null);

  b.give(reader, RULES);
  assert.equal(b.rule(ruleId).missingRight, 'read_master_data', 'named before the first occasion');
  must(call(b.owner, 'disable_automation_rule', { workspaceId: b.workspaceId, ruleId }));
  const on = () => call(b.owner, 'enable_automation_rule', { workspaceId: b.workspaceId, ruleId });
  assert.deepEqual([on().error, on().needs, on().author], ['template_withheld', 'read_master_data', reader.actor]);
  b.give(reader, CONTACTS);
  must(on(), 'the right is back');
  assert.equal(b.rule(ruleId).missingRight, null);
  must(call(b.owner, 'archive_automation_rule', { workspaceId: b.workspaceId, ruleId }));
  b.give(reader, RULES);
  assert.equal(b.rule(ruleId).missingRight, null, 'an archived rule is asked nothing');
});

test('at the firing: nothing is written, a condition does not answer, the log names the right, and the others run', () => {
  const b = book('Auslösen AG');
  const without = b.seat('ohne', RULES);
  const reader = b.seat('liest', CONTACTS);
  const copy = b.stored(without, 'contact.created', NAME);
  const asks = ['Frei', 'Anders'].map((value) => b.stored(without, 'contact.created', 'verraten', { all: [{ field: 'result.contact.name', op: 'contains', value }] }));
  must(b.save(without, 'contact.created', 'fest'));
  must(b.save(reader, 'contact.created', `${NAME} gelesen`));
  must(b.save(b.owner, 'contact.created', `${NAME} Inhaber`));
  b.contact('Frei Erfunden AG');
  assert.deepEqual(b.tasks().sort(), ['Notiz Frei Erfunden AG Inhaber', 'Notiz Frei Erfunden AG gelesen', 'Notiz fest']);
  for (const ruleId of [copy, ...asks]) {
    const run = b.runs().find((r) => r.ruleId === ruleId);
    assert.deepEqual(FIRST(run), ['failed', 'template_withheld', 'read_master_data'], JSON.stringify(run));
    assert.deepEqual(run.actionInput, {});
    assert.equal(b.rule(ruleId).missingRight, 'read_master_data');
  }
});

test('the right is asked again on the day of a waiting run and at a retry', () => {
  const deps = freshDeps();
  let now = '2026-03-10T09:00:00.000Z';
  deps.clock = { ...deps.clock, now: () => now };
  const b = company(deps, 'Später AG');
  const reader = b.seat('liest', CONTACTS);
  must(b.save(reader, 'contact.created', NAME, null, { afterDays: 3 }));
  const late = () => { now = '2026-03-14T09:00:00.000Z'; must(call(b.owner, 'run_due_automations', { workspaceId: b.workspaceId })); };
  b.contact('Frei Erfunden AG');
  assert.equal(b.runs()[0].status, 'waiting');
  b.give(reader, RULES);
  late();
  assert.deepEqual([FIRST(b.runs()[0]), b.tasks()], [['failed', 'template_withheld', 'read_master_data'], []]);

  // A run whose process died between the claim and the end, sent again.
  b.give(reader, CONTACTS);
  must(b.save(reader, 'contact.created', `${NAME} sofort`));
  b.contact('Zweite Erfunden AG');
  const run = b.runs().find((r) => r.status === 'ok');
  assert.ok(run, JSON.stringify(b.runs().map(FIRST)));
  deps.store.db.prepare("UPDATE automation_run SET status = 'running', finished_at = NULL WHERE id = ?").run(run.runId);
  b.give(reader, RULES);
  call(b.owner, 'retry_automation_run', { workspaceId: b.workspaceId, runId: run.runId, idempotencyKey: key() });
  assert.deepEqual(FIRST(b.runs().find((r) => r.runId === run.runId)), ['failed', 'template_withheld', 'read_master_data']);
});

test('the run log shows what a rule copied only to who may read it, also for a run from before', () => {
  const b = book('Verlauf AG');
  const watches = b.seat('sieht', RULES);
  must(b.save(b.owner, 'contact.created', NAME));
  must(b.save(b.owner, 'contact.created', 'fest'));
  b.contact('Frei Erfunden AG');
  const seen = (who) => b.runs(who).map((r) => [r.actionInput?.title ?? null, r.withheld]).sort();
  assert.deepEqual(seen(watches), [[null, 'read_master_data'], ['Notiz fest', null]].sort());
  assert.deepEqual(seen(b.owner), [['Notiz Frei Erfunden AG', null], ['Notiz fest', null]].sort());
  // A run from before kept nothing about what it read, so it is judged by all its event says.
  b.deps.store.db.prepare("UPDATE automation_run SET needs_json = json_remove(needs_json, '$.reads') WHERE workspace_id = ?").run(b.workspaceId);
  assert.deepEqual(seen(watches), [[null, 'read_master_data'], [null, 'read_master_data']]);
  assert.equal(JSON.stringify(b.runs(watches)).includes('Frei Erfunden'), false);
});

test('a status that any verb may move asks for the record of its family, and the rest for that verb\'s own reads', () => {
  const b = book('Status AG');
  const draft = invoice(b);
  const without = b.seat('ohne', CONTACTS);
  const sales = b.seat('verkauf', SALES);
  const paths = ['{{change.to}}', '{{result.document.status}}'];
  for (const who of [without, sales]) for (const path of paths) must(b.save(who, 'document.status_changed', `${path} ${who.actor}`), 'known only when it fires');
  b.own('issue_invoice', { invoiceId: draft, idempotencyKey: key() });
  const of = (who) => b.runs().filter((r) => r.actor === who.actor).map(FIRST);
  assert.deepEqual(of(without), [['failed', 'template_withheld', 'read_sales'], ['failed', 'template_withheld', 'read_sales']]);
  assert.deepEqual(of(sales).map((r) => r[0]), ['ok', 'ok'], JSON.stringify(of(sales)));
  assert.equal(b.rule(b.runs().find((r) => r.actor === without.actor).ruleId).missingRight, 'read_sales', 'named from the run that was refused');
  const ruleId = b.runs().find((r) => r.actor === without.actor).ruleId;
  b.give(without, SALES);
  assert.equal(b.rule(ruleId).missingRight, null, 'a right given since then is not missing');
});

test('a decided Vorschlag answers as the verb it drafted, and asks for that verb\'s reads', () => {
  const b = book('Vorschlag AG');
  const books = b.seat('buch', [...RULES, 'read_books']);
  const both = b.seat('beides', [...SALES, 'read_books']);
  const invoiceId = invoice(b);
  for (const who of [books, both]) must(b.save(who, 'agent_action.executed', `{{result.result.document.number}} ${who.actor}`));
  must(b.save(books, 'agent_action.executed', '{{result.actionId}} Nummer'));
  const agent = { ...b.deps, actor: 'agent' };
  const drafted = call(agent, 'issue_invoice', { workspaceId: b.workspaceId, invoiceId, agentReason: 'erfunden', idempotencyKey: key() });
  assert.ok(drafted.actionId, JSON.stringify(drafted).slice(0, 300));
  b.own('approve_drafted_action', { actionId: drafted.actionId });
  const runs = b.runs().filter((r) => r.event === 'agent_action.executed');
  assert.deepEqual(runs.filter((r) => r.actor === both.actor).map(FIRST), [['ok', null, null]]);
  assert.deepEqual(runs.filter((r) => r.actor === books.actor).map(FIRST).sort(), [['failed', 'template_withheld', 'read_sales'], ['ok', null, null]]);
  assert.equal(b.tasks().length, 2, JSON.stringify(b.tasks()));
});

test('a part another area shows asks for that area\'s right on top, a custom field for its record\'s', () => {
  const none = () => assert.fail('no call is asked');
  const rights = (event, paths, record = {}) => rightsToRead(event, paths, record, none).sort();
  assert.deepEqual(rights('payment.recorded', ['result.paymentId']), ['read_sales']);
  for (const path of ['result.vendorBills', 'result.vendorBills.0.vendorName', 'result']) assert.deepEqual(rights('payment.recorded', [path]), path === 'result' ? ['every_right'] : ['read_books', 'read_sales'], path);
  assert.deepEqual(rights('asset.disposed', ['result.asset.name']), ['read_master_data']);
  assert.deepEqual(rights('asset.disposed', ['result.journalEntry.id']), ['read_books', 'read_master_data']);
  assert.deepEqual(rights('payment.recorded', []), [], 'no field, no right');
  assert.deepEqual(rightsKnownToRead('contact.created', ['custom.kundennummer']), ['read_master_data']);
  // The values of a kind with no page of its own are for who manages them, whatever the event's page asks.
  assert.deepEqual(rightsToRead('vendor_credit.posted', ['custom.freigabe'], { kind: 'vendor_credit' }, none).sort(), ['manage_custom_fields', 'read_books']);
  // An event nobody listed, and a call nobody can read, are the owner's.
  assert.deepEqual(rightsToRead('nie.gesehen', ['input.x'], {}, none), ['every_right']);
  assert.deepEqual(rightsToRead('document.status_changed', ['result.x'], { family: 'document' }, () => null), ['every_right']);
  assert.deepEqual(rightsToRead('stock.low_stock_reached', ['lowStock.0.name'], {}, none), ['read_master_data']);
});

test('a part no page shows, and an answer copied whole, are the owner\'s; what another verb drafted is judged as that verb\'s', () => {
  const none = () => assert.fail('no call is asked');
  const rights = (event, path, record = {}, carried = none) => [...rightsToRead(event, [path], record, carried)].sort();
  const all = ['every_right'];
  for (const path of ['result', 'result.nieGesehen', 'result.nieGesehen.name']) assert.deepEqual(rights('contact.created', path), all, path);
  assert.deepEqual(rights('contact.created', 'result.ok'), ['read_master_data']);
  assert.deepEqual(rights('po.drafted', 'result.salesOrderNumber'), ['read_master_data', 'read_sales']);
  assert.deepEqual(rights('po.drafted', 'result.po.number'), ['read_master_data']);
  assert.deepEqual(rights('capture.received', 'result.holders.0.entityId'), ['read_books', 'read_master_data', 'read_sales']);
  const drafted = (verb) => () => ({ verb, input: {} });
  assert.deepEqual(rights('agent_action.executed', 'result.result.possibleDuplicates', {}, drafted('capture_commit')), ['read_books', 'read_master_data']);
  assert.deepEqual(rights('agent_action.executed', 'result.result.document.number', {}, drafted('issue_invoice')), ['read_books', 'read_sales']);
  for (const path of ['result.result', 'result.result.nieGesehen', 'result.nieGesehen']) assert.deepEqual(rights('agent_action.executed', path, {}, drafted('issue_invoice')), all, path);
  // Rates a company shows to managers only.
  for (const path of ['result.entry.costRateMinor', 'result.entry', 'input']) assert.deepEqual(rights('time_entry.created', path), ['rates', 'time.read'], path);
  assert.deepEqual(rights('time_entry.created', 'result.entry.minutes'), ['time.read']);
  assert.deepEqual(rights('cash.entry_booked', 'result.entry'), ['cash.read']);
  assert.deepEqual(rights('deal.won', 'result.deal.valueMinor'), ['deals.read'], 'a deal has a value, not a rate');
});

test('a captured receipt does not tell of another bill, and the sale of an asset does not tell of its buyer', () => {
  const b = book('Fremde Angaben AG');
  const account = (number) => b.deps.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(b.workspaceId, number).id;
  const without = b.seat('ohne', CONTACTS);
  const books = b.seat('buch', [...CONTACTS, 'read_books']);
  b.own('vat_seed_defaults');
  b.own('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  const vendorId = b.own('create_contact', { partyRole: 'vendor', name: 'Druck Erfunden AG', idempotencyKey: key() }).contact.id;
  const bill = { vendorId, billDate: '2026-03-01', taxCode: 'VST-M', expenseAccountId: account('6500') };
  b.own('create_vendor_bill', { ...bill, vendorReference: 'ERFUNDEN-4711', amountMinor: 108100, currency: 'CHF', amountIsGross: true, idempotencyKey: key() });
  const other = '{{result.possibleDuplicates.0.vendorReference}}{{result.possibleDuplicateOf.0}}';
  const buyer = 'Käufer {{input.counterpartyName}}';
  for (const [event, reads] of [['capture.committed', other], ['asset.disposed', buyer]]) {
    assert.deepEqual([b.save(without, event, reads).error, b.save(without, event, reads).needs], ['template_withheld', 'read_books'], event);
    b.stored(without, event, reads);
    must(b.save(books, event, `${reads} gelesen`));
  }
  assert.equal(b.save(books, 'asset.disposed', '{{result.warnings.0.code}}').needs, 'read_sales', 'a notice names the credit note of the sale');
  must(b.save(without, 'capture.committed', '{{result.captureId}}'));
  const { captureId } = b.own('capture_document', { contentBase64: Buffer.from('erfunden').toString('base64'), mime: 'application/pdf', filename: 'b.pdf', idempotencyKey: key() });
  b.own('capture_commit', { captureId, target: { kind: 'vendor_bill', ...bill }, corrections: [{ key: 'amount', value: { minor: 108100, currency: 'CHF' } }], idempotencyKey: key() });
  const category = b.own('asset_category_create', { code: 'EV', name: 'Maschinen', depreciationMethod: 'straight_line', usefulLifeMonths: 12, glAssetAccountId: account('1500'), glAccumDeprAccountId: account('1510'), glDeprExpenseAccountId: account('6800'), idempotencyKey: key() }).category.id;
  const assetId = b.own('asset_create', { categoryId: category, name: 'Fräse', acquisitionDate: '2026-02-10', acquisitionCostRappen: 1200000, idempotencyKey: key() }).asset.id;
  b.own('asset_acquire', { assetId, date: '2026-02-10', acquisitionCostRappen: 1200000, creditAccountId: account('1020'), idempotencyKey: key() });
  b.own('asset_dispose', { assetId, disposalDate: '2026-03-15', proceedsRappen: 777700, proceedsAccountId: account('1020'), gainLossAccountId: account('6900'), counterpartyName: 'Frei Erfunden AG', idempotencyKey: key() });
  assert.deepEqual(b.runs().filter((r) => r.actor === without.actor).map(FIRST).sort(), [['failed', 'template_withheld', 'read_books'], ['failed', 'template_withheld', 'read_books'], ['ok', null, null]]);
  const tasks = b.tasks();
  assert.equal(tasks.length, 3, JSON.stringify(tasks));
  assert.ok(tasks.some((t) => t.includes('ERFUNDEN-4711') && t.endsWith('gelesen')) && tasks.includes('Notiz Käufer Frei Erfunden AG gelesen'), JSON.stringify(tasks));
});

test('the hidden rate of an hour is not told by a status either, and whoever sees rates may use them', () => {
  const deps = freshDeps();
  const start = '2026-03-02T08:00:00.000Z';
  let now = start;
  deps.clock = { ...deps.clock, now: () => now };
  const b = company(deps, 'Zeit AG');
  for (const [name, value] of [['time.rates_visible', 'managers'], ['time.approval', 'off']]) b.own('settings_set', { key: name, value, idempotencyKey: key() });
  const member = b.seat('zeit', [...RULES, 'time.read']);
  const master = b.seat('stamm', [...RULES, 'time.read', 'read_master_data', 'manage_master_data']);
  const projectId = b.own('project_create', { name: 'Umbau', contactId: b.contact('Frei Erfunden AG').contact.id, idempotencyKey: key() }).project.id;
  b.own('rate_card_upsert', { scope: 'default', rateMinor: 19700, currency: 'CHF', validFrom: '2026-01-01', idempotencyKey: key() });
  // A status that any verb may move is known only when it moves, so the save lets it through and the firing holds.
  for (const what of ['rateMinor', 'travelCostMinor']) must(b.save(member, 'document.status_changed', `{{result.entry.${what}}}`), what);
  must(b.save(member, 'document.status_changed', 'über 150', { all: [{ field: 'result.entry.rateMinor', op: 'gt', value: 15000 }] }));
  must(b.save(master, 'document.status_changed', 'Satz {{result.entry.rateMinor}}'));
  const { entry } = b.own('time_start', { userId: 'studio', projectId, notes: 'x', travelMinutes: 30, travelCostMinor: 4350, idempotencyKey: key() });
  now = '2026-03-02T09:00:00.000Z';
  b.own('time_stop', { entryId: entry.id, idempotencyKey: key() });
  assert.deepEqual(b.runs().map((r) => r.status).sort(), ['failed', 'failed', 'failed', 'ok']);
  assert.deepEqual(b.tasks(), ['Notiz Satz 19700']);
  const seen = (who) => call(who, 'time_list', { workspaceId: b.workspaceId }).entries[0].rateMinor ?? null;
  assert.deepEqual([seen(member), seen(master)], [null, 19700], 'the time list says the same');
});

test('a confirmed order does not tell the free stock, and a possible second bill is told to who may open both', () => {
  const b = book('Lager AG');
  b.own('settings_set', { key: 'stock.oversell', value: 'warn', idempotencyKey: key() });
  b.own('vat_seed_defaults');
  b.own('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  const seller = b.seat('verkauf', SALES);
  const FREE = 'result.warnings.0.items.0.free';
  const refused = b.save(seller, 'sales_order.confirmed', `{{${FREE}}}`);
  assert.deepEqual([refused.ok, refused.needs], [false, 'read_master_data']);
  b.stored(seller, 'sales_order.confirmed', `{{${FREE}}}`);
  b.stored(seller, 'sales_order.confirmed', 'unter 1000', { all: [{ field: FREE, op: 'lt', value: 1000 }] });
  const itemId = b.own('create_item', { name: 'Kupferrohr Erfunden', stockType: 'stocked', defaultUnitPriceMinor: 1000, currency: 'CHF', idempotencyKey: key() }).item.id;
  const locationId = b.own('stock_location_upsert', { name: 'Haupt', code: 'H', idempotencyKey: key() }).location.id;
  b.own('stock_move', { itemId, locationId, qty: 11, reason: 'receipt', unitCostRappen: 50, idempotencyKey: key() });
  const contactId = b.contact('Frei Erfunden AG').contact.id;
  const { salesOrder } = b.own('sales_order_create', { contactId, lines: [{ itemId, quantityMilli: 90000, description: 'Rohr', unitPriceMinor: 1000, taxCode: 'UST81' }], idempotencyKey: key() });
  assert.equal(b.own('sales_order_confirm', { salesOrderId: salesOrder.id, idempotencyKey: key() }).warnings[0].items[0].free, 11, 'the answer does name it');
  assert.deepEqual(b.runs().map(FIRST), [['failed', 'template_withheld', 'read_master_data'], ['failed', 'template_withheld', 'read_master_data']]);

  const books = b.seat('buch', [...RULES, 'read_books', 'read_master_data']);
  for (const part of ['possibleDuplicates', 'possibleDuplicateOf', 'figuresCheck']) must(b.save(books, 'vendor_bill.drafted', `${part} {{result.${part}}}`), part);
  assert.deepEqual(b.tasks(), []);
});

test('the reason of an absence is for who manages them: the list shows others only their own', () => {
  const b = book('Absenz AG');
  const reader = b.seat('leser', [...RULES, 'hr.read']);
  const answer = (who, ...rule) => {
    const r = b.save(who, 'absence.recorded', ...rule);
    return [r.ok, r.error, r.needs];
  };
  const ILL = { all: [{ field: 'result.absence.kind', op: 'eq', value: 'krankheit' }] };
  assert.deepEqual(answer(reader, 'jemand fehlt', ILL), [false, 'template_withheld', 'hr.manage']);
  const manager = b.seat('personal', [...RULES, 'hr.read', 'hr.manage']);
  assert.deepEqual(answer(manager, 'jemand fehlt', ILL), [true, undefined, undefined]);
  assert.equal(answer(manager, '{{result.absence.kind}}')[1], 'personnel_sink_refused', 'a task still takes no copy of it, from nobody');
});

test('a new input of a verb that rules listen to was read by somebody', () => {
  // What a caller types counts as shown by the page of the event, unless `inputParts` in eventReads.ts gives it to another area.
  const file = new URL('./fixtures/event-inputs.json', import.meta.url);
  const now = Object.fromEntries(ACTIONS.filter((a) => eventsEmittedBy(a.name).length > 0)
    .map((a) => [a.name, Object.keys(a.inputSchema.properties).sort()]).sort(([a], [b]) => (a < b ? -1 : 1)));
  if (process.env.TILL_GUARD_RECORD === '1') writeFileSync(file, `${JSON.stringify(now, null, 1)}\n`);
  const known = JSON.parse(readFileSync(file, 'utf8'));
  const unread = Object.entries(now).flatMap(([verb, inputs]) => inputs.filter((i) => !(known[verb] ?? []).includes(i)).map((i) => `${verb}.${i}`));
  assert.deepEqual(unread, [], 'May everybody who sees the page of the event know this input? If another area shows it, add it to `inputParts` in src/core/automation/eventReads.ts. Then run this file once with TILL_GUARD_RECORD=1.');
});

test('the right is asked in the company of the rule, not in another one of the same person', () => {
  const deps = freshDeps();
  // The company where the person holds the right is stored first, so a missing filter would find it.
  const has = company(deps, 'Erste AG');
  has.seat('gleich', CONTACTS);
  const lacks = company(deps, 'Zweite AG');
  const there = lacks.seat('gleich', RULES);
  assert.equal(lacks.save(there, 'contact.created', NAME).error, 'template_withheld');
  must(has.save({ ...deps, ...resolveServedActor(deps.store, 'gleich@muster.example') }, 'contact.created', NAME));
  const ruleId = lacks.stored(there, 'contact.created', NAME);
  lacks.contact('Frei Erfunden AG');
  assert.deepEqual([lacks.tasks(), lacks.rule(ruleId).missingRight], [[], 'read_master_data']);
  has.contact('Andere Erfunden AG');
  assert.deepEqual(has.tasks(), ['Notiz Andere Erfunden AG']);
});

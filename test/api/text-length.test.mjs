// The input boundary, job 4 (D361): the longest text one field of a call may carry, `mcp.text_max_length`.
//
// Why it exists: on 25.12.2026 a contact description of 40,000 digits held the whole process for 3.8 s, because a
// pattern that reads it slows with the square of its length. A text over the limit is now refused at the door,
// before the verb reads a character of it, at MCP and REST, for every seat. File contents are exempt.
// All data is invented.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { handleDropCall } from '../../dist/api/drop-face.js';
import { ACTIONS, getAction } from '../../dist/api/registry.js';
import {
  FILE_CONTENT_FIELDS,
  TEXT_MAX_LENGTH_DEFAULT,
  TEXT_MAX_LENGTH_MIN,
  TEXT_MAX_LENGTH_SETTING,
  TEXT_WALK_MAX_DEPTH,
  isFileContent,
  overlongText,
  textMaxLength,
} from '../../dist/api/input-boundary.js';
import { SETTINGS } from '../../dist/core/settings/registry.js';
import { streetAndHouseNo } from '../../dist/core/sales/contact.js';
import { cleanBodyHtml } from '../../dist/core/shop/html.js';
import { splitPhrase } from '../../dist/core/settlement/turnoverAsk.js';
import { wholeDayOf, WHOLE_DAY_CELL_MAX } from '../../dist/core/settlement/tableMapping.js';
import { freshDeps, mintWorkspace, manualPost } from './support.mjs';

const rest = (deps, name, input) => handleRest(name, input, deps).body;
const mcp = (deps, name, input) => JSON.parse(callTool(deps, name, input).content[0].text);
const asStudio = (deps) => ({ ...deps, actor: 'studio' });
const asAgent = (deps) => ({ ...deps, actor: 'agent' });

/** Every table but the agent trace, row for row: "nothing was written" as a fact. */
const TRACE = new Set(['agent_session', 'agent_turn', 'agent_call']);
function digest(db) {
  const h = createHash('sha256');
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    if (TRACE.has(name)) continue;
    h.update(name);
    for (const row of db.prepare(`SELECT * FROM "${name}"`).all()) h.update(JSON.stringify(row));
  }
  return h.digest('hex');
}

function world(seed) {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId, accId } = mintWorkspace(deps, 'Muster GmbH', `${seed}-ws`);
  return { deps, ws: workspaceId, accId };
}

function setLimit(w, value) {
  const r = getAction('settings_set').run(asStudio(w.deps), { workspaceId: w.ws, key: TEXT_MAX_LENGTH_SETTING, value, reason: 'Test', idempotencyKey: `set-limit-${value}` });
  assert.equal(r.ok, true, JSON.stringify(r));
}

const contact = (w, key, description) => ({ workspaceId: w.ws, partyRole: 'customer', name: 'Muster Kundin AG', description, idempotencyKey: key });
const contacts = (w) => w.deps.store.db.prepare('SELECT COUNT(*) AS n FROM contact WHERE workspace_id = ?').get(w.ws).n;

test('a contact description of 40,000 characters no longer blocks TILL: refused at once, at both doors, for both seats, and nothing is written', () => {
  const w = world('tl');
  // The shape that blocked: no name, so the description is read, and a comma before a long run of digits.
  const hostile = `Muster AG, ${'7'.repeat(40_000 - 11)}`;
  assert.equal(hostile.length, 40_000);
  const before = digest(w.deps.store.db);
  for (const [door, deps] of [[rest, asStudio(w.deps)], [mcp, asStudio(w.deps)], [rest, asAgent(w.deps)], [mcp, asAgent(w.deps)]]) {
    const started = process.hrtime.bigint();
    const res = door(deps, 'create_contact', { workspaceId: w.ws, partyRole: 'customer', description: hostile, idempotencyKey: 'tl-1' });
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.equal(res.ok, false);
    assert.equal(res.error, 'invalid_input', JSON.stringify(res).slice(0, 400));
    assert.equal(res.reason, 'text_too_long');
    assert.equal(res.field, 'description');
    assert.equal(res.length, 40_000);
    assert.equal(res.maxLength, 20_000);
    assert.equal(res.setting, 'mcp.text_max_length');
    assert.match(res.sentence['de-CH'], /description hat 40000 Zeichen.*höchstens 20000/);
    assert.match(res.sentence.en, /description has 40000 characters/);
    // The answer does not carry the text back.
    assert.ok(JSON.stringify(res).length < 2_000);
    // Read by the old path this took 3.8 s on a free machine. The door reads the length only.
    assert.ok(ms < 1_000, `the refusal took ${Math.round(ms)} ms`);
  }
  assert.equal(digest(w.deps.store.db), before, 'no contact, no Vorschlag, no idempotency record');
  // The same key is still free: the call with a sensible text books.
  assert.equal(rest(asStudio(w.deps), 'create_contact', contact(w, 'tl-1', 'Zahlt immer pünktlich.')).ok, true);
  assert.equal(contacts(w), 1);
  w.deps.store.close();
});

test('the edge: a text of exactly the limit passes, one character more is refused', () => {
  const w = world('te');
  const text = (n) => 'Lorem ipsum. '.repeat(Math.ceil(n / 13)).slice(0, n);
  const at = rest(asStudio(w.deps), 'create_contact', contact(w, 'te-1', text(20_000)));
  assert.equal(at.ok, true, JSON.stringify(at).slice(0, 300));
  const over = rest(asStudio(w.deps), 'create_contact', contact(w, 'te-2', text(20_001)));
  assert.equal(over.reason, 'text_too_long');
  assert.equal(contacts(w), 1);
  w.deps.store.close();
});

test('the limit is a setting of the workspace: raised it lets a longer text in, lowered it refuses a shorter one, and its range is held', () => {
  const w = world('ts');
  const text = (n) => 'Lorem ipsum. '.repeat(Math.ceil(n / 13)).slice(0, n);
  const entry = SETTINGS.find((s) => s.key === TEXT_MAX_LENGTH_SETTING);
  assert.deepEqual([entry.schema.type, entry.schema.min, entry.schema.max, entry.default], ['integer', TEXT_MAX_LENGTH_MIN, 1_000_000, TEXT_MAX_LENGTH_DEFAULT]);
  setLimit(w, 30_000);
  assert.equal(rest(asStudio(w.deps), 'create_contact', contact(w, 'ts-1', text(25_000))).ok, true);
  assert.equal(rest(asStudio(w.deps), 'create_contact', contact(w, 'ts-2', text(30_001))).maxLength, 30_000);
  setLimit(w, 1_000);
  const low = rest(asStudio(w.deps), 'create_contact', contact(w, 'ts-3', text(1_001)));
  assert.deepEqual([low.reason, low.maxLength, low.length], ['text_too_long', 1_000, 1_001]);
  assert.equal(rest(asStudio(w.deps), 'create_contact', contact(w, 'ts-4', text(1_000))).ok, true);
  // Below its floor and above its ceiling the setting itself refuses.
  for (const value of [999, 1_000_001, 0, -1]) {
    const r = getAction('settings_set').run(asStudio(w.deps), { workspaceId: w.ws, key: TEXT_MAX_LENGTH_SETTING, value, reason: 'Test', idempotencyKey: `bad-${value}` });
    assert.equal(r.ok, false, `${value} was taken`);
  }
  assert.equal(contacts(w), 2);
  w.deps.store.close();
});

test('file contents are exempt: a declared file field passes the door whatever its length', () => {
  const w = world('tf');
  const big = Buffer.from('Rechnung Muster GmbH\n'.repeat(4_000)).toString('base64');
  assert.ok(big.length > 100_000);
  const captured = rest(asStudio(w.deps), 'capture_document', { workspaceId: w.ws, contentBase64: big, mime: 'application/pdf', filename: 'beleg.pdf', idempotencyKey: 'tf-1' });
  assert.notEqual(captured.reason, 'text_too_long', JSON.stringify(captured).slice(0, 300));
  // A bank file as text: the reader answers (here it refuses a file that is no camt), the door does not.
  const xml = `<Document>${'<x>1</x>'.repeat(10_000)}</Document>`;
  const camt = rest(asStudio(w.deps), 'import_camt', { workspaceId: w.ws, xml, idempotencyKey: 'tf-2' });
  assert.notEqual(camt.reason, 'text_too_long', JSON.stringify(camt).slice(0, 300));
  // The file's NAME is a typed field and is held.
  const named = rest(asStudio(w.deps), 'capture_document', { workspaceId: w.ws, contentBase64: big, mime: 'application/pdf', filename: `${'a'.repeat(20_001)}.pdf`, idempotencyKey: 'tf-3' });
  assert.deepEqual([named.reason, named.field], ['text_too_long', 'filename']);
  w.deps.store.close();
});

test('every file field of the registry is a declared string, and the exemption reaches nothing else', () => {
  // Which declared fields are exempt, over all verbs: the list is the whole exemption, pinned here.
  const exempt = new Set();
  const walk = (spec, path) => {
    if (spec === null || typeof spec !== 'object') return;
    for (const [name, child] of Object.entries(spec.properties ?? {})) {
      if (isFileContent(name, child)) exempt.add(name);
      walk(child, `${path}.${name}`);
    }
    if (spec.items !== undefined) walk(spec.items, `${path}[]`);
  };
  for (const action of ACTIONS) walk(action.inputSchema, action.name);
  assert.deepEqual([...exempt].sort(), [...FILE_CONTENT_FIELDS].sort());
  // A name alone exempts nothing: the field must be declared, and declared as a string.
  assert.equal(isFileContent('content', undefined), false);
  assert.equal(isFileContent('content', { type: 'object' }), false);
  assert.equal(isFileContent('content', { type: 'string' }), true);
  assert.equal(isFileContent('letter', { type: 'string', 'x-till-content': 'file' }), true);
  assert.equal(isFileContent('letter', { type: 'string' }), false);
});

test('the walk: any depth, lists, an open object, the name of a field, prototype names, and what a dispatcher skips', () => {
  const schema = {
    type: 'object',
    properties: {
      name: { type: 'string' },
      content: { type: 'string' },
      lines: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, csv: { type: 'string' } } } },
      open: { type: 'object' },
      items: { type: 'array' },
    },
  };
  const long = 'x'.repeat(50);
  const find = (input, skip) => overlongText(schema, input, 40, skip);
  assert.equal(find({ name: 'kurz', content: long }), null);
  assert.deepEqual(find({ name: long }), { field: 'name', length: 50 });
  assert.deepEqual(find({ lines: [{ text: 'ok' }, { text: long }] }), { field: 'lines[1].text', length: 50 });
  assert.equal(find({ lines: [{ csv: long }] }), null);
  // Inside an object the schema leaves open nothing is declared, so nothing is exempt.
  assert.deepEqual(find({ open: { content: long } }), { field: 'open.content', length: 50 });
  assert.deepEqual(find({ open: { deep: [{ deeper: { csv: long } }] } }), { field: 'open.deep[0].deeper.csv', length: 50 });
  // A field the schema does not know at all is held too.
  assert.deepEqual(find({ contentBase64: long }), { field: 'contentBase64', length: 50 });
  // The NAME of a field counts.
  assert.deepEqual(find({ open: { [long]: 1 } }), { field: 'open', length: 50, name: true });
  // `constructor` and `toString` are not declared by the prototype of the schema's objects.
  assert.deepEqual(find({ constructor: long }), { field: 'constructor', length: 50 });
  assert.deepEqual(find({ toString: long }), { field: 'toString', length: 50 });
  // A dispatcher's `items` hold whole calls, judged one by one at the door.
  assert.equal(find({ items: [{ args: { name: long } }] }, ['items']), null);
  assert.deepEqual(find({ items: [{ args: { name: long } }] }), { field: 'items[0].args.name', length: 50 });
  // Not a string: nothing to measure.
  assert.equal(find({ name: 12345678901234567890n, lines: null, open: 7 }), null);
  // Very deep input is not followed for ever.
  let deep = { name: long };
  for (let i = 0; i < 200; i += 1) deep = { open: deep };
  assert.doesNotThrow(() => find(deep));
});

test('batch and call_tool: an item with a file passes, an item with a text too long is refused by itself, the others run', () => {
  const w = world('tb');
  const long = 'Bemerkung '.repeat(2_500);
  const good = manualPost(w.accId, 'tb-1');
  const bad = { ...manualPost(w.accId, 'tb-2'), description: long };
  const res = rest(asStudio(w.deps), 'post_entries', { workspaceId: w.ws, items: [good, bad] });
  const posted = w.deps.store.db.prepare("SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND status = 'posted'").get(w.ws).n;
  assert.equal(posted, 1, JSON.stringify(res).slice(0, 600));
  assert.match(JSON.stringify(res), /"text_too_long"/);
  const called = mcp(asStudio(w.deps), 'call_tool', { name: 'create_contact', args: contact(w, 'tb-3', long) });
  assert.match(JSON.stringify(called), /"text_too_long"/);
  assert.equal(contacts(w), 0);
  // A file inside a dispatched call is still a file there.
  const big = Buffer.from('Rechnung Muster GmbH\n'.repeat(4_000)).toString('base64');
  const viaTool = mcp(asStudio(w.deps), 'call_tool', { name: 'capture_document', args: { workspaceId: w.ws, contentBase64: big, mime: 'application/pdf', filename: 'beleg.pdf', idempotencyKey: 'tb-4' } });
  assert.doesNotMatch(JSON.stringify(viaTool), /text_too_long/);
  w.deps.store.close();
});

test('a caller the verb does not admit is held to the default and learns nothing of how the book is set', () => {
  const w = world('td');
  assert.equal(getAction('invite_member').run(asStudio(w.deps), { workspaceId: w.ws, email: 'td@muster.ch', role: 'viewer', idempotencyKey: 'td-invite' }).ok, true);
  const stranger = { ...w.deps, actor: 'member:stranger' };
  const text = (n) => 'Lorem ipsum. '.repeat(Math.ceil(n / 13)).slice(0, n);
  const answers = [100_000, 1_000].map((limit) => {
    setLimit(w, limit);
    return [rest(stranger, 'create_contact', contact(w, 'td-1', text(25_000))), rest(stranger, 'create_contact', contact(w, 'td-2', text(5_000)))];
  });
  // Over the DEFAULT: refused with the default, whatever the book says, and the setting is not named.
  assert.deepEqual([answers[0][0].reason, answers[0][0].maxLength, answers[0][0].setting], ['text_too_long', 20_000, undefined]);
  assert.deepEqual(answers[0][0], answers[1][0]);
  // Under the default: the verb's own denial, the same under both settings.
  assert.equal(answers[0][1].error, 'permission_denied', JSON.stringify(answers[0][1]));
  assert.deepEqual(answers[0][1], answers[1][1]);
  assert.equal(contacts(w), 0);
  w.deps.store.close();
});

test('a call that names no book, or one that does not exist, is held to the default', () => {
  const deps = freshDeps();
  deps.actor = 'studio';
  const res = rest(deps, 'create_workspace', { name: 'M'.repeat(20_001), idempotencyKey: 'tn-1' });
  assert.deepEqual([res.error, res.reason, res.maxLength], ['invalid_input', 'text_too_long', 20_000]);
  assert.equal(textMaxLength(undefined), TEXT_MAX_LENGTH_DEFAULT);
  deps.store.close();
});

test('an internal invoke is never measured: TILL composes that input itself', () => {
  const w = world('ti');
  const text = 'Lorem ipsum. '.repeat(2_000);
  assert.equal(getAction('create_contact').run(asStudio(w.deps), contact(w, 'ti-1', text)).ok, true);
  w.deps.store.close();
});

test('at the limit a described contact is still quick: one call, and ten rows of an import (critic r1)', () => {
  const w = world('tq');
  setLimit(w, 1_000_000);
  // With the limit out of the way the old blocking shape itself is measured: 40,000 characters took 3.8 s.
  const shape = (n, i = 0) => `Muster${i} AG, ${'7'.repeat(n - 12 - String(i).length)}`;
  const timed = (fn) => {
    const started = process.hrtime.bigint();
    const out = fn();
    return [out, Number(process.hrtime.bigint() - started) / 1e6];
  };
  const [one, oneMs] = timed(() => rest(asStudio(w.deps), 'create_contact', { workspaceId: w.ws, partyRole: 'customer', description: shape(40_000), idempotencyKey: 'tq-1' }));
  assert.equal(one.ok, true, JSON.stringify(one).slice(0, 300));
  assert.ok(oneMs < 500, `create_contact with a description of 40,000 characters took ${Math.round(oneMs)} ms`);
  // Ten rows at the default limit were 4.6 s before the pattern for "30 Tage" was repaired.
  const rows = Array.from({ length: 10 }, (_, i) => ({ partyRole: 'customer', description: shape(20_000, i) }));
  const [many, manyMs] = timed(() => rest(asStudio(w.deps), 'contacts_import', { workspaceId: w.ws, rows, idempotencyKey: 'tq-2' }));
  assert.notEqual(many.reason, 'text_too_long');
  assert.ok(manyMs < 1_000, `contacts_import with ten descriptions of 20,000 characters took ${Math.round(manyMs)} ms`);
  // The payment term is still read where it stands, also after other digits.
  const terms = rest(asStudio(w.deps), 'create_contact', { workspaceId: w.ws, partyRole: 'customer', description: 'Muster Zahlt AG, Bahnhofstrasse 12, 8000 Zürich, 2026 neu, 45 Tage', idempotencyKey: 'tq-3' });
  assert.equal(terms.ok, true, JSON.stringify(terms).slice(0, 300));
  assert.equal(terms.contact.paymentTermsDays, 45, JSON.stringify(terms.contact));
  w.deps.store.close();
});

test('a call nested deeper than the walk follows is refused, never passed over (critic r1)', () => {
  const w = world('tx');
  const nest = (levels, leaf) => {
    let value = leaf;
    for (let i = 0; i < levels; i += 1) value = { a: value };
    return value;
  };
  const long = 'x'.repeat(100_000);
  const before = digest(w.deps.store.db);
  for (const [door, deps] of [[rest, asStudio(w.deps)], [mcp, asAgent(w.deps)]]) {
    const deep = door(deps, 'create_contact', { ...contact(w, 'tx-1', 'kurz'), extra: nest(TEXT_WALK_MAX_DEPTH + 6, long) });
    assert.deepEqual([deep.error, deep.reason, deep.maxDepth], ['invalid_input', 'too_deep', TEXT_WALK_MAX_DEPTH], JSON.stringify(deep).slice(0, 300));
    // Deep without any long text is refused the same way: nothing below the cut can be vouched for.
    assert.equal(door(deps, 'create_contact', { ...contact(w, 'tx-2', 'kurz'), extra: nest(TEXT_WALK_MAX_DEPTH + 6, 'kurz') }).reason, 'too_deep');
    // Just inside the cut the text is found.
    assert.equal(door(deps, 'create_contact', { ...contact(w, 'tx-3', 'kurz'), extra: nest(TEXT_WALK_MAX_DEPTH - 4, long) }).reason, 'text_too_long');
  }
  assert.equal(digest(w.deps.store.db), before);
  assert.deepEqual(overlongText({}, nest(TEXT_WALK_MAX_DEPTH + 2, 'kurz'), 1_000), { field: `${'a.'.repeat(TEXT_WALK_MAX_DEPTH)}a`, length: 0, deep: true });
  assert.equal(overlongText({}, nest(TEXT_WALK_MAX_DEPTH, 'kurz'), 1_000), null);
  w.deps.store.close();
});

test('a plugin bundle is a file: its payload passes the door at any length, at preview and at install (critic r1)', () => {
  const w = world('tp');
  const payload = `export default {};\n// ${'invented plugin code '.repeat(3_000)}`;
  assert.ok(payload.length > 50_000);
  const packageRef = {
    manifest: { name: 'Muster Erweiterung', version: '1.0.0', compat_range: '^1.0.0', sha256: createHash('sha256').update(payload).digest('hex'), capabilities: [], permissions: { requested: [] } },
    payload,
    note: 'a field of the bundle the schema does not name',
  };
  const preview = rest(asStudio(w.deps), 'preview_plugin_install', { workspaceId: w.ws, source: 'local', packageRef });
  assert.notEqual(preview.reason, 'text_too_long', JSON.stringify(preview).slice(0, 300));
  assert.notEqual(preview.error, 'unknown_field', JSON.stringify(preview).slice(0, 300));
  assert.equal(preview.ok, true, JSON.stringify(preview).slice(0, 300));
  const installed = rest(asStudio(w.deps), 'install_plugin', { workspaceId: w.ws, source: 'local', packageRef, idempotencyKey: 'tp-1' });
  assert.equal(installed.ok, true, JSON.stringify(installed).slice(0, 300));
  // Another text of the bundle is typed text and is held.
  const longNote = rest(asStudio(w.deps), 'preview_plugin_install', { workspaceId: w.ws, source: 'local', packageRef: { ...packageRef, note: 'n'.repeat(20_001) } });
  assert.deepEqual([longNote.reason, longNote.field], ['text_too_long', 'packageRef.note']);
  w.deps.store.close();
});

test('the drop link, a door beside the registry, holds the name of the file and the reason; the file itself passes (critic r1)', () => {
  const w = world('tr');
  const entry = rest(asStudio(w.deps), 'post_entry', { workspaceId: w.ws, ...manualPost(w.accId, 'tr-post') });
  assert.equal(entry.ok, true, JSON.stringify(entry).slice(0, 300));
  const link = rest(asAgent(w.deps), 'files_drop_link', { workspaceId: w.ws, target: { kind: 'journal_entry', id: entry.entryId }, idempotencyKey: 'tr-link' });
  assert.equal(typeof link.token, 'string', JSON.stringify(link).slice(0, 300));
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('synthetic receipt, Muster Papeterie '.repeat(2_000))]).toString('base64');
  assert.ok(jpeg.length > 60_000);
  const files = () => w.deps.store.db.prepare('SELECT COUNT(*) AS n FROM stored_file WHERE workspace_id = ?').get(w.ws).n;
  const before = files();
  const named = handleDropCall(asStudio(w.deps), 'redeem', { token: link.token, contentBase64: jpeg, filename: `${'a'.repeat(40_000)}.jpg` });
  assert.deepEqual([named.status, named.body.reason, named.body.field], [422, 'text_too_long', 'filename'], JSON.stringify(named.body).slice(0, 300));
  const reasoned = handleDropCall(asStudio(w.deps), 'redeem', { token: link.token, contentBase64: jpeg, filename: 'r.jpg', bookAgain: true, overrideReason: 'r'.repeat(20_001) });
  assert.deepEqual([reasoned.body.reason, reasoned.body.field], ['text_too_long', 'overrideReason']);
  assert.equal(files(), before, 'a refused drop stores no file');
  const ok = handleDropCall(asStudio(w.deps), 'redeem', { token: link.token, contentBase64: jpeg, filename: 'r.jpg' });
  assert.notEqual(ok.body.reason, 'text_too_long', JSON.stringify(ok.body).slice(0, 300));
  assert.equal(ok.body.ok, true, JSON.stringify(ok.body).slice(0, 300));
  w.deps.store.close();
});

const elapsed = (fn) => {
  const started = process.hrtime.bigint();
  const out = fn();
  return [out, Number(process.hrtime.bigint() - started) / 1e6];
};

test('ten and two hundred rows at the limit, in the shapes that still blocked after the second repair (critic r2)', () => {
  const w = world('tr');
  const n = 20_000;
  // Each shape made one pattern of the description reader take the square of its length: 1.3 to 2.5 s for ten rows.
  const shapes = {
    'blanks, then a sign': (i) => `Muster${i} AG, x${' '.repeat(n - 20)}!`,
    'tabs, then a sign': (i) => `Muster${i} AG, x${'\t'.repeat(n - 20)}!`,
    'blanks, digits, then a sign': (i) => `Muster${i} AG, x${' '.repeat(n / 2 - 10)}${'1'.repeat(n / 2 - 10)}!`,
    'a term without its word': (i) => `Muster${i} AG, 30${' '.repeat(n - 20)}Tag`,
    'a zip, blanks, two lines': (i) => `Muster${i} AG, 8000${' '.repeat(n - 24)}x\ny`,
    'digits and blanks in turn': (i) => `Muster${i} AG, x ${'1 '.repeat(n / 2 - 12)}!`,
    'commas only': (i) => `Muster${i} AG${','.repeat(n - 12)}`,
  };
  let key = 0;
  for (const [name, shape] of Object.entries(shapes)) {
    const rows = Array.from({ length: 10 }, (_, i) => ({ partyRole: 'customer', description: shape(i) }));
    for (const r of rows) assert.ok(r.description.length <= n, `${name}: ${r.description.length}`);
    const [out, ms] = elapsed(() => rest(asStudio(w.deps), 'contacts_import', { workspaceId: w.ws, rows, idempotencyKey: `tr-${key++}` }));
    assert.notEqual(out.reason, 'text_too_long', name);
    assert.ok(ms < 1_000, `contacts_import, ten rows, ${name}: ${Math.round(ms)} ms`);
  }
  // Two hundred rows were 26 to 33 s.
  const rows = Array.from({ length: 200 }, (_, i) => ({ partyRole: 'customer', description: shapes['blanks, then a sign'](i) }));
  const [out, ms] = elapsed(() => rest(asStudio(w.deps), 'contacts_import', { workspaceId: w.ws, rows, idempotencyKey: 'tr-200' }));
  assert.notEqual(out.reason, 'text_too_long');
  assert.ok(ms < 4_000, `contacts_import, two hundred rows of 20,000 characters: ${Math.round(ms)} ms`);
  w.deps.store.close();
});

test('street and house number: read once, and the same answer as the pattern it replaces', () => {
  const old = (part) => {
    const m = part.match(/^(.+?)\s+(\d+\s*[a-zA-Z]?)$/);
    return m ? { street: m[1], houseNo: m[2] } : null;
  };
  const cases = ['Bahnhofstrasse 12', 'Bahnhofstrasse 12 a', 'Rue du Lac  7b', 'Am Platz 3 12', 'Postfach', '12', 'Weg 12!', 'Weg\n12', 'Im Feld\nWeg 4', 'A 1 B', 'Strasse 12 ab', 'Weg\u00a05', 'x 1 2 3', 'Seestrasse 100   C'];
  for (const c of cases) assert.deepEqual(streetAndHouseNo(c), old(c), JSON.stringify(c));
  assert.deepEqual(streetAndHouseNo('Bahnhofstrasse 12 a'), { street: 'Bahnhofstrasse', houseNo: '12 a' });
  const [, ms] = elapsed(() => streetAndHouseNo(`x${' '.repeat(200_000)}!`));
  assert.ok(ms < 200, `${Math.round(ms)} ms for 200,000 blanks`);
});

test('the product text of the shop: 20,000 characters of open tags and blanks are cleaned at once, and tags read as before', () => {
  const n = 20_000;
  // "<" and 4,000 blanks took ten seconds, 20,000 would have taken minutes: three parts of the pattern shared the blanks.
  const shapes = ['<' + ' '.repeat(n - 1), ('<' + ' '.repeat(30)).repeat(n / 31), '<' + 'a'.repeat(n - 1), ('<' + 'a'.repeat(99)).repeat(n / 100), '<script'.repeat(n / 7), '<STYLE\tA'.repeat(n / 8), '<STYLE<E'.repeat(n / 8), '<a '.repeat(n / 3), '<!--'.repeat(n / 4), `<a ${'href = '.repeat(n / 7 - 1)}>`];
  for (const mode of ['sanitize', 'plain_text']) {
    for (const s of shapes) {
      assert.ok(s.length <= n);
      const [, ms] = elapsed(() => cleanBodyHtml(s, mode));
      assert.ok(ms < 500, `cleanBodyHtml(${JSON.stringify(s.slice(0, 12))}..., ${mode}): ${Math.round(ms)} ms`);
    }
  }
  assert.equal(cleanBodyHtml('<p>Guten <strong >Tag</ strong></p>< br/><h1>x</h1><  a href="https://example.ch/a?b=1&c=2" onclick="x">Link</a>', 'sanitize'), '<p>Guten <strong>Tag</strong></p><br>x<a href="https://example.ch/a?b=1&amp;c=2">Link</a>');
  assert.equal(cleanBodyHtml('a < b und c > d <p2>x</p2><>< >', 'sanitize'), 'a  d x');
  assert.equal(cleanBodyHtml('1 <2 und <script>alert(1)</script><p>ok</p>', 'plain_text'), '1 &lt;2 und ok');
});

test('the split of a turnover question and the day of a table cell: quick on long text, the same answer on short', () => {
  assert.deepEqual([...splitPhrase('umsatz pro monat, aufgeteilt nach quelle')], ['aufgeteilt nach quelle', 'aufgeteilt', 'quelle']);
  assert.deepEqual([...splitPhrase('split, split by customer, stacked by source')], ['split by customer', 'split', 'customer']);
  assert.equal(splitPhrase('aufgeteilt, nach quelle'), null);
  const [, askMs] = elapsed(() => splitPhrase('split '.repeat(3_300)));
  assert.ok(askMs < 200, `${Math.round(askMs)} ms`);
  assert.equal(wholeDayOf('05.01.2026 10:00 Uhr', 'dd.mm.yyyy', 'csv'), '2026-01-05');
  assert.equal(wholeDayOf('05.01.2026 10:00     Uhr', 'dd.mm.yyyy', 'csv'), '2026-01-05');
  assert.equal(WHOLE_DAY_CELL_MAX, 200);
  const [day, dayMs] = elapsed(() => wholeDayOf(`05.01.2026 ${'10:00 '.repeat(3_300)}`, 'dd.mm.yyyy', 'csv'));
  assert.equal(day, null);
  assert.ok(dayMs < 200, `${Math.round(dayMs)} ms`);
});

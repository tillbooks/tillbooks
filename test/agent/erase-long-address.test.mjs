// D361, critic round 2: the erasure of a contact swept the agent trace for the erased strings with `LIKE`. TILL
// then answered `LIKE` itself (since removed), and compared a word with a bare `_` between two `%` only up to 256
// characters. The sweep put the stored address between two `%` unescaped, so an address longer than that with a `_` in
// it was never found: the erasure answered ok and the address stayed in the trace. After three critics the sweep selects no row with
// `LIKE` any more: it reads every row and lets the rewriting function decide (security-like-and-erasure-redesign.md).
// Invented data throughout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleRest } from '../../dist/api/rest.js';
import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const rest = (deps, name, input) => handleRest(name, input, deps).body;

for (const [told, email, typed] of [
  ['short, with _', 'erika_muster@example.ch'],
  ['277 characters, with _', `erika_${'m'.repeat(260)}@example.ch`],
  ['277 characters, with _ and %', `erika_${'m'.repeat(130)}%${'m'.repeat(129)}@example.ch`],
  ['277 characters, without', `erika.${'m'.repeat(260)}@example.ch`],
  ['17,000 characters', `erika_${'m'.repeat(17000)}@example.ch`],
  ['typed in capitals with an umlaut', 'zoë.äbischer@example.ch', 'ZOË.ÄBISCHER@EXAMPLE.CH'],
]) {
  test(`erasing a contact takes its address out of the trace: ${told}`, () => {
    const deps = freshDeps();
    const { workspaceId } = mintWorkspace(deps);
    const created = rest(deps, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Erika Muster', email, idempotencyKey: 'c-1' });
    assert.equal(created.ok, true, JSON.stringify(created).slice(0, 300));
    const query = typed ?? email;
    const naming = () => deps.store.db.prepare('SELECT verb, args_json FROM agent_call WHERE workspace_id = ?').all(workspaceId).filter((r) => r.args_json.includes(query)).map((r) => r.verb);
    // An address over the search limit (`mcp.search_max_length`) cannot be searched; it stands in the trace of the call
    // that stored it.
    const searchable = query.length <= 200;
    if (searchable) assert.equal(rest(deps, 'list_contacts', { workspaceId, query }).ok, true);
    assert.ok(naming().includes(searchable ? 'list_contacts' : 'create_contact'), 'a trace row names the address');
    const drafted = rest(deps, 'contacts_anonymise', { workspaceId, contactId: created.contact.id, confirmed: true, idempotencyKey: 'c-2' });
    const approved = getAction('approve_drafted_action').run({ ...deps, actor: 'studio' }, { workspaceId, actionId: drafted.actionId });
    assert.equal(approved.ok, true, JSON.stringify(approved).slice(0, 300));
    assert.deepEqual(naming(), [], 'no trace row names the address any more');
    deps.store.close?.();
  });
}

// What `LIKE` could never select: in a JSON column a quote mark and a backslash stand escaped. These names stayed in
// the trace on develop before D361's paper (critic round 3).
for (const name of ['Muster "Bio" AG', 'Muster\\Beispiel AG', 'Muster100%"Bio', 'Muster100%\\Bio', "Muster's Söhne & Co", 'Zoë Äbischer']) {
  test(`erasing a contact takes its name out of the trace: ${name}`, () => {
    const deps = freshDeps();
    const { workspaceId } = mintWorkspace(deps);
    const created = rest(deps, 'create_contact', { workspaceId, partyRole: 'customer', name, idempotencyKey: 'c-1' });
    assert.equal(created.ok, true, JSON.stringify(created).slice(0, 300));
    const typed = [name, name.toUpperCase(), name.toLowerCase(), name.normalize('NFD')];
    typed.forEach((query) => assert.equal(rest(deps, 'list_contacts', { workspaceId, query }).ok, true));
    const folded = (text) => text.normalize('NFC').toLowerCase();
    const naming = () =>
      deps.store.db.prepare("SELECT verb, args_json FROM agent_call WHERE workspace_id = ? AND verb = 'list_contacts'").all(workspaceId).filter((r) => folded(String(JSON.parse(r.args_json).query ?? '')).includes(folded(name))).length;
    assert.equal(naming(), typed.length, 'each search left a trace row that names the contact');
    const drafted = rest(deps, 'contacts_anonymise', { workspaceId, contactId: created.contact.id, confirmed: true, idempotencyKey: 'c-2' });
    const approved = getAction('approve_drafted_action').run({ ...deps, actor: 'studio' }, { workspaceId, actionId: drafted.actionId });
    assert.equal(approved.ok, true, JSON.stringify(approved).slice(0, 300));
    assert.equal(naming(), 0, 'no search names the contact any more, in any spelling');
    deps.store.close?.();
  });
}

test('a neighbour whose address differs in the sign LIKE reads as "any" keeps its trace', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const email = 'erika_muster@example.ch';
  const other = 'erikaxmuster@example.ch';
  const created = rest(deps, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Erika Muster', email, idempotencyKey: 'c-1' });
  assert.equal(rest(deps, 'create_contact', { workspaceId, partyRole: 'customer', name: 'Xaver Beispiel', email: other, idempotencyKey: 'c-0' }).ok, true);
  assert.equal(rest(deps, 'list_contacts', { workspaceId, query: other }).ok, true);
  const drafted = rest(deps, 'contacts_anonymise', { workspaceId, contactId: created.contact.id, confirmed: true, idempotencyKey: 'c-2' });
  assert.equal(getAction('approve_drafted_action').run({ ...deps, actor: 'studio' }, { workspaceId, actionId: drafted.actionId }).ok, true);
  const rows = deps.store.db.prepare("SELECT args_json FROM agent_call WHERE workspace_id = ? AND verb = 'list_contacts'").all(workspaceId);
  assert.ok(rows.some((r) => r.args_json.includes(other)), 'the other address still stands in its own search');
  deps.store.close?.();
});

test('end to end: a search with the name apart and the address together leaves neither', () => {
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);
  const name = 'Zoë Äbischer';
  const email = 'zoe.beispiel@example.ch';
  const created = rest(deps, 'create_contact', { workspaceId, partyRole: 'customer', name, email, idempotencyKey: 'c-1' });
  assert.equal(created.ok, true, JSON.stringify(created).slice(0, 300));
  for (const query of [`${name.normalize('NFD')} ${email}`, `${name} / ${name.normalize('NFD')}`]) assert.equal(rest(deps, 'list_contacts', { workspaceId, query }).ok, true);
  const drafted = rest(deps, 'contacts_anonymise', { workspaceId, contactId: created.contact.id, confirmed: true, idempotencyKey: 'c-2' });
  assert.equal(getAction('approve_drafted_action').run({ ...deps, actor: 'studio' }, { workspaceId, actionId: drafted.actionId }).ok, true);
  const rows = deps.store.db.prepare('SELECT args_json FROM agent_call WHERE workspace_id = ?').all(workspaceId).map((r) => r.args_json.normalize('NFC'));
  assert.deepEqual(rows.filter((r) => r.includes('Äbischer') || r.includes(email)), []);
  deps.store.close?.();
});

const trace = await import('../../dist/core/agent/trace.js');
const { ERASED_TOKEN, traceEraser, eraseTraceJson, redactPersonalTokens, redactPersonalJson } = trace;
const NAME = 'Zoë Äbischer';
const APART = NAME.normalize('NFD');
const EMAIL = 'zoe.beispiel@example.ch';

test('every case the three critics found: nothing of the person is left', () => {
  const quoted = JSON.stringify({ name: 'Muster "Bio" AG', plz: 8000 });
  for (const [told, strings, text] of [
    ['apart beside another hit', [NAME, EMAIL], `${APART} ${EMAIL}`],
    ['both spellings', [NAME], `${NAME} / ${APART}`],
    ['the string itself given apart', [APART, 'Muster AG'], `${APART}, Muster AG`],
    ['a repeated key inside', ['Erika Muster'], '{"name":"Erika Muster","name":"x"}'],
    ['a long number inside', ['210000000003139471430009017'], '{"ref":210000000003139471430009017}'],
    ['a number as written', ['8000.10'], '{"n":8000.10}'],
    ['a list that is the string', ['[4051]'], '[4051]'],
    ['quote marks, one level in', ['Muster "Bio" AG'], quoted],
    ['quote marks, three levels in', ['Muster "Bio" AG'], JSON.stringify({ a: JSON.stringify({ b: quoted }) })],
    ['quote marks beside a number that also goes', ['8000', 'Muster "Bio" AG'], quoted],
    ['quote marks in a text an earlier erasure broke', ['Muster "Bio" AG'], '{"plz":[anonymisiert],"name":"Muster \\"Bio\\" AG"}'],
    ['letters written as escapes', [NAME], '{"name":"Zo\\u00eb \\u00c4bischer"}'],
    ['a line break before the name', ['Erika Muster'], '{"t":"Zeile\\nErika Muster"}'],
    ['Hangul apart', ['한국상사'], `an ${'한국상사'.normalize('NFD')} geliefert`],
  ]) {
    const left = eraseTraceJson(JSON.stringify({ q: text }), traceEraser([strings]));
    const read = JSON.stringify(JSON.parse(left)).normalize('NFC');
    for (const part of ['Zoë', 'bischer', 'Erika', 'Bio', '21000000', '8000.10', '4051', 'example.ch', '한국', 'u00eb']) assert.ok(!read.includes(part), `${told}: ${read}`);
  }
  // The case that failed the third version: what the plain comparison finds in the text as stored still goes.
  const andre = eraseTraceJson(JSON.stringify({ q: `${'Muster André'.normalize('NFD')} a.muster@example.ch` }), traceEraser([['Muster Andre', 'a.muster@example.ch']]));
  assert.ok(!andre.includes('Muster') && !andre.includes('Andre'), andre);
});

test('the result is what the plain comparison makes of a text, or the token for the whole text: 60,000 random texts', () => {
  let state = 7;
  const next = () => (state = (Math.imul(state, 1103515245) + 12345) >>> 0) / 0x100000000;
  const pick = (list) => list[Math.floor(next() * list.length)];
  const strings = ['Erika Muster', 'Muster "Bio" AG', NAME, APART, 'Andre Meier', 'Andre', '8000', '[4051]', 'a\\b AG', EMAIL, 'Muster', '41)', '한국상사', 'null'];
  const between = [' ', ' / ', ', ', 'a', '1', '_', 'é', 'e\u0301', '"', '\\', '😀', '.', '\n', 'contact_12'];
  const spelt = (text) => pick([text, text.normalize('NFD'), text.toUpperCase(), text.toLowerCase(), JSON.stringify(text).slice(1, -1)]);
  const prose = () => Array.from({ length: 1 + Math.floor(next() * 6) }, () => (next() < 0.45 ? spelt(pick(strings)) : pick(between))).join('');
  let whole = 0;
  let plain = 0;
  let same = 0;
  let exact = 0;
  for (let i = 0; i < 60000; i += 1) {
    const given = [pick(strings), pick(strings), pick(strings)];
    const text = i % 3 === 0 ? JSON.stringify({ [prose()]: prose(), n: [8000, JSON.stringify([prose()])] }) : prose();
    const eraser = traceEraser([given]);
    const out = eraser.text(text);
    const old = redactPersonalTokens(text, given);
    if (out !== old) {
      assert.equal(out, ERASED_TOKEN, `${JSON.stringify(text)} with ${JSON.stringify(given)}`);
      whole += 1;
    } else if (out !== text) plain += 1;
    else same += 1;
    // What stays names nobody, in no reading: composed, or with its escapes undone once or twice.
    if (out === text) {
      for (const reading of [text.normalize('NFC'), ...(text.includes('\\') ? [] : [text])]) assert.equal(redactPersonalTokens(reading, given.map((n) => n.normalize('NFC'))), reading, JSON.stringify([text, given]));
    }
    // Composed text without a backslash and composed strings: exactly the plain comparison.
    if (!text.includes('\\') && [text, ...given].every((t) => t.normalize('NFC') === t)) {
      assert.equal(out, old);
      exact += 1;
    }
  }
  assert.ok(whole > 2000 && plain > 2000 && same > 2000 && exact > 5000, `exact ${exact}, whole ${whole}, plain ${plain}, same ${same}: the comparison would prove little`);
});

test('a row stays valid JSON, a text that names nobody stays to the letter, and depth stops nothing', () => {
  const eraser = traceEraser([['null', '8000', 'Erika Muster']]);
  assert.equal(eraseTraceJson('{"note":null,"plz":8000}', eraser), '{"note":null,"plz":8000}', 'a value that is no text stays, as before');
  const untouched = '{ "q" : "Cafe\u0301 \\\\ {\\"a\\":1.10}" , "n" : 1.10 }';
  assert.equal(eraseTraceJson(untouched, eraser), untouched);
  for (const depth of [3000, 100000]) {
    const row = `${'['.repeat(depth)}"Erika Muster"${']'.repeat(depth)}`;
    assert.ok(!eraseTraceJson(row, eraser).includes('Erika'), `a row nested ${depth} deep`);
    assert.ok(!eraseTraceJson(JSON.stringify({ q: row }), eraser).includes('Erika'));
  }
});

test('the functions the other erasures share are as they were: a document never loses a whole text', () => {
  assert.equal(redactPersonalTokens(`${APART} / ${NAME}`, [NAME]), `${APART} / ${ERASED_TOKEN}`);
  assert.equal(redactPersonalJson(JSON.stringify({ a: 'Erika Muster kommt', b: 1 }), ['Erika Muster']), `{"a":"${ERASED_TOKEN} kommt","b":1}`);
});

test('an erased string of any length: 1,000 to 20,000 signs, in another case, only as a whole token', () => {
  for (const length of [999, 1000, 1001, 2500, 20000]) {
    const long = `Straße ${'xy'.repeat(length / 2)}`;
    const eraser = traceEraser([[long]]);
    assert.equal(eraser.text(`a ${long.toUpperCase().replace('STRASSE', 'STRAßE')} b`), `a ${ERASED_TOKEN} b`, `${length}`);
    assert.equal(eraser.text(`a${long} ${long}b ${long}`), `a${long} ${long}b ${ERASED_TOKEN}`);
  }
});

test('200,000 rows are read in seconds, the strings prepared once', () => {
  const eraser = traceEraser([['Erika Muster', EMAIL, 'Bahnhofstrasse 1', '8000 Zürich', '+41 44 000 00 00']]);
  const rows = Array.from({ length: 200000 }, (_, i) => JSON.stringify({ workspaceId: 'ws_1', query: i % 500 === 0 ? 'Erika Muster' : `Rechnung ${i}`, note: 'Zahlung erhalten, für Müller verbucht. '.repeat(6), page: i }));
  const started = Date.now();
  let changed = 0;
  for (const row of rows) if (eraseTraceJson(row, eraser) !== row) changed += 1;
  const ms = Date.now() - started;
  assert.equal(changed, 400);
  assert.ok(ms < 10000, `200,000 rows took ${ms} ms`);
  console.log(`# 200,000 rows in ${ms} ms`);
});

test('a text made of nested escapes holds nothing up: it goes whole, and eight honest levels are read', () => {
  const eraser = traceEraser([['Erika Muster', 'Musterlingen']]);
  const row = JSON.stringify({ csv: `name\n\\${'u005c'.repeat(400000)}`, page: 1 });
  const started = Date.now();
  assert.deepEqual(JSON.parse(eraseTraceJson(row, eraser)), { csv: ERASED_TOKEN, page: 1 });
  assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`);
  let nested = 'Rechnung "7"\nfür niemand';
  for (let level = 0; level < 8; level += 1) nested = JSON.stringify(nested);
  assert.equal(eraser.text(nested), nested);
  let named = 'Rechnung "7"\nErika Muster';
  for (let level = 0; level < 8; level += 1) named = JSON.stringify(named);
  assert.equal(eraser.text(named), ERASED_TOKEN);
});

test('a text of accents without end holds nothing up, and a decomposed name beside it is found', () => {
  const eraser = traceEraser([['Zoë Äbischer']]);
  const marks = `a${'\u0301\u0327'.repeat(100000)}`;
  const row = (text) => JSON.stringify({ csv: text, page: 1 });
  const started = Date.now();
  assert.equal(eraseTraceJson(row(marks), eraser), row(marks));
  assert.deepEqual(JSON.parse(eraseTraceJson(row(`${marks} Zoe\u0308 A\u0308bischer`), eraser)), { csv: ERASED_TOKEN, page: 1 });
  assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`);
});

test('a contact with quote marks in its name and an address: the row that created it keeps no street and no town', () => {
  for (const name of ['Muster "Bio" AG', 'Muster\\Bio AG', 'Muster Bio AG']) {
    const deps = freshDeps();
    const { workspaceId } = mintWorkspace(deps);
    const created = rest(deps, 'create_contact', { workspaceId, partyRole: 'customer', name, address: { street: 'Lindenallee', houseNo: '17', zip: '9999', city: 'Musterlingen', country: 'CH' }, idempotencyKey: 'c-1' });
    assert.equal(created.ok, true, JSON.stringify(created).slice(0, 300));
    const drafted = rest(deps, 'contacts_anonymise', { workspaceId, contactId: created.contact.id, confirmed: true, idempotencyKey: 'c-2' });
    assert.equal(getAction('approve_drafted_action').run({ ...deps, actor: 'studio' }, { workspaceId, actionId: drafted.actionId }).ok, true);
    const rows = deps.store.db.prepare('SELECT args_json FROM agent_call WHERE workspace_id = ?').all(workspaceId).map((r) => r.args_json);
    assert.deepEqual(rows.filter((r) => r.includes('Lindenallee') || r.includes('Musterlingen')), [], name);
    deps.store.close?.();
  }
});

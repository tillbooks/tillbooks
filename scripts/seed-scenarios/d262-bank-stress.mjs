#!/usr/bin/env node
/**
 * Seed scenario D262 (the shared column head's side-by-side): a month of bank lines that look like a real small
 * business's, on the Seeblick demo book that `scripts/seed-demo-rich.mjs` builds, so a capture of the Bank list and
 * Pendenzen shows what an accountant would see: named counterparties (some long), booking texts, two bank accounts
 * (Hauptkonto CHF and Fremdwährungskonto EUR), a USD card payment on the CHF account, credits and debits, and a
 * Buchungsregel for eight counterparties, so their lines arrive with an account and a VAT code already set.
 *
 * The demo's own open lines without a name or a text (the `L1-<month>`, `L2-<month>`, `P1`, `U1`, `E1` fixtures that
 * other scenarios need) are ignored here ("before_start"): a list of entry references is no list an accountant reads.
 *
 * It drives the PUBLIC API only (`handleRest`), touches no engine code, and every write carries a stable
 * `seed:d262:*` idempotency key, so running it again changes nothing.
 *
 * SYNTHETIC BY CONSTRUCTION: every counterparty, person, amount, invoice number and reference below is invented for
 * this scenario, in the published camt.053 shape.
 *
 * Usage (after `npm run build` and the demo seed):
 *   TILL_DB_PATH=<book> TILL_SEED_TODAY=2026-12-04 node scripts/seed-scenarios/d262-bank-stress.mjs
 */

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');

const { SqliteStore } = await import(join(ROOT, 'dist/core/store/sqlite-store.js'));
const { refuseUpgrade } = await import(join(ROOT, 'dist/core/store/generation.js'));
const { systemIdGen } = await import(join(ROOT, 'dist/core/ids.js'));
const { handleRest } = await import(join(ROOT, 'dist/api/rest.js'));
const { seatOrigin } = await import(join(ROOT, 'dist/core/origin.js'));
const { resolveDbPath } = await import(join(ROOT, 'dist/api/db-path.js'));
const { callTool } = await import(join(ROOT, 'dist/api/mcp.js'));
const { AGENT_ACTOR } = await import(join(ROOT, 'dist/core/access/actors.js'));

const dbPath = resolveDbPath();
if (dbPath === ':memory:') {
  console.error('Refusing to seed :memory: (nothing would survive). Set TILL_DB_PATH to the demo book.');
  process.exit(1);
}
const TODAY = process.env.TILL_SEED_TODAY ?? '2026-12-04';

let NOW = `${TODAY}T09:00:00.000Z`;
const clock = { now: () => NOW };
const store = new SqliteStore({ location: dbPath, clock, beforeUpgrade: refuseUpgrade('A repo script') });
const deps = { store, clock, ids: systemIdGen, actor: 'user_1', origin: seatOrigin('user_1', 'embedder') };

function call(verb, input) {
  const res = handleRest(verb, { ...input }, deps);
  if (res.body && res.body.ok === false) throw new Error(`SEED D262 FAIL ${verb} status=${res.status} -> ${JSON.stringify(res.body)}`);
  return res.body;
}

const ws = store.db.prepare("SELECT id FROM workspace WHERE name LIKE 'Seeblick Kaffee%' ORDER BY rowid LIMIT 1").get();
if (ws === undefined) {
  console.error('No Seeblick workspace in this book: run scripts/seed-demo-rich.mjs first.');
  process.exit(1);
}
const workspaceId = ws.id;
const bank = (name) => store.db.prepare('SELECT id, iban FROM bank_account WHERE workspace_id = ? AND name = ?').get(workspaceId, name);
const CHF = bank('Hauptkonto CHF');
const EUR = bank('Fremdwährungskonto EUR');
if (CHF === undefined || EUR === undefined) {
  console.error('The demo book lacks its Hauptkonto CHF or Fremdwährungskonto EUR.');
  process.exit(1);
}
const accountId = (number) => {
  const row = store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number);
  if (row === undefined) throw new Error(`SEED D262: no account ${number} in the demo chart`);
  return row.id;
};

// --- 1. The demo's nameless open lines are ignored ------------------------------------------------------------
const nameless = store.db
  .prepare(
    `SELECT t.id FROM bank_txn t LEFT JOIN bank_txn_detail d ON d.bank_txn_id = t.id
      WHERE t.workspace_id = ? AND COALESCE(TRIM(d.counterparty_name), '') = '' AND COALESCE(TRIM(d.remittance_text), '') = ''
        AND COALESCE(TRIM(t.payer_name), '') = '' AND COALESCE(TRIM(d.counterparty_iban), '') = ''`,
  )
  .all(workspaceId)
  .map((r) => r.id);
const open = new Set(call('list_bank_inbox', { workspaceId, status: 'open', limit: 500 }).lines.map((l) => l.bankTxnId));
let ignored = 0;
for (const id of nameless) {
  if (!open.has(id)) continue;
  call('ignore_bank_line', { workspaceId, bankTxnId: id, reason: 'before_start', note: 'Demo-Testzeile ohne Namen', idempotencyKey: `seed:d262:ign:${id}` });
  ignored += 1;
}

// --- 2. A month of lines ---------------------------------------------------------------------------------------
// [date, CRDT|DBIT, amount, counterparty, booking text, standard key | null, extra]
const CHF_LINES = [
  ['2026-11-02', 'DBIT', '3200.00', 'Liegenschaftsverwaltung Rosenberg und Partner AG', 'Miete Dezember 2026 Ladenlokal Marktgasse 14', 'rent'],
  ['2026-11-03', 'CRDT', '1180.00', 'Café Rosengarten Winterthur', 'Rechnung 2026-141 Kaffeebohnen Hausmischung', null],
  ['2026-11-04', 'DBIT', '2612.40', 'Rösterei Bergkaffee Emmental GmbH', 'Rechnung R-26-0811 Rohkaffee Brasil Santos 60 kg', 'roast'],
  ['2026-11-05', 'DBIT', '89.90', 'Telekom Alpennetz AG', 'Mobile Abo Geschäft November, Kundennr. 448120', 'phone'],
  ['2026-11-06', 'DBIT', '184.60', 'Bürobedarf Hofmann und Söhne AG', 'Druckerpatronen und Kassenrollen', 'office'],
  ['2026-11-09', 'CRDT', '2318.70', 'Kartenterminal Abrechnung Payfix', 'Kartenumsätze 02.11. bis 08.11.2026', 'cards'],
  ['2026-11-10', 'DBIT', '920.35', 'Gebrüder Stucki Kälte- und Klimatechnik Ostschweiz AG', 'Service Kühlvitrine, Rechnung 26-3318', 'cooling'],
  ['2026-11-11', 'DBIT', '480.00', 'Stadtwerke Winterthur Energie und Wasser', 'Strom und Wasser Oktober 2026', 'power'],
  ['2026-11-12', 'DBIT', '12.40', 'Bäckerei Steinmann Seuzach', 'Kartenzahlung Gipfeli Kundenapéro', null],
  ['2026-11-13', 'CRDT', '3450.00', 'Hotel Sonnenhalde Arosa AG', 'Zahlung Rechnung 2026-138 Kaffeemaschine und Service', null],
  ['2026-11-16', 'CRDT', '2104.20', 'Kartenterminal Abrechnung Payfix', 'Kartenumsätze 09.11. bis 15.11.2026', 'cards'],
  ['2026-11-17', 'DBIT', '340.00', 'Druckerei Lindenhof AG', 'Rechnung 2026-162 Flyer Wintersortiment', 'print'],
  ['2026-11-18', 'DBIT', '1245.00', 'Lindmatt Versicherungen Genossenschaft', 'Prämie Betriebshaftpflicht 2027, Police 77-104.552', 'insurance'],
  ['2026-11-19', 'DBIT', '6.50', 'Parkhaus Theater Winterthur', 'Kartenzahlung Parkgebühr', null],
  ['2026-11-20', 'DBIT', '1890.00', 'Rösterei Bergkaffee Emmental GmbH', 'Rechnung R-26-0874 Rohkaffee Kolumbien Huila 40 kg', 'roast'],
  ['2026-11-23', 'CRDT', '2671.90', 'Kartenterminal Abrechnung Payfix', 'Kartenumsätze 16.11. bis 22.11.2026', 'cards'],
  ['2026-11-24', 'DBIT', '486.00', 'Weinhandlung Vogt und Erni GmbH', 'Rechnung 9917 Apéro Kundenanlass 20.11.', null],
  ['2026-11-25', 'DBIT', '5480.30', 'Lea Brunner', 'Lohn November 2026', 'wageL'],
  ['2026-11-25', 'DBIT', '4912.85', 'Jonas Meier', 'Lohn November 2026', 'wageJ'],
  ['2026-11-26', 'DBIT', '215.00', 'Transportgenossenschaft Tösstal', 'Lieferung Paletten Lager Grüze', null],
  ['2026-11-27', 'DBIT', '2964.55', 'Ausgleichskasse Handel und Gewerbe Ostschweiz', 'AHV/IV/EO/ALV Akonto November 2026', 'ahv'],
  ['2026-11-30', 'DBIT', '12.00', 'Alpenbank Seeblick AG', 'Kontoführung November 2026', 'fees'],
  ['2026-11-30', 'CRDT', '2455.10', 'Kartenterminal Abrechnung Payfix', 'Kartenumsätze 23.11. bis 29.11.2026', 'cards'],
  ['2026-12-01', 'DBIT', '3200.00', 'Liegenschaftsverwaltung Rosenberg und Partner AG', 'Miete Januar 2027 Ladenlokal Marktgasse 14', 'rent'],
  ['2026-12-02', 'DBIT', '89.90', 'Telekom Alpennetz AG', 'Mobile Abo Geschäft Dezember, Kundennr. 448120', 'phone'],
];
// The USD card payment on the CHF account, with its instructed amount and the bank's rate.
const USD_LINE = ['2026-11-21', 'DBIT', '61.68', 'Northbrook Barista Supplies Ltd', 'Kartenzahlung Online-Shop Northbrook, Portland', { usd: '73.40', rate: '0.840327' }];
const EUR_LINES = [
  ['2026-11-05', 'DBIT', '4850.00', 'Macchine da Caffè Brambilla S.r.l.', 'Fattura 2026/1187 Ersatzteile Siebträger', 'parts'],
  ['2026-11-12', 'CRDT', '980.00', 'Café Kärntnerhof Wien GmbH', 'Rechnung 2026-144 Kaffeebohnen Export', null],
  ['2026-11-19', 'DBIT', '612.80', 'Verpackungen Huber GmbH Lindau', 'Rechnung 55120 Kaffeebeutel mit Ventil', null],
  ['2026-11-26', 'DBIT', '1200.00', 'Fiera del Caffè Torino', 'Standmiete Messe Februar 2027', null],
];

// D262 round 3: the mockup's own rows (`d262-mockup-rows.mjs`, run after this) span 28.10. to 02.12.; these stress lines
// move two months back (September and October, their texts with them), so they list after the mockup's rows.
const MONTH_BACK = [['Oktober 2026', 'August 2026'], ['Dezember 2026', 'Oktober 2026'], ['Dezember,', 'Oktober,'], ['November 2026', 'September 2026'], ['November,', 'September,'], ['Januar 2027', 'November 2026'], ['.11.', '.09.']];
function twoMonthsBack(line) {
  const [date, , , , text] = line;
  const [y, m, d] = date.split('-');
  const back = Number(m) - 2;
  const out = [...line];
  out[0] = `${y}-${String(back).padStart(2, '0')}-${d}`;
  out[4] = MONTH_BACK.reduce((s, [a, b]) => s.split(a).join(b), text);
  return out;
}
for (const list of [CHF_LINES, EUR_LINES]) list.splice(0, list.length, ...list.map(twoMonthsBack));
USD_LINE.splice(0, USD_LINE.length, ...twoMonthsBack(USD_LINE));

// The Buchungsregeln: account and VAT code per counterparty (VST-M on goods for resale, VST-I on running costs).
const STANDARDS = {
  rent: ['6000', null, 'Miete Ladenlokal'],
  roast: ['4200', 'VST-M', 'Rohkaffee'],
  phone: ['6500', 'VST-I', 'Telefon'],
  office: ['6500', 'VST-I', 'Büromaterial'],
  cooling: ['6100', 'VST-I', 'Unterhalt Kühlung'],
  power: ['6400', 'VST-I', 'Energie'],
  print: ['6600', 'VST-I', 'Werbung'],
  insurance: ['6300', null, 'Versicherung'],
  fees: ['6900', null, 'Bankspesen'],
  cards: ['3200', 'UST26', 'Kartenumsätze Laden'],
  wageL: ['5000', null, 'Lohn'],
  wageJ: ['5000', null, 'Lohn'],
  ahv: ['5700', null, 'Sozialversicherungen'],
  parts: ['4200', 'VST-M', 'Ersatzteile'],
};

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function entry(prefix, i, [date, cd, amount, name, text, , extra], ccy) {
  const ref = `SEED-D262-${prefix}-${i + 1}`;
  // A fee line names no counterparty (the bank's own charge), as banks write it.
  const party = name === '' ? '' : cd === 'DBIT' ? `<RltdPties><Cdtr><Pty><Nm>${esc(name)}</Nm></Pty></Cdtr></RltdPties>` : `<RltdPties><Dbtr><Pty><Nm>${esc(name)}</Nm></Pty></Dbtr></RltdPties>`;
  const fx =
    extra && extra.usd
      ? `<AmtDtls><InstdAmt><Amt Ccy="USD">${extra.usd}</Amt><CcyXchg><SrcCcy>USD</SrcCcy><TrgtCcy>CHF</TrgtCcy><UnitCcy>USD</UnitCcy><XchgRate>${extra.rate}</XchgRate></CcyXchg></InstdAmt></AmtDtls>`
      : '';
  return `<Ntry><NtryRef>${ref}</NtryRef><Amt Ccy="${ccy}">${amount}</Amt><CdtDbtInd>${cd}</CdtDbtInd><RvslInd>false</RvslInd><Sts><Cd>BOOK</Cd></Sts>
<BookgDt><Dt>${date}</Dt></BookgDt><ValDt><Dt>${date}</Dt></ValDt><AcctSvcrRef>${ref}-ASR</AcctSvcrRef>
<BkTxCd><Domn><Cd>PMNT</Cd><Fmly><Cd>${cd === 'DBIT' ? 'ICDT' : 'RCDT'}</Cd><SubFmlyCd>AUTT</SubFmlyCd></Fmly></Domn></BkTxCd>
<NtryDtls><TxDtls><Refs><AcctSvcrRef>${ref}-TX</AcctSvcrRef></Refs><Amt Ccy="${ccy}">${amount}</Amt><CdtDbtInd>${cd}</CdtDbtInd>${fx}
${party}<RmtInf><Ustrd>${esc(text)}</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>`;
}
function camt(id, iban, ccy, entries) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
<BkToCstmrStmt><GrpHdr><MsgId>${id}-MSG</MsgId><CreDtTm>${TODAY}T06:00:00</CreDtTm></GrpHdr>
<Stmt><Id>${id}</Id>
<FrToDt><FrDtTm>2026-09-01T00:00:00</FrDtTm><ToDtTm>${TODAY}T00:00:00</ToDtTm></FrToDt>
<Acct><Id><IBAN>${iban}</IBAN></Id><Ccy>${ccy}</Ccy></Acct>
${entries.join('\n')}
</Stmt></BkToCstmrStmt></Document>
`;
}

const chfEntries = [...CHF_LINES, USD_LINE].map((l, i) => entry('CHF', i, l, 'CHF'));
const eurEntries = EUR_LINES.map((l, i) => entry('EUR', i, l, 'EUR'));
const report = (label, r) => console.log(`${label}: imported ${r.imported}, duplicates ${r.duplicates}, refused ${r.refused}${r.skipped?.length ? ` (${r.skipped.map((s) => s.reason).join(', ')})` : ''}`);
report('CHF', call('import_bank_statement', { workspaceId, bankAccountId: CHF.id, content: camt('SEED-D262-CHF', CHF.iban, 'CHF', chfEntries), fileName: 'seed-d262-chf.xml', idempotencyKey: 'seed:d262:camt:chf' }));
report('EUR', call('import_bank_statement', { workspaceId, bankAccountId: EUR.id, content: camt('SEED-D262-EUR', EUR.iban, 'EUR', eurEntries), fileName: 'seed-d262-eur.xml', idempotencyKey: 'seed:d262:camt:eur' }));

// The demo already holds a statement for these days, so every new line arrives flagged as a possible duplicate. They
// are new movements: the person answers "Kein Duplikat" once, as anyone importing a second account file would.
let distinct = 0;
for (const l of call('list_bank_inbox', { workspaceId, status: 'open', limit: 500 }).lines) {
  if (l.needsDuplicateDecision !== true) continue;
  const res = handleRest('resolve_possible_duplicate', { workspaceId, bankTxnId: l.bankTxnId, decision: 'distinct', idempotencyKey: `seed:d262:distinct:${l.bankTxnId}` }, deps);
  if (res.body?.ok !== false) distinct += 1;
}

// --- 3. The Buchungsregeln, each saved from the first line of its counterparty ---------------------------------
const lines = call('list_bank_inbox', { workspaceId, status: 'open', limit: 500 }).lines;
const lineOf = (name) => lines.find((l) => (l.counterparty?.name ?? '') === name || (l.remittance?.text ?? '').startsWith(name));
let rules = 0;
for (const [key, [number, taxCode, label]] of Object.entries(STANDARDS)) {
  const row = [...CHF_LINES, ...EUR_LINES].find((l) => l[5] === key);
  const line = row[3] === '' ? lines.find((l) => (l.remittance?.text ?? '') === row[4]) : lineOf(row[3]);
  if (line === undefined) {
    console.log(`  no line for the rule ${key}`);
    continue;
  }
  // A line that names nobody (the bank's own fee) has nothing a rule can recognise it by: it stays open, as it would.
  const res = handleRest('set_bank_standard', { workspaceId, bankTxnId: line.bankTxnId, accountId: accountId(number), ...(taxCode !== null ? { taxCode } : {}), label, idempotencyKey: `seed:d262:rule:${key}` }, deps);
  if (res.body?.ok === false) {
    console.log(`  rule ${key} not saved: ${res.body.error}`);
    continue;
  }
  rules += 1;
}

// --- 4. Four Vorschläge by the agent seat, so Pendenzen lists bank lines (a governed post drafts) -----------------
handleRest('set_agent_dial', { workspaceId, capability: 'post', level: 'ask', idempotencyKey: 'seed:d262:dial' }, deps);
const agent = { store, clock, ids: systemIdGen, actor: AGENT_ACTOR, origin: seatOrigin(AGENT_ACTOR, 'embedder') };
const DRAFTS = [
  ['Weinhandlung Vogt und Erni GmbH', '6600'],
  ['Transportgenossenschaft Tösstal', '4200'],
  ['Bäckerei Steinmann Seuzach', '6600'],
  ['Café Rosengarten Winterthur', '3200'],
];
let drafts = 0;
for (const [name, number] of DRAFTS) {
  const line = lineOf(name);
  if (line === undefined) continue;
  const minor = Math.abs(Number(line.amountMinor));
  const out = JSON.parse(
    callTool(agent, 'book_bank_line', {
      workspaceId,
      bankTxnId: line.bankTxnId,
      target: { kind: 'accounts', legs: [{ accountId: accountId(number), amountMinor: minor }] },
      text: line.remittance?.text ?? name,
      idempotencyKey: `seed:d262:vorschlag:${number}:${line.bankTxnId}`,
    }).content[0].text,
  );
  if (out.drafted === true) drafts += 1;
  else console.log(`  Vorschlag for ${name} not drafted: ${JSON.stringify(out).slice(0, 200)}`);
}

const after = call('list_bank_inbox', { workspaceId, status: 'open', limit: 500 }).lines;
const proposed = after.filter((l) => l.proposal !== null && l.proposal !== undefined);
console.log(`D262 stress: ignored ${ignored} nameless demo lines; ${after.length} open lines, ${rules} Buchungsregeln, ${proposed.length} lines with a proposal, ${drafts} Vorschläge by the agent, ${distinct} lines marked Kein Duplikat`);
store.close?.();

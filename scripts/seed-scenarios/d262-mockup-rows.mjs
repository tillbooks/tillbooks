#!/usr/bin/env node
/**
 * Seed scenario D262, round 3: the picked mockup's OWN rows (area 4 of `docs/planning/artifacts/ui-pass-0312-options.html`,
 * `areas/filter.js`), so the side-by-side shows the same rows in the mockup, on develop and in the build.
 *
 * The mockup draws its rows from a seeded generator (seed 412, the same 20 counterparties, the same dates); this file
 * runs that generator unchanged and imports what it yields into the Seeblick demo book that `scripts/seed-demo-rich.mjs`
 * builds:
 *   - the Bankzeilen screen's 64 open lines on a new bank account "ZKB Geschäftskonto", each counterparty with a
 *     Buchungsregel to the mockup's account, so "Buchen auf" shows what the mockup shows;
 *   - the Pendenzen screen's 84 bank items on a second new account "ZKB Sparkonto", each drafted by the agent seat on
 *     the mockup's account, so Pendenzen lists them as Vorschläge, newest first.
 * The four mockup accounts the demo chart lacks (1091, 6510, 6640, 6940) are created under the mockup's names.
 * Run it AFTER `d262-bank-stress.mjs`: the stress lines are older than every mockup line, so they list after them.
 *
 * It drives the PUBLIC API only (`handleRest`, `callTool`), and every write carries a stable `seed:d262m:*` key.
 *
 * SYNTHETIC BY CONSTRUCTION: Atelier Feldmann GmbH's counterparties, texts and amounts are the mockup's invented data;
 * the two IBANs are made up here and carry valid check digits only.
 *
 * Usage (after the demo seed and the stress scenario):
 *   TILL_DB_PATH=<book> TILL_SEED_TODAY=2026-12-04 node scripts/seed-scenarios/d262-mockup-rows.mjs
 *   node scripts/seed-scenarios/d262-mockup-rows.mjs --print     (the rows only, no book)
 */

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// --- the mockup's generator, as in areas/filter.js (do not change: the rows must equal the mockup's) -------------
const ACC = {
  1091: 'Durchlaufkonto Zahlfix', 1100: 'Forderungen aus Lieferungen und Leistungen', 1171: 'Vorsteuer auf Investitionen und übrigem Betriebsaufwand',
  3400: 'Dienstleistungserlöse Kurse und Werkstatt', 4000: 'Materialaufwand Werkstatt', 5800: 'Sozialversicherungsaufwand AHV, IV, EO, ALV',
  6000: 'Raumaufwand Miete Atelier', 6200: 'Fahrzeugaufwand', 6300: 'Sachversicherungen, Abgaben, Gebühren, Bewilligungen',
  6500: 'Büromaterial, Drucksachen, Fachliteratur', 6510: 'Telefon, Internet, Porto', 6570: 'Informatik, Software und Lizenzen',
  6600: 'Werbeaufwand und Kundenanlässe', 6640: 'Reisespesen', 6940: 'Bankspesen und Kommissionen',
};
const T = [
  ['Cloudhost Ltd', 'Kartenzahlung, Abo Server', 6570, -1, 28, 62, 'USD', 'agent', 'VB81'],
  ['Netzwerk Aare AG', 'Lastschrift Glasfaser Business', 6510, -1, 89.9, 89.9, '', 'rule', 'VB81'],
  ['Galerie Sonnhalde', 'QR-Zahlung Kurs Aquarell', 1100, 1, 480, 1980, '', 'item', ''],
  ['Papeterie Lindenhof', 'Kartenzahlung Bern', 6500, -1, 12, 140, '', 'agent', 'VB81'],
  ['Holzhandel Emme AG', 'QR-Rechnung Lindenholz und Leim', 4000, -1, 180, 2400, '', 'agent', 'VM81'],
  ['Designwerk Studio Inc', 'Kartenzahlung, Lizenz Zeichenprogramm', 6570, -1, 21, 24, 'USD', 'rule', 'VB81'],
  ['Zahlfix', 'Auszahlung, Abrechnung der Woche', 1091, 1, 640, 1900, '', 'rule', ''],
  ['Hausbank', 'Kontoführung, Paket KMU', 6940, -1, 12, 12, '', 'rule', ''],
  ['Garage Moser AG', 'Kartenzahlung Tankstelle Lyss', 6200, -1, 55, 118, '', 'agent', 'VB81'],
  ['Café Rosengarten', 'Gutschrift Rechnung Kursraum', 1100, 1, 120, 420, '', 'item', ''],
  ['Pixelfonts GmbH', 'Kartenzahlung, Schriftlizenz', 6570, -1, 46, 190, 'EUR', 'none', 'VB81'],
  ['Farbenhaus Aarberg', 'Kartenzahlung Pigmente', 4000, -1, 38, 260, '', 'agent', 'VM81'],
  ['Reisebüro Seeland', 'Bahnbillette Messe Basel', 6640, -1, 74, 312, '', 'none', 'VB81'],
  ['Versicherungsgenossenschaft Seeland', 'Prämie Inventar 2027', 6300, -1, 1284, 1284, '', 'agent', ''],
  ['Immobilien Gerber AG', 'Dauerauftrag Miete Atelier', 6000, -1, 2400, 2400, '', 'rule', ''],
  ['Druckerei Bielersee AG', 'QR-Rechnung Kursflyer Frühling', 6600, -1, 220, 880, '', 'agent', 'VB81'],
  ['Ausgleichskasse Seeland', 'Akonto AHV, IV, EO, ALV viertes Quartal', 5800, -1, 3120, 3120, '', 'rule', ''],
  ['Werkzeug Kunz & Partner GmbH', 'QR-Rechnung Hobelbank, Anzahlung', 1171, -1, 1450, 4800, '', 'none', 'VB81'],
  ['Stiftung Kulturraum Aarberg', 'Zahlung Kurs Holzschnitt, Gruppe', 3400, 1, 900, 2600, '', 'item', 'UN81'],
  ['Telenetz Mittelland AG', 'Lastschrift Mobilabo', 6510, -1, 39, 64, '', 'rule', 'VB81'],
];
const MIX = [0, 3, 4, 8, 11, 1, 6, 9, 2, 12, 5, 15, 7, 10, 13, 16, 18, 19, 14, 17];
const FX = { USD: 0.836, EUR: 0.931 };
const day = (d, m, y) => Math.round(Date.UTC(y || 2026, m - 1, d) / 86400000);
const seed = (s) => () => {
  s = (s * 1103515245 + 12345) % 2147483648;
  return s / 2147483648;
};

export function mockupRows() {
  const R = seed(412);
  const PEND = [];
  const BANK = [];
  const amtOf = (t) => {
    const lo = Math.round(t[4] * 100);
    const hi = Math.round(t[5] * 100);
    const a = lo + Math.round((R() * (hi - lo)) / 5) * 5;
    return Math.min(a, hi);
  };
  for (let i = 0; i < 112; i++) {
    const t = T[MIX[(i * 7 + (i >> 3)) % MIX.length]];
    const a = amtOf(t);
    const it = { id: 'p' + i, kind: i < 84 ? 'bank' : 'vor', d: day(2, 12) - Math.floor(i * 0.62), party: t[0], msg: t[1], acc: t[2], amt: t[3] * a, fx: t[6], src: t[7] };
    if (t[6]) it.orig = Math.round(a / FX[t[6]]);
    if (i % 23 === 5) it.acc = null;
    PEND.push(it);
  }
  for (let i = 0; i < 140; i++) {
    const t = T[MIX[(i * 3 + (i >> 2)) % MIX.length]];
    const a = amtOf(t);
    const st = i < 64 ? 'open' : i < 130 ? 'done' : 'ign';
    const it = { id: 'b' + i, st, d: day(2, 12) - Math.floor(i * 0.55), party: t[0], msg: t[1], acc: st === 'ign' ? null : t[2], amt: t[3] * a, fx: t[6], vat: st === 'ign' ? '' : t[8] };
    it.beleg = t[3] < 0 && st !== 'ign' && R() > 0.3;
    if (t[6]) it.orig = Math.round(a / FX[t[6]]);
    if (st === 'open' && i % 11 === 7) {
      it.acc = null;
      it.vat = '';
    }
    BANK.push(it);
  }
  return { bank: BANK.filter((b) => b.st === 'open'), pend: PEND.filter((p) => p.kind === 'bank') };
}

const iso = (n) => new Date(n * 86400000).toISOString().slice(0, 10);
const chf = (minor) => (Math.abs(minor) / 100).toFixed(2);

if (process.argv.includes('--print')) {
  const { bank, pend } = mockupRows();
  for (const r of bank.slice(0, 6)) console.log('bank', iso(r.d), r.party, chf(r.amt), r.amt < 0 ? '-' : '+', r.fx ? `${r.fx} ${chf(r.orig)}` : '');
  for (const r of pend.slice(0, 6)) console.log('pend', iso(r.d), r.party, chf(r.amt), r.amt < 0 ? '-' : '+', r.fx ? `${r.fx} ${chf(r.orig)}` : '', r.acc ?? '');
  process.exit(0);
}

// --- the book ---------------------------------------------------------------------------------------------------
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
const clock = { now: () => `${TODAY}T09:00:00.000Z` };
const store = new SqliteStore({ location: dbPath, clock, beforeUpgrade: refuseUpgrade('A repo script') });
const deps = { store, clock, ids: systemIdGen, actor: 'user_1', origin: seatOrigin('user_1', 'embedder') };
function call(verb, input) {
  const res = handleRest(verb, { ...input }, deps);
  if (res.body && res.body.ok === false) throw new Error(`SEED D262M FAIL ${verb} status=${res.status} -> ${JSON.stringify(res.body)}`);
  return res.body;
}
const ws = store.db.prepare("SELECT id FROM workspace WHERE name LIKE 'Seeblick Kaffee%' ORDER BY rowid LIMIT 1").get();
if (ws === undefined) {
  console.error('No Seeblick workspace in this book: run scripts/seed-demo-rich.mjs first.');
  process.exit(1);
}
const workspaceId = ws.id;
const accountRow = (number) => store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, number);

// The four mockup accounts the demo chart lacks.
const MISSING = { 1091: 'asset', 6510: 'expense', 6640: 'expense', 6940: 'expense' };
for (const [number, type] of Object.entries(MISSING)) {
  if (accountRow(number) === undefined) call('create_account', { workspaceId, number, name: ACC[number], type, idempotencyKey: `seed:d262m:acc:${number}` });
}
const accountId = (number) => accountRow(String(number))?.id;

/** A Swiss IBAN with valid check digits for a made-up bank code and account number. */
function iban(bban) {
  const digits = `${bban}1217` + '00'; // C=12, H=17
  let rem = 0;
  for (const ch of digits) rem = (rem * 10 + Number(ch)) % 97;
  return `CH${String(98 - rem).padStart(2, '0')}${bban}`;
}
function bankAccount(name, bban, ledger, key) {
  const have = store.db.prepare('SELECT id, iban FROM bank_account WHERE workspace_id = ? AND name = ?').get(workspaceId, name);
  if (have !== undefined) return have;
  if (accountRow(ledger) === undefined) call('create_account', { workspaceId, number: ledger, name, type: 'asset', idempotencyKey: `seed:d262m:acc:${ledger}` });
  call('create_bank_account', { workspaceId, name, iban: iban(bban), currency: 'CHF', ledgerAccountId: accountRow(ledger).id, idempotencyKey: `seed:d262m:bank:${key}` });
  // Read back what the verb stored (its reply's shape is the verb's business, the row is the fact).
  const made = store.db.prepare('SELECT id, iban FROM bank_account WHERE workspace_id = ? AND name = ?').get(workspaceId, name);
  if (made === undefined) throw new Error(`SEED D262M: bank account ${name} was not created`);
  return { id: made.id, iban: String(made.iban).replace(/\s/g, "") };
}
const GESCH = bankAccount('ZKB Geschäftskonto', '007001234567890123', '1024', 'gesch');
const SPAR = bankAccount('ZKB Sparkonto', '007009876543210987', '1025', 'spar');

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function entry(prefix, i, r) {
  const ref = `SEED-D262M-${prefix}-${i + 1}`;
  const cd = r.amt < 0 ? 'DBIT' : 'CRDT';
  const amount = chf(r.amt);
  const party = cd === 'DBIT' ? `<RltdPties><Cdtr><Pty><Nm>${esc(r.party)}</Nm></Pty></Cdtr></RltdPties>` : `<RltdPties><Dbtr><Pty><Nm>${esc(r.party)}</Nm></Pty></Dbtr></RltdPties>`;
  const rate = r.fx ? (Math.abs(r.amt) / r.orig).toFixed(6) : '';
  const fx = r.fx
    ? `<AmtDtls><InstdAmt><Amt Ccy="${r.fx}">${chf(r.orig)}</Amt><CcyXchg><SrcCcy>${r.fx}</SrcCcy><TrgtCcy>CHF</TrgtCcy><UnitCcy>${r.fx}</UnitCcy><XchgRate>${rate}</XchgRate></CcyXchg></InstdAmt></AmtDtls>`
    : '';
  const date = iso(r.d);
  return `<Ntry><NtryRef>${ref}</NtryRef><Amt Ccy="CHF">${amount}</Amt><CdtDbtInd>${cd}</CdtDbtInd><RvslInd>false</RvslInd><Sts><Cd>BOOK</Cd></Sts>
<BookgDt><Dt>${date}</Dt></BookgDt><ValDt><Dt>${date}</Dt></ValDt><AcctSvcrRef>${ref}-ASR</AcctSvcrRef>
<BkTxCd><Domn><Cd>PMNT</Cd><Fmly><Cd>${cd === 'DBIT' ? 'ICDT' : 'RCDT'}</Cd><SubFmlyCd>AUTT</SubFmlyCd></Fmly></Domn></BkTxCd>
<NtryDtls><TxDtls><Refs><AcctSvcrRef>${ref}-TX</AcctSvcrRef></Refs><Amt Ccy="CHF">${amount}</Amt><CdtDbtInd>${cd}</CdtDbtInd>${fx}
${party}<RmtInf><Ustrd>${esc(r.msg)}</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>`;
}
function camt(id, ibanText, entries) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
<BkToCstmrStmt><GrpHdr><MsgId>${id}-MSG</MsgId><CreDtTm>${TODAY}T06:00:00</CreDtTm></GrpHdr>
<Stmt><Id>${id}</Id>
<FrToDt><FrDtTm>2026-10-01T00:00:00</FrDtTm><ToDtTm>${TODAY}T00:00:00</ToDtTm></FrToDt>
<Acct><Id><IBAN>${ibanText}</IBAN></Id><Ccy>CHF</Ccy></Acct>
${entries.join('\n')}
</Stmt></BkToCstmrStmt></Document>
`;
}

const { bank, pend } = mockupRows();
const report = (label, r) => console.log(`${label}: imported ${r.imported}, duplicates ${r.duplicates}, refused ${r.refused}`);
report('Geschäftskonto', call('import_bank_statement', { workspaceId, bankAccountId: GESCH.id, content: camt('SEED-D262M-G', GESCH.iban, bank.map((r, i) => entry('G', i, r))), fileName: 'seed-d262m-gesch.xml', idempotencyKey: 'seed:d262m:camt:gesch' }));
report('Sparkonto', call('import_bank_statement', { workspaceId, bankAccountId: SPAR.id, content: camt('SEED-D262M-S', SPAR.iban, pend.map((r, i) => entry('S', i, r))), fileName: 'seed-d262m-spar.xml', idempotencyKey: 'seed:d262m:camt:spar' }));

const openLines = () => call('list_bank_inbox', { workspaceId, status: 'open', limit: 500 }).lines;
for (const l of openLines()) {
  if (l.needsDuplicateDecision !== true) continue;
  handleRest('resolve_possible_duplicate', { workspaceId, bankTxnId: l.bankTxnId, decision: 'distinct', idempotencyKey: `seed:d262m:distinct:${l.bankTxnId}` }, deps);
}

// The Buchungsregeln: the mockup's account per counterparty on the Geschäftskonto (its VAT codes in the demo's names).
const VAT = { VB81: 'VST-I', VM81: 'VST-M', UN81: 'UST26' };
const ofRef = (prefix, i) => openLines().find((l) => (l.reference ?? l.acctSvcrRef ?? '').startsWith(`SEED-D262M-${prefix}-${i + 1}-`)) ?? null;
const lines = openLines();
const byParty = (account, party) => lines.find((l) => l.bankAccountId === account && (l.counterparty?.name ?? '') === party);
let rules = 0;
for (const t of T) {
  const line = byParty(GESCH.id, t[0]);
  const acc = accountId(t[2]);
  if (line === undefined || acc === undefined) continue;
  const res = handleRest('set_bank_standard', { workspaceId, bankTxnId: line.bankTxnId, accountId: acc, ...(t[8] && VAT[t[8]] ? { taxCode: VAT[t[8]] } : {}), label: ACC[t[2]] ?? t[1], idempotencyKey: `seed:d262m:rule:${t[0]}` }, deps);
  if (res.body?.ok !== false) rules += 1;
}

// The Pendenzen screen: the agent drafts each bank item on its account, newest first (the mockup's order).
handleRest('set_agent_dial', { workspaceId, capability: 'post', level: 'ask', idempotencyKey: 'seed:d262m:dial' }, deps);
const agent = { store, clock, ids: systemIdGen, actor: AGENT_ACTOR, origin: seatOrigin(AGENT_ACTOR, 'embedder') };
const spar = lines.filter((l) => l.bankAccountId === SPAR.id);
const used = new Set();
let drafts = 0;
for (const r of pend) {
  if (r.acc === null) continue;
  const minor = Math.abs(r.amt);
  const line = spar.find((l) => !used.has(l.bankTxnId) && (l.counterparty?.name ?? '') === r.party && Math.abs(Number(l.amountMinor)) === minor && String(l.date ?? l.bookingDate ?? '').startsWith(iso(r.d)))
    ?? spar.find((l) => !used.has(l.bankTxnId) && (l.counterparty?.name ?? '') === r.party && Math.abs(Number(l.amountMinor)) === minor);
  const acc = accountId(r.acc);
  if (line === undefined || acc === undefined) continue;
  used.add(line.bankTxnId);
  const out = JSON.parse(
    callTool(agent, 'book_bank_line', {
      workspaceId,
      bankTxnId: line.bankTxnId,
      target: { kind: 'accounts', legs: [{ accountId: acc, amountMinor: minor }] },
      text: r.msg,
      idempotencyKey: `seed:d262m:vorschlag:${line.bankTxnId}`,
    }).content[0].text,
  );
  if (out.drafted === true) drafts += 1;
  else if (drafts === 0) console.log(`  Vorschlag for ${r.party} not drafted: ${JSON.stringify(out).slice(0, 200)}`);
}
void ofRef;
console.log(`D262 mockup rows: ${bank.length} lines on ZKB Geschäftskonto (${rules} Buchungsregeln), ${pend.length} on ZKB Sparkonto, ${drafts} Vorschläge by the agent`);
store.close?.();

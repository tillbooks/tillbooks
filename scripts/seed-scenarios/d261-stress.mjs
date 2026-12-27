#!/usr/bin/env node
/**
 * D261: the ledger behind the side-by-side screenshots of the 03.12 UI pass (`capture-d261.cjs`, seedLedger). It lays,
 * on top of the Seeblick demo book (seed-demo-rich.mjs --reset first), every group of the Übersicht card:
 *
 *   - Ausgaben and Einnahmen: agent Vorschläge (`book_bank_line`) on debits and credits, by accounts or by a saved
 *     Buchungsregel, with the Vorsteuer code, the USD of a card payment and, where the mockup has one, the Beleg;
 *   - Auszahlungen: Zahlfix payouts, imported as a till-settlement/v1 file and proposed with all their parts
 *     (`target.settlement`);
 *   - Belege zuordnen: booked bank lines whose receipt the agent links (`files_link`);
 *   - Mahnungen: an issued Mahnlauf the agent proposes to send (`send_dunning_run`), and a proposed one waiting in
 *     Pendenzen (`dunning_run`);
 *   - MWST: bank lines booked only to VAT accounts (Einfuhrsteuer, the ESTV payment), the open MWST-Periode checklist
 *     (`checklist_items_due`) and the agent's `vat_mark_filed`.
 *
 * THE MOCKUP'S OWN ROWS FIRST (`D261_FIXTURE=uebersicht|offen`, default uebersicht): the newest rows are the rows of
 * the mockup the owner picked (`d261-mockups.mjs`), their November dates moved into the first days of December in the
 * same order; the older rows of a believable Kontokorrent follow (November: the Sammelauftrag of 12 creditor
 * payments, the long KMU names, the USD card payments, the daily card and TWINT takings).
 *
 * THE ORDER. Every Vorschlag is drafted by the AGENT SEAT (`callTool`, after `set_agent_dial` ask). The statements,
 * the person's bookings and runs happen on their own days; the agent drafts in one sweep on the last morning, NEWEST
 * line first, because `list_drafted_actions` lists pending rows oldest first (created_at ASC, id ASC) and the card
 * keeps that order: so the card opens on the first days of December, newest first. Every id this script mints is
 * `${prefix}_d261_${n}` with n padded to five digits, so two rows of one minute still sort by drafting order.
 *
 * SYNTHETIC BY CONSTRUCTION: every name, IBAN, reference and amount is invented (here or in the mockups). Writes go
 * through the product's own verbs (`handleRest` for the person, `callTool` for the agent seat), never SQL. Run it on
 * a throwaway ledger only:
 *   TILL_DB_PATH=/tmp/x/till.db TILL_SEED_TODAY=2026-12-05 node scripts/seed-demo-rich.mjs --reset
 *   TILL_DB_PATH=/tmp/x/till.db TILL_SEED_TODAY=2026-12-05 D261_FIXTURE=offen node scripts/seed-scenarios/d261-stress.mjs
 * Re-running is a replay: every write carries a stable `seed:d261:` key.
 */

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { uebersichtRows, offenLines } from './d261-mockups.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');

const { SqliteStore } = await import(join(ROOT, 'dist/core/store/sqlite-store.js'));
const { refuseUpgrade } = await import(join(ROOT, 'dist/core/store/generation.js'));
const { handleRest } = await import(join(ROOT, 'dist/api/rest.js'));
const { seatOrigin } = await import(join(ROOT, 'dist/core/origin.js'));
const { callTool } = await import(join(ROOT, 'dist/api/mcp.js'));
const { resolveDbPath } = await import(join(ROOT, 'dist/api/db-path.js'));
const { AGENT_ACTOR } = await import(join(ROOT, 'dist/core/access/actors.js'));

const FIXTURE = process.env.D261_FIXTURE ?? 'uebersicht';
if (FIXTURE !== 'uebersicht' && FIXTURE !== 'offen') {
  console.error(`D261_FIXTURE is uebersicht or offen, not ${FIXTURE}.`);
  process.exit(1);
}
const swissToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Zurich', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const TODAY = process.env.TILL_SEED_TODAY ?? swissToday;

const dbPath = resolveDbPath();
if (dbPath === ':memory:') {
  console.error('Refusing to seed :memory:. Set TILL_DB_PATH to the throwaway ledger file.');
  process.exit(1);
}

// --- the clock: set to the day (and minute) of each act, so a Vorschlag is created on its own day --------------
const pad = (n, w = 2) => String(n).padStart(w, '0');
let NOW = `${TODAY}T07:30:00.000Z`;
const clock = { now: () => NOW };
const setNow = (date, minutes) => {
  NOW = `${date}T${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}:00.000Z`;
};
const counters = new Map();
const ids = {
  next(prefix) {
    const n = (counters.get(prefix) ?? 0) + 1;
    counters.set(prefix, n);
    return `${prefix}_d261_${pad(n, 5)}`;
  },
};
const store = new SqliteStore({ location: dbPath, clock, beforeUpgrade: refuseUpgrade('A repo script') });
const person = { store, clock, ids, actor: 'user_1', origin: seatOrigin('user_1', 'embedder') };
const agent = { store, clock, ids, actor: AGENT_ACTOR, origin: seatOrigin(AGENT_ACTOR, 'embedder') };
const call = (verb, input) => {
  const body = handleRest(verb, { ...input }, person).body;
  if (body && body.ok === false) throw new Error(`${verb} -> ${JSON.stringify(body).slice(0, 400)}`);
  return body;
};
const tryCall = (verb, input) => {
  try {
    return call(verb, input);
  } catch (e) {
    notes.push(`${verb}: ${String(e.message).slice(0, 220)}`);
    return null;
  }
};
const agentCall = (verb, input) => JSON.parse(callTool(agent, verb, input).content[0].text);
const notes = [];

const ws = store.db.prepare("SELECT id FROM workspace WHERE name LIKE 'Seeblick%' ORDER BY created_at LIMIT 1").get();
if (ws === undefined) {
  console.error('No Seeblick workspace: run scripts/seed-demo-rich.mjs first.');
  process.exit(1);
}
const W = { workspaceId: ws.id };

// --- the book's own accounts: a mockup number maps onto the account with that number, else the nearest real one --
const chart = new Map(store.db.prepare('SELECT id, number, name, type FROM account WHERE workspace_id = ?').all(ws.id).map((a) => [String(a.number), a]));
const NEAREST = {
  1170: ['1171'], 1171: ['1170'], 2201: ['2200'],
  // Money the processor forwards to a partner: the book has no 2210, and its share is a bought-in service.
  2210: ['4400'], 3400: ['3200', '3000'], 4000: ['4200', '4400'], 6000: ['6000'], 6210: ['6200'],
  6300: ['6300'], 6500: ['6500'], 6510: ['6500'], 6570: ['6500'], 6940: ['6900', '6800'],
};
const numberOfId = new Map([...chart.values()].map((a) => [a.id, String(a.number)]));
const mappings = new Map();
function acc(number) {
  const n = String(number);
  for (const c of [n, ...(NEAREST[n] ?? [])]) {
    const a = chart.get(c);
    if (a !== undefined) {
      if (!mappings.has(n)) mappings.set(n, `${n} -> ${a.number} ${a.name}`);
      return a.id;
    }
  }
  throw new Error(`no account for ${n} in the book's chart`);
}
const firstOf = (numbers) => numbers.map((n) => chart.get(String(n))?.id).find((id) => id !== undefined);

// The book's own VAT codes: input VAT 8.1 % on expenses (the mockups' V81, "VSt 8.1 % (405)"), on material ("400"),
// and output VAT 8.1 %. Read from the codes the book has, never invented.
const taxCodes = store.db.prepare('SELECT * FROM tax_code WHERE workspace_id = ?').all(ws.id);
const codeOf = (candidates) => candidates.find((c) => taxCodes.some((t) => t.code === c));
const TAX = {
  V81: codeOf(['VST-I', 'VST81-I', 'VSTI81', 'VST81']),
  vsti81: codeOf(['VST-I', 'VST81-I', 'VSTI81', 'VST81']),
  vst81: codeOf(['VST-M', 'VST81-M', 'VSTM81', 'VST81', 'VST-I']),
  ust81: codeOf(['UST81', 'UST-81', 'UST']),
};
const taxOf = (code) => (code ? TAX[code] : undefined);

// --- the calendar --------------------------------------------------------------------------------------------
const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const addDays = (date, n) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const [ty, tm, td] = TODAY.split('-').map(Number);
// The mockups' rows land on the days of this month before today (at most four), the last one yesterday.
const MOCK_DAYS = (() => {
  const out = [];
  for (let back = Math.min(4, Math.max(1, td - 1)); back >= 1; back -= 1) out.push(addDays(TODAY, -back));
  return out;
})();
// The older rows: the month before.
const prevMonth = (() => {
  const d = new Date(Date.UTC(ty, tm - 2, 1));
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1 };
})();
const MONTHS = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
/** The mockup's dates, in their order, onto MOCK_DAYS (a rank map: the order is kept, the spread is even). */
function remapper(dates) {
  const uniq = [...new Set(dates)].sort();
  return (d) => MOCK_DAYS[Math.min(MOCK_DAYS.length - 1, Math.floor((uniq.indexOf(d) * MOCK_DAYS.length) / uniq.length))];
}

// --- what happens, as one list: bank lines (imported, then decided) and the other acts, each on its day ---------
// A line: { date, party, msg, minor, cur, plan, text, order } ; plan.kind: accounts | rule | open_item | payout | sammel | booked
// An act: { date, order, label, run } (drafted at its place in the day's order).
const lines = [];
const acts = [];
const addLine = (l) => lines.push({ cur: 'CHF', order: 0, ...l });

// === the older rows: one month of the Seeblick Kontokorrent ====================================================
(function olderMonth() {
  const { y, m } = prevMonth;
  const mon = MONTHS[m - 1];
  const at = (day) => iso(y, m, day);
  const k = 1;
  addLine({ date: at(1), party: 'Liegenschaften Brunnmatt AG', msg: 'Dauerauftrag Miete Ladenlokal Seestrasse 14', minor: -245000, text: `Miete Ladenlokal ${mon}`, plan: { kind: 'rule', rule: 'Miete Ladenlokal', acc: ['6000'] } });
  addLine({ date: at(1), party: 'Garagen Lindenhof GmbH', msg: 'Dauerauftrag Parkplatz 14', minor: -12000, text: `Parkplatz 14, ${mon}`, plan: { kind: 'accounts', acc: ['6000'] } });
  addLine({ date: at(3), party: 'Netzwerk Alpin AG', msg: `Lastschrift Rechnung ${y}-${pad(m)}-4471, Glasfaser Business`, minor: -8990, text: `Internet Ladenlokal ${mon}`, plan: { kind: 'accounts', acc: ['6510', '6500'], tax: 'V81', file: `Netzwerk_Alpin_${mon}.pdf` } });
  addLine({ date: at(5), party: 'Mobilnetz Seeland', msg: `Lastschrift Mobilabo ${mon}, 2 Geräte`, minor: -9180, text: `Mobilabo ${mon}`, plan: { kind: 'accounts', acc: ['6510', '6500'], tax: 'V81' } });
  addLine({ date: at(6), party: 'Figwerk Design Inc.', msg: 'Kartenzahlung USD 15.00, Kurs 0.8947, Karte 4417', minor: -1342, text: `Figwerk Design, Abo ${mon}`, plan: { kind: 'accounts', acc: ['6570'], usd: 1500 } });
  addLine({ date: at(9), party: 'Tapfix AG', msg: `Lastschrift Kassensystem Abo ${mon}`, minor: -6900, text: `Kassensystem Tapfix, ${mon}`, plan: { kind: 'accounts', acc: ['6570'], tax: 'V81', file: `Tapfix_Abo_${mon}.pdf` } });
  addLine({ date: at(10), party: 'Rösterei Hochwacht AG', msg: 'QR-Zahlung Rechnung RH-24118, Rohkaffee Brasil Santos', minor: -124570, text: 'Rohkaffee Brasil Santos, RH-24118', plan: { kind: 'accounts', acc: ['4200', '4000'], tax: 'vst81', file: 'Rechnung_RH-24118.pdf' } });
  addLine({ date: at(12), party: 'Milchhof Aaretal AG', msg: `Lastschrift Milch und Rahm, Lieferungen 1.-12.${m}.`, minor: -21830, text: `Milch und Rahm, 1.-12. ${mon}`, plan: { kind: 'accounts', acc: ['4200', '4000'], tax: 'vst81' } });
  addLine({ date: at(13), party: 'Tankstelle Moosmatt', msg: 'Kartenzahlung Lyss, Karte 4417', minor: -8835, text: 'Treibstoff Lieferwagen', plan: { kind: 'accounts', acc: ['6200', '6210'], tax: 'V81', file: `Quittung_Moosmatt_${m}13.jpg` } });
  addLine({ date: at(15), party: 'Notiva Labs Inc.', msg: 'Kartenzahlung USD 10.00, Kurs 0.8951, Karte 4417', minor: -895, text: `Notiva Notizen, Abo ${mon}`, plan: { kind: 'accounts', acc: ['6570'], usd: 1000 } });
  addLine({ date: at(17), party: 'Elektrizitätswerk Seeland AG', msg: `Lastschrift Strom Ladenlokal, Akonto ${mon}`, minor: -32420, text: `Strom Akonto ${mon}`, plan: { kind: 'accounts', acc: ['6400', '6460', '6500'], tax: 'V81', file: `EWS_Akonto_${mon}.pdf` } });
  addLine({ date: at(19), party: 'Reinigung Blitzblank GmbH', msg: 'QR-Zahlung Rechnung 2026-0912, Unterhaltsreinigung', minor: -38000, text: `Unterhaltsreinigung ${mon}`, plan: { kind: 'accounts', acc: ['6100', '6700'], tax: 'V81', file: 'Blitzblank_2026-0912.pdf' } });
  addLine({ date: at(21), party: 'Kaffeemaschinen Service Gerber', msg: 'QR-Zahlung Rechnung 7731, Entkalkung Siebträger', minor: -26500, text: 'Entkalkung Siebträger, 7731', plan: { kind: 'accounts', acc: ['6100', '6700'], tax: 'V81', file: 'Gerber_7731.pdf' } });
  addLine({ date: at(22), party: 'Rösterei Hochwacht AG', msg: 'QR-Zahlung Rechnung RH-24164, Rohkaffee Äthiopien Sidamo', minor: -97250, text: 'Rohkaffee Äthiopien Sidamo, RH-24164', plan: { kind: 'accounts', acc: ['4200', '4000'], tax: 'vst81' } });
  addLine({ date: at(24), party: 'Papeterie Lindenhof', msg: 'Kartenzahlung Bern, Büromaterial', minor: -5150, text: 'Büromaterial', plan: { kind: 'rule', rule: 'Büromaterial Papeterie', acc: ['6500'], tax: 'V81', stale: true } });
  addLine({ date: at(26), party: 'Milchhof Aaretal AG', msg: `Lastschrift Milch und Rahm, Lieferungen 13.-26.${m}.`, minor: -23590, text: `Milch und Rahm, 13.-26. ${mon}`, plan: { kind: 'accounts', acc: ['4200', '4000'], tax: 'vst81' } });
  addLine({ date: at(27), party: 'Tankstelle Brückfeld', msg: 'Kartenzahlung Aarberg, Karte 4417', minor: -6920, text: 'Treibstoff Lieferwagen', plan: { kind: 'accounts', acc: ['6200', '6210'], tax: 'V81' } });
  addLine({ date: at(28), party: 'Bank Aarewald', msg: `Kontoführung ${mon}`, minor: -500, text: `Kontoführung ${mon}`, plan: { kind: 'accounts', acc: ['6940', '6900', '6800'] } });
  [
    [4, 'Hotel Bergsonne Wengiboden', 'Kaffeemaschinen-Wartung', 41355],
    [8, 'Architekturbüro Steiner + Partner AG', 'Bürokaffee-Abo', 19050],
    [11, 'Praxis Dr. Lehmann-Zürcher', 'Bürokaffee-Abo', 12750],
    [16, 'Café Rosengarten', 'Röstkaffee Lieferung', 86600],
    [20, 'Wohnbaugenossenschaft Sonnenhalde', 'Apéro Generalversammlung', 124150],
    [23, 'Kita Sonnenschein GmbH', 'Kaffeemaschine Miete', 8800],
    [29, 'Coiffure Belle Mèche', 'Bürokaffee-Abo', 6450],
  ].forEach(([day, cp, what, minor], i) => {
    const nr = `RE-2026-0${340 + k * 7 + i}`;
    addLine({ date: at(day), party: cp, msg: `Gutschrift QR-Referenz ${nr}`, minor, text: `Zahlung ${nr}, ${what}`, plan: { kind: 'accounts', acc: ['3400', '3200', '3000'] } });
  });
  // The café's daily takings: card terminal (Tuesday to Saturday) and TWINT (Mondays), food and drink at 2.6 %.
  for (let day = 1; day <= 31; day += 1) {
    const date = iso(y, m, day);
    const dt = new Date(`${date}T12:00:00Z`);
    if (dt.getUTCMonth() + 1 !== m) break;
    const wd = dt.getUTCDay();
    const dd = `${pad(day)}.${pad(m)}.`;
    if (wd >= 2 && wd <= 6) addLine({ date, party: 'SIX Payment Services AG', msg: `Gutschrift Kartenumsätze ${dd}, Terminal 40213`, minor: 38000 + ((day * 7919) % 102000), text: `Kartenumsätze ${dd}`, plan: { kind: 'accounts', acc: ['3200', '3000', '3400'], taxRaw: ['UST26', 'UST-26', 'UST2.6'] } });
    if (wd === 1) addLine({ date, party: 'TWINT AG', msg: `Gutschrift TWINT Verkäufe bis ${dd}`, minor: 21000 + ((day * 4271) % 38000), text: `TWINT Verkäufe bis ${dd}`, plan: { kind: 'accounts', acc: ['3200', '3000', '3400'], taxRaw: ['UST26', 'UST-26', 'UST2.6'] } });
  }
  // An earlier Zahlfix payout, booked by the person with all its parts and kept as the payout rule (D221): the
  // December payouts are then proposed by that rule.
  addLine({ date: at(20), party: 'Zahlfix', msg: 'Auszahlung PO-55768, Abrechnung 11.11. bis 18.11.', minor: 74125, text: 'Auszahlung Zahlfix PO-55768', plan: { kind: 'payout', payout: { net: 74125, nParts: 6, payoutId: 'PO-55768', byPerson: true } } });
  // The Sammelauftrag: 12 creditor invoices paid in one debit, each part with its creditor and invoice.
  const SAMMEL = [
    ['Rösterei Hochwacht AG, Rechnung RH-24431', ['4200', '4000'], 184500, 'vst81'],
    ['Milchhof Aaretal AG, Rechnung MA-2026-1187', ['4200', '4000'], 23080, 'vst81'],
    ['Liegenschaften Brunnmatt AG, Nebenkosten 2026', ['6000'], 41200, undefined],
    ['Kaffeemaschinen Service Gerber, Rechnung 7790', ['6100', '6700'], 27600, 'V81'],
    ['Reinigung Blitzblank GmbH, Rechnung 2026-0977', ['6100', '6700'], 38000, 'V81'],
    ['Garage Moser AG, Service Lieferwagen, Rechnung 31882', ['6200', '6210'], 88000, 'V81'],
    ['Versicherung Brunnenhof AG, Sachversicherung 2027', ['6300'], 15330, undefined],
    ['Elektrizitätswerk Seeland AG, Schlussrechnung 2026', ['6400', '6460', '6500'], 6440, 'V81'],
    ['Papeterie Lindenhof, Kassenrollen, Rechnung 5583', ['6500'], 3990, 'V81'],
    ['Netzwerk Alpin AG, Festnetz, Rechnung 2026-11-4471', ['6510', '6500'], 21075, 'V81'],
    ['Tapfix AG, Kassensystem Jahreslizenz 2027', ['6570'], 55000, 'V81'],
    ['Druckerei am Bach GmbH, Flyer Wintersaison, Rechnung 5521', ['6600', '6640', '6500'], 12340, 'V81'],
  ];
  const lastWeekday = (() => {
    let d = iso(y, m, new Date(Date.UTC(y, m, 0)).getUTCDate());
    while ([0, 6].includes(new Date(`${d}T12:00:00Z`).getUTCDay())) d = addDays(d, -1);
    return d;
  })();
  addLine({ date: lastWeekday, party: 'Sammelauftrag E-Banking', msg: `Sammelauftrag 12 Zahlungen, Kreditoren ${mon}`, minor: -SAMMEL.reduce((n, p) => n + p[2], 0), text: `Sammelauftrag Kreditoren ${mon}`, plan: { kind: 'sammel', parts: SAMMEL } });
})();

// === the mockup's rows: the newest days ========================================================================
const BANK_PARTY = 'Bank Aarewald';
let payouts = []; // { date, net, parts:[{kind, amountMinor, vat, description}], payoutId }
const docRows = [];
const dunRows = [];
const vatFilings = [];

if (FIXTURE === 'uebersicht') {
  const rows = uebersichtRows();
  const map = remapper(rows.filter((r) => r.kind !== 'vat').map((r) => r.date));
  // The mockup lists newest first, and within a day by counterparty; `order` runs the reverse (the sweep reverses it).
  const ordered = [...rows].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.cp < b.cp ? 1 : a.cp > b.cp ? -1 : 0));
  ordered.forEach((r, i) => {
    const date = r.kind === 'vat' ? MOCK_DAYS[Math.min(1, MOCK_DAYS.length - 1)] : map(r.date);
    if (r.kind === 'out' || r.kind === 'in') {
      const vatOnly = String(r.acc) === '1171';
      const plan = r.src === 'rule'
        ? { kind: 'rule', rule: r.cp === BANK_PARTY ? `${BANK_PARTY}, Spesen` : r.cp, acc: [r.acc], tax: r.vat || undefined }
        : { kind: 'accounts', acc: [r.acc], tax: r.vat || undefined, ...(vatOnly ? { vatOnly } : {}) };
      addLine({ date, order: i, party: r.cp, msg: r.msg, minor: r.amt, cur: r.cur, text: r.text, plan });
    } else if (r.kind === 'po') {
      payouts.push({ date, order: i, net: r.amt, nParts: r.parts, payoutId: r.text.split(' ').pop(), text: r.text, msg: r.msg });
    } else if (r.kind === 'doc') {
      docRows.push({ date, order: i, party: r.cp, minor: r.amt, acc: r.acc, file: r.file });
    } else if (r.kind === 'dun') {
      dunRows.push({ ...r, order: i });
    } else if (r.kind === 'vat') {
      vatFilings.push({ date, order: i, period: r.text.replace('MWST ', '') });
    }
  });
} else {
  const L = offenLines();
  const map = remapper(L.map((l) => l.date));
  const ordered = [...L].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  ordered.forEach((l, i) => {
    const date = map(l.date);
    const parts = l.steps.flatMap((s) => s.parts);
    if (l.payout) {
      const members = l.steps.slice(1).flatMap((s, si) => s.parts.map((p) => ({ step: si, ...p })));
      payouts.push({
        date, order: i, net: l.amt, nParts: l.nParts, payoutId: l.ref, text: l.text, msg: l.msg, beleg: l.beleg,
        members: members.map((p) => ({
          kind: p.step === 0 ? 'sale' : p.step === 1 ? (p.note.startsWith('Transaktionen') ? 'processing_fee' : 'service_fee') : 'third_party_payout',
          gross: p.g, vat: p.vat, description: p.note,
        })),
      });
      return;
    }
    if (l.src === 'item') {
      addLine({ date, order: i, party: l.party, msg: l.msg, minor: l.amt, text: l.text, ref: l.ref, plan: { kind: 'open_item', invoice: { customer: l.party, minor: l.amt, title: 'Massanfertigung Werkbank und Regale', number: l.rule } } });
      return;
    }
    // A line of several steps (the mockup's Cloudhost: "Abo Server", "Kommission") names each leg by its step.
    const legs = l.steps.flatMap((st) => st.parts.map((p) => ({ acc: l.sign < 0 ? p.soll : p.haben, minor: p.g, tax: p.vat === 'none' || p.vat === 'ex' ? undefined : p.vat, ...(l.steps.length > 1 && st.nm ? { note: st.nm } : {}) })));
    const plan = l.src === 'rule'
      ? { kind: 'rule', rule: l.rule, acc: [legs[0].acc], tax: legs[0].tax }
      : { kind: 'accounts', legs, ...(l.fx ? { fxFirst: l.fx } : {}), ...(l.beleg ? { file: l.beleg } : {}) };
    addLine({ date, order: i, party: l.party, msg: l.msg, minor: l.amt, text: l.text, ref: l.ref, plan });
  });
  // The Belege, Mahnungen and MWST filings are the Übersicht mockup's (the Offen mockup has none of its own).
  const rows = uebersichtRows();
  const map2 = remapper(rows.filter((r) => r.kind !== 'vat').map((r) => r.date));
  rows.forEach((r, i) => {
    if (r.kind === 'doc') docRows.push({ date: map2(r.date), order: 100 + i, party: r.cp, minor: r.amt, acc: r.acc, file: r.file });
    if (r.kind === 'dun') dunRows.push({ ...r, order: 100 + i });
    if (r.kind === 'vat') vatFilings.push({ date: MOCK_DAYS[Math.min(1, MOCK_DAYS.length - 1)], order: 100 + i, period: r.text.replace('MWST ', '') });
  });
}
// MWST: the ESTV payment of the last quarter's return, booked to the VAT account only.
{
  const q = Math.floor((tm - 1) / 3);
  const lastQ = q === 0 ? `${ty - 1}-Q4` : `${ty}-Q${q}`;
  addLine({ date: MOCK_DAYS[Math.min(1, MOCK_DAYS.length - 1)], order: 50, party: 'Eidgenössische Steuerverwaltung ESTV', msg: `QR-Zahlung MWST-Abrechnung ${lastQ}, Referenz 26 04471 88213`, minor: -694720, text: `MWST-Zahlung ${lastQ}`, plan: { kind: 'accounts', acc: ['2200'], vatOnly: true } });
}
// Belege zuordnen: the line is booked (by the person, as the bank booked it), its receipt waits to be linked.
docRows.forEach((d) => {
  addLine({ date: d.date, order: d.order, party: d.party, msg: d.party === 'Codeloft Inc.' ? 'Kartenzahlung Codeloft Inc., USD 21.00' : `Lastschrift ${d.party}`, minor: d.minor, text: d.party, plan: { kind: 'booked', acc: [d.acc], tax: ['6210', '4000', '6510'].includes(String(d.acc)) ? 'V81' : undefined, file: d.file } });
});
// Auszahlungen: the payout's bank line.
payouts.forEach((p) => addLine({ date: p.date, order: p.order, party: 'Zahlfix', msg: p.msg, minor: p.net, text: p.text, plan: { kind: 'payout', payout: p } }));

// Only lines up to yesterday arrive; the feed in date order, and within a day in the drafting order.
const feed = lines.filter((l) => l.date < TODAY).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.order - b.order));

// --- the bank ---------------------------------------------------------------------------------------------------
function mod97(numeric) {
  let r = 0;
  for (const ch of numeric) r = (r * 10 + Number(ch)) % 97;
  return r;
}
const ibanOf = (n) => {
  const bban = `07788${String(n).padStart(12, '0')}`;
  return `CH${String(98 - mod97(`${bban}121700`)).padStart(2, '0')}${bban}`;
};
const money = (minor) => `${Math.floor(Math.abs(minor) / 100)}.${String(Math.abs(minor) % 100).padStart(2, '0')}`;
const xmlText = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
function camt053({ iban, currency, seq, date, opening, entries, prefix }) {
  const closing = opening + entries.reduce((n, e) => n + e.minor, 0);
  const bal = (code, minor) =>
    `<Bal><Tp><CdOrPrtry><Cd>${code}</Cd></CdOrPrtry></Tp><Amt Ccy="${currency}">${money(minor)}</Amt><CdtDbtInd>${minor < 0 ? 'DBIT' : 'CRDT'}</CdtDbtInd><Dt><Dt>${date}</Dt></Dt></Bal>`;
  const ntry = entries
    .map((e, k) => {
      const credit = e.minor >= 0;
      const ref = `${prefix}${date.slice(2).replace(/-/g, '')}${pad(seq, 3)}${pad(k + 1)}`;
      e.acctSvcrRef = ref;
      const party = credit ? 'Dbtr' : 'Cdtr';
      return (
        `<Ntry><Amt Ccy="${currency}">${money(e.minor)}</Amt><CdtDbtInd>${credit ? 'CRDT' : 'DBIT'}</CdtDbtInd><RvslInd>false</RvslInd>` +
        `<Sts><Cd>BOOK</Cd></Sts><BookgDt><Dt>${date}</Dt></BookgDt><ValDt><Dt>${date}</Dt></ValDt><AcctSvcrRef>${ref}</AcctSvcrRef>` +
        `<BkTxCd><Domn><Cd>PMNT</Cd><Fmly><Cd>${credit ? 'RCDT' : 'ICDT'}</Cd><SubFmlyCd>AUTT</SubFmlyCd></Fmly></Domn></BkTxCd>` +
        `<NtryDtls><TxDtls><Refs><AcctSvcrRef>${ref}1</AcctSvcrRef><EndToEndId>${xmlText(e.ref ?? 'NOTPROVIDED')}</EndToEndId></Refs>` +
        `<Amt Ccy="${currency}">${money(e.minor)}</Amt><CdtDbtInd>${credit ? 'CRDT' : 'DBIT'}</CdtDbtInd>` +
        `<RltdPties><${party}><Pty><Nm>${xmlText(e.party)}</Nm></Pty></${party}></RltdPties>` +
        `<RmtInf><Ustrd>${xmlText(e.msg)}</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>`
      );
    })
    .join('');
  const id = `${prefix}${date.replace(/-/g, '')}${pad(seq, 4)}`;
  return {
    closing,
    xml:
      `<?xml version="1.0" encoding="UTF-8"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt>` +
      `<GrpHdr><MsgId>${id}</MsgId><CreDtTm>${date}T23:30:00+01:00</CreDtTm></GrpHdr>` +
      `<Stmt><Id>${id}-S</Id><ElctrncSeqNb>${seq}</ElctrncSeqNb><CreDtTm>${date}T23:30:00+01:00</CreDtTm>` +
      `<FrToDt><FrDtTm>${date}T00:00:00+01:00</FrDtTm><ToDtTm>${date}T23:59:59+01:00</ToDtTm></FrToDt>` +
      `<Acct><Id><IBAN>${iban}</IBAN></Id><Ccy>${currency}</Ccy><Ownr><Nm>Seeblick Kaffee &amp; Technik GmbH</Nm></Ownr></Acct>` +
      bal('OPBD', opening) + bal('CLBD', closing) + ntry + `</Stmt></BkToCstmrStmt></Document>`,
  };
}
const firstDay = feed[0]?.date ?? TODAY;
setNow(addDays(firstDay, -1), 8 * 60);
const bankOf = (name, number, currency, ledger) => {
  const iban = ibanOf(number);
  const have = store.db.prepare('SELECT id FROM bank_account WHERE workspace_id = ? AND iban = ?').get(ws.id, iban);
  const id = have?.id ?? call('create_bank_account', { ...W, name, iban, currency, ledgerAccountId: ledger, idempotencyKey: `seed:d261:bank:${number}` }).bankAccountId;
  return { id, iban, currency, seq: 0, balance: currency === 'CHF' ? 8435020 : 1250000, prefix: currency === 'CHF' ? 'AW' : 'AE' };
};
const banks = { CHF: bankOf('Kontokorrent Bank Aarewald', 40261002, 'CHF', firstOf(['1020', '1021'])) };
if (feed.some((l) => l.cur === 'EUR')) {
  try {
    // The book's own Bankkonto in EUR (Fremdwährungskonto EUR on 1021); its statements carry on from its last number.
    const eur = store.db.prepare("SELECT id, iban FROM bank_account WHERE workspace_id = ? AND currency = 'EUR' ORDER BY rowid LIMIT 1").get(ws.id);
    if (eur !== undefined) {
      const last = store.db
        .prepare("SELECT electronic_seq_nb AS seq, closing_balance_minor AS closing FROM bank_statement WHERE workspace_id = ? AND bank_account_id = ? AND message_type = 'camt053' AND substr(from_date, 1, 4) = ? ORDER BY to_date DESC, rowid DESC LIMIT 1")
        .get(ws.id, eur.id, String(ty));
      banks.EUR = { id: eur.id, iban: eur.iban, currency: 'EUR', seq: Number.parseInt(last?.seq ?? '0', 10) || 0, balance: last?.closing ?? 1250000, prefix: 'AE' };
    }
  } catch (e) {
    notes.push(`EUR-Konto: ${String(e.message).slice(0, 200)}`);
  }
}

// --- the settlement sources: Zahlfix behind three tills, their booking templates and their feeds ------------------
// A payout's Vorschlag books EVERY open event of its source up to the line's day (payoutBreakdown.ts, the owner's
// answer of 19.11.2026), so two pending payouts of ONE source would each carry the other's sales too (the 12-part
// payout would list 20 and more). The business takes cards at three tills, each its own source: every pending
// payout then carries exactly its own parts. The person booked the November payout, so its sales are on the books.
const SYSTEMS = ['Ladenkasse', 'Onlineshop', 'Kaffeebar'];
const PROCESSOR = 'Zahlfix';
let settlementReady = false;
{
  let k = 0;
  lines.filter((l) => l.plan.kind === 'payout').sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)).forEach((l) => {
    l.plan.payout.system = l.plan.payout.byPerson ? SYSTEMS[0] : SYSTEMS[k++ % SYSTEMS.length];
  });
}
if (lines.some((l) => l.plan.kind === 'payout')) {
  // The processor's Durchlaufkonto: the book keeps none (the KMU chart has no 109x), so the person opens the mockup's.
  const [cNumber, cName] = FIXTURE === 'offen' ? ['1091', 'Durchlaufkonto Zahlfix'] : ['1090', 'Geldtransfer Zahlfix'];
  if (!chart.has(cNumber)) {
    const made = tryCall('create_account', { ...W, number: cNumber, name: cName, type: 'asset', idempotencyKey: `seed:d261:acc:${cNumber}` });
    const id = made?.account?.id ?? made?.accountId;
    if (id) {
      chart.set(cNumber, { id, number: cNumber, name: cName, type: 'asset' });
      numberOfId.set(id, cNumber);
      mappings.set(cNumber, `${cNumber} -> ${cNumber} ${cName} (opened: the book has no Durchlaufkonto)`);
    }
  }
  const clearing = acc(cNumber);
  const kinds = {
    sale: { action: 'book', accountId: acc(3400), taxCode: TAX.ust81 },
    refund: { action: 'book', accountId: acc(3400), taxCode: TAX.ust81 },
    processing_fee: { action: 'book', accountId: acc(FIXTURE === 'offen' ? 6300 : 6940), ...(TAX.vsti81 ? { taxCode: TAX.vsti81 } : {}) },
    service_fee: { action: 'book', accountId: acc(FIXTURE === 'offen' ? 6300 : 6940), ...(TAX.vsti81 ? { taxCode: TAX.vsti81 } : {}) },
    third_party_payout: { action: 'book', accountId: acc(2210) },
  };
  const used = [...new Set(lines.filter((l) => l.plan.kind === 'payout').map((l) => l.plan.payout.system))];
  settlementReady = used.every((system) => tryCall('set_settlement_template', { ...W, system, processor: PROCESSOR, clearingAccountId: clearing, kinds, idempotencyKey: `seed:d261:settlement-template:${system}` }) !== null);
}
/** The payout's members: the Offen mockup's own, else sales and one platform fee that explain its net exactly. */
function membersOf(p) {
  if (p.members) return p.members;
  const sales = Math.max(1, p.nParts - 2);
  const fee = Math.round(p.net * 0.0291);
  const gross = p.net + fee;
  const weights = Array.from({ length: sales }, (_, i) => 3 + ((i * 7) % 5));
  const total = weights.reduce((a, b) => a + b, 0);
  const out = weights.map((w, i) => ({ kind: 'sale', gross: Math.round((gross * w) / total / 5) * 5, vat: 'ust81', description: `Verkauf V-${2280 + i * 3}` }));
  out[0].gross += gross - out.reduce((a, s) => a + s.gross, 0);
  out.push({ kind: 'service_fee', gross: fee, vat: 'vsti81', description: 'Plattformgebühr' });
  return out;
}
const decimal = (minor) => (minor < 0 ? `-${money(minor)}` : money(minor));
function settlementFile(p, payoutDay) {
  const refs = { payoutId: p.payoutId };
  const events = membersOf(p).map((m, i) => {
    const sign = m.kind === 'sale' ? 1 : -1;
    const vat = m.vat === 'ust81' || m.vat === 'vsti81' || m.vat === 'vst81' ? Math.round((m.gross * 81) / 1081) : null;
    const day = addDays(payoutDay, -(1 + (i % 6)));
    return {
      id: `zf_${p.payoutId}_${i + 1}`, kind: m.kind, day, date: `${day}T10:00:00.000Z`, currency: 'CHF',
      amount: decimal(sign * m.gross), net: decimal(sign * (m.gross - (vat ?? 0))),
      vat: vat === null ? null : { code: 'MWST-8.1', rate: 8.1, amount: decimal(sign * vat) },
      description: m.description, refs,
    };
  });
  events.push({ id: `zf_${p.payoutId}`, kind: 'bank_payout', day: payoutDay, date: `${payoutDay}T06:00:00.000Z`, currency: 'CHF', amount: decimal(-p.net), net: decimal(-p.net), vat: null, description: 'Auszahlung auf das Bankkonto', refs });
  return { schema: 'till-settlement/v1', source: { system: p.system, processor: PROCESSOR }, currency: 'CHF', events };
}

// --- the Belege: one small document per named file, its bytes its own ----------------------------------------------
const files = new Map();
function fileIdOf(name, about) {
  if (files.has(name)) return files.get(name);
  const ext = name.split('.').pop().toLowerCase();
  const body = `%PDF-1.4\n% ${name}: ${about}\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n`;
  const mime = ext === 'csv' ? 'text/csv' : ext === 'jpg' ? 'image/jpeg' : 'application/pdf';
  const content = ext === 'csv' ? `Datum;Beschreibung;Betrag\n${about}\n` : body;
  const tries = [
    { filename: name, mime, contentBase64: Buffer.from(content, 'latin1').toString('base64') },
    { filename: name.replace(/\.[a-z]+$/i, '.pdf'), mime: 'application/pdf', contentBase64: Buffer.from(body, 'latin1').toString('base64') },
  ];
  for (const t of tries) {
    try {
      const f = call('files_upload', { ...W, title: name.replace(/\.[a-z]+$/i, '').replace(/[_-]/g, ' '), ...t, idempotencyKey: `seed:d261:file:${t.filename}` });
      const id = f.fileId ?? f.file?.id;
      files.set(name, id);
      return id;
    } catch (e) {
      notes.push(`files_upload ${t.filename}: ${String(e.message).slice(0, 160)}`);
    }
  }
  return undefined;
}

// --- the person's preliminaries: the dial asks for everything the agent drafts -------------------------------------
for (const capability of ['post', 'pay', 'dun', 'send', 'vat-file', 'close-period']) {
  tryCall('set_agent_dial', { ...W, capability, level: 'ask', idempotencyKey: `seed:d261:dial:${capability}` });
}

// --- the Mahnungen: invoices and the letters already issued, on their own dates ------------------------------------
const contacts = new Map();
function customerOf(name) {
  if (contacts.has(name)) return contacts.get(name);
  const found = store.db.prepare("SELECT id FROM contact WHERE workspace_id = ? AND name = ? LIMIT 1").get(ws.id, name)?.id;
  const id = found ?? call('create_contact', { ...W, partyRole: 'customer', name, address: { street: 'Bahnhofstrasse', houseNo: String(10 + contacts.size), zip: '3270', city: 'Aarberg', country: 'CH' }, email: `buchhaltung@${name.toLowerCase().replace(/[^a-z]+/g, '-').replace(/^-|-$/g, '')}.example`, idempotencyKey: `seed:d261:contact:${name}` }).contact.id;
  contacts.set(name, id);
  return id;
}
function issuedInvoice({ customer, grossMinor, date, dueDate, title, key }) {
  setNow(date, 8 * 60);
  const net = Math.round((grossMinor * 1000) / 1081);
  const doc = call('create_document', { ...W, type: 'invoice', contactId: customerOf(customer), currency: 'CHF', dueDate, lines: [{ description: title, unitPriceMinor: net, ...(TAX.ust81 ? { taxCode: TAX.ust81 } : {}) }], idempotencyKey: `seed:d261:invoice:${key}` });
  const id = doc.document.id;
  call('issue_invoice', { ...W, invoiceId: id, idempotencyKey: `seed:d261:issue:${key}` });
  return id;
}
/**
 * The person opens a soft-closed month for back-dated work and closes it again after (the demo book soft-closes each
 * month on the 28th): the late invoices of the dunning rows were issued in September and October. A hard-sealed
 * month (a filed MWST quarter) stays shut, and its work is left out with a note.
 */
function inOpenedMonths(dates, work) {
  const lockOf = store.db.prepare('SELECT kind FROM period_lock WHERE workspace_id = ? AND period = ?');
  const months = [...new Set(dates.map((d) => d.slice(0, 7)))].filter((m) => lockOf.get(ws.id, m)?.kind === 'soft');
  months.forEach((m) => {
    setNow(`${m}-28`, 17 * 60);
    call('reopen_month', { ...W, period: m, idempotencyKey: `seed:d261:reopen:${m}` });
  });
  work();
  months.forEach((m) => {
    setNow(`${m}-28`, 18 * 60);
    call('close_month', { ...W, period: m, idempotencyKey: `seed:d261:close:${m}` });
  });
}
const D_ISSUE = MOCK_DAYS[Math.max(0, MOCK_DAYS.length - 2)];
const D_PROPOSE = MOCK_DAYS[MOCK_DAYS.length - 1];
const dunPlan = { issueRun: null, proposeRun: null };
if (dunRows.length > 0) {
  // Each invoice is overdue by the mockup's days on its run day: Café Rosengarten and Kita Sonnenschein go out with
  // the run issued on D_ISSUE (Kita's second letter, its first issued 10 days after the due date), Hotel Bergsonne,
  // Coiffure Belle Mèche and Weinbau Rebhalde (its third letter) wait in the run proposed on D_PROPOSE.
  const plans = dunRows.map((r) => {
    const runDay = r.level === 2 || r.cp === 'Café Rosengarten' ? D_ISSUE : D_PROPOSE;
    const overdue = r.level === 3 ? 60 : r.overdue;
    const due = addDays(runDay, -overdue);
    const issued = r.level === 3 ? addDays(due, -3) : addDays(due, -30);
    return { r, runDay, due, issued };
  });
  const earlier = [];
  const earlierDays = plans.flatMap(({ r, due, issued }) => [issued, ...Array.from({ length: r.level - 1 }, (_, k) => addDays(due, k === 0 ? 10 : 30))]);
  inOpenedMonths(earlierDays, () => {
  plans.forEach(({ r, due, issued }) => {
    issuedInvoice({ customer: r.cp, grossMinor: r.amt, date: issued, dueDate: due, title: r.cp.startsWith('Hotel') ? 'Kaffeemaschinen-Wartung und Ersatzteile' : r.cp.startsWith('Weinbau') ? 'Apéro Hoffest, Kaffee und Gebäck' : 'Bürokaffee-Abo, Lieferungen', key: `dun:${r.cp}` });
    for (let lvl = 1; lvl < r.level; lvl += 1) earlier.push(addDays(due, lvl === 1 ? 10 : 30));
  });
  // The earlier letters, issued on their own days (the levels below the mockup's).
  [...new Set(earlier)].sort().forEach((day) => {
    setNow(day, 9 * 60);
    const run = tryCall('propose_dunning_run', { ...W, asOf: day, idempotencyKey: `seed:d261:dun-propose:${day}` });
    if (run?.runId) tryCall('issue_dunning_run', { ...W, runId: run.runId, confirmed: true, idempotencyKey: `seed:d261:dun-issue:${day}` });
  });
  });
}
// Offen: Schreinerei Brunner & Söhne AG pays its invoice.
for (const l of feed.filter((x) => x.plan.kind === 'open_item')) {
  const inv = l.plan.invoice;
  l.plan.documentId = issuedInvoice({ customer: inv.customer, grossMinor: inv.minor, date: addDays(l.date, -30), dueDate: addDays(l.date, -1), title: inv.title, key: `item:${inv.number}` });
}

// --- the day loop: settlement files, statements, the person's bookings, then the agent's Vorschläge in order ------
const drafted = [];
const failed = [];
const rules = new Map();
const days = [...new Set([...feed.map((l) => l.date), ...MOCK_DAYS])].sort();
const actsOn = (date) => acts.filter((a) => a.date === date).sort((a, b) => a.order - b.order);

// The acts that are not bank lines, each on its day and at its place in the order.
if (dunRows.length > 0) {
  acts.push({ date: D_ISSUE, order: 900, label: 'Mahnlauf ausgestellt', run: () => {
    const run = tryCall('propose_dunning_run', { ...W, asOf: D_ISSUE, idempotencyKey: `seed:d261:dun-propose:${D_ISSUE}` });
    if (run?.runId) {
      tryCall('issue_dunning_run', { ...W, runId: run.runId, confirmed: true, idempotencyKey: `seed:d261:dun-issue:${D_ISSUE}` });
      dunPlan.issueRun = run.runId;
    }
  } });
  acts.push({ date: D_PROPOSE, order: -1, label: 'Mahnlauf vorgeschlagen', run: () => {
    const run = tryCall('propose_dunning_run', { ...W, asOf: D_PROPOSE, idempotencyKey: `seed:d261:dun-propose:${D_PROPOSE}` });
    dunPlan.proposeRun = run?.runId ?? null;
  } });
  acts.push({ date: D_PROPOSE, order: 0, agent: true, label: 'Mahnungen senden', run: () => {
    if (dunPlan.issueRun === null) return failed.push('send_dunning_run: no issued run');
    const res = agentCall('send_dunning_run', { ...W, runId: dunPlan.issueRun, idempotencyKey: `seed:d261:dun-send:${D_ISSUE}` });
    if (res.drafted === true) drafted.push({ tool: 'send_dunning_run', date: D_PROPOSE });
    else failed.push(`send_dunning_run: ${JSON.stringify(res).slice(0, 200)}`);
  } });
}
acts.push({ date: MOCK_DAYS[0], order: -2, label: 'MWST-Periode', run: () => {
  const q = Math.floor((tm - 1) / 3);
  const period = q === 0 ? `${ty - 1}-Q4` : `${ty}-Q${q}`;
  tryCall('checklist_start', { ...W, templateId: 'vat_period', period, idempotencyKey: `seed:d261:checklist:${period}` });
} });
// The mockup's two filings (2026-Q1, 2026-Q2) are filed in the demo book already (seed-demo-rich files every quarter
// that ended four months ago), so the agent proposes the one quarter still open: the last ended one, whose
// MWST-Periode checklist runs above.
const LAST_QUARTER = (() => {
  const q = Math.floor((tm - 1) / 3);
  return q === 0 ? `${ty - 1}-Q4` : `${ty}-Q${q}`;
})();
if (vatFilings.length > 0) {
  const v = vatFilings[vatFilings.length - 1];
  acts.push({ date: v.date, order: v.order, agent: true, label: `vat_mark_filed ${LAST_QUARTER}`, run: () => {
    const res = agentCall('vat_mark_filed', { ...W, period: LAST_QUARTER, idempotencyKey: `seed:d261:vat-filed:${LAST_QUARTER}` });
    if (res.drafted === true) drafted.push({ tool: 'vat_mark_filed', date: v.date, period: LAST_QUARTER });
    else failed.push(`vat_mark_filed ${LAST_QUARTER}: ${JSON.stringify(res).slice(0, 200)}`);
  } });
}

/** The Buchungsregel a person saved for this counterparty (D162 pins it), made from the first line it books. */
function ruleFor(l, bankTxnId) {
  const accountId = firstOf(l.plan.acc) ?? acc(l.plan.acc[0]);
  // A rule named after its account names the book's account ("Hausbank auf 6900"), never the mockup's number.
  const label = l.plan.rule.replace(/ auf \d{4}$/, ` auf ${numberOfId.get(accountId)}`);
  if (rules.has(label)) return rules.get(label);
  const legs = (tax) => [{ accountId, ...(tax ? { taxCode: tax } : {}), amount: { kind: 'rest' } }];
  let res = tryCall('set_bank_standard', { ...W, bankTxnId, label, legs: legs(taxOf(l.plan.tax)), idempotencyKey: `seed:d261:rule:${label}` });
  if (res === null) res = tryCall('set_bank_standard', { ...W, bankTxnId, label, legs: legs(undefined), idempotencyKey: `seed:d261:rule:${label}:plain` });
  const id = res?.standard?.id;
  rules.set(label, id);
  return id;
}
const accountsOf = (l) => {
  if (l.plan.legs) return l.plan.legs.map((g, i) => ({ accountId: acc(g.acc), amountMinor: g.minor, ...(g.note ? { description: g.note } : {}), ...(taxOf(g.tax) ? { taxCode: taxOf(g.tax) } : {}), ...(i === 0 && l.plan.fxFirst ? { fx: l.plan.fxFirst } : {}) }));
  if (l.plan.kind === 'sammel') return l.plan.parts.map(([description, accs, amountMinor, tax]) => ({ accountId: firstOf(accs) ?? acc(accs[0]), amountMinor, description, ...(taxOf(tax) ? { taxCode: taxOf(tax) } : {}) }));
  const raw = l.plan.taxRaw ? codeOf(l.plan.taxRaw) : taxOf(l.plan.tax);
  return [{ accountId: firstOf(l.plan.acc) ?? acc(l.plan.acc[0]), amountMinor: Math.abs(l.minor), ...(raw ? { taxCode: raw } : {}), ...(l.plan.usd ? { fx: { currency: 'USD', amountMinor: l.plan.usd } } : {}) }];
};
const withoutFx = (legs) => legs.map(({ fx, ...rest }) => rest);
const withoutTax = (legs) => legs.map(({ fx, taxCode, ...rest }) => rest);

function draftLine(l, n) {
  const bankTxnId = l.txn;
  const base = { ...W, bankTxnId, text: l.text, idempotencyKey: `seed:d261:v:${l.date}:${n}` };
  const done = (res, how) => {
    if (res.drafted === true) {
      drafted.push({ tool: 'book_bank_line', date: l.date, party: l.party, minor: l.minor, how });
      return true;
    }
    return false;
  };
  const p = l.plan;
  if (p.kind === 'payout') {
    const inbox = handleRest('list_bank_inbox', { ...W, bankTxnId, status: 'all' }, person).body;
    const proposal = inbox?.lines?.[0]?.proposal;
    if (proposal?.target?.settlement && p.payout.byPerson) {
      // The person books it as proposed, then keeps it as the source's payout rule.
      const booked = tryCall('book_bank_line', { ...base, target: proposal.target, idempotencyKey: `${base.idempotencyKey}:person` });
      if (booked !== null) tryCall('set_bank_standard', { ...W, fromBankTxnId: bankTxnId, outcome: 'payout', label: 'Vorlage Auszahlung Zahlfix', idempotencyKey: 'seed:d261:payout-rule' });
      return;
    }
    if (proposal?.target?.settlement) {
      const res = agentCall('book_bank_line', { ...base, target: proposal.target, ...(p.payout.beleg ? { attach: [{ fileId: fileIdOf(p.payout.beleg, `${p.payout.payoutId}, ${money(l.minor)}`) }] } : {}) });
      if (done(res, `payout ${proposal.target.legs?.length} legs`)) return;
      failed.push(`${l.date} ${l.party} payout: ${JSON.stringify(res).slice(0, 240)}`);
    } else {
      failed.push(`${l.date} ${l.party}: no payout proposal (${proposal?.reasonCode ?? 'none'})`);
    }
    return;
  }
  if (p.kind === 'open_item') {
    const res = agentCall('book_bank_line', { ...base, target: { kind: 'open_item', documentId: p.documentId } });
    if (!done(res, 'open_item')) failed.push(`${l.date} ${l.party} open_item: ${JSON.stringify(res).slice(0, 240)}`);
    return;
  }
  if (p.kind === 'rule') {
    const standardId = ruleFor(l, bankTxnId);
    if (standardId !== undefined) {
      const res = agentCall('book_bank_line', { ...base, target: { kind: 'rule', standardId, asks: {} }, idempotencyKey: `${base.idempotencyKey}:rule` });
      if (done(res, 'rule')) {
        if (p.stale) {
          // The person edits the rule after the proposal, so approving it refuses vorschlag_stale.
          const row = store.db.prepare('SELECT * FROM bank_standard WHERE id = ?').get(standardId);
          tryCall('set_bank_standard', { ...W, bankTxnId, label: row.label, legs: JSON.parse(row.legs_json).map((g) => ({ ...g, accountId: firstOf(['6503', '6570']) })), idempotencyKey: `seed:d261:rule-edit:${p.rule}` });
        }
        return;
      }
    }
  }
  const legs = accountsOf(l);
  const hasFx = legs.some((g) => g.fx);
  const fileId = p.file ? fileIdOf(p.file, `${l.party}, ${money(l.minor)}, ${l.date}`) : undefined;
  const tries = [
    { target: { kind: 'accounts', legs, ...(hasFx ? { acknowledgeFx: true } : {}) }, ...(fileId ? { attach: [{ fileId }] } : {}) },
    { target: { kind: 'accounts', legs: withoutFx(legs) }, ...(fileId ? { attach: [{ fileId }] } : {}) },
    { target: { kind: 'accounts', legs: withoutTax(legs) } },
  ];
  for (const [i, t] of tries.entries()) {
    const res = agentCall('book_bank_line', { ...base, ...t, idempotencyKey: `${base.idempotencyKey}:${i}` });
    if (done(res, ['accounts', 'accounts without USD', 'accounts without VAT or Beleg'][i])) return;
    if (i === tries.length - 1) failed.push(`${l.date} ${l.party}: ${JSON.stringify(res).slice(0, 240)}`);
  }
}

let n = 0;
const sweep = [];
const D_SWEEP = MOCK_DAYS[MOCK_DAYS.length - 1];
function runStep(s) {
  n += 1;
  if (s.act) return s.act.run();
  const l = s.line;
  if (!l.txn) return failed.push(`${l.date} ${l.party}: no bank line`);
  if (l.plan.kind === 'booked') {
    const fileId = fileIdOf(l.plan.file, `${l.party}, ${money(l.minor)}, ${l.date}`);
    if (fileId === undefined) return undefined;
    const res = agentCall('files_link', { ...W, fileId, entityKind: 'bank_txn', entityId: l.txn, idempotencyKey: `seed:d261:link:${l.plan.file}` });
    if (res.drafted === true) drafted.push({ tool: 'files_link', date: l.date, party: l.party, minor: l.minor });
    else failed.push(`files_link ${l.plan.file}: ${JSON.stringify(res).slice(0, 240)}`);
    return undefined;
  }
  return draftLine(l, n);
}
for (const date of days) {
  // 05:00 the processor's settlement for a payout paid out today; 06:00 the day's statement per Bankkonto.
  if (settlementReady) {
    for (const l of feed.filter((x) => x.date === date && x.plan.kind === 'payout')) {
      setNow(date, 5 * 60);
      tryCall('import_settlement', { ...W, settlement: settlementFile(l.plan.payout, addDays(date, -1)), idempotencyKey: `seed:d261:settlement:${l.plan.payout.payoutId}` });
    }
  }
  const today = feed.filter((l) => l.date === date);
  for (const [cur, bank] of Object.entries(banks)) {
    const entries = today.filter((l) => l.cur === cur);
    if (entries.length === 0) continue;
    setNow(date, 6 * 60);
    bank.seq += 1;
    const stmt = camt053({ iban: bank.iban, currency: cur, seq: bank.seq, date, opening: bank.balance, entries, prefix: bank.prefix });
    const before = new Set(store.db.prepare('SELECT id FROM bank_txn WHERE workspace_id = ? AND bank_account_id = ?').all(ws.id, bank.id).map((r) => r.id));
    call('import_camt', { ...W, bankAccountId: bank.id, xml: stmt.xml, idempotencyKey: `seed:d261:camt-${cur}-${date}` });
    bank.balance = stmt.closing;
    const fresh = store.db.prepare('SELECT id FROM bank_txn WHERE workspace_id = ? AND bank_account_id = ? ORDER BY rowid').all(ws.id, bank.id).map((r) => r.id).filter((id) => !before.has(id));
    if (fresh.length === entries.length) entries.forEach((l, i) => (l.txn = fresh[i]));
    else entries.forEach((l) => (l.txn = store.db.prepare('SELECT t.id FROM bank_txn t WHERE t.workspace_id = ? AND t.bank_account_id = ? AND t.booking_date = ? AND t.amount_minor = ? ORDER BY t.rowid').all(ws.id, bank.id, date, Math.abs(l.minor)).map((r) => r.id).find((id) => !today.some((o) => o !== l && o.txn === id))));
  }
  // 06:30 the person books the lines whose receipt is still missing, as the bank booked them.
  for (const l of today.filter((x) => x.plan.kind === 'booked' && x.txn)) {
    setNow(date, 6 * 60 + 30);
    tryCall('book_bank_line', { ...W, bankTxnId: l.txn, text: l.text, target: { kind: 'accounts', legs: accountsOf(l) }, idempotencyKey: `seed:d261:booked:${l.date}:${l.party}:${l.minor}` });
  }
  // From 07:00 the person's own steps of the day (a payout booked by hand, the dunning runs, the MWST-Periode), one
  // minute apart; the agent's Vorschläge wait for its sweep below.
  const steps = [
    ...today.filter((l) => l.plan.kind !== 'booked' || l.plan.file).map((l) => ({ date, order: l.order, line: l, agent: !(l.plan.kind === 'payout' && l.plan.payout.byPerson) })),
    ...actsOn(date).map((a) => ({ date, order: a.order, act: a, agent: a.agent === true })),
  ].sort((a, b) => a.order - b.order);
  let minute = 7 * 60;
  for (const s of steps) {
    if (s.agent) {
      sweep.push(s);
      continue;
    }
    setNow(date, minute);
    minute += 1;
    runStep(s);
  }
}
// The agent's sweep on the last morning: list_drafted_actions lists the pending Vorschläge oldest first (created_at
// ASC, id ASC, and the card keeps that order), so the agent drafts the newest line first and the card opens on the
// first days of December, newest first; a line's row shows the line's own date (lineFacts), whatever day it was
// drafted on. If the list ever turns newest first, reverse this sort.
sweep.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.order - a.order));
sweep.forEach((s, i) => {
  setNow(D_SWEEP, 8 * 60 + i);
  runStep(s);
});
setNow(TODAY, 7 * 60 + 30);

// --- the proof: the Vorschläge as list_drafted_actions lists them, grouped as the Übersicht card groups them -------
const VAT_NUMBERS = new Set(['1170', '1171', '1176', '2200', '2201']);
function groupOf(item) {
  const tool = item.actionTool;
  const p = item.payload ?? {};
  if (tool === 'book_settlement_payout') return 'Auszahlungen';
  if (['book_bank_line', 'ignore_bank_line', 'confirm_match', 'create_entry_for_txn'].includes(tool)) {
    const t = p.target ?? {};
    if (t.kind === 'accounts' && t.settlement && typeof t.settlement.system === 'string') return 'Auszahlungen';
    if (t.kind === 'accounts' && Array.isArray(t.legs) && t.legs.length > 0 && t.legs.every((g) => VAT_NUMBERS.has(numberOfId.get(g.accountId) ?? ''))) return 'MWST';
    return (item.lineFacts?.amountMinor ?? 0) < 0 ? 'Ausgaben' : 'Einnahmen';
  }
  if (['attach_receipt', 'files_link', 'files_new_version'].includes(tool)) return 'Belege zuordnen';
  if (['propose_dunning_run', 'issue_dunning_run', 'send_dunning_run', 'discard_dunning_run', 'dunning_fee_reverse'].includes(tool)) return 'Mahnungen';
  if (tool === 'vat_mark_filed') return 'MWST';
  return 'Übrige';
}
const listed = handleRest('list_drafted_actions', { ...W, status: 'pending' }, person).body;
const items = listed.items ?? listed.actions ?? [];
const groups = new Map();
for (const it of items) {
  const g = groupOf(it);
  if (!groups.has(g)) groups.set(g, []);
  groups.get(g).push(it);
}
const dateOf = (it) => it.lineFacts?.date ?? it.createdAt?.slice(0, 10) ?? '';
const fileName = (it) => store.db.prepare('SELECT filename FROM stored_file WHERE id = ?').get(it.payload?.fileId)?.filename;
const linkedLine = (it) => (it.payload?.entityKind === 'bank_txn' ? handleRest('list_bank_inbox', { ...W, bankTxnId: it.payload.entityId, status: 'all' }, person).body?.lines?.[0] : undefined);
const whoOf = (it) => it.lineFacts?.counterparty ?? (it.payload?.fileId ? `${linkedLine(it)?.counterparty?.name ?? it.payload.entityId}: ${fileName(it) ?? ''}` : it.payload?.period ?? it.actionTool);
const amountOf = (it) => {
  const f = it.lineFacts ?? linkedLine(it);
  return f ? `${f.currency} ${(f.amountMinor / 100).toFixed(2)}` : '';
};
console.log(`d261-stress: fixture ${FIXTURE}, ${feed.length} bank lines on ${new Set(feed.map((l) => l.date)).size} days, ${drafted.length} Vorschläge drafted, ${items.length} pending in all`);
for (const g of ['Ausgaben', 'Einnahmen', 'Auszahlungen', 'Belege zuordnen', 'Mahnungen', 'MWST', 'Übrige']) {
  const rows = groups.get(g) ?? [];
  console.log(`  [d261] ${g}: ${rows.length}`);
  for (const it of rows.slice(0, 8)) {
    const parts = it.payload?.target?.settlement ? `, ${it.payload.target.legs?.length ?? 0} parts` : '';
    console.log(`  [d261]    ${dateOf(it)}  ${String(whoOf(it)).slice(0, 48).padEnd(48)}  ${amountOf(it)}  (${it.actionTool}${parts})`);
  }
}
for (const queueId of ['dunning_run', 'checklist_items_due']) {
  const q = handleRest('attention_list', { ...W, queueId, limit: 50 }, person).body;
  const its = q.items ?? [];
  console.log(`  [d261] Pendenzen ${queueId}: ${its.length}`);
  for (const it of its.slice(0, 5)) console.log(`  [d261]    ${it.since ?? ''}  ${it.titleKey} ${JSON.stringify(it.titleParams ?? {}).slice(0, 80)} ${JSON.stringify(it.subtitleParams ?? {}).slice(0, 80)}`);
}
console.log(`  [d261] accounts: ${[...mappings.values()].join('; ')}`);
console.log(`  [d261] VAT codes: ${Object.entries(TAX).map(([k, v]) => `${k} -> ${v ?? 'none'}`).join(', ')}`);
for (const f of failed.slice(0, 20)) console.log(`  [d261] not drafted: ${f}`);
for (const f of notes.slice(0, 20)) console.log(`  [d261] note: ${f}`);
store.close();

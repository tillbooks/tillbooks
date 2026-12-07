/**
 * D261: the rows of the two mockups the owner picked on 03.12.2026, as data for `d261-stress.mjs`.
 *
 *   - `uebersichtRows()`: `docs/planning/artifacts/ui-pass-0312/areas/uebersicht.js`, functions `base(0)` and `extra()`,
 *     ported line for line (the same names, texts, amounts and the same seeded generator for the customer payments);
 *   - `offenLines()`: `docs/planning/artifacts/ui-pass-0312/areas/offen.js`, `LINES`, with the payout's net computed
 *     exactly as the mockup computes it.
 *
 * SYNTHETIC BY CONSTRUCTION: the mockups' book (Atelier Feldmann GmbH) is invented, every name, reference and amount.
 * Dates are the mockups' own (ISO); the seed remaps them into the first days of December.
 */

const pad = (n) => String(n).padStart(2, '0');
const day = (d, m) => `2026-${pad(m)}-${pad(d)}`;
const rnd = (x) => (x < 0 ? -Math.round(-x - 1e-9) : Math.round(x + 1e-9));
const chf = (m) => `${Math.floor(Math.abs(m) / 100)}.${pad(Math.abs(m) % 100)}`;
const seed = (s) => () => {
  s = (s * 1103515245 + 12345) % 2147483648;
  return s / 2147483648;
};

/** The accounts the Übersicht mockup names (its own chart; the seed maps each number onto the demo book's). */
export const UEBERSICHT_ACCOUNTS = {
  1020: 'Bank Aarewald Kontokorrent', 1090: 'Geldtransfer Zahlfix', 1100: 'Forderungen aus Lieferungen und Leistungen',
  1171: 'Vorsteuer auf Investitionen und übrigem Betriebsaufwand', 2200: 'Geschuldete MWST (Umsatzsteuer)',
  4000: 'Materialaufwand Holz und Beschläge', 6000: 'Mietzins Geschäftsräume', 6210: 'Treibstoff',
  6300: 'Sachversicherungen, Abgaben, Gebühren, Bewilligungen', 6510: 'Telefon, Internet und Mobilfunk',
  6570: 'Informatik, Software und Lizenzen', 6940: 'Bankspesen',
};

function mk(kind, date, cp, msg, acc, amt, o = {}) {
  const row = { kind, date, cp, msg, acc, amt, cur: o.cur ?? 'CHF', src: o.src ?? 'agent', vat: o.vat ?? '', text: o.text ?? cp, parts: o.parts ?? 0, file: o.file ?? '' };
  // Beyond the mockup's own fields: the USD a card payment states, a Mahnung's level and days overdue.
  for (const k of ['usd', 'level', 'overdue']) if (o[k] !== undefined) row[k] = o[k];
  return row;
}

/** `base(0)` of the Übersicht mockup: November and the first days of December. */
function base() {
  const R = [];
  const mon = 'November';
  [['Figwerk Design Inc.', 1500, 8947, 2, 11], ['Notiva Labs Inc.', 1000, 8951, 6, 11], ['Codeloft Inc.', 2100, 8949, 9, 11], ['Pixelbahn Ltd.', 1200, 8938, 12, 11], ['Mailwerk Inc.', 2900, 8956, 15, 11], ['Schriftfabrik Inc.', 800, 8944, 18, 11], ['Cloudhafen GmbH', 0, 2490, 20, 11], ['Kalenderwerk AG', 0, 950, 23, 11], ['Tabellenhaus Inc.', 1900, 8961, 26, 11], ['Figwerk Design Inc.', 1500, 8972, 2, 12], ['Notiva Labs Inc.', 1000, 8969, 1, 12], ['Codeloft Inc.', 2100, 8958, 30, 11]].forEach((x) => {
    const chfR = x[1] ? rnd((x[1] * x[2]) / 10000) : x[2];
    R.push(mk('out', day(x[3], x[4]), x[0], `Kartenzahlung ${x[0]}${x[1] ? `, USD ${chf(x[1])}, Kurs 0.${x[2]}` : ''}`, 6570, -chfR, { src: 'rule', text: `${x[0]}, Abo ${mon}`, ...(x[1] ? { usd: x[1] } : {}) }));
  });
  [[`Kontoführung ${mon}`, 500, 30, 11], ['Spesen Auslandzahlung', 150, 4, 11], ['Spesen Auslandzahlung', 150, 13, 11], ['Spesen Auslandzahlung', 150, 27, 11], ['Gebühr Kartenzahlung Ausland', 95, 2, 11], ['Gebühr Kartenzahlung Ausland', 95, 15, 11], ['Gebühr Kartenzahlung Ausland', 95, 2, 12]].forEach((x) => {
    R.push(mk('out', day(x[2], x[3]), 'Bank Aarewald', x[0], 6940, -x[1], { src: 'rule', text: x[0] }));
  });
  [['Liegenschaften Brunnmatt AG', 'Dauerauftrag Miete Werkstatt', 245000, 2, 11], ['Garagen Lindenhof GmbH', 'Dauerauftrag Parkplatz 14', 12000, 2, 11], ['Liegenschaften Brunnmatt AG', 'Dauerauftrag Miete Werkstatt', 245000, 1, 12], ['Garagen Lindenhof GmbH', 'Dauerauftrag Parkplatz 14', 12000, 1, 12]].forEach((x) => {
    R.push(mk('out', day(x[3], x[4]), x[0], x[1], 6000, -x[2], { src: 'rule', text: x[1].replace('Dauerauftrag ', '') }));
  });
  [['Versicherung Brunnenhof AG', 'Betriebshaftpflicht 2027, Police 40-118.552', 128460, 16, 11], ['Gebäudeversicherung Kanton', 'Prämie Werkstattgebäude 2027', 23040, 10, 11], ['Einwohnergemeinde Muristalden', 'Bewilligung Reklametafel Bernstrasse', 15000, 19, 11], ['Strassenverkehrsamt', 'Verkehrssteuer Lieferwagen BE 41 822', 41200, 24, 11], ['Versicherung Brunnenhof AG', 'Sachversicherung Werkzeug und Maschinen', 8640, 27, 11]].forEach((x) => {
    R.push(mk('out', day(x[3], x[4]), x[0], x[1], 6300, -x[2], { text: x[1] }));
  });
  [['Tankstelle Moosmatt', 8420, 5, 11], ['Tankstelle Brückfeld', 6590, 9, 11], ['Tankstelle Moosmatt', 9255, 12, 11], ['Ladepark Aarwil', 2340, 17, 11], ['Tankstelle Moosmatt', 7710, 21, 11], ['Tankstelle Brückfeld', 8815, 25, 11], ['Tankstelle Moosmatt', 10380, 1, 12]].forEach((x) => {
    R.push(mk('out', day(x[2], x[3]), x[0], `Kartenzahlung ${x[0]}`, 6210, -x[1], { vat: 'V81', text: 'Treibstoff Lieferwagen' }));
  });
  [['Netzwerk Alpin AG', `Internet Werkstatt ${mon}`, 8900, 5, 11], ['Mobilnetz Seeland', `Mobilabo Feldmann ${mon}`, 4590, 8, 11], ['Mobilnetz Seeland', `Mobilabo Gerber ${mon}`, 4590, 8, 11], ['Netzwerk Alpin AG', `Festnetz Büro ${mon}`, 3900, 2, 12]].forEach((x) => {
    R.push(mk('out', day(x[3], x[4]), x[0], `Lastschrift ${x[1]}`, 6510, -x[2], { src: 'rule', vat: 'V81', text: x[1] }));
  });
  [['Holzhandel Emmental AG', 'Rechnung HE-88213, Eiche massiv', 182050, 11, 11], ['Holzhandel Emmental AG', 'Rechnung HE-88340, Dreischichtplatten', 94300, 20, 11], ['Beschläge Kunz AG', 'Rechnung 4471, Topfbänder und Auszüge', 38640, 24, 11], ['Holzhandel Emmental AG', 'Rechnung HE-88502, Nussbaum Furnier', 251075, 1, 12]].forEach((x) => {
    R.push(mk('out', day(x[3], x[4]), x[0], `Zahlung ${x[1]}`, 4000, -x[2], { vat: 'V81', text: x[1] }));
  });
  [['Bundesamt für Zoll und Grenzsicherheit', 'Einfuhrsteuer Veranlagung 26-114 882', 31240, 14, 11], ['Bundesamt für Zoll und Grenzsicherheit', 'Einfuhrsteuer Veranlagung 26-118 015', 8715, 28, 11]].forEach((x) => {
    R.push(mk('out', day(x[3], x[4]), x[0], x[1], 1171, -x[2], { text: x[1] }));
  });
  const CUS = ['Schreinerei Huber GmbH', 'Praxis Dr. Lehmann-Zürcher', 'Bäckerei Moser AG', 'Immobilien Talgut AG', 'Café Rosengarten', 'Wohnbaugenossenschaft Sonnenhalde', 'Gemeinde Aarwil', 'Architekturbüro Steiner & Partner AG', 'Hotel Bergsonne Wengiboden', 'Kita Sonnenschein GmbH', 'Weinbau Rebhalde', 'Zahnarztpraxis Dr. Imhof', 'Coiffure Belle Mèche', 'Velowerkstatt Flink GmbH'];
  const r = seed(31);
  for (let i = 0; i < 21; i += 1) {
    const c = CUS[(i * 5) % CUS.length];
    const a = Math.round((48000 + r() * 1790000) / 5) * 5;
    const nr = 380 + i;
    // `D(2 + (i * 29) % 30, 11)`: the 31st of November is the 1st of December, as the mockup's day count has it.
    const dd = 2 + ((i * 29) % 30);
    R.push(mk('in', dd > 30 ? day(dd - 30, 12) : day(dd, 11), c, `Gutschrift QR-Referenz RE-2026-0${nr}`, 1100, a, { text: `Zahlung RE-2026-0${nr}` }));
  }
  R.push(mk('in', day(19, 11), 'Holzbau Schwarzwald GmbH', 'SEPA-Gutschrift, Rechnung RE-2026-0405', 1100, 185000, { cur: 'EUR', text: 'Zahlung RE-2026-0405' }));
  return R;
}

/** `extra()` of the Übersicht mockup: the payouts, the Belege, the Mahnungen and the MWST filings. */
function extra() {
  return [
    mk('po', day(18, 11), 'Zahlfix', 'Auszahlung PO-55790, 8 Teile', 1090, 110280, { src: 'rule', parts: 8, text: 'Auszahlung Zahlfix PO-55790' }),
    mk('po', day(25, 11), 'Zahlfix', 'Auszahlung PO-55812, 12 Teile', 1090, 218435, { src: 'rule', parts: 12, text: 'Auszahlung Zahlfix PO-55812' }),
    mk('po', day(2, 12), 'Zahlfix', 'Auszahlung PO-55834, 5 Teile', 1090, 64310, { src: 'rule', parts: 5, text: 'Auszahlung Zahlfix PO-55834' }),
    mk('doc', day(12, 11), 'Tankstelle Moosmatt', 'Quittung_Moosmatt_1211.jpg', 6210, -9255, { file: 'Quittung_Moosmatt_1211.jpg' }),
    mk('doc', day(11, 11), 'Holzhandel Emmental AG', 'Rechnung_HE-88213.pdf', 4000, -182050, { file: 'Rechnung_HE-88213.pdf' }),
    mk('doc', day(5, 11), 'Netzwerk Alpin AG', 'Netzwerk_Alpin_November.pdf', 6510, -8900, { file: 'Netzwerk_Alpin_November.pdf' }),
    mk('doc', day(16, 11), 'Versicherung Brunnenhof AG', 'Police_Betriebshaftpflicht_2027.pdf', 6300, -128460, { file: 'Police_Betriebshaftpflicht_2027.pdf' }),
    mk('doc', day(24, 11), 'Beschläge Kunz AG', 'Lieferschein_4471.pdf', 4000, -38640, { file: 'Lieferschein_4471.pdf' }),
    mk('doc', day(9, 11), 'Codeloft Inc.', 'receipt_CL-2291.pdf', 6570, -1879, { file: 'receipt_CL-2291.pdf' }),
    mk('doc', day(2, 11), 'Garagen Lindenhof GmbH', 'Parkplatz_14_November.pdf', 6000, -12000, { file: 'Parkplatz_14_November.pdf' }),
    mk('dun', day(1, 12), 'Café Rosengarten', '1. Mahnung, RE-2026-0371, fällig seit 14 Tagen', 1100, 124000, { level: 1, overdue: 14 }),
    mk('dun', day(1, 12), 'Kita Sonnenschein GmbH', '2. Mahnung, RE-2026-0352, fällig seit 32 Tagen', 1100, 86500, { level: 2, overdue: 32 }),
    mk('dun', day(2, 12), 'Hotel Bergsonne Wengiboden', '1. Mahnung, RE-2026-0366, fällig seit 10 Tagen', 1100, 412050, { level: 1, overdue: 10 }),
    mk('dun', day(2, 12), 'Coiffure Belle Mèche', '1. Mahnung, RE-2026-0369, fällig seit 10 Tagen', 1100, 18900, { level: 1, overdue: 10 }),
    mk('dun', day(3, 12), 'Weinbau Rebhalde', '3. Mahnung, RE-2026-0331, fällig seit 61 Tagen', 1100, 235000, { level: 3, overdue: 61 }),
    mk('vat', day(31, 5), 'ESTV', 'MWST-Abrechnung 2026-Q1, als eingereicht markieren', 2200, -681235, { text: 'MWST 2026-Q1' }),
    mk('vat', day(31, 8), 'ESTV', 'MWST-Abrechnung 2026-Q2, als eingereicht markieren', 2200, -710490, { text: 'MWST 2026-Q2' }),
  ];
}

/** Every row of the Übersicht mockup (`base(0).concat(extra())`), with the extra fields the seed reads. */
export function uebersichtRows() {
  return base().concat(extra());
}

/** The accounts the Offen mockup names (its own chart). */
export const OFFEN_ACCOUNTS = {
  1020: 'Bankkonto', 1091: 'Durchlaufkonto Zahlfix', 1100: 'Forderungen aus Lieferungen und Leistungen',
  1170: 'Vorsteuer auf Material, Waren, Dienstleistungen', 1171: 'Vorsteuer auf Investitionen und übrigem Betriebsaufwand',
  2200: 'Geschuldete MWST (Umsatzsteuer)', 2210: 'Sonstige kurzfristige Verbindlichkeiten gegenüber Dritten',
  3400: 'Dienstleistungserlöse Kurse und Werkstatt', 6000: 'Raumaufwand Miete Atelier',
  6300: 'Sachversicherungen, Abgaben, Gebühren, Bewilligungen', 6500: 'Büromaterial, Drucksachen, Fachliteratur',
  6510: 'Telefon, Internet, Porto', 6570: 'Informatik, Software und Lizenzen', 6940: 'Bankspesen und Kommissionen',
};

const P = (note, soll, haben, g, vat) => ({ note, soll, haben, g, vat });

/** `LINES` of the Offen mockup: the bank lines of Atelier Feldmann GmbH, newest first. */
export function offenLines() {
  const LINES = [
    { id: 'cw', date: day(1, 12), party: 'Cloudhost Ltd', msg: 'Kartenzahlung USD 36.10, Dublin, Abo Dezember', fx: { currency: 'USD', amountMinor: 3610 }, ref: '2026113000417741', beleg: 'cloudhost-invoice-2026-12.pdf', text: 'Zahlung mit Karte am POS', src: 'agent', sign: -1,
      steps: [{ nm: 'Abo Server', parts: [P('', 6570, 1020, 3018, 'none')] }, { nm: 'Kommission', parts: [P('', 6940, 1020, 37, 'ex')] }] },
    { id: 'zf', date: day(28, 11), party: 'Zahlfix', msg: 'Auszahlung PO-55812, Abrechnung 18.11. bis 25.11.', ref: 'PO-55812', beleg: 'zahlfix-abrechnung-po-55812.csv', text: 'Zahlfix, Auszahlung PO-55812', src: 'rule', rule: 'Vorlage Auszahlung Zahlfix', payout: true, sign: 1,
      steps: [
        { nm: 'Auszahlung', parts: [] },
        { nm: 'Verkäufe', parts: [P('V-2291 Kurs Aquarell', 1091, 3400, 45000, 'ust81'), P('V-2293 Workshop Linoldruck', 1091, 3400, 32400, 'ust81'), P('V-2298 Gutschein', 1091, 3400, 21600, 'ust81'),
          P('V-2301 Kurs Keramik Abend', 1091, 3400, 18900, 'ust81'), P('V-2304 Werkstatt Wochenende', 1091, 3400, 54000, 'ust81'), P('V-2306 Material Set', 1091, 3400, 9650, 'ust81')] },
        { nm: 'Gebühren', parts: [P('Plattformgebühr November', 6300, 1091, 2970, 'vsti81'), P('Transaktionen, 6 Zahlungen', 6300, 1091, 1335, 'vsti81'), P('Auszahlungsgebühr', 6300, 1091, 495, 'vsti81')] },
        { nm: 'Weitergeleitet', parts: [P('an Partnerin Studio Linde', 2210, 1091, 10480, 'none'), P('an Partner Holzwerk Brunner', 2210, 1091, 6240, 'none')] },
      ] },
    { id: 'bm', date: day(27, 11), party: 'Schreinerei Brunner & Söhne AG', msg: 'QR-Zahlung Rechnung R-2026-118, Referenz ...11804', ref: '210000000003139471430011804', text: 'Brunner & Söhne, Rechnung R-2026-118', src: 'item', rule: 'Rechnung R-2026-118', sign: 1,
      steps: [{ nm: 'Zahlung', parts: [P('', 1020, 1100, 486000, 'none')] }] },
    { id: 'na', date: day(26, 11), party: 'Netzwerk Aare AG', msg: 'Lastschrift Rechnung 2026-11-4471, Glasfaser Business', ref: '2026-11-4471', beleg: 'netzwerk-aare-2026-11-4471.pdf', text: 'Netzwerk Aare, Internet November', src: 'rule', rule: 'Netzwerk Aare auf 6510', sign: -1,
      steps: [{ nm: 'Internet', parts: [P('', 6510, 1020, 8990, 'vst81')] }] },
    { id: 'ig', date: day(25, 11), party: 'Immobilien Gerber AG', msg: 'Dauerauftrag Miete Atelier Dezember 2026', ref: 'DA-0042', text: 'Miete Atelier Dezember', src: 'rule', rule: 'Miete Atelier auf 6000', sign: -1,
      steps: [{ nm: 'Miete', parts: [P('', 6000, 1020, 240000, 'ex')] }] },
    { id: 'vs', date: day(24, 11), party: 'Versicherungsgenossenschaft Seeland', msg: 'Prämie Inventar- und Betriebshaftpflicht 2027', ref: '88-104-552', beleg: 'police-88-104-552-praemie-2027.pdf', text: 'Versicherung Inventar 2027', src: 'agent', sign: -1,
      steps: [{ nm: 'Prämie', parts: [P('', 6300, 1020, 128400, 'ex')] }] },
    { id: 'pl', date: day(21, 11), party: 'Papeterie Lindenhof', msg: 'Kartenzahlung Bern, 21.11. 14:22', ref: '2026112100147741', text: 'Papeterie Lindenhof, Büromaterial', src: 'agent', sign: -1,
      steps: [{ nm: 'Einkauf', parts: [P('', 6500, 1020, 8640, 'vst81')] }] },
    { id: 'hb', date: day(20, 11), party: 'Hausbank', msg: 'Kontoführung Oktober 2026, Paket KMU', ref: 'KF-2026-10', text: 'Hausbank, Kontoführung Oktober', src: 'rule', rule: 'Hausbank auf 6940', sign: -1,
      steps: [{ nm: 'Bankspesen', parts: [P('', 6940, 1020, 1200, 'ex')] }] },
    { id: 'db', date: day(19, 11), party: 'Druckerei am Bach GmbH', msg: 'QR-Zahlung Rechnung 5521, Kursprogramm Winter', ref: '5521', beleg: 'druckerei-am-bach-5521.pdf', text: 'Druckerei am Bach, Kursprogramm', src: 'agent', sign: -1,
      steps: [{ nm: 'Drucksachen', parts: [P('', 6500, 1020, 64250, 'vst81')] }] },
  ];
  const sum = (st) => st.parts.reduce((a, p) => a + p.g, 0);
  for (const L of LINES) {
    if (L.payout) {
      // The Auszahlung is what is left of the sales after fees and forwarded money, to the Rappen.
      const net = sum(L.steps[1]) - sum(L.steps[2]) - sum(L.steps[3]);
      L.steps[0].parts = [P('Gutschrift auf dem Bankkonto', 1020, 1091, net, 'none')];
    }
    L.amt = L.sign * (L.payout ? sum(L.steps[0]) : L.steps.reduce((a, s) => a + sum(s), 0));
    L.nParts = L.steps.reduce((a, s) => a + s.parts.length, 0);
  }
  return LINES;
}

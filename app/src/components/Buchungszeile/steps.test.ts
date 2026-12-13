/**
 * The UI pilot's step model (round 3, pick B): a payout read as its steps, a booking through a Durchlaufkonto, the
 * step an opened booking starts at, names once, the bank's text in words.
 *
 * SYNTHETIC BY CONSTRUCTION: an invented processor, invented accounts and amounts.
 */
import { describe, expect, it } from 'vitest';

import { NamesOnce, captionsPerLeg, draftedSteps, foldVatParts, inputTaxCodeFor, legCount, memberNote, partCount, readableBankText, startStep, stepGross, stepSide, stepTaxCode, stepVat, throughSteps, type BookingPart, type TargetLeg } from './steps';

/** A payout of 842.15: three sales with stated VAT, two fees with stated Vorsteuer, one transfer, and the clearing rest. */
const LEGS: TargetLeg[] = [
  { accountId: 'a3400', amountMinor: 45_000, taxCode: 'UST81', taxAmountMinor: 3_372 },
  { accountId: 'a3400', amountMinor: 32_400, taxCode: 'UST81', taxAmountMinor: 2_428 },
  { accountId: 'a3400', amountMinor: 21_600, taxCode: 'UST81', taxAmountMinor: 1_619 },
  { accountId: 'a6941', amountMinor: -2_970, taxCode: 'VSTI81', taxAmountMinor: 223 },
  { accountId: 'a6941', amountMinor: -1_335, taxCode: 'VSTI81', taxAmountMinor: 100 },
  { accountId: 'a2210', amountMinor: -10_480 },
];
const EVENTS = [
  { kind: 'sale', amountMinor: 45_000, vatMinor: 3_372, invoiceNumber: 'V-2291' },
  { kind: 'sale', amountMinor: 32_400, vatMinor: 2_428, invoiceNumber: 'V-2293' },
  { kind: 'sale', amountMinor: 21_600, vatMinor: 1_619, invoiceNumber: 'V-2298' },
  { kind: 'platform_fee', amountMinor: -2_970, vatMinor: 223 },
  { kind: 'transaction_fee', amountMinor: -1_335, vatMinor: 100 },
  { kind: 'third_party_payout', amountMinor: -10_480, vatMinor: null },
];

describe('throughSteps: a payout as the steps a person books', () => {
  const steps = throughSteps({ legs: LEGS, bankId: 'a1020', viaId: 'a1091', lineMinor: 84_215, events: EVENTS, vatAccountFor: (side) => (side === 'credit' ? 'a2200' : 'a1171') });

  it('side-by-side 6: each member part carries the member it books (kind and day), its name when no invoice is stated', () => {
    const dated = throughSteps({ legs: LEGS, bankId: 'a1020', viaId: 'a1091', lineMinor: 84_215, events: EVENTS.map((e) => ({ ...e, day: '2026-11-13' })) });
    const fee = dated.flatMap((s) => s.parts).find((p) => p.index === 3);
    expect(fee?.note).toBeNull();
    expect(fee?.member).toEqual({ kind: 'fees', day: '2026-11-13' });
  });

  it('payout member text: a part is named by its invoice and the processor\'s text (`lines.part_names = text`, the default)', () => {
    const worded = EVENTS.map((e, i) => ({ ...e, day: '2026-11-16', description: i === 0 ? 'Kurs Aquarell' : i === 3 ? 'Plattformgebühr November' : null }));
    const parts = throughSteps({ legs: LEGS, bankId: 'a1020', viaId: 'a1091', lineMinor: 84_215, events: worded }).flatMap((s) => s.parts);
    expect(parts.find((p) => p.index === 0)?.note).toBe('V-2291 Kurs Aquarell');
    expect(parts.find((p) => p.index === 1)?.note).toBe('V-2293');
    expect(parts.find((p) => p.index === 3)?.note).toBe('Plattformgebühr November');
    // Neither an invoice nor a text: no note, so the host falls back to the kind and day ("Gebühr 16.11.").
    const transaction = parts.find((p) => p.index === 4);
    expect(transaction?.note).toBeNull();
    expect(transaction?.member).toEqual({ kind: 'fees', day: '2026-11-16' });
  });

  it('`lines.part_names = kind`: the invoice only, as before the feed carried text', () => {
    const worded = EVENTS.map((e) => ({ ...e, description: 'Kurs Aquarell' }));
    const parts = throughSteps({ legs: LEGS, bankId: 'a1020', viaId: 'a1091', lineMinor: 84_215, events: worded, partNames: 'kind' }).flatMap((s) => s.parts);
    expect(parts.find((p) => p.index === 0)?.note).toBe('V-2291');
    expect(parts.find((p) => p.index === 3)?.note).toBeNull();
  });

  it('the payout first (Bank an Durchlaufkonto), then sales, fees and what was passed on', () => {
    expect(steps.map((s) => s.kind)).toEqual(['payout', 'sales', 'fees', 'transfers']);
    expect(steps[0]?.parts).toEqual([expect.objectContaining({ debitId: 'a1020', creditId: 'a1091', grossMinor: 84_215, vatMinor: null })]);
  });

  it('each member against the clearing account on its own side, with its stated VAT and its invoice', () => {
    const sales = steps[1];
    expect(sales?.parts.map((p) => [p.debitId, p.creditId, p.grossMinor, p.vatMinor, p.vatAccountId, p.note])).toEqual([
      ['a1091', 'a3400', 45_000, 3_372, 'a2200', 'V-2291'],
      ['a1091', 'a3400', 32_400, 2_428, 'a2200', 'V-2293'],
      ['a1091', 'a3400', 21_600, 1_619, 'a2200', 'V-2298'],
    ]);
    expect(steps[2]?.parts.map((p) => [p.debitId, p.creditId, p.grossMinor, p.vatAccountId])).toEqual([
      ['a6941', 'a1091', 2_970, 'a1171'],
      ['a6941', 'a1091', 1_335, 'a1171'],
    ]);
    expect(steps[3]?.parts.map((p) => [p.debitId, p.creditId, p.grossMinor, p.vatMinor])).toEqual([['a2210', 'a1091', 10_480, null]]);
  });

  it('the pairs add up to the entry the engine posts: the clearing balance is the line minus the members', () => {
    // Clearing account: credit 842.15 for the payout, debit 990.00 for the sales, credit 43.05 + 104.80 for the rest.
    const clearing = steps.flatMap((s) => s.parts).reduce((sum, p) => sum + (p.creditId === 'a1091' ? p.grossMinor : 0) - (p.debitId === 'a1091' ? p.grossMinor : 0), 0);
    const members = LEGS.reduce((sum, l) => sum + l.amountMinor, 0);
    expect(clearing).toBe(84_215 - members);
    expect(stepGross(steps[1] as never)).toBe(99_000);
    expect(stepVat(steps[1] as never)).toBe(7_419);
    expect(stepSide(steps[1] as never, 'credit')).toBe('a3400');
    expect(stepSide(steps[1] as never, 'debit')).toBe('a1091');
    expect(stepTaxCode(steps[1] as never)).toBe('UST81');
  });

  it('the clearing leg itself is no part', () => {
    const withRest = throughSteps({ legs: [...LEGS, { accountId: 'a1091', amountMinor: 500 }], bankId: 'a1020', viaId: 'a1091', lineMinor: 84_715, events: EVENTS });
    expect(withRest.flatMap((s) => s.parts).some((p) => p.debitId === 'a1091' && p.creditId === 'a1091')).toBe(false);
    expect(withRest.flatMap((s) => s.parts)).toHaveLength(7);
  });

  it('every part is read only in unit 1 (a payout\'s parts get their fields with the engine support of unit 2)', () => {
    expect(steps.flatMap((s) => s.parts).every((p) => p.edit === null)).toBe(true);
  });

  it('counts every leg the step "Alle" shows (each VAT share its own leg)', () => {
    expect(legCount(steps)).toBe(1 + 3 * 2 + 2 * 2 + 1);
  });

  it('D261: counts every part for "Alle n" in two rows (a VAT share is its part\'s code, never a part)', () => {
    expect(partCount(steps)).toBe(1 + 3 + 2 + 1);
  });

  it('without the composition every member is one step after the payout', () => {
    const plain = throughSteps({ legs: LEGS, bankId: 'a1020', viaId: 'a1091', lineMinor: 84_215, events: null });
    expect(plain.map((s) => s.kind)).toEqual(['payout', 'other']);
    expect(plain[1]?.parts).toHaveLength(6);
  });

  it('without a clearing account each leg pairs with the bank, one step', () => {
    const flat = throughSteps({ legs: LEGS, bankId: 'a1020', viaId: null, lineMinor: 84_215, events: null });
    expect(flat).toHaveLength(1);
    expect(flat[0]?.parts[0]).toMatchObject({ debitId: 'a1020', creditId: 'a3400' });
    expect(flat[0]?.parts[3]).toMatchObject({ debitId: 'a6941', creditId: 'a1020' });
  });

  it('money out through a Durchlaufkonto: the Durchlaufkonto against the bank, the legs against it', () => {
    const out = throughSteps({ legs: [{ accountId: 'a6500', amountMinor: 1_000 }], bankId: 'a1020', viaId: 'a1099', lineMinor: -1_000, events: null, firstKind: 'booking' });
    expect(out.map((s) => s.kind)).toEqual(['booking', 'booking']);
    expect(out[0]?.parts[0]).toMatchObject({ debitId: 'a1099', creditId: 'a1020' });
    expect(out[1]?.parts[0]).toMatchObject({ debitId: 'a6500', creditId: 'a1099' });
  });
});

describe('startStep (`lines.multi_start`)', () => {
  const steps = throughSteps({ legs: LEGS, bankId: 'a1020', viaId: 'a1091', lineMinor: 84_215, events: EVENTS });
  it('first_with_fields: the first step with a field, else the first member step after the payout', () => {
    expect(startStep(steps, 'first_with_fields')).toBe(1);
    const edited = steps.map((s, i) => (i === 2 ? { ...s, parts: s.parts.map((p) => ({ ...p, edit: 'debit' as const })) } : s));
    expect(startStep(edited, 'first_with_fields')).toBe(2);
  });
  it('all: the step "Alle"; one step: that step', () => {
    expect(startStep(steps, 'all')).toBe('all');
    expect(startStep([steps[0] as never], 'all')).toBe(0);
  });
});

describe('NamesOnce (`lines.account_names`)', () => {
  it('once: the name the first time, the number after', () => {
    const names = new NamesOnce(false);
    expect([names.full('a1091'), names.full('a3400'), names.full('a1091'), names.full(null)]).toEqual([true, true, false, false]);
  });
  it('always: the name every time', () => {
    const names = new NamesOnce(true);
    expect([names.full('a1091'), names.full('a1091')]).toEqual([true, true]);
  });
});

describe('readableBankText (`lines.bank_text = clean`)', () => {
  it('a message in capitals reads in words; codes and short abbreviations stay', () => {
    expect(readableBankText('KONTOFÜHRUNG OKTOBER 2026 PAKET KMU', 'Hausbank')).toBe('Kontoführung Oktober 2026 Paket KMU');
    expect(readableBankText('LSV NETZWERK AARE AG RECHNUNG 2026-11-4471 GLASFASER BUSINESS', 'Netzwerk Aare AG')).toBe('LSV Rechnung 2026-11-4471 Glasfaser Business');
  });
  it('side-by-side 7: the counterparty is dropped whatever the punctuation between its words', () => {
    expect(readableBankText('KARTE 4413 CLOUDWERK INC SAN FRANCISCO US USD 24.00', 'Cloudwerk Inc.')).toBe('Karte 4413 San Francisco US USD 24.00');
    expect(readableBankText('GUTSCHRIFT MUSTER TREUHAND GMBH, OLTEN', 'Muster Treuhand GmbH')).toBe('Gutschrift, Olten');
  });

  it('the counterparty is dropped, whitespace collapses, a mixed-case message stays as written', () => {
    expect(readableBankText('Zahlfix   Auszahlung PO-55812,  Abrechnung', 'Zahlfix')).toBe('Auszahlung PO-55812, Abrechnung');
  });
});

describe('memberNote (`lines.part_names`)', () => {
  it('joins the invoice and the text, either alone, none when both are missing or blank', () => {
    expect(memberNote({ invoiceNumber: 'V-2291', description: 'Kurs Aquarell' })).toBe('V-2291 Kurs Aquarell');
    expect(memberNote({ invoiceNumber: null, description: '  Kurs   Aquarell ' })).toBe('Kurs Aquarell');
    expect(memberNote({ invoiceNumber: 'V-2291', description: '   ' })).toBe('V-2291');
    expect(memberNote({ invoiceNumber: null, description: null })).toBeNull();
    expect(memberNote({})).toBeNull();
  });

  it('never says the invoice twice when the text already starts with it', () => {
    expect(memberNote({ invoiceNumber: 'V-2291', description: 'V-2291 Kurs Aquarell' })).toBe('V-2291 Kurs Aquarell');
    expect(memberNote({ invoiceNumber: 'V-2291', description: 'V-2291' })).toBe('V-2291');
    // A longer number that merely starts with the invoice is another document: the invoice still leads.
    expect(memberNote({ invoiceNumber: 'V-2291', description: 'V-22910 Kurs Aquarell' })).toBe('V-2291 V-22910 Kurs Aquarell');
  });

  it('`kind` keeps the invoice only', () => {
    expect(memberNote({ invoiceNumber: 'V-2291', description: 'Kurs Aquarell' }, 'kind')).toBe('V-2291');
    expect(memberNote({ invoiceNumber: null, description: 'Kurs Aquarell' }, 'kind')).toBeNull();
  });
});

describe('draftedSteps (D261 fix 2): an agent draft of several legs, read off the draft', () => {
  const CODES = [
    { code: 'VM81', kind: 'input_material', rateBp: 810, formLine: '400' },
    { code: 'VI81', kind: 'input_invest', rateBp: 810, formLine: '405' },
    { code: 'VM26', kind: 'input_material', rateBp: 260, formLine: '400' },
    { code: 'U81', kind: 'output', rateBp: 810, formLine: '302' },
  ];
  const isVat = (id: string) => id === 'a1170' || id === 'a1171';
  const codeFor = (vatId: string, vat: number, net: number) => inputTaxCodeFor(CODES, vatId === 'a1170' ? '1170' : vatId === 'a1171' ? '1171' : null, vat, net);

  it('a Sammelauftrag: each creditor payment its own step, named by its own words, with its own VAT', () => {
    const legs = [
      { accountId: 'a4200', amountMinor: 10_810, taxCode: 'VM81', description: 'Kaffeerösterei Beispiel AG, KB-101' },
      { accountId: 'a4200', amountMinor: 5_130, taxCode: 'VM26', description: 'Milchhof Muster, MM-77' },
      { accountId: 'a6500', amountMinor: 2_000, taxCode: null, description: '  Bürobedarf  Test GmbH,\n BT-9 ' },
    ];
    const captions = captionsPerLeg(legs, [null, { tax: 810, vatAccount: 'a1170' }, { tax: 130, vatAccount: 'a1170' }, null]);
    const steps = draftedSteps({ legs, bankId: 'a1020', lineMinor: -17_940, captions, isVatAccount: isVat, codeFor });
    expect(steps.map((s) => s.name)).toEqual(['Kaffeerösterei Beispiel AG, KB-101', 'Milchhof Muster, MM-77', 'Bürobedarf Test GmbH, BT-9']);
    expect(steps.every((s) => s.parts.length === 1)).toBe(true);
    const [a, b, c] = steps.map((s) => s.parts[0] as BookingPart);
    expect([a?.debitId, a?.creditId, a?.grossMinor, a?.vatMinor, a?.taxCode, a?.vatAccountId]).toEqual(['a4200', 'a1020', 10_810, 810, 'VM81', 'a1170']);
    expect([b?.vatMinor, b?.taxCode]).toEqual([130, 'VM26']);
    expect([c?.vatMinor, c?.taxCode]).toEqual([null, null]);
    expect(steps.reduce((sum, s) => sum + stepGross(s), 0)).toBe(17_940);
  });

  it('a separate 1170 leg folds into its expense part with the code its rate names, never "Ohne MWST" beside it', () => {
    const legs = [
      { accountId: 'a4200', amountMinor: 10_000 },
      { accountId: 'a1170', amountMinor: 810 },
      { accountId: 'a6500', amountMinor: 2_000 },
    ];
    const steps = draftedSteps({ legs, bankId: 'a1020', lineMinor: -12_810, captions: null, isVatAccount: isVat, codeFor });
    expect(steps).toHaveLength(1);
    const parts = steps[0]?.parts ?? [];
    expect(parts.map((p) => [p.debitId, p.grossMinor, p.vatMinor, p.taxCode, p.vatAccountId])).toEqual([
      ['a4200', 10_810, 810, 'VM81', 'a1170'],
      ['a6500', 2_000, null, null, null],
    ]);
  });

  it('without words on every part it stays one step (no invented names)', () => {
    const legs = [
      { accountId: 'a4200', amountMinor: 1_000, description: 'Lieferant A, R-1' },
      { accountId: 'a6500', amountMinor: 500 },
    ];
    const steps = draftedSteps({ legs, bankId: 'a1020', lineMinor: -1_500, captions: null, isVatAccount: isVat });
    expect(steps).toHaveLength(1);
    expect(steps[0]?.name ?? null).toBeNull();
    expect(steps[0]?.parts.map((p) => p.note)).toEqual(['Lieferant A, R-1', null]);
  });
});

describe('captionsPerLeg, foldVatParts, inputTaxCodeFor (D261 fix 2)', () => {
  it('captionsPerLeg drops the bank line, keeps an equal list, matches taxed legs, else nothing', () => {
    const x = { tax: 1, vatAccount: 'v' };
    const legs = [{ taxCode: 'A' }, { taxCode: null }, { taxCode: 'B' }];
    expect(captionsPerLeg(legs, [null, x, null, x])).toEqual([x, null, x]);
    expect(captionsPerLeg(legs, [x, null, x])).toEqual([x, null, x]);
    expect(captionsPerLeg(legs, [x, x])).toEqual([x, null, x]);
    expect(captionsPerLeg(legs, [x])).toEqual([null, null, null]);
    expect(captionsPerLeg(legs, null)).toEqual([null, null, null]);
  });

  it('foldVatParts never folds a VAT line on the other side, nor into a VAT part, nor a coded one', () => {
    const p = (key: string, debitId: string, creditId: string, grossMinor: number, taxCode: string | null = null): BookingPart => ({ key, debitId, creditId, grossMinor, vatMinor: null, vatAccountId: null, taxCode, note: null, edit: null, index: null });
    const own = (x: BookingPart) => (x.debitId === 'bank' ? x.creditId : x.debitId);
    const isV = (id: string) => id === 'a1170';
    expect(foldVatParts([p('1', 'a4200', 'bank', 100), p('2', 'bank', 'a1170', 8)], own, isV)).toHaveLength(2);
    expect(foldVatParts([p('1', 'a1170', 'bank', 100), p('2', 'a1170', 'bank', 8)], own, isV)).toHaveLength(2);
    expect(foldVatParts([p('1', 'a4200', 'bank', 100), p('2', 'a1170', 'bank', 8, 'X')], own, isV)).toHaveLength(2);
    expect(foldVatParts([p('1', 'a4200', 'bank', 100), p('2', 'a1170', 'bank', 8)], own, isV)).toHaveLength(1);
  });

  it('inputTaxCodeFor reads the rate off the figures and prefers the Ziffer of the account', () => {
    const codes = [
      { code: 'VI81', kind: 'input_invest', rateBp: 810, formLine: '405' },
      { code: 'VM81', kind: 'input_material', rateBp: 810, formLine: '400' },
      { code: 'U81', kind: 'output', rateBp: 810 },
    ];
    expect(inputTaxCodeFor(codes, '1170', 810, 10_000)).toBe('VM81');
    expect(inputTaxCodeFor(codes, '1171', 810, 10_000)).toBe('VI81');
    expect(inputTaxCodeFor(codes, '2200', 810, 10_000)).toBe('VI81');
    expect(inputTaxCodeFor(codes, '1170', 380, 10_000)).toBeNull();
    expect(inputTaxCodeFor(codes, '1170', 0, 10_000)).toBeNull();
  });
});

describe('throughSteps: a part is matched to its own event (`eventId`), never to another of the same amount', () => {
  // Two sales of the same amount and VAT with different texts, the legs in the other order than the events.
  const legs: TargetLeg[] = [
    { accountId: 'a3400', amountMinor: 21_600, taxCode: 'UST81', taxAmountMinor: 1_619, eventId: 'ev_b' },
    { accountId: 'a3400', amountMinor: 21_600, taxCode: 'UST81', taxAmountMinor: 1_619, eventId: 'ev_a' },
    { accountId: 'a2210', amountMinor: -10_480 },
  ];
  const events = [
    { eventId: 'ev_a', kind: 'sale', amountMinor: 21_600, vatMinor: 1_619, description: 'Kurs Aquarell' },
    { eventId: 'ev_b', kind: 'sale', amountMinor: 21_600, vatMinor: 1_619, description: 'Kurs Linolschnitt' },
    { eventId: 'ev_t', kind: 'third_party_payout', amountMinor: -10_480, vatMinor: null },
  ];
  const notes = (ls: TargetLeg[], es: typeof events) =>
    throughSteps({ legs: ls, bankId: 'a1020', viaId: 'a1091', lineMinor: 32_720, events: es })
      .flatMap((s) => s.parts)
      .filter((p) => p.index !== null)
      .sort((x, y) => (x.index ?? 0) - (y.index ?? 0))
      .map((p) => p.note);

  it('each leg takes the event it names, whatever the order', () => {
    expect(notes(legs, events)).toEqual(['Kurs Linolschnitt', 'Kurs Aquarell', null]);
  });

  it('a leg naming an event the composition does not carry gets no event, never one of the same amount', () => {
    const outside = [{ ...legs[0]!, eventId: 'ev_open_elsewhere' }, legs[1]!];
    expect(notes(outside, events)).toEqual([null, 'Kurs Aquarell']);
  });

  it('a leg without an eventId (an older draft) still falls back to the amount, after the named legs took theirs', () => {
    const mixed = [{ ...legs[0]!, eventId: undefined }, legs[1]!];
    expect(notes(mixed, events)).toEqual(['Kurs Linolschnitt', 'Kurs Aquarell']);
  });
});

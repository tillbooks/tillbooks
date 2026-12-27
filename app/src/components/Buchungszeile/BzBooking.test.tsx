/**
 * UI pilot (round 3): the open booking read as steps, the step "Alle", the list and the statement, names once, the VAT
 * share as a % mark, the host's fields per part. SYNTHETIC BY CONSTRUCTION: an invented processor and chart.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';

import { I18nProvider } from '../../i18n';
import { TillClientProvider } from '../../lib/client-context';
import { TillClient } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { BzLookScope } from './Buchungszeile';
import { BZ_BOOKING_VIEW_DEFAULT, BzBooking, type BzBookingView } from './BzBooking';
import { draftedSteps, throughSteps, withPartEdits, type BookingPart, type BookingStep, type PartEdit, type TargetLeg } from './steps';

/**
 * D261: the suites below were written against the one-row booking (the step label column, the sum in the tab); they
 * state it as the person's `lines.open_layout = one_row`. The two-row default has its own suite at the end.
 */
let layout: 'two_rows' | 'one_row' = 'one_row';
const wrap = (node: ReactNode) => {
  const store = new PrefsStore(null, null, { useCache: false });
  store.seed('lines.open_layout', layout);
  return render(
    <TillClientProvider client={new TillClient(async () => ({ status: 200, body: { ok: true } }))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={store}>
            <BzLookScope>{node}</BzLookScope>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
};

const CHART: Record<string, { number: string; name: string }> = {
  a1020: { number: '1020', name: 'Bankguthaben' },
  a1091: { number: '1091', name: 'Durchlaufkonto Zahlungsdienste' },
  a3400: { number: '3400', name: 'Dienstleistungserlöse' },
  a6941: { number: '6941', name: 'Kommissionen Zahlungsdienste' },
  a2210: { number: '2210', name: 'Weiterzuleitende Partnergelder' },
  a2200: { number: '2200', name: 'Geschuldete MWST' },
  a6500: { number: '6500', name: 'Büromaterial' },
};
const accountOf = (id: string) => CHART[id];
const taxWords = (code: string | null) => (code === null ? 'Ohne MWST' : code);

const LEGS: TargetLeg[] = [
  { accountId: 'a3400', amountMinor: 45_000, taxCode: 'UST81', taxAmountMinor: 3_372 },
  { accountId: 'a3400', amountMinor: 32_400, taxCode: 'UST81', taxAmountMinor: 2_428 },
  { accountId: 'a6941', amountMinor: -2_970, taxCode: 'VSTI81', taxAmountMinor: 223 },
  { accountId: 'a2210', amountMinor: -10_480 },
];
const EVENTS = [
  { kind: 'sale', amountMinor: 45_000, vatMinor: 3_372, invoiceNumber: 'V-2291' },
  { kind: 'sale', amountMinor: 32_400, vatMinor: 2_428, invoiceNumber: 'V-2293' },
  { kind: 'platform_fee', amountMinor: -2_970, vatMinor: 223 },
  { kind: 'third_party_payout', amountMinor: -10_480, vatMinor: null },
];
const LINE = 45_000 + 32_400 - 2_970 - 10_480;
const PAYOUT = throughSteps({ legs: LEGS, bankId: 'a1020', viaId: 'a1091', lineMinor: LINE, events: EVENTS, vatAccountFor: (s) => (s === 'credit' ? 'a2200' : null) });

/** The look before 20.12.2026 (the first step with fields opens, "Alle" last): both are settings now. */
const BEFORE_20_12: Partial<BzBookingView> = { start: 'first_with_fields', allPlace: 'last' };

const booking = (view: Partial<BzBookingView> = {}, steps: readonly BookingStep[] = PAYOUT) =>
  wrap(<BzBooking steps={steps} currency="CHF" lineMinor={LINE} bankId="a1020" viaId="a1091" view={{ ...BZ_BOOKING_VIEW_DEFAULT, ...BEFORE_20_12, ...view }} accountOf={accountOf} taxWords={taxWords} />);

describe('steps: one step at a time, then "Alle"', () => {
  it('a tab per step with its sum, and a last tab "Alle" with the count of lines; the first member step is open', () => {
    booking();
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['1Auszahlung639.50', '2Verkäufe774.00', '3Gebühren29.70', '4Weitergeleitet104.80', 'Alle8 Zeilen']);
    expect(tabs[1]).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('table', { name: 'Buchung 2' })).toBeInTheDocument();
  });

  it('the step row: Soll an Haben, the code, the sum with its VAT share; then its parts with their invoice', () => {
    booking();
    const table = screen.getByRole('table', { name: 'Buchung 2' });
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Buchung 2', 'Soll', 'Haben', 'MWST', 'Betrag']);
    expect(table).toHaveTextContent('Verkäufe2 Teile');
    expect(table).toHaveTextContent('V-2291');
    expect(within(table).getAllByRole('img', { name: 'an' }).length).toBeGreaterThan(0);
  });

  it('an account\'s name shows once, its number after that (`lines.account_names = once`)', () => {
    booking();
    const table = screen.getByRole('table', { name: 'Buchung 2' });
    expect(table.textContent?.match(/Durchlaufkonto Zahlungsdienste/g)).toHaveLength(1);
    expect(table.textContent?.match(/Dienstleistungserlöse/g)).toHaveLength(1);
  });

  it('`lines.account_names = always` names it every time', () => {
    booking({ names: 'always' });
    const table = screen.getByRole('table', { name: 'Buchung 2' });
    expect(table.textContent?.match(/Durchlaufkonto Zahlungsdienste/g)).toHaveLength(3);
  });

  it('the VAT share as a % mark with its figure, its words on hover', () => {
    booking();
    const mark = screen.getAllByLabelText('MWST 58.00 auf 2200 Geschuldete MWST')[0] as HTMLElement;
    expect(mark).toHaveAttribute('data-vat-mark', 'pct');
    expect(mark).toHaveTextContent('58.00');
    // UI pilot unit 2: the %-mark is the shared glyph (icons/index.tsx PercentGlyph), never the text character.
    expect(mark.querySelector('.bzb-vat__pct svg')).not.toBeNull();
    expect(mark.textContent).not.toContain('%');
  });

  it('the arrow "an" is the shared glyph with its word as the name, never the text character', () => {
    booking();
    const an = screen.getAllByRole('img', { name: 'an' })[0] as HTMLElement;
    expect(an.querySelector('svg')).not.toBeNull();
    expect(an.textContent).toBe('');
  });

  it('`lines.vat_mark = hover` draws no mark, the figure carries the words', () => {
    booking({ vatMark: 'hover' });
    expect(document.querySelector('.bzb-vat')).toBeNull();
    expect(document.querySelector('[data-vat-mark="hover"]')).not.toBeNull();
  });

  it('a step once seen gets its check; "Alle" shows every step, lightly grouped', () => {
    booking();
    fireEvent.click(screen.getByRole('tab', { name: /Buchung 3/ }));
    expect(screen.getByRole('tab', { name: 'Buchung 2 Verkäufe, angesehen' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Alle Buchungen' }));
    const all = screen.getByRole('table', { name: 'Alle Buchungen' });
    expect(all.querySelectorAll('[data-group]')).toHaveLength(4);
    expect(all).toHaveTextContent('Gutschrift auf der Bank');
    expect(all.querySelectorAll('[data-part]')).toHaveLength(5);
  });

  it('`lines.multi_start = all` opens on "Alle"', () => {
    booking({ start: 'all' });
    expect(screen.getByRole('tab', { name: 'Alle Buchungen' })).toHaveAttribute('aria-selected', 'true');
  });

  it('20.12.2026: by default "Alle" is the first tab and opens; `lines.multi_all_place = last` and `lines.multi_start = first_with_fields` bring the old order back', () => {
    const { unmount } = wrap(<BzBooking steps={PAYOUT} currency="CHF" lineMinor={LINE} bankId="a1020" viaId="a1091" view={BZ_BOOKING_VIEW_DEFAULT} accountOf={accountOf} taxWords={taxWords} />);
    const tabs = screen.getAllByRole('tab');
    expect(tabs[0]).toHaveAccessibleName('Alle Buchungen');
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
    // The arrow keys follow the drawn order: right from "Alle" is Buchung 1, left wraps to the last step.
    fireEvent.keyDown(tabs[0] as HTMLElement, { key: 'ArrowRight' });
    expect(screen.getAllByRole('tab')[1]).toHaveAttribute('aria-selected', 'true');
    unmount();
    booking();
    const kept = screen.getAllByRole('tab');
    expect(kept[kept.length - 1]).toHaveAccessibleName('Alle Buchungen');
    expect(kept[0]).toHaveAttribute('aria-selected', 'false');
  });

  it('the arrow keys move between the tabs', () => {
    booking();
    const second = screen.getByRole('tab', { name: /Buchung 2/ });
    fireEvent.keyDown(second, { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: /Buchung 3/ })).toHaveAttribute('aria-selected', 'true');
  });
});

describe('the other views (`lines.multi_view`)', () => {
  it('list: every step under the other, its parts under it, no tabs', () => {
    booking({ multi: 'list' });
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(document.querySelectorAll('.bzb-row--step')).toHaveLength(4);
    expect(document.querySelectorAll('[data-part]').length).toBeGreaterThanOrEqual(5);
  });

  it('statement: each member plus or minus on its account, then the bank\'s total through the clearing account', () => {
    booking({ multi: 'statement' });
    const table = screen.getByRole('table', { name: 'Soll und Haben' });
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['', 'Betrag', 'Auf Konto', 'MWST']);
    expect(table).toHaveTextContent('+450.00');
    expect(table).toHaveTextContent('−29.70');
    expect(table).toHaveTextContent('Gutschrift Bank+639.50');
    expect(table).toHaveTextContent('über 1091');
  });
});

describe('one step: the host\'s fields per part', () => {
  const SPLIT: BookingStep[] = [
    {
      key: 'booking',
      kind: 'booking',
      parts: [
        { key: 'p0', debitId: 'a6500', creditId: 'a1020', grossMinor: 8_640, vatMinor: 647, vatAccountId: null, taxCode: 'VST81', note: null, edit: 'debit', index: 0 },
        { key: 'p1', debitId: null, creditId: 'a1020', grossMinor: 1_000, vatMinor: null, vatAccountId: null, taxCode: null, note: null, edit: 'debit', index: 1 },
      ],
    },
  ];
  it('no tabs; each part with its account field, its MWST field, the amount field and the remove of a further part', () => {
    wrap(
      <BzBooking
        steps={SPLIT}
        currency="CHF"
        lineMinor={-9_640}
        bankId="a1020"
        view={BZ_BOOKING_VIEW_DEFAULT}
        accountOf={accountOf}
        taxWords={taxWords}
        fieldFor={(p, full) => <button type="button">{`Konto ${p.index ?? ''} ${full ? 'voll' : 'Nummer'}`}</button>}
        vatFieldFor={(p) => <button type="button">{`MWST ${p.index ?? ''}`}</button>}
        amountFor={(p) => (p.index === 0 ? null : <input aria-label={`Betrag ${p.index ?? ''}`} />)}
        removeFor={(p) => (p.index === 0 ? null : <button type="button">{`weg ${p.index ?? ''}`}</button>)}
        tools={<button type="button">Aufteilen</button>}
      />,
    );
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.getByRole('button', { name: 'Konto 0 voll' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'MWST 1' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Betrag 1' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'weg 1' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Aufteilen' })).toBeInTheDocument();
    // The bank side is read: its name once, its number on the second part.
    expect(document.body.textContent?.match(/Bankguthaben/g)).toHaveLength(1);
  });
});

describe('UI pilot unit 2: a payout\'s parts and step rows carry account and MWST fields', () => {
  const fieldProps = {
    fieldFor: (p: BookingPart, full: boolean) => <button type="button">{`Konto ${p.index ?? ''} ${p.edit ?? ''} ${full ? 'voll' : 'Nummer'}`}</button>,
    vatFieldFor: (p: BookingPart) => <button type="button">{`MWST ${p.index ?? ''}`}</button>,
    stepFieldFor: (s: BookingStep) => <button type="button">{`Schritt ${s.kind}`}</button>,
    stepVatFieldFor: (s: BookingStep) => <button type="button">{`Schritt-MWST ${s.kind}`}</button>,
  };
  const payout = (steps: readonly BookingStep[], view: Partial<BzBookingView> = {}) =>
    wrap(<BzBooking steps={steps} currency="CHF" lineMinor={LINE} bankId="a1020" viaId="a1091" view={{ ...BZ_BOOKING_VIEW_DEFAULT, ...BEFORE_20_12, ...view }} accountOf={accountOf} taxWords={taxWords} {...fieldProps} />);

  it('withPartEdits: each member part edits the side its leg books on, the bank\'s head part never', () => {
    const steps = withPartEdits(PAYOUT, 'a1091', new Map(), true);
    const parts = steps.flatMap((s) => s.parts);
    expect(parts.find((p) => p.key === 'bank')?.edit).toBeNull();
    expect(parts.filter((p) => p.index !== null).map((p) => [p.index, p.edit])).toEqual([
      [0, 'credit'],
      [1, 'credit'],
      [2, 'debit'],
      [3, 'debit'],
    ]);
    expect(withPartEdits(PAYOUT, 'a1091', new Map(), false).flatMap((s) => s.parts).every((p) => p.edit === null)).toBe(true);
  });

  it('withPartEdits shows the person\'s account; the code and the stated VAT stay as the settlement states them', () => {
    const edits = new Map<number, PartEdit>([[2, { accountId: 'a6500' }]]);
    const parts = withPartEdits(PAYOUT, 'a1091', edits, true).flatMap((s) => s.parts);
    const fee = parts.find((p) => p.index === 2);
    const before = PAYOUT.flatMap((s) => s.parts).find((p) => p.index === 2);
    expect(fee?.debitId).toBe('a6500');
    expect(fee?.vatMinor).toBe(223);
    expect(fee?.taxCode).toBe(before?.taxCode);
  });

  it('the step row of the sales sets every part (its account and MWST fields), and each part keeps its own fields', () => {
    payout(withPartEdits(PAYOUT, 'a1091', new Map(), true));
    const table = screen.getByRole('table', { name: 'Buchung 2' });
    expect(within(table).getByRole('button', { name: 'Schritt sales' })).toBeInTheDocument();
    expect(within(table).getByRole('button', { name: 'Schritt-MWST sales' })).toBeInTheDocument();
    expect(within(table).getByRole('button', { name: /^Konto 0 credit/ })).toBeInTheDocument();
    expect(within(table).getByRole('button', { name: 'MWST 1' })).toBeInTheDocument();
  });

  it('`lines.part_fields = read` keeps the parts read; the step row still sets them all', () => {
    payout(withPartEdits(PAYOUT, 'a1091', new Map(), true), { partFields: 'read' });
    const table = screen.getByRole('table', { name: 'Buchung 2' });
    expect(within(table).queryByRole('button', { name: /^Konto 0/ })).toBeNull();
    expect(within(table).queryByRole('button', { name: 'MWST 0' })).toBeNull();
    expect(within(table).getByRole('button', { name: 'Schritt sales' })).toBeInTheDocument();
  });

  it('read only (no fields offered): the payout reads exactly as before', () => {
    payout(withPartEdits(PAYOUT, 'a1091', new Map(), false));
    expect(screen.queryByRole('button', { name: /^Konto|^MWST|^Schritt/ })).toBeNull();
  });
});

describe('D261: `lines.open_layout = two_rows` (the default): Soll, an, Haben in full, the steps "Buchung n" and "Alle"', () => {
  beforeEach(() => {
    layout = 'two_rows';
  });
  afterEach(() => {
    layout = 'one_row';
  });

  it('the tabs read "Buchung 1 Auszahlung" (the sum on hover) and "Alle" with its count of parts (a VAT share is no part)', () => {
    booking();
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['Buchung 1Auszahlung', 'Buchung 2Verkäufe', 'Buchung 3Gebühren', 'Buchung 4Weitergeleitet', 'Alle5']);
    expect(tabs[0]).toHaveAttribute('title', 'Auszahlung 639.50');
    expect(tabs[4]).toHaveAttribute('title', 'Alle 5 Teile');
    expect(screen.getByRole('tab', { name: 'Alle Buchungen' })).toBeInTheDocument();
  });

  it('a step with several parts names them in a first column "Teil"; the grid is marked two_rows', () => {
    booking();
    const table = screen.getByRole('table', { name: 'Buchung 2' });
    expect(table).toHaveAttribute('data-open-layout', 'two_rows');
    expect(table).toHaveAttribute('data-lab', 'on');
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Teil', 'Soll', 'Haben', 'MWST', 'Betrag']);
    expect(table).toHaveTextContent('V-2291');
  });

  it('a step of one part has no label column: Soll, Haben, MWST, Betrag only', () => {
    booking();
    fireEvent.click(screen.getByRole('tab', { name: /Buchung 1/ }));
    const table = screen.getByRole('table', { name: 'Buchung 1' });
    expect(table).toHaveAttribute('data-lab', 'off');
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Soll', 'Haben', 'MWST', 'Betrag']);
  });

  it('"Alle" heads each group "Buchung n" with its name; the arrow keeps its word', () => {
    booking({ start: 'all' });
    const all = screen.getByRole('table', { name: 'Alle Buchungen' });
    expect(all.querySelectorAll('[data-group]')).toHaveLength(4);
    expect([...all.querySelectorAll('.bzb-group__name')].map((g) => g.textContent)).toEqual(['Buchung 1 Auszahlung', 'Buchung 2 Verkäufe', 'Buchung 3 Gebühren', 'Buchung 4 Weitergeleitet']);
    expect(within(all).getAllByRole('img', { name: 'an' }).length).toBeGreaterThan(0);
  });

  it('D261 fix 2: a Sammelauftrag reads "Buchung n <creditor>" per payment, its sum on hover; "Alle" names each once', () => {
    const named = draftedSteps({
      legs: [
        { accountId: 'a6941', amountMinor: 10_810, taxCode: 'VSTI81', description: 'Rösterei Beispiel AG, RB-1' },
        { accountId: 'a6941', amountMinor: 5_400, taxCode: null, description: 'Druckerei Muster, DM-2' },
      ],
      bankId: 'a1020',
      lineMinor: -16_210,
      captions: [{ tax: 810, vatAccount: 'a2200' }, null],
      isVatAccount: () => false,
    });
    booking({}, named);
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['Buchung 1Rösterei Beispiel AG, RB-1', 'Buchung 2Druckerei Muster, DM-2', 'Alle2']);
    expect(tabs[0]).toHaveAttribute('title', 'Rösterei Beispiel AG, RB-1 108.10');
    fireEvent.click(screen.getByRole('tab', { name: 'Alle Buchungen' }));
    const all = screen.getByRole('table', { name: 'Alle Buchungen' });
    expect(all.querySelectorAll('.bzb-group__name')).toHaveLength(0);
    expect(all.textContent?.split('Rösterei Beispiel AG, RB-1')).toHaveLength(2);
    expect(all).toHaveTextContent('VSTI81');
    expect(screen.getByRole('tablist')).not.toHaveAttribute('data-many');
  });

  it('D261: past 6 steps the tab row is marked many (only the shown step names itself), each name and sum on hover', () => {
    const legs = Array.from({ length: 7 }, (_, i) => ({ accountId: 'a6941', amountMinor: 1_000 * (i + 1), taxCode: null, description: `Kreditor ${i + 1}, R-${i + 1}` }));
    booking({}, draftedSteps({ legs, bankId: 'a1020', lineMinor: -28_000, captions: null, isVatAccount: () => false }));
    expect(screen.getByRole('tablist')).toHaveAttribute('data-many');
    const tabs = screen.getAllByRole('tab');
    expect(tabs[6]).toHaveAttribute('title', 'Kreditor 7, R-7 70.00');
    expect(tabs[6]).toHaveAccessibleName('Buchung 7 Kreditor 7, R-7');
    expect(tabs[7]).toHaveTextContent('Alle7');
    booking({}, draftedSteps({ legs: legs.slice(0, 6), bankId: 'a1020', lineMinor: -21_000, captions: null, isVatAccount: () => false }));
    expect(screen.getAllByRole('tablist').at(-1)).not.toHaveAttribute('data-many');
  });
});

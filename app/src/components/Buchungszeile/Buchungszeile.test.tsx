/**
 * D215: the shared Buchungszeile (direction B) and the rule names that say what a rule books. Synthetic data only.
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';

import { I18nProvider } from '../../i18n';
import { BzAmount, BzLegs, alreadySays, bzListDate, textWithoutParty, BzLine, BzList, BzMoreMenu, BzRareIcons, BzRuleSelect, RULE_NEW, RULE_NONE } from './Buchungszeile';
import { PrefsProvider } from '../../lib/prefs';
import { TillClientProvider } from '../../lib/client-context';
import { TillClient } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';

/** A person's preferences for a suite: a detached store inside the providers PrefsProvider needs. */
const WithPrefs = ({ store, children }: { store: ReturnType<typeof prefsStore>; children: import('react').ReactNode }) => (
  <TillClientProvider client={new TillClient(async () => ({ status: 200, body: { ok: true } }))}>
    <WorkspaceProvider initialId="ws_test">
      <PrefsProvider store={store}>{children}</PrefsProvider>
    </WorkspaceProvider>
  </TillClientProvider>
);
import { prefsStore } from '../../surfaces/Bank/test-prefs';
import { accountCount, ruleColumnWords, ruleDisplayName, ruleEffectName, ruleHintWords, ruleMatchWords, type RuleShape } from './ruleEffect';

const wrap = (node: ReactNode) => render(<I18nProvider>{node}</I18nProvider>);

const CHART: Record<string, { number: string; name: string }> = {
  a6940: { number: '6940', name: 'Bankspesen' },
  a1095: { number: '1095', name: 'Durchlaufkonto' },
  a3400: { number: '3400', name: 'Dienstleistungsertrag' },
  a6945: { number: '6945', name: 'Gebühren Zahlungsdienst' },
};
const account = (id: string) => CHART[id];
const KINDS: Record<string, string> = { V81: 'input', U81: 'output', EX: 'exempt' };
const taxKind = (code: string) => KINDS[code];
const t = (key: string, p: Record<string, string | number> = {}) => `${key}${Object.keys(p).length > 0 ? JSON.stringify(p) : ''}`;

describe('D215 point 3: a rule is named by what it books', () => {
  it('one leg, no Durchlaufkonto: "Auf <number> <name>"', () => {
    const rule: RuleShape = { outcome: 'legs', legs: [{ accountId: 'a6940', taxCode: 'EX' }], viaAccountId: null, label: 'Hausbank Spesen', counterpartyLabel: 'Hausbank' };
    expect(ruleEffectName(t, rule, account, taxKind)).toBe('lines.rule.effectOne{"account":"6940 Bankspesen"}');
  });

  it('a payout through its clearing account with a sale and a fee counts the five accounts its legs touch', () => {
    const rule: RuleShape = {
      outcome: 'legs',
      legs: [
        { accountId: 'a3400', taxCode: 'U81' },
        { accountId: 'a6945', taxCode: 'V81' },
      ],
      viaAccountId: 'a1095',
      label: null,
    };
    expect(accountCount(rule, taxKind)).toBe(5);
    expect(ruleEffectName(t, rule, account, taxKind)).toBe('lines.rule.effectMany{"count":5}');
  });

  it('an ignore rule says "Nicht buchen"', () => {
    expect(ruleEffectName(t, { outcome: 'ignore', legs: [], viaAccountId: null, label: 'Übertrag' }, account, taxKind)).toBe('lines.rule.effectIgnore');
  });

  it('a leg the chart lacks is named by the number and name the rules read gave it', () => {
    const rule: RuleShape = { outcome: 'legs', legs: [{ accountId: 'gone', taxCode: null, accountNumber: '6500', accountName: 'Büromaterial' }], viaAccountId: null, label: null };
    expect(ruleEffectName(t, rule, account, taxKind)).toBe('lines.rule.effectOne{"account":"6500 Büromaterial"}');
  });

  it('20.12.2026: `bank.rule_name = label_first` (the default) leads with the rule\'s own name, what it books is the second line', () => {
    const rule: RuleShape = { outcome: 'legs', legs: [{ accountId: 'a6940', taxCode: null }], viaAccountId: null, label: 'Stripe Payments', counterpartyLabel: 'Stripe' };
    for (const mode of ['label_first', undefined as unknown as string]) {
      expect(ruleDisplayName(t, mode, rule, account, taxKind)).toBe('Stripe Payments');
      expect(ruleHintWords(t, mode, rule, account, taxKind)).toBe('lines.rule.effectOne{"account":"6940 Bankspesen"}');
    }
    // No label: the counterparty, as the Buchungsregeln panel names it; no name at all: what it books.
    expect(ruleDisplayName(t, 'label_first', { ...rule, label: null }, account, taxKind)).toBe('Stripe');
    expect(ruleDisplayName(t, 'label_first', { ...rule, label: null, counterpartyLabel: null }, account, taxKind)).toBe('lines.rule.effectOne{"account":"6940 Bankspesen"}');
    // `effect` and `label` keep their conditions as the second line; the closed row's column still says where the money goes.
    expect(ruleHintWords(t, 'effect', rule, account, taxKind)).toBe(ruleMatchWords(t, rule));
    expect(ruleColumnWords(t, 'label_first', rule, account, taxKind, 'spare')).toEqual({ code: '6940', words: 'Bankspesen' });
  });

  it('bank.rule_name = label keeps the person\'s own label, else the counterparty', () => {
    const rule: RuleShape = { outcome: 'legs', legs: [{ accountId: 'a6940', taxCode: null }], viaAccountId: null, label: null, counterpartyLabel: 'Hausbank' };
    expect(ruleDisplayName(t, 'label', rule, account, taxKind)).toBe('Hausbank');
    expect(ruleDisplayName(t, 'label', { ...rule, label: 'Kontoführung' }, account, taxKind)).toBe('Kontoführung');
    expect(ruleDisplayName(t, 'effect', { ...rule, label: 'Kontoführung' }, account, taxKind)).toBe('lines.rule.effectOne{"account":"6940 Bankspesen"}');
  });

  it('D262 round 3 (`lines.account_room`): in the "Buchen auf" column a one-account rule shows its account under `spare`, its name under `kept`', () => {
    const one: RuleShape = { outcome: 'legs', legs: [{ accountId: 'a6940', taxCode: 'EX' }], viaAccountId: null, label: 'Hausbank Spesen', counterpartyLabel: 'Hausbank' };
    expect(ruleColumnWords(t, 'effect', one, account, taxKind, 'spare')).toEqual({ code: '6940', words: 'Bankspesen' });
    expect(ruleColumnWords(t, 'effect', one, account, taxKind, 'kept')).toEqual({ code: null, words: 'lines.rule.effectOne{"account":"6940 Bankspesen"}' });
    // The person's own label (`bank.rule_name = label`) stays the rule's words.
    expect(ruleColumnWords(t, 'label', one, account, taxKind, 'spare')).toEqual({ code: null, words: 'Hausbank Spesen' });
    // Several accounts, a Durchlaufkonto or an ignore rule keep their name.
    const via: RuleShape = { outcome: 'legs', legs: [{ accountId: 'a3400', taxCode: null }], viaAccountId: 'a1095', label: null };
    expect(ruleColumnWords(t, 'effect', via, account, taxKind, 'spare').code).toBeNull();
    expect(ruleColumnWords(t, 'effect', { outcome: 'ignore', legs: [], viaAccountId: null, label: null }, account, taxKind, 'spare')).toEqual({ code: null, words: 'lines.rule.effectIgnore' });
  });

  it('what a rule matches is its second line', () => {
    expect(ruleMatchWords(t, { counterpartyLabel: 'Hausbank', direction: 'out', matchText: 'Übertrag' })).toBe('Hausbank, lines.rule.matchOut, lines.rule.matchText{"text":"Übertrag"}');
  });
});

describe('D215 point 1: the one line', () => {
  const line = (open: boolean, extra: Partial<Parameters<typeof BzLine>[0]> = {}) => (
    <BzList head={{}}>
      <BzLine
        id="l1"
        open={open}
        onToggle={extra.onToggle ?? (() => {})}
        date="17.11."
        party="Hausbank"
        text="Kontoführung Oktober"
        books={{ code: '6940', words: 'Bankspesen', source: 'rule', sourceTip: 'Regel: Hausbank, Geld raus' }}
        amountMinor={-1200}
        currency="CHF"
        acts={<button type="button">Buchen</button>}
        textField={<input aria-label="Buchungstext" defaultValue="Kontoführung Oktober" />}
        ruleField={<span>Regel-Feld</span>}
        legs={<span>Beine</span>}
        facts={<span>Valuta 17.11.2026</span>}
        {...extra}
      />
    </BzList>
  );

  it('closed: the date, the counterparty, the booking text in ink, what it books with its glyph, the signed amount; no MWST column', () => {
    wrap(line(false));
    const toggle = screen.getByRole('button', { name: 'Hausbank' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const row = toggle.closest('.bz-row') as HTMLElement;
    expect(row).toHaveTextContent('17.11.');
    expect(row).toHaveTextContent('Kontoführung Oktober');
    expect(row.querySelector('[data-books]')).toHaveTextContent('6940Bankspesen');
    expect(row.querySelector('[data-source="rule"]')).not.toBeNull();
    // The minus against the figure, in the danger ink only. D216 Z8: the code in its own column, at a fixed place.
    expect(row.querySelector('.bz-amount__sign--out')).toHaveTextContent('−');
    expect(row.querySelector('.bz-amount')).toHaveTextContent('−12.00');
    expect(row.querySelector('.bz-c--cur')).toHaveTextContent('CHF');
    expect(screen.queryByText('Beine')).toBeNull();
    expect(screen.queryByLabelText('Buchungstext')).toBeNull();
    // The head names five columns and the amount; no MWST.
    expect(document.querySelector('.bz-head')?.textContent).not.toMatch(/MWST/);
  });

  it('open (`lines.open_fields = row_line`, the D215 layout): the booking text becomes its field and "what it books" the rule field, on the row line; the legs and facts under it', () => {
    wrap(<WithPrefs store={prefsStore({ 'lines.open_fields': 'row_line' })}>{line(true)}</WithPrefs>);
    const toggle = screen.getByRole('button', { name: 'Hausbank' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const row = toggle.closest('.bz-row') as HTMLElement;
    expect(within(row).getByLabelText('Buchungstext')).toBeInTheDocument();
    expect(within(row).getByText('Regel-Feld')).toBeInTheDocument();
    expect(row.querySelector('[data-books]')).toBeNull();
    expect(screen.getByText('Beine')).toBeInTheDocument();
    expect(screen.getByText('Valuta 17.11.2026')).toBeInTheDocument();
  });

  it('a click on the row body toggles it; a click on a control inside does not', () => {
    const onToggle = vi.fn();
    wrap(line(false, { onToggle }));
    fireEvent.click(screen.getByText('Kontoführung Oktober'));
    expect(onToggle).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Buchen' }));
    expect(onToggle).toHaveBeenCalledTimes(1);
    // The keyboard handle: Enter on the row's toggle opens it.
    fireEvent.click(screen.getByRole('button', { name: 'Hausbank' }));
    expect(onToggle).toHaveBeenCalledTimes(2);
  });

  it('the amount: money in carries a plus in the success ink, a posting total none', () => {
    const { container } = wrap(
      <>
        <BzAmount minor={84215} currency="CHF" />
        <BzAmount minor={84215} currency="CHF" plus={false} />
      </>,
    );
    const amounts = container.querySelectorAll('.bz-amount');
    expect(amounts[0]?.querySelector('.bz-amount__sign--in')).toHaveTextContent('+');
    expect(amounts[0]).toHaveTextContent("CHF+842.15");
    expect(amounts[1]?.querySelector('.bz-amount__sign--in')).toBeNull();
  });
});

describe('D215 point 2: the rule dropdown', () => {
  it('lists the applied rule checked, the other rules with what they match, Keine Regel and Neue Regel aus dieser Zeile', () => {
    const onPick = vi.fn();
    wrap(
      <BzRuleSelect
        party="Hausbank"
        rules={[
          { id: 'r1', name: 'Auf 6940 Bankspesen', match: 'Hausbank, Geld raus' },
          { id: 'r2', name: 'Nicht buchen', match: 'Hausbank, Geld raus, Text enthält «Übertrag»' },
        ]}
        value="rule:r1"
        newRule={{ offered: true, hint: 'Buchen speichert sie' }}
        onPick={onPick}
      />,
    );
    const trigger = screen.getByRole('combobox', { name: 'Regel' });
    expect(trigger).toHaveTextContent('Auf 6940 Bankspesen');
    fireEvent.click(trigger);
    const options = screen.getAllByRole('option');
    expect(options.map((o) => o.querySelector('.select-option-label')?.textContent)).toEqual(['Auf 6940 Bankspesen', 'Nicht buchen', 'Keine Regel', 'Neue Regel aus dieser Zeile']);
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    expect(options[1]?.querySelector('.select-option-hint')).toHaveTextContent('Hausbank, Geld raus, Text enthält «Übertrag»');
    expect(screen.getByRole('group', { name: 'Regeln für Hausbank' })).toBeInTheDocument();
    fireEvent.click(options[1] as HTMLElement);
    expect(onPick).toHaveBeenCalledWith('rule:r2');
  });

  it('`lines.rule_save = star` (or a line that cannot be one) leaves Neue Regel out; Keine Regel stays', () => {
    wrap(<BzRuleSelect party="" rules={[]} value={RULE_NONE} newRule={null} onPick={() => {}} />);
    fireEvent.click(screen.getByRole('combobox', { name: 'Regel' }));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Keine Regel']);
  });

  it('20.12.2026: an applied rule that is not among the line\'s rules is listed and named, never "Keine Regel"', () => {
    wrap(<BzRuleSelect party="Stripe" rules={[]} applied={{ id: 'p1', name: 'Stripe Payments', match: 'Aufgeteilt auf 4 Konten' }} value="rule:p1" newRule={null} onPick={() => {}} />);
    const trigger = screen.getByRole('combobox', { name: 'Regel' });
    expect(trigger).toHaveTextContent('Stripe Payments');
    expect(trigger).not.toHaveTextContent('Keine Regel');
    fireEvent.click(trigger);
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Stripe PaymentsAufgeteilt auf 4 Konten', 'Keine Regel']);
  });

  it('a line marked to be saved as a rule shows "Neue Regel" on its trigger', () => {
    wrap(<BzRuleSelect party="X" rules={[]} value={RULE_NEW} newRule={{ offered: true, hint: '' }} onPick={() => {}} />);
    expect(screen.getByRole('combobox', { name: 'Regel' })).toHaveTextContent('Neue Regel');
  });
});

describe('D215: the legs and the rare actions', () => {
  it('Soll and Haben in their own columns with the number and name; editable sides are fields; a plus in a ring adds a leg', () => {
    const onAdd = vi.fn();
    wrap(
      <BzLegs
        wide="debit"
        legs={[
          { key: '1', debit: { kind: 'field', node: <button type="button">6570 Informatik</button> }, credit: { kind: 'plain', number: '1020', name: 'Bank' }, vat: <span>1170 Vorsteuer 8.1 %</span>, vatAmount: '1.60', amount: '19.77' },
        ]}
        onAdd={onAdd}
      />,
    );
    // D216 Z2: Soll, Haben, Betrag; no MWST column: the MWST is its own row under the leg, in the field column.
    const heads = screen.getAllByRole('columnheader').map((h) => h.textContent);
    expect(heads).toEqual(['Soll', 'Haben', 'Betrag']);
    const rows = screen.getAllByRole('row').slice(1);
    expect(within(rows[0] as HTMLElement).getByRole('button', { name: '6570 Informatik' })).toBeInTheDocument();
    expect(rows[0]).toHaveTextContent('1020Bank');
    expect(rows[1]).toHaveTextContent('1170 Vorsteuer 8.1 %');
    expect(rows[1]).toHaveTextContent('1.60');
    expect(rows[1]?.querySelector('.bz-lc--debit')).toHaveTextContent('1170 Vorsteuer 8.1 %');
    // The plus sits in the last row's slot, beside the MWST row.
    expect(within(rows[1] as HTMLElement).getByRole('button', { name: 'Aufteilen' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Aufteilen' }));
    expect(onAdd).toHaveBeenCalled();
    // The field side carries the field class, the bank side is the other (dropped on a phone, said in the facts).
    expect(rows[0]?.querySelector('.bz-lc--credit')).toHaveClass('bz-lc--other');
    expect(document.querySelector('.bz-legs')).toHaveClass('bz-legs--wide-debit');
  });

  it('a derived VAT leg reads plain, and a split position removes from its plus slot (the plus then takes a row)', () => {
    wrap(
      <BzLegs
        wide="debit"
        withVat={false}
        legs={[
          { key: '1', debit: { kind: 'plain', number: '6570', name: 'Informatik' }, credit: { kind: 'plain', number: '1020', name: 'Bank' }, amount: '21.37' },
          { key: '2', debit: { kind: 'plain', number: '1170', name: 'Vorsteuer' }, credit: { kind: 'plain', number: '1020', name: 'Bank' }, amount: '1.60', derived: true, remove: <button type="button">weg</button> },
        ]}
        onAdd={() => {}}
      />,
    );
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows[1]).toHaveTextContent('1170Vorsteuer');
    expect(rows[1]?.querySelector('.bz-lc--slot')).toHaveTextContent('weg');
    expect(rows[2]?.classList.contains('bz-leg--add')).toBe(true);
  });


  it('`lines.rare_actions = icons`: vocabulary icons with their words; Agent fragen stays in Mehr. `menu`: no icons, all in Mehr', () => {
    const actions = [
      { key: 'attach' as const, label: 'Beleg anhängen', onSelect: () => {} },
      { key: 'link' as const, label: 'Mit Buchung abgleichen', onSelect: () => {} },
      { key: 'ignore' as const, label: 'Ignorieren', onSelect: () => {} },
      { key: 'agent' as const, label: 'Agent fragen', onSelect: () => {} },
    ];
    const { unmount } = wrap(
      <>
        <BzRareIcons mode="icons" actions={actions} />
        <BzMoreMenu label="Mehr zu Hausbank" open mode="icons" actions={actions} />
      </>,
    );
    expect(screen.getByRole('button', { name: 'Beleg anhängen' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mit Buchung abgleichen' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Ignorieren' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Agent fragen' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Mehr zu Hausbank' }));
    expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Agent fragen']);
    unmount();
    wrap(
      <>
        <BzRareIcons mode="menu" actions={actions} />
        <BzMoreMenu label="Mehr zu Hausbank" open mode="menu" actions={actions} />
      </>,
    );
    expect(screen.queryByRole('button', { name: 'Beleg anhängen' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Mehr zu Hausbank' }));
    expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Beleg anhängen', 'Mit Buchung abgleichen', 'Ignorieren', 'Agent fragen']);
  });
});

describe('D215: each fact once (orchestrator round 3c review, item 1)', () => {
  it('the closed row drops a leading "<counterparty>, " (and "Bank: <counterparty>, ") from the booking text', () => {
    expect(textWithoutParty('Reinigung Glanz GmbH, Fensterreinigung', 'Reinigung Glanz GmbH')).toBe('Fensterreinigung');
    expect(textWithoutParty('Bank: Reinigung Glanz GmbH, Fensterreinigung', 'Reinigung Glanz GmbH')).toBe('Fensterreinigung');
    expect(textWithoutParty('Kaffeebohnen August', 'Rösterei Seefeld AG')).toBe('Kaffeebohnen August');
    wrap(
      <BzList>
        <BzLine id="g1" open={false} onToggle={() => {}} date="15.11." party="Reinigung Glanz GmbH" text="Reinigung Glanz GmbH, Fensterreinigung" books={{ words: 'Konto wählen', source: null, empty: true }} amountMinor={-4310} currency="CHF" acts={null} />
      </BzList>,
    );
    expect(document.querySelector('.bz-text')).toHaveTextContent(/^Fensterreinigung$/);
  });

  it('a fact the booking text already holds is not said again', () => {
    expect(alreadySays('Druckerei Zürichsee, Flyer Herbst', 'Flyer  herbst')).toBe(true);
    expect(alreadySays('Druckerei Zürichsee, Flyer Herbst', 'ONLINE-EINKAUF 4413')).toBe(false);
  });
});


describe('D216 round 4: one grid per list and the person\'s look', () => {
  const lines = (store?: ReturnType<typeof prefsStore>, extra: Partial<Parameters<typeof BzLine>[0]> = {}) => {
    const node = (
      <BzList box head={{ box: <input type="checkbox" aria-label="alle" /> }}>
        <BzLine id="a" open={false} onToggle={() => {}} date="15.11." party="Druckerei Zürichsee" text="Flyer Herbst" books={{ words: 'Konto wählen', source: null, empty: true }} amountMinor={-15600} currency="CHF" box={<input type="checkbox" aria-label="a" />} acts={null} {...extra} />
        <BzLine id="b" open={false} onToggle={() => {}} date="08.11." party="Hotel Bellevue Bozen" text="Messe Unterkunft" books={{ words: 'Konto wählen', source: null, empty: true }} amountMinor={-12000} currency="EUR" box={<input type="checkbox" aria-label="b" />} acts={null} />
      </BzList>
    );
    return wrap(store === undefined ? node : <WithPrefs store={store}>{node}</WithPrefs>);
  };

  it('Z1: the rows are subgrids of ONE list grid; content-sized columns and the free space at the end are the defaults', () => {
    lines();
    const grid = document.querySelector('.bz-grid') as HTMLElement;
    expect(grid).toHaveClass('bz-grid--box');
    expect(grid.dataset.bzCols).toBe('content');
    expect(grid.dataset.bzSpare).toBe('end');
    // Every line and its row sit inside the one grid (no grid of their own per row).
    const rows = Array.from(document.querySelectorAll('.bz-row'));
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.closest('.bz-grid')).toBe(grid);
    // No size container inside the subgrid chain: the container is the box around the grid.
    expect(grid.parentElement).toHaveClass('bz-list');
  });

  it('Z1 settings: `lines.columns = ratio` and `lines.spare_space = before_amount` reach the grid', () => {
    lines(prefsStore({ 'lines.columns': 'ratio', 'lines.spare_space': 'before_amount' }));
    const grid = document.querySelector('.bz-grid') as HTMLElement;
    expect(grid.dataset.bzCols).toBe('ratio');
    expect(grid.dataset.bzSpare).toBe('before_amount');
  });

  it('Z8 B: the code on every row at its own place; `head_or_foreign` says CHF in the head and only EUR on its row', () => {
    const { unmount } = lines();
    const curs = Array.from(document.querySelectorAll('.bz-row .bz-c--cur')).map((c) => c.textContent);
    expect(curs).toEqual(['CHF', 'EUR']);
    expect(document.querySelector('.bz-head .bz-c--amounthead')).toHaveTextContent(/^Betrag$/);
    unmount();
    lines(prefsStore({ 'money.currency_code': 'head_or_foreign' }));
    expect(Array.from(document.querySelectorAll('.bz-row .bz-c--cur')).map((c) => c.textContent)).toEqual(['', 'EUR']);
    expect(document.querySelector('.bz-head .bz-c--amounthead')).toHaveTextContent('Betrag CHF');
  });

  it('Z7 A: a changed rule is ONE glyph in the status column before the date, its words to a reader; B the word after the account', () => {
    const words = 'Regel seit dem Vorschlag geändert. Buchen bucht, was du siehst.';
    const { unmount } = lines(undefined, { stale: words });
    const mark = screen.getByRole('img', { name: words });
    expect(mark.closest('.bz-c--status')).not.toBeNull();
    expect(document.querySelector('.bz-stale-word')).toBeNull();
    // No second state line under the row.
    expect(document.querySelector('.bz-state')).toBeNull();
    unmount();
    lines(prefsStore({ 'lines.stale_mark': 'word' }), { stale: words });
    expect(screen.queryByRole('img', { name: words })).toBeNull();
    const word = document.querySelector('.bz-stale-word') as HTMLElement;
    expect(word).toHaveTextContent('geändert');
    expect(word.closest('.bz-c--books')).not.toBeNull();
  });

  it('Z5: the phone shows the boxes only in the select mode, or always under `lines.phone_select = always`', () => {
    const { unmount } = lines();
    expect((document.querySelector('.bz-grid') as HTMLElement).dataset.bzSelect).toBeUndefined();
    unmount();
    const again = wrap(
      <BzList box selecting>
        <BzLine id="a" open={false} onToggle={() => {}} date="15.11." party="X" text="" books={{ words: 'Konto wählen', source: null }} amountMinor={-100} currency="CHF" box={<input type="checkbox" aria-label="a" />} acts={null} />
      </BzList>,
    );
    expect((document.querySelector('.bz-grid') as HTMLElement).dataset.bzSelect).toBe('on');
    again.unmount();
    lines(prefsStore({ 'lines.phone_select': 'always' }));
    expect((document.querySelector('.bz-grid') as HTMLElement).dataset.bzSelect).toBe('on');
  });

  it('Z3: `lines.phone_actions` reaches the grid (under the amount by default)', () => {
    const { unmount } = lines();
    expect((document.querySelector('.bz-grid') as HTMLElement).dataset.bzPhoneActs).toBe('under_amount');
    unmount();
    lines(prefsStore({ 'lines.phone_actions': 'centred' }));
    expect((document.querySelector('.bz-grid') as HTMLElement).dataset.bzPhoneActs).toBe('centred');
  });

  it('D262: `lines.phone_meta` reaches the grid (account and text by default)', () => {
    const { unmount } = lines();
    expect((document.querySelector('.bz-grid') as HTMLElement).dataset.bzPhoneMeta).toBe('text');
    unmount();
    lines(prefsStore({ 'lines.phone_meta': 'account' }));
    expect((document.querySelector('.bz-grid') as HTMLElement).dataset.bzPhoneMeta).toBe('account');
  });

  it('D262 round 3: `lines.cut_first` reaches the grid (the account yields first by default)', () => {
    const { unmount } = lines();
    expect((document.querySelector('.bz-grid') as HTMLElement).dataset.bzCut).toBe('account');
    unmount();
    lines(prefsStore({ 'lines.cut_first': 'text' }));
    expect((document.querySelector('.bz-grid') as HTMLElement).dataset.bzCut).toBe('text');
  });

  it('D262 round 3: `lines.account_room` reaches the grid (the spare room goes to "Buchen auf" by default)', () => {
    const { unmount } = lines();
    expect((document.querySelector('.bz-grid') as HTMLElement).dataset.bzRoom).toBe('spare');
    unmount();
    lines(prefsStore({ 'lines.account_room': 'kept' }));
    expect((document.querySelector('.bz-grid') as HTMLElement).dataset.bzRoom).toBe('kept');
  });

  it('Z9: a list date is TT.MM., the year only when it is not this year; `full` always the whole date', () => {
    const today = new Date(2026, 10, 20);
    expect(bzListDate('2026-11-14', 'short', today)).toBe('14.11.');
    expect(bzListDate('14.11.2026', 'short', today)).toBe('14.11.');
    expect(bzListDate('2025-12-28', 'short', today)).toBe('28.12.2025');
    expect(bzListDate('2026-11-14', 'full', today)).toBe('14.11.2026');
    expect(bzListDate(null, 'short', today)).toBe('');
  });

  it('Z2 (`row_line`): opening never moves a column: each field sits on an invisible copy of the closed cell, asking for no more', () => {
    wrap(
      <WithPrefs store={prefsStore({ 'lines.open_fields': 'row_line' })}>
      <BzList>
        <BzLine
          id="o"
          open
          onToggle={() => {}}
          date="14.11."
          party="Rösterei Seefeld AG"
          text="Kaffeebohnen August"
          books={{ code: '6500', words: 'Verwaltungs- und Bürokosten', source: 'agent' }}
          amountMinor={-12990}
          currency="CHF"
          acts={null}
          textField={<input aria-label="Buchungstext" defaultValue="Kaffeebohnen August" />}
          ruleField={<span>Regel-Feld</span>}
          legs={<span>Beine</span>}
          facts={<span>Valuta</span>}
          rare={<span>Selten</span>}
        />
      </BzList>
      </WithPrefs>,
    );
    const sizers = Array.from(document.querySelectorAll('.bz-sizer'));
    // The same words, glyph and caps as the closed cells, so each track keeps exactly its closed width (the flow
    // check-ux-r4-open-stays measures every other row's cells before and after opening).
    expect(sizers.map((x) => x.textContent)).toEqual(['Kaffeebohnen August', '6500Verwaltungs- und Bürokosten']);
    expect(sizers[0]).toHaveClass('bz-text');
    expect(sizers[1]?.querySelector('.bz-books .bz-src')).not.toBeNull();
    for (const x of sizers) expect(x).toHaveAttribute('aria-hidden', 'true');
    // No extra width is asked for (D215 round 4 draft asked 14rem for the rule: rejected, it moved the columns).
    expect(document.querySelector('.bz-sizer--rule')).toBeNull();
    // The sizer is never a second "what it books" for a reader or a query.
    expect(document.querySelector('.bz-row [data-books]')).toBeNull();
    // The rare actions sit in the actions column of the open line (Z2 B).
    expect(screen.getByText('Selten').closest('.bz-zrare')).not.toBeNull();
  });
});

describe('D216 X2: a field\'s tooltip never covers its open list', () => {
  it('the rule dropdown\'s "Regel" bubble is suppressed while the list is open', () => {
    wrap(<BzRuleSelect party="Hausbank" rules={[{ id: 'r1', name: 'Auf 6940 Bankspesen', match: 'Hausbank, Geld raus' }]} value="rule:r1" newRule={null} onPick={() => {}} />);
    const trigger = screen.getByRole('combobox', { name: 'Regel' });
    const wrapEl = trigger.closest('.tooltip-wrap') as HTMLElement;
    // Pointing at the field shows its words...
    fireEvent.pointerEnter(wrapEl, { pointerType: 'mouse' });
    expect(document.querySelector('.tooltip.is-open')).not.toBeNull();
    // ...and opening its list closes them: the bubble would sit over the list.
    fireEvent.click(trigger);
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    expect(document.querySelector('.tooltip.is-open')).toBeNull();
  });
});

describe('D216 (orchestrator, judge round 1): the minus is one true minus inside the amount box, before the digits', () => {
  it('U+2212, inside .bz-amount, before the figure; the code stays outside in its own column', () => {
    wrap(
      <BzList>
        <BzLine id="m" open={false} onToggle={() => {}} date="14.11." party="Rösterei Seefeld AG" text="Kaffeebohnen August" books={{ words: 'Konto wählen', source: null, empty: true }} amountMinor={-12990} currency="CHF" acts={null} />
      </BzList>,
    );
    const amount = document.querySelector('.bz-row .bz-amount') as HTMLElement;
    const sign = amount.querySelector('.bz-amount__sign--out') as HTMLElement;
    expect(sign.textContent).toBe('\u2212');
    // Inside the amount element, the first thing in it: no code, no space, nothing between it and the digits.
    expect(amount.contains(sign)).toBe(true);
    expect(amount.textContent).toBe('\u2212129.90');
    expect(amount.firstChild).toBe(sign);
    expect(amount.querySelector('.bz-amount__cur')).toBeNull();
    expect(document.querySelector('.bz-row .bz-c--cur')?.contains(sign)).toBe(false);
  });
});

describe('D216 Z2 `lines.open_fields = text_wide` (the default): the text field across two columns, the rule above the legs', () => {
  it('the text field spans the text and account columns; unseen copies keep both columns; the rule is the legs\' first line', () => {
    wrap(
      <BzList>
        <BzLine
          id="w"
          open
          onToggle={() => {}}
          date="15.11."
          party="Elektro Brunner GmbH"
          text="Elektro Brunner GmbH, Service Kaffeemaschine"
          books={{ code: '6100', words: 'Unterhalt und Reparaturen an Anlagen', source: 'rule' }}
          amountMinor={-24800}
          currency="CHF"
          acts={null}
          textField={<input aria-label="Buchungstext" defaultValue="Elektro Brunner GmbH, Service Kaffeemaschine" />}
          ruleField={<span>Regel-Feld</span>}
          legs={<span>Beine</span>}
          facts={<span>Valuta</span>}
        />
      </BzList>,
    );
    const row = document.querySelector('.bz-row') as HTMLElement;
    const field = within(row).getByLabelText('Buchungstext').closest('.bz-c') as HTMLElement;
    expect(field).toHaveClass('bz-c--textwide');
    // The rule is not on the row line: it leads the legs block, before the legs.
    expect(within(row).queryByText('Regel-Feld')).toBeNull();
    const zr = document.querySelector('.bz-strip .bz-zr') as HTMLElement;
    expect(zr.firstElementChild).toHaveClass('bz-rulerow');
    expect(zr.textContent).toBe('Regel-FeldBeine');
    // Both columns keep their closed width: an unseen copy of each closed cell, hidden from a reader.
    const sizers = Array.from(row.querySelectorAll('.bz-sizer-cell'));
    expect(sizers.map((c) => c.classList.contains('bz-c--text') ? 'text' : 'books')).toEqual(['text', 'books']);
    for (const c of sizers) expect(c).toHaveAttribute('aria-hidden', 'true');
    expect(sizers[0]).toHaveTextContent('Service Kaffeemaschine');
    expect(sizers[1]).toHaveTextContent('6100Unterhalt und Reparaturen an Anlagen');
  });
});

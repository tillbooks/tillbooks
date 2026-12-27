/**
 * UI pilot (owner, 21.11.2026, round 3; docs/planning/ui-pilot-build-brief.md) on PENDENZEN: the bank line's Vorschlag
 * row as picked.
 *
 *  - the closed row never changes when it opens (its cells stay; the text and rule fields open above the booking);
 *  - the row says the bank's message in words (`lines.bank_text`);
 *  - a payout booked with all its parts reads as steps with a last step "Alle", read only (unit 2 adds its fields);
 *  - the facts with their icons (Beleg, Abgleichen, Ignorieren, Agent fragen) on the left (`lines.details_place`);
 *  - Mehr keeps every rare action, open or closed.
 *
 * SYNTHETIC BY CONSTRUCTION: invented counterparties, processor, events and amounts; the accounts are the pinned
 * recording.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { ReactNode } from 'react';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, resetPrefsModuleForTests } from '../../lib/prefs';
import { prefsStore } from '../Bank/test-prefs';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';
import { Attention } from './index';
import { bankVorschlag, draftedBankLine, groupedOf } from './testing';

type Handler = (input: Record<string, unknown>) => RestResponse | Promise<RestResponse>;
type Canned = Record<string, RestResponse | Handler>;
type Call = { action: string; input: Record<string, unknown> };

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

/** The look before 20.12.2026: the first step with fields opens, "Alle" is the last tab (both now settings). */
const BEFORE_20_12 = { 'lines.multi_start': 'first_with_fields', 'lines.multi_all_place': 'last' };

function renderHub(canned: Canned, seed: Record<string, string> = {}) {
  const calls: Call[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: (input ?? {}) as Record<string, unknown> });
    const entry = canned[action];
    if (entry === undefined) return { status: 200, body: { ok: true } };
    return typeof entry === 'function' ? await entry((input ?? {}) as Record<string, unknown>) : entry;
  };
  const tree: ReactNode = (
    <MemoryRouter initialEntries={['/attention']}>
      <Routes>
        <Route path="/attention" element={<Attention />} />
      </Routes>
    </MemoryRouter>
  );
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <PrefsProvider store={prefsStore(seed)}>{tree}</PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return { calls };
}

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });

// --- A card payment to one account -----------------------------------------------------------------------------
const OUT = { ...draftedBankLine('a1', 'Papeterie Sonnhalde GmbH, Büromaterial', -4870), lineFacts: { date: '2026-11-12', counterparty: 'Papeterie Sonnhalde GmbH', text: 'KARTE 4413 PAPETERIE SONNHALDE GMBH BERN 12.11.2026', amountMinor: -4870, currency: 'CHF' } };
const OUT_ROW = bankVorschlag('a1', {
  subtitleParams: { tool: 'book_bank_line', date: '2026-11-12', target: '6570 Informatik, Software und Lizenzen', targetKind: 'accounts', counterparty: 'Papeterie Sonnhalde GmbH' },
  amountMinor: -4870,
});
const OUT_INBOX = {
  bankTxnId: 'btx_a1',
  bankAccountId: 'ba_1',
  statementId: 'st_1',
  state: 'open',
  bookingDate: '2026-11-12',
  valueDate: '2026-11-12',
  amountMinor: -4870,
  currency: 'CHF',
  creditDebit: 'DBIT',
  counterparty: { name: 'Papeterie Sonnhalde GmbH', iban: 'CH56 0000 0000 0000 0000 0' },
  remittance: { text: 'KARTE 4413 PAPETERIE SONNHALDE GMBH BERN 12.11.2026', referenceKind: 'NON', referenceValue: null, endToEndId: null },
  entryRef: null,
  receiptCount: 0,
  ruleIds: [],
  standardId: null,
  proposal: null,
};

function world(over: Canned = {}): Canned {
  return {
    attention_list: ok(groupedOf([OUT_ROW], { grouping: 'by_kind' })),
    list_drafted_actions: ok({ actions: [OUT] }),
    list_accounts: ok({ accounts: listAccountsFixture.accounts }),
    list_bank_inbox: ok({ lines: [OUT_INBOX], summary: [], nextCursor: null }),
    list_bank_accounts: ok({ bankAccounts: [{ id: 'ba_1', name: 'Hausbank', iban: '', currency: 'CHF', ledgerAccountId: 'acc_2' }] }),
    list_bank_standards: ok({ standards: [] }),
    vat_codes: ok({ taxCodes: [{ code: 'VST-M', kind: 'input', rateBp: 810, label: 'Vorsteuer Material', active: true, formLine: '400' }] }),
    settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'attention.auto_rule_confirm' ? 'never' : undefined } }),
    approve_drafted_action: ok({ status: 'executed' }),
    ...over,
  };
}

const line = () => document.querySelector('.pl') as HTMLElement;
const row = () => line().querySelector('.bz-row') as HTMLElement;
const acts = () => line().querySelector('.bz-c--acts') as HTMLElement;
const openIt = async (party = 'Papeterie Sonnhalde GmbH') => {
  await screen.findByText(party);
  await settle();
  fireEvent.click(within(line()).getByText(party));
  await settle();
};
/** The closed row's cells as a reader sees them (the toggle aside). */
const cells = () => [...row().querySelectorAll('.bz-c')].map((c) => `${c.className.replace(/\s+/g, ' ')}|${c.textContent ?? ''}`);

beforeEach(() => {
  window.localStorage.clear();
  resetPrefsModuleForTests();
});

describe('UI pilot: the closed row', () => {
  it('says the bank\'s message in words (`lines.bank_text = clean`), the counterparty dropped', async () => {
    renderHub(world());
    await screen.findByText('Papeterie Sonnhalde GmbH');
    await settle();
    expect(row().querySelector('.bz-c--text')).toHaveTextContent(/^Karte 4413 Bern 12\.11\.2026$/);
  });

  it('`lines.bank_text = raw` says it as the bank sent it', async () => {
    renderHub(world(), { 'lines.bank_text': 'raw' });
    await screen.findByText('Papeterie Sonnhalde GmbH');
    await settle();
    expect(row().querySelector('.bz-c--text')).toHaveTextContent('KARTE 4413 PAPETERIE SONNHALDE GMBH BERN 12.11.2026');
  });

  it('D261 (judge r2): the facts repeat no bank text the row already says word for word; a raw text that says more stays', async () => {
    const plain = { ...OUT_INBOX, remittance: { ...OUT_INBOX.remittance, text: 'Dauerauftrag Parkplatz 14' } };
    renderHub(world({ list_bank_inbox: ok({ lines: [plain], summary: [], nextCursor: null }) }));
    await openIt();
    expect(row().querySelector('.bz-c--text')).toHaveTextContent('Dauerauftrag Parkplatz 14');
    expect(line().querySelector('.bz-fact--raw')).toBeNull();
  });

  it('D261 (judge r2): a raw bank text the readable words changed stays in the facts', async () => {
    renderHub(world());
    await openIt();
    expect(line().querySelector('.bz-fact--raw')).toHaveTextContent('KARTE 4413 PAPETERIE SONNHALDE GMBH BERN 12.11.2026');
  });

  it('side-by-side 8: the star on a line without a rule (the setting at its default); `lines.rule_save` keeps the rule list', async () => {
    renderHub(world());
    await screen.findByText('Papeterie Sonnhalde GmbH');
    await settle();
    expect(within(acts()).getByRole('button', { name: 'Freigeben und als Regel speichern' })).toBeInTheDocument();
    await openIt();
    fireEvent.click(within(line()).getByRole('combobox', { name: 'Regel' }));
    expect(await screen.findByRole('option', { name: /Neue Regel aus dieser Zeile/ })).toBeInTheDocument();
  });

  it('side-by-side 9: a single booking is step 1, named by the bank\'s word for the transaction', async () => {
    const withCode = { ...OUT_INBOX, facts: { bankCode: { domain: 'PMNT', family: 'CCRD', subFamily: 'POSD', proprietary: null, issuer: null, label: { en: 'Card payment', 'de-CH': 'Kartenzahlung' } } } };
    renderHub(world({ list_bank_inbox: ok({ lines: [withCode], summary: [], nextCursor: null }) }), { 'lines.open_layout': 'one_row' });
    await openIt();
    expect(line().querySelector('[data-single-step]')).toHaveTextContent('1Kartenzahlung');
  });

  it('D261 (`lines.open_layout = two_rows`, the default): a single booking needs no step label, Soll leads the row', async () => {
    const withCode = { ...OUT_INBOX, facts: { bankCode: { domain: 'PMNT', family: 'CCRD', subFamily: 'POSD', proprietary: null, issuer: null, label: { en: 'Card payment', 'de-CH': 'Kartenzahlung' } } } };
    renderHub(world({ list_bank_inbox: ok({ lines: [withCode], summary: [], nextCursor: null }) }));
    await openIt();
    expect(line().querySelector('[data-single-step]')).toBeNull();
    expect(line().querySelector('.bzb')).toHaveAttribute('data-lab', 'off');
  });

  it('side-by-side 5: a changed rule is a clock before the counterparty', async () => {
    renderHub(world({ attention_list: ok(groupedOf([{ ...OUT_ROW, changedSinceProposal: true }], { grouping: 'by_kind' })), list_drafted_actions: ok({ actions: [{ ...OUT, changedSinceProposal: true }] }) }));
    await screen.findByText('Papeterie Sonnhalde GmbH');
    await settle();
    expect(row().querySelector('[data-stale="clock"]')).not.toBeNull();
  });

  // D271: with the receipt column on (the default) the missing Beleg is that column's dashed clip, one mark per
  // line; the inline hint glyph stays for a line without the column.
  it('side-by-side 5: a missing Beleg is the dashed clip in the receipt column', async () => {
    const TAXED = { ...OUT, payload: { ...(OUT as unknown as { payload: Record<string, unknown> }).payload, target: { kind: 'accounts', legs: [{ accountId: 'acc_57', taxCode: 'VST-M', amountMinor: -4870 }] } } };
    renderHub(world({ list_drafted_actions: ok({ actions: [TAXED] }) }));
    await screen.findByText('Papeterie Sonnhalde GmbH');
    await settle();
    expect(row().querySelector('[data-receipt="missing"]')).not.toBeNull();
    expect(row().querySelector('[data-hint="beleg"]')).toBeNull();
  });

  it('never changes when it opens: the same cells; the text and rule fields open above the booking', async () => {
    renderHub(world());
    await screen.findByText('Papeterie Sonnhalde GmbH');
    await settle();
    const before = cells();
    await openIt();
    expect(line().querySelector('.bz')).toHaveClass('bz--open', 'bz--stable');
    expect(cells()).toEqual(before);
    expect(within(row()).queryByRole('textbox')).toBeNull();
    const fields = line().querySelector('.bz-ofields') as HTMLElement;
    expect(within(fields).getByRole('textbox', { name: 'Buchungstext' })).toHaveValue('Papeterie Sonnhalde GmbH, Büromaterial');
    expect(within(fields).getByRole('combobox', { name: 'Regel' })).toBeInTheDocument();
  });
});

describe('UI pilot: one bank line open at a time', () => {
  it('opening a second line closes the first', async () => {
    const OUT2 = { ...draftedBankLine('a2', 'Druckerei Aarau, Flyer', -2_000), lineFacts: { date: '2026-11-13', counterparty: 'Druckerei Aarau', text: 'LSV DRUCKEREI AARAU FLYER', amountMinor: -2_000, currency: 'CHF' } };
    const OUT2_ROW = bankVorschlag('a2', { subtitleParams: { tool: 'book_bank_line', date: '2026-11-13', target: '6570', targetKind: 'accounts', counterparty: 'Druckerei Aarau' }, amountMinor: -2_000 });
    renderHub(world({ attention_list: ok(groupedOf([OUT_ROW, OUT2_ROW], { grouping: 'by_kind' })), list_drafted_actions: ok({ actions: [OUT, OUT2] }) }));
    await openIt();
    const first = () => document.querySelector('.pl[data-action-id="a1"]') as HTMLElement;
    const second = () => document.querySelector('.pl[data-action-id="a2"]') as HTMLElement;
    expect(first()).toHaveAttribute('data-open', 'true');
    fireEvent.click(within(second()).getByText('Druckerei Aarau'));
    await settle();
    expect(second()).toHaveAttribute('data-open', 'true');
    expect(first()).not.toHaveAttribute('data-open');
  });
});

describe('UI pilot: the open line', () => {
  it('D261 two rows (the default): the text and the rule on top, under them Soll, an, Haben, MWST, Betrag; the account a field', async () => {
    renderHub(world());
    await openIt();
    expect(line().querySelector('.bz-strip')).toHaveAttribute('data-open-layout', 'two_rows');
    const fields = line().querySelector('.bz-ofields') as HTMLElement;
    expect([...fields.querySelectorAll('.bz-ofields__h')].map((h) => h.textContent)).toEqual(['Buchungstext', 'Regel']);
    const table = within(line()).getByRole('table', { name: 'Soll und Haben' });
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent ?? '')).toEqual(['Soll', 'Haben', 'MWST', 'Betrag']);
    expect(within(table).getByRole('combobox', { name: 'Konto' })).toBeInTheDocument();
    expect(table).toHaveTextContent('1020Bankkonto');
    expect(within(table).getByRole('img', { name: 'an' })).toBeInTheDocument();
    expect(within(table).getByRole('button', { name: 'Aufteilen' })).toBeInTheDocument();
  });

  it('`lines.open_layout = one_row`: the booking on fixed tracks: Buchung, Soll, an, Haben, MWST, Betrag; the account a field, the bank read', async () => {
    renderHub(world(), { 'lines.open_layout': 'one_row' });
    await openIt();
    const table = within(line()).getByRole('table', { name: 'Soll und Haben' });
    const heads = within(table).getAllByRole('columnheader').map((h) => h.textContent ?? '');
    expect(heads[0]).toMatch(/^Buchung/);
    expect(heads.slice(1)).toEqual(['Soll', 'Haben', 'MWST', 'Betrag']);
    expect(within(table).getByRole('combobox', { name: 'Konto' })).toBeInTheDocument();
    expect(table).toHaveTextContent('1020Bankkonto');
    expect(within(table).getByRole('img', { name: 'an' })).toBeInTheDocument();
    expect(within(table).getByRole('button', { name: 'Aufteilen' })).toBeInTheDocument();
  });

  it('the facts on the left with the raw bank text, the IBAN and the icons, Agent fragen among them', async () => {
    renderHub(world());
    await openIt();
    const left = line().querySelector('.bz-zl') as HTMLElement;
    expect(line().querySelector('.bz-strip')).toHaveClass('bz-strip--left');
    expect(left).toHaveTextContent('KARTE 4413 PAPETERIE SONNHALDE GMBH BERN 12.11.2026');
    expect(left).toHaveTextContent('IBAN CH56 0000 0000 0000 0000 0');
    expect(within(left).getByRole('button', { name: 'Ignorieren' })).toBeInTheDocument();
    expect(within(left).getByRole('button', { name: 'Mit Buchung abgleichen' })).toBeInTheDocument();
  });

  it('`lines.details_place = top` puts the facts in one line on top', async () => {
    renderHub(world(), { 'lines.details_place': 'top' });
    await openIt();
    expect(line().querySelector('.bz-strip')).toHaveClass('bz-strip--top');
  });

  it('Mehr keeps every rare action while the line is open (the row does not change)', async () => {
    renderHub(world());
    await openIt();
    fireEvent.click(within(acts()).getByRole('button', { name: /^Mehr zu/ }));
    const items = await screen.findAllByRole('menuitem');
    expect(items.map((i) => i.textContent)).toEqual(expect.arrayContaining(['Ignorieren', 'Mit Buchung abgleichen']));
  });

  it('unchanged: Freigeben is approve_drafted_action and nothing else', async () => {
    const { calls } = renderHub(world());
    await openIt();
    fireEvent.click(within(acts()).getByRole('button', { name: 'Freigeben' }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'approve_drafted_action')).toHaveLength(1));
    expect(calls.filter((c) => ['book_bank_line', 'ignore_bank_line', 'set_bank_standard'].includes(c.action))).toHaveLength(0);
  });
});

// --- A processor's payout booked with all its parts ------------------------------------------------------------
const PLAN = 'e'.repeat(64);
const PAYOUT_TARGET = {
  kind: 'accounts',
  legs: [
    { accountId: 'acc_33', amountMinor: 45_000, taxCode: 'UST81', taxAmountMinor: 3_372 },
    { accountId: 'acc_33', amountMinor: 32_400, taxCode: 'UST81', taxAmountMinor: 2_428 },
    { accountId: 'acc_56', amountMinor: -2_970 },
    { accountId: 'acc_15', amountMinor: -10_480 },
  ],
  settlement: { system: 'zahlhaus', processor: 'zahlhaus', payoutEventId: 'po_1', planSha256: PLAN },
};
const PAYOUT_MINOR = 45_000 + 32_400 - 2_970 - 10_480;
const IN = { ...draftedBankLine('p1', 'Zahlhaus, Auszahlung', PAYOUT_MINOR), actor: 'system', payload: { bankTxnId: 'btx_p1', text: 'Zahlhaus, Auszahlung', target: PAYOUT_TARGET, idempotencyKey: 'k_p1' }, lineFacts: { date: '2026-11-19', counterparty: 'Zahlhaus Payments', text: 'ZAHLHAUS PAYMENTS AUSZAHLUNG PO-1', amountMinor: PAYOUT_MINOR, currency: 'CHF' } };
const IN_ROW = bankVorschlag('p1', { subtitleParams: { tool: 'book_bank_line', date: '2026-11-19', target: 'Auszahlung', targetKind: 'accounts', counterparty: 'Zahlhaus Payments' }, amountMinor: PAYOUT_MINOR });
const MATCH = {
  system: 'zahlhaus',
  processor: 'zahlhaus',
  clearingAccountId: 'acc_3',
  payoutEventId: 'po_1',
  payoutId: 'PO-1',
  day: '2026-11-19',
  amountMinor: -PAYOUT_MINOR,
  dayDistance: 0,
  composition: {
    basis: 'refs',
    events: [
      { eventId: 'e1', kind: 'sale', amountMinor: 45_000, vatMinor: 3_372, invoiceNumber: 'V-2291' },
      { eventId: 'e2', kind: 'sale', amountMinor: 32_400, vatMinor: 2_428, invoiceNumber: 'V-2293' },
      { eventId: 'e3', kind: 'platform_fee', amountMinor: -2_970, vatMinor: null },
      { eventId: 'e4', kind: 'third_party_payout', amountMinor: -10_480, vatMinor: null },
    ],
  },
};
const payoutWorld = (over: Canned = {}) =>
  world({
    attention_list: ok(groupedOf([IN_ROW], { grouping: 'by_kind' })),
    list_drafted_actions: ok({ actions: [IN] }),
    list_bank_inbox: ok({ lines: [{ ...OUT_INBOX, bankTxnId: 'btx_p1', amountMinor: PAYOUT_MINOR, creditDebit: 'CRDT', counterparty: { name: 'Zahlhaus Payments', iban: null }, remittance: { text: 'ZAHLHAUS PAYMENTS AUSZAHLUNG PO-1', referenceKind: 'NON', referenceValue: null, endToEndId: null } }], summary: [], nextCursor: null }),
    settlement_payout_for_bank_line: ok({ bankTxnId: 'btx_p1', direction: 'in', amountMinor: PAYOUT_MINOR, day: '2026-11-19', match: 'one', matches: [MATCH] }),
    ...over,
  });

/** The same payout, its first sale with the processor's text (synthetic). */
const WORDED: Canned = {
  settlement_payout_for_bank_line: ok({
    bankTxnId: 'btx_p1',
    direction: 'in',
    amountMinor: PAYOUT_MINOR,
    day: '2026-11-19',
    match: 'one',
    matches: [{ ...MATCH, composition: { ...MATCH.composition, events: MATCH.composition.events.map((e, i) => ({ ...e, description: i === 0 ? 'Kurs Aquarell' : null })) } }],
  }),
};

describe('UI pilot: a payout booked with all its parts reads as steps', () => {
  it('step tabs (Auszahlung, Verkäufe, Gebühren, Weitergeleitet) and "Alle"; opens on the first step after the payout', async () => {
    renderHub(payoutWorld(), BEFORE_20_12);
    await openIt('Zahlhaus Payments');
    const tabs = await waitFor(() => {
      const t = within(line()).getAllByRole('tab');
      if (t.length < 5) throw new Error('no steps yet');
      return t;
    });
    // D261 two rows (the default): "Buchung n" before the name, "Alle" with its count; the sums on hover.
    expect(tabs.map((t) => t.textContent?.replace(/[\d.’']+/g, '').replace(/\s+/g, ' ').trim())).toEqual(['Buchung Auszahlung', 'Buchung Verkäufe', 'Buchung Gebühren', 'Buchung Weitergeleitet', 'Alle']);
    expect(tabs[1]).toHaveAttribute('aria-selected', 'true');
    const table = within(line()).getByRole('table', { name: 'Buchung 2' });
    expect(table).toHaveTextContent('V-2291');
    // Unit 2: the step row sets every sale's account, each sale has its own account field; the MWST is read.
    expect(within(table).getByRole('combobox', { name: 'Konto für alle Teile: Verkäufe' })).toBeInTheDocument();
    expect(within(table).getByRole('combobox', { name: 'Konto von Teil 1' })).toBeInTheDocument();
    expect(within(table).queryAllByRole('combobox').filter((c) => /MWST/.test(c.getAttribute('aria-label') ?? ''))).toHaveLength(0);
  });

  it('20.12.2026: "Alle" is the first tab and the one that opens (`lines.multi_all_place`, `lines.multi_start`)', async () => {
    renderHub(payoutWorld());
    await openIt('Zahlhaus Payments');
    const tabs = await waitFor(() => {
      const t = within(line()).getAllByRole('tab');
      if (t.length < 5) throw new Error('no steps yet');
      return t;
    });
    expect(tabs.map((t) => t.textContent?.replace(/[\d.’']+/g, '').replace(/\s+/g, ' ').trim())).toEqual(['Alle', 'Buchung Auszahlung', 'Buchung Verkäufe', 'Buchung Gebühren', 'Buchung Weitergeleitet']);
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
  });

  it('payout member text: a part is named by its invoice and the processor\'s text (`lines.part_names = text`)', async () => {
    renderHub(payoutWorld(WORDED), BEFORE_20_12);
    await openIt('Zahlhaus Payments');
    const table = await waitFor(() => within(line()).getByRole('table', { name: 'Buchung 2' }));
    await waitFor(() => expect(table).toHaveTextContent('V-2291 Kurs Aquarell'));
    expect(table).toHaveTextContent('V-2293');
  });

  it('`lines.part_names = kind` names a part by its invoice only', async () => {
    renderHub(payoutWorld(WORDED), { ...BEFORE_20_12, 'lines.part_names': 'kind' });
    await openIt('Zahlhaus Payments');
    const table = await waitFor(() => within(line()).getByRole('table', { name: 'Buchung 2' }));
    await waitFor(() => expect(table).toHaveTextContent('V-2291'));
    expect(table).not.toHaveTextContent('Kurs Aquarell');
  });

  it('"Alle" shows every step; the payout step reads Bank an the clearing account', async () => {
    renderHub(payoutWorld());
    await openIt('Zahlhaus Payments');
    fireEvent.click(await within(line()).findByRole('tab', { name: 'Alle Buchungen' }));
    const all = within(line()).getByRole('table', { name: 'Alle Buchungen' });
    expect(all.querySelectorAll('[data-group]')).toHaveLength(4);
    expect(all).toHaveTextContent('1020Bankkonto');
    expect(all).toHaveTextContent('1060');
  });

  it('`lines.multi_view = statement` reads it as the processor\'s statement', async () => {
    renderHub(payoutWorld(), { 'lines.multi_view': 'statement' });
    await openIt('Zahlhaus Payments');
    await waitFor(() => expect(line().querySelector('[data-bz-booking="statement"] .bzb--stm')).not.toBeNull());
    expect(line().querySelector('.bzb--stm')).toHaveTextContent('Gutschrift Bank+639.50');
  });

  it('side-by-side 4: the payout names its source with its own glyph, closed and in the rule field', async () => {
    renderHub(payoutWorld());
    await screen.findByText('Zahlhaus Payments');
    await settle();
    expect(row().querySelector('[data-books]')).toHaveTextContent('Auszahlung Zahlhaus Payments');
    expect(row().querySelector('[data-books] [data-source]')).toHaveAttribute('data-source', 'payout');
    await openIt('Zahlhaus Payments');
    expect(within(line()).getByRole('combobox', { name: 'Regel' })).toHaveTextContent('Auszahlung Zahlhaus Payments');
  });

  it('side-by-side 4: an agent draft shows the agent\'s spark and "Vorschlag des Agenten" in the rule field', async () => {
    renderHub(world());
    await openIt();
    expect(row().querySelector('[data-books] [data-source]')).toHaveAttribute('data-source', 'agent');
    expect(within(line()).getByRole('combobox', { name: 'Regel' })).toHaveTextContent('Vorschlag des Agenten');
  });

  it('Freigeben approves the payout as drafted', async () => {
    const { calls } = renderHub(payoutWorld());
    await openIt('Zahlhaus Payments');
    fireEvent.click(within(acts()).getByRole('button', { name: 'Freigeben' }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'approve_drafted_action')).toHaveLength(1));
    expect(calls.filter((c) => c.action === 'book_bank_line')).toHaveLength(0);
  });
});

describe('UI pilot unit 2: a payout\'s parts on another account; their VAT is fixed', () => {
  const stepTab = async (name: RegExp) => {
    fireEvent.click(await within(line()).findByRole('tab', { name }));
    await settle();
  };
  const pick = async (combo: string, option: string | RegExp) => {
    fireEvent.click(within(line()).getByRole('combobox', { name: combo }));
    fireEvent.click(await screen.findByRole('option', { name: option }));
    await settle();
  };

  it('the fee on another account: Buchen books the drafted target with that ONE override, never approves as drafted', async () => {
    const { calls } = renderHub(payoutWorld({ book_bank_line: ok({ state: 'booked', bankTxnId: 'btx_p1' }) }));
    await openIt('Zahlhaus Payments');
    await stepTab(/Gebühren/);
    await pick('Konto von Teil 3', '6570 Informatik, Software und Lizenzen');
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'book_bank_line')).toHaveLength(1));
    expect(calls.filter((c) => c.action === 'approve_drafted_action')).toHaveLength(0);
    const sent = calls.find((c) => c.action === 'book_bank_line')?.input as Record<string, unknown>;
    expect(sent.bankTxnId).toBe('btx_p1');
    expect(sent.target).toEqual({ ...PAYOUT_TARGET, settlement: { ...PAYOUT_TARGET.settlement, overrides: [{ leg: 2, accountId: 'acc_57' }] } });
    expect(typeof sent.idempotencyKey).toBe('string');
  });

  it('the step row sets every sale\'s account: two overrides, one per part', async () => {
    const { calls } = renderHub(payoutWorld({ book_bank_line: ok({ state: 'booked', bankTxnId: 'btx_p1' }) }));
    await openIt('Zahlhaus Payments');
    await stepTab(/Verkäufe/);
    await pick('Konto für alle Teile: Verkäufe', /^3200 /);
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'book_bank_line')).toHaveLength(1));
    const sent = calls.find((c) => c.action === 'book_bank_line')?.input as { target: { settlement: { overrides: unknown } } };
    expect(sent.target.settlement.overrides).toEqual([
      { leg: 0, accountId: 'acc_32' },
      { leg: 1, accountId: 'acc_32' },
    ]);
  });

  it('the VAT of a payout part is read, its reason on hover: the processor\'s statement fixes it', async () => {
    renderHub(payoutWorld({ vat_codes: CODES }));
    await openIt('Zahlhaus Payments');
    await stepTab(/Gebühren/);
    const fixed = line().querySelectorAll('[data-vat-fixed="true"]');
    expect(fixed.length).toBeGreaterThan(0);
    expect(fixed[0]?.getAttribute('aria-label')).toContain('Die MWST ist durch die Abrechnung des Zahlungsdienstes festgelegt.');
    expect(within(line()).queryByRole('combobox', { name: /MWST/ })).toBeNull();
  });

  it('critic F5: the preview refuses the account: a warn glyph at the part with the reason, Buchen disabled with it, nothing booked', async () => {
    const { calls } = renderHub(
      payoutWorld({
        compose_entry: (input) => {
          const settlement = (input.target as { settlement?: { overrides?: unknown[] } } | undefined)?.settlement;
          const refusal = { ok: false, error: 'saldo_activity_changes', field: 'target.settlement.overrides[0].accountId' };
          return ok({
            mode: 'expand',
            composed: settlement?.overrides === undefined,
            stamped: false,
            lines: [],
            captions: [],
            verdict: settlement?.overrides === undefined ? { ok: true } : refusal,
            booking: settlement?.overrides === undefined ? { bookable: true } : { bookable: false, blockedBy: refusal.error, verdict: refusal },
          });
        },
      }),
    );
    await openIt('Zahlhaus Payments');
    await stepTab(/Verkäufe/);
    await pick('Konto von Teil 1', /^3200 /);
    const why = 'Mit der Saldosteuersatzmethode bleibt ein Umsatz in seiner Tätigkeit: Wähle ein Konto derselben bewilligten Tätigkeit.';
    await waitFor(() => expect(within(line()).getByRole('img', { name: why })).toBeInTheDocument());
    const buchen = within(acts()).getByRole('button', { name: 'Buchen' });
    expect(buchen).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(buchen);
    await settle();
    expect(calls.filter((c) => c.action === 'book_bank_line')).toHaveLength(0);
  });

  const CODES = ok({
    taxCodes: [
      { code: 'VST-M', kind: 'input', rateBp: 810, label: 'Vorsteuer Material', active: true, formLine: '400' },
      { code: 'UST81', kind: 'output', rateBp: 810, label: 'Umsatzsteuer 8.1', active: true, formLine: '303' },
      { code: 'EXPORT0', kind: 'zero', rateBp: 0, label: 'Export', active: true, formLine: '220' },
      { code: 'AUSGENOMMEN', kind: 'exempt', rateBp: 0, label: 'Ausgenommen', active: true, formLine: '230' },
    ],
  });

  it('`lines.part_fields = read`: the parts are read, the step row still sets them', async () => {
    renderHub(payoutWorld(), { ...BEFORE_20_12, 'lines.part_fields': 'read' });
    await openIt('Zahlhaus Payments');
    const table = await within(line()).findByRole('table', { name: 'Buchung 2' });
    await settle();
    expect(within(table).queryByRole('combobox', { name: 'Konto von Teil 1' })).toBeNull();
    expect(within(table).getByRole('combobox', { name: 'Konto für alle Teile: Verkäufe' })).toBeInTheDocument();
  });
});

describe('UI pilot: "Ansicht anpassen", the gear on the Pendenzen header', () => {
  it('opens a menu below the gear with one segmented control per view choice, each writing its person setting', async () => {
    const store = prefsStore();
    const canned = world();
    const transport: Transport = async (action, input) => {
      const entry = canned[action];
      if (entry === undefined) return { status: 200, body: { ok: true } };
      return typeof entry === 'function' ? await entry((input ?? {}) as Record<string, unknown>) : entry;
    };
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <PrefsProvider store={store}>
              <MemoryRouter initialEntries={['/attention']}>
                <Routes>
                  <Route path="/attention" element={<Attention />} />
                  <Route path="/my-settings" element={<p data-testid="landed">Meine Einstellungen</p>} />
                </Routes>
              </MemoryRouter>
            </PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await screen.findByText('Papeterie Sonnhalde GmbH');
    const gear = screen.getByRole('button', { name: 'Ansicht anpassen' });
    expect(gear).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(gear);
    expect(gear).toHaveAttribute('aria-expanded', 'true');
    const panel = screen.getByRole('group', { name: 'Ansicht der Bankbuchungen' });
    expect(within(panel).getAllByRole('radiogroup')).toHaveLength(7);
    // D261: the opened line's layout is the gear's first switch, "Zwei Zeilen" by default.
    expect(within(panel).getAllByRole('radiogroup')[0]).toHaveAccessibleName('Geöffnete Bankzeile');
    expect(within(within(panel).getByRole('radiogroup', { name: 'Geöffnete Bankzeile' })).getByRole('radio', { name: 'Zwei Zeilen' })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(within(panel).getByRole('radio', { name: 'Eine Zeile' }));
    expect(store.value('lines.open_layout')).toBe('one_row');
    expect(within(panel).getByRole('radiogroup', { name: 'Buchung mit mehreren Teilen' })).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole('radio', { name: 'Als Abrechnung' }));
    expect(store.value('lines.multi_view')).toBe('statement');
    fireEvent.click(within(panel).getByRole('radio', { name: 'Oben' }));
    expect(store.value('lines.details_place')).toBe('top');
    // Zurück auf Standard: every view choice back to the owner's pick.
    fireEvent.click(within(panel).getByRole('button', { name: 'Zurück auf Standard' }));
    await waitFor(() => expect(store.value('lines.multi_view')).toBe('steps'));
    expect(store.value('lines.details_place')).toBe('left');
    expect(store.value('lines.open_layout')).toBe('two_rows');
    // Escape closes it; the link leads to every setting.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('group', { name: 'Ansicht der Bankbuchungen' })).toBeNull();
    fireEvent.click(gear);
    fireEvent.click(screen.getByRole('link', { name: 'Alle Einstellungen' }));
    expect(await screen.findByTestId('landed')).toBeInTheDocument();
  });
});

describe('D261: the opened line\'s layout is a look, never a booking', () => {
  type Layout = 'two_rows' | 'one_row';
  /**
   * Every write the line sends, its idempotency key aside (a fresh key per click is the commit path's own). The engine's
   * preview (`compose_entry`) is a read behind a debounce: whether it goes out before the click is a matter of
   * milliseconds, not of the layout.
   */
  const writes = (calls: Call[]) =>
    calls
      .filter((c) => !/^(list_|attention_|compose_entry$|settings_get|vat_codes|settlement_|preview_|prefs_)/.test(c.action))
      .map((c) => {
        const { idempotencyKey: _key, ...rest } = c.input;
        return { action: c.action, input: rest };
      });
  const pick = async (combo: string, option: string | RegExp) => {
    fireEvent.click(within(line()).getByRole('combobox', { name: combo }));
    fireEvent.click(await screen.findByRole('option', { name: option }));
    await settle();
  };

  const editedCard = async (layout: Layout) => {
    const { calls } = renderHub(world({ book_bank_line: ok({ state: 'booked', bankTxnId: 'btx_a1' }) }), { 'lines.open_layout': layout });
    await openIt();
    expect(line().querySelector('.bz-strip')).toHaveAttribute('data-open-layout', layout);
    fireEvent.change(within(line()).getByRole('textbox', { name: 'Buchungstext' }), { target: { value: 'Papeterie Sonnhalde GmbH, Druckerpatronen' } });
    await pick('Konto', /^6500 /);
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'book_bank_line')).toHaveLength(1));
    // A second booking would go out once the first is answered.
    await settle();
    expect(calls.filter((c) => c.action === 'book_bank_line')).toHaveLength(1);
    const sent = writes(calls);
    cleanup();
    return sent;
  };

  const editedPayout = async (layout: Layout) => {
    const { calls } = renderHub(payoutWorld({ book_bank_line: ok({ state: 'booked', bankTxnId: 'btx_p1' }) }), { 'lines.open_layout': layout });
    await openIt('Zahlhaus Payments');
    fireEvent.click(await within(line()).findByRole('tab', { name: /Gebühren/ }));
    await settle();
    await pick('Konto von Teil 3', '6570 Informatik, Software und Lizenzen');
    fireEvent.click(within(acts()).getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(calls.filter((c) => c.action === 'book_bank_line')).toHaveLength(1));
    // A second booking would go out once the first is answered.
    await settle();
    expect(calls.filter((c) => c.action === 'book_bank_line')).toHaveLength(1);
    const sent = writes(calls);
    cleanup();
    return sent;
  };

  it('an edited card payment sends the same payload under two_rows and one_row', async () => {
    const two = await editedCard('two_rows');
    resetPrefsModuleForTests();
    const one = await editedCard('one_row');
    expect(two.some((w) => w.action === 'book_bank_line')).toBe(true);
    expect(two).toEqual(one);
  });

  it('an edited payout part sends the same payload under two_rows and one_row', async () => {
    const two = await editedPayout('two_rows');
    resetPrefsModuleForTests();
    const one = await editedPayout('one_row');
    expect(two.find((w) => w.action === 'book_bank_line')?.input.target).toEqual({ ...PAYOUT_TARGET, settlement: { ...PAYOUT_TARGET.settlement, overrides: [{ leg: 2, accountId: 'acc_57' }] } });
    expect(two).toEqual(one);
  });
});

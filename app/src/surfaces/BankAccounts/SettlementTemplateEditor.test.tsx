/**
 * A43 §3: the booking template editor. What it sends (`set_settlement_template` with the clearing account and
 * every kind that is not left unset), what it shows (the engine's defaults for a new source), that a refusal
 * is worded by its code, and the padlock. Canned transport, synthetic data: an invented platform, accounts and
 * codes.
 */
import { useState } from 'react';
import { describe, it, expect } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { MemoryRouter } from 'react-router-dom';
import { SETTLEMENT_KINDS, SettlementTemplateEditor } from './SettlementTemplateEditor';
// The engine's own list_accounts answer for the shipped chart (pinned by test/accounts/studio-list-accounts-fixture.test.mjs).
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const refusal = (error: string): RestResponse => ({ status: 422, body: { ok: false, error } });

const CODES = [{ code: 'UST81', kind: 'output', rateBp: 810, formLine: '303', label: 'Umsatzsteuer 8.1%', active: true }];

type Call = { action: string; input: Record<string, unknown> };

function renderEditor(answer: (action: string) => RestResponse | undefined, canPost = true) {
  const calls: Call[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: input as Record<string, unknown> });
    const own = answer(action);
    if (own !== undefined) return own;
    if (action === 'list_accounts') return ok({ accounts: listAccountsFixture.accounts });
    if (action === 'vat_codes') return ok({ taxCodes: CODES });
    if (action === 'settlement_clearing_question') return ok({ asks: false, from: null, confirmed: true, then: [], closedPeriods: [], rules: [], left: [] });
    return ok({ templates: [] });
  };
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <MemoryRouter><I18nProvider initialLocale="de-CH">
        <SettlementTemplateEditor workspaceId="ws_test" system="kurswerk" processor="zahlfix" canPost={canPost} />
      </I18nProvider></MemoryRouter>
    </TillClientProvider>,
  );
  return calls;
}

async function pick(name: string, option: string) {
  await userEvent.click(await screen.findByRole('combobox', { name }));
  await userEvent.click(screen.getByRole('option', { name: option }));
}

describe('the settlement template editor', () => {
  it('a new source starts on the engine defaults and saves only the kinds that are set', async () => {
    const calls = renderEditor((action) => (action === 'set_settlement_template' ? ok({ templateId: 'stltpl_1', changed: true }) : undefined));
    expect(await screen.findByRole('combobox', { name: 'Auszahlung: Buchung' })).toHaveTextContent('Überspringen');
    expect(screen.getByRole('combobox', { name: 'Anderes: Buchung' })).toHaveTextContent('Mich fragen');
    expect(screen.getByRole('combobox', { name: 'Verkauf: Buchung' })).toHaveTextContent('Nicht gesetzt');
    await pick('Durchlaufkonto', '1100 Forderungen aus Lieferungen und Leistungen');
    await pick('Verkauf: Buchung', 'Buchen');
    await pick('Verkauf: Konto', '3400 Erlöse aus Dienstleistungen');
    await pick('Verkauf: Steuercode', 'UST81 Umsatzsteuer 8.1%');
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'set_settlement_template')).toBe(true));
    const saved = calls.find((c) => c.action === 'set_settlement_template');
    expect(saved?.input).toMatchObject({
      system: 'kurswerk',
      processor: 'zahlfix',
      clearingAccountId: 'acc_4',
      kinds: { sale: { action: 'book', accountId: 'acc_33', taxCode: 'UST81' }, bank_payout: { action: 'skip' }, other: { action: 'attention' } },
    });
    expect('refund' in (saved?.input['kinds'] as Record<string, unknown>)).toBe(false);
    expect(await screen.findByText('Gespeichert')).toBeInTheDocument();
  });

  it('a refusal is worded by its code', async () => {
    renderEditor((action) => (action === 'set_settlement_template' ? refusal('account_archived') : undefined));
    await pick('Durchlaufkonto', '1100 Forderungen aus Lieferungen und Leistungen');
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(await screen.findByText('Dieses Konto ist archiviert.')).toBeInTheDocument();
  });

  it('a payout booked to a revenue account is refused in its own words (D203, payout_not_turnover)', async () => {
    renderEditor((action) => (action === 'set_settlement_template' ? refusal('payout_not_turnover') : undefined));
    await pick('Durchlaufkonto', '1100 Forderungen aus Lieferungen und Leistungen');
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    expect(await screen.findByText('Eine Auszahlung ist nie Umsatz: buche sie auf ein Durchlaufkonto oder das Bankkonto, nicht auf ein Erlöskonto.')).toBeInTheDocument();
  });

  it('a failed read shows the error, and without the post right the padlock', async () => {
    renderEditor((action) => (action === 'vat_codes' ? refusal('forbidden') : undefined));
    expect(await screen.findByRole('button', { name: /erneut|Wiederholen|nochmals/i })).toBeInTheDocument();
  });

  it('without the post right there is nothing to edit', () => {
    renderEditor(() => undefined, false);
    expect(screen.queryByRole('button', { name: 'Speichern' })).toBeNull();
    expect(screen.getByText('Eine Buchungsvorlage bearbeiten braucht das Recht zu buchen.')).toBeInTheDocument();
  });

  describe('live, under a settings row', () => {
    const [A3400, A3200] = ['3400', '3200'].map((n) => listAccountsFixture.accounts.find((a) => a.number === n)!);
    const label = (a: { number: string; name: string }) => `${a.number} ${a.name}`;
    const unset = Object.fromEntries(SETTLEMENT_KINDS.map((k) => [k, { action: 'unmapped' }]));
    const engineDefaults = { reserve: { action: 'skip' }, bank_payout: { action: 'skip' }, bank_payout_summary: { action: 'skip' }, other: { action: 'attention' } };
    type Kinds = Record<string, { action: string; accountId?: string; taxCode?: string | null }>;

    /** An engine that keeps the template and describes it as the real one does; `refuse` says no to a write. */
    function world(kinds: Kinds | null, refuse: (input: { kinds: Kinds }, n: number) => string | null | Promise<string | null> = () => null) {
      const describeIt = (clearingAccountId: string, k: Kinds) => ({ clearingAccountId, kinds: { ...unset, ...engineDefaults, ...k } as Kinds });
      const w = { template: kinds === null ? null : describeIt('acc_4', kinds), sent: [] as { clearingAccountId: string; kinds: Kinds }[], undo: null as (() => Promise<unknown>) | null, told: 0 };
      const transport: Transport = async (action, input) => {
        if (action === 'list_accounts') return ok({ accounts: listAccountsFixture.accounts });
        if (action === 'vat_codes') return ok({ taxCodes: CODES });
        if (action === 'get_settlement_template') return ok({ templates: w.template === null ? [] : [{ template: structuredClone(w.template) }] });
        if (action === 'settlement_clearing_question') return ok({ asks: false, from: null, confirmed: true, then: [], closedPeriods: [], rules: [], left: [] });
        const set = input as unknown as { clearingAccountId: string; kinds: Kinds };
        w.sent.push(set);
        const no = await refuse(set, w.sent.length);
        if (no !== null) return refusal(no);
        w.template = describeIt(set.clearingAccountId, set.kinds);
        return ok({ changed: true, template: structuredClone(w.template) });
      };
      function Host() {
        const [open, setOpen] = useState(true);
        const [version, setVersion] = useState(0);
        return (
          <>
            <button type="button" onClick={() => setOpen(!open)}>
              Zeile
            </button>
            {open && (
              <SettlementTemplateEditor
                workspaceId="ws_test"
                system="kurswerk"
                processor="zahlfix"
                canPost
                live
                version={version}
                onStored={(undo) => {
                  w.undo = undo;
                  w.told += 1;
                  setVersion((n) => n + 1);
                }}
              />
            )}
          </>
        );
      }
      render(
        <TillClientProvider client={new TillClient(transport)}>
          <MemoryRouter><I18nProvider initialLocale="de-CH">
            <Host />
          </I18nProvider></MemoryRouter>
        </TillClientProvider>,
      );
      return w;
    }
    const box = (name: string) => screen.findByRole('combobox', { name });
    const SALE = { sale: { action: 'book', accountId: A3400!.id, taxCode: null } };

    it('a kind set to «Buchen» waits for its account; what else is picked is stored', async () => {
      const w = world(SALE);
      await pick('Rückerstattung: Buchung', 'Buchen');
      await pick('Reserve: Buchung', 'Mich fragen');
      await waitFor(() => expect(w.template!.kinds['reserve']).toEqual({ action: 'attention' }));
      expect(w.template!.kinds['refund']).toEqual({ action: 'unmapped' });
      expect(await box('Rückerstattung: Buchung')).toHaveTextContent('Buchen');
      await pick('Rückerstattung: Konto', label(A3400!));
      await waitFor(() => expect(w.template!.kinds).toMatchObject({ ...SALE, refund: { action: 'book', accountId: A3400!.id }, reserve: { action: 'attention' } }));
    });

    it('a refused pick stays with «Nicht gespeichert», nothing is stored and nobody is told it was', async () => {
      const w = world(SALE, () => 'payout_not_turnover');
      await pick('Reserve: Buchung', 'Mich fragen');
      expect(await screen.findByText(/Nicht gespeichert\. .*Eine Auszahlung ist nie Umsatz/)).toBeInTheDocument();
      expect(await box('Reserve: Buchung')).toHaveTextContent('Mich fragen');
      expect(w.template!.kinds['reserve']).toEqual({ action: 'skip' });
      expect(w.told).toBe(0);
    });

    it('a pick that fails while the next one waits goes with that one: the screen and the engine say the same', async () => {
      let go = () => {};
      const gate = new Promise<void>((r) => {
        go = r;
      });
      const w = world(SALE, async (_i, n) => (n === 1 ? gate.then(() => 'network') : null));
      await pick('Reserve: Buchung', 'Mich fragen');
      await pick('Rückerstattung: Buchung', 'Überspringen');
      expect(w.sent).toHaveLength(1);
      go();
      await waitFor(() => expect(w.template!.kinds).toMatchObject({ reserve: { action: 'attention' }, refund: { action: 'skip' } }));
      expect(await box('Reserve: Buchung')).toHaveTextContent('Mich fragen');
      expect(await box('Rückerstattung: Buchung')).toHaveTextContent('Überspringen');
      await waitFor(() => expect(screen.queryByText(/Nicht gespeichert/)).toBeNull());
    });

    it('two kinds on an account archived since are repaired one after the other', async () => {
      const old = 'acc_archived';
      const w = world({ sale: { action: 'book', accountId: old, taxCode: null }, refund: { action: 'book', accountId: old, taxCode: null } }, (i) => (Object.values(i.kinds).some((k) => k.accountId === old) ? 'account_archived' : null));
      await pick('Verkauf: Konto', label(A3200!));
      await screen.findByText(/Nicht gespeichert/);
      await pick('Rückerstattung: Konto', label(A3200!));
      await waitFor(() => expect(w.template!.kinds).toMatchObject({ sale: { accountId: A3200!.id }, refund: { accountId: A3200!.id } }));
      await waitFor(() => expect(screen.queryByText(/Nicht gespeichert/)).toBeNull());
    });

    it('the way back works after the row was closed, takes back only that pick, and the open editor shows it', async () => {
      const w = world(SALE);
      await pick('Reserve: Buchung', 'Mich fragen');
      await waitFor(() => expect(w.undo).not.toBeNull());
      const undo = w.undo!;
      await userEvent.click(screen.getByRole('button', { name: 'Zeile' }));
      await userEvent.click(screen.getByRole('button', { name: 'Zeile' }));
      await pick('Rückerstattung: Buchung', 'Überspringen');
      await waitFor(() => expect(w.template!.kinds['refund']).toEqual({ action: 'skip' }));
      await act(async () => {
        expect(await undo()).toBeNull();
      });
      expect(w.template!.kinds).toMatchObject({ reserve: { action: 'skip' }, refund: { action: 'skip' } });
      await waitFor(async () => expect(await box('Reserve: Buchung')).toHaveTextContent('Überspringen'));
      expect(w.undo).toBeNull();
    });

    it('a pick keeps what somebody else changed since the row was opened', async () => {
      const w = world(SALE);
      await box('Reserve: Buchung');
      w.template!.kinds['service_fee'] = { action: 'skip' };
      await pick('Reserve: Buchung', 'Mich fragen');
      await waitFor(() => expect(w.template!.kinds).toMatchObject({ reserve: { action: 'attention' }, service_fee: { action: 'skip' } }));
      await waitFor(async () => expect(await box('Servicegebühr: Buchung')).toHaveTextContent('Überspringen'));
    });

    it('a new source stores nothing before its clearing account is known, and has no way back from its first', async () => {
      const w = world(null);
      await pick('Reserve: Buchung', 'Mich fragen');
      expect(w.sent).toHaveLength(0);
      await pick('Durchlaufkonto', '1100 Forderungen aus Lieferungen und Leistungen');
      await waitFor(() => expect(w.template).not.toBeNull());
      expect(w.template).toMatchObject({ clearingAccountId: 'acc_4', kinds: { reserve: { action: 'attention' }, bank_payout: { action: 'skip' } } });
      await waitFor(() => expect(w.told).toBe(1));
      expect(w.undo).toBeNull();
    });

    it('a kind with a rule of its own is never offered as unset', async () => {
      world(SALE);
      await userEvent.click(await box('Reserve: Buchung'));
      expect(screen.queryByRole('option', { name: 'Nicht gesetzt' })).toBeNull();
    });
  });
});

/**
 * N02 R1, the shared confirm of a second booking of a receipt: the card's warning, the alertdialog
 * (reason required, stays open with the reason on a refused retry, axe clean), and which refusals are a
 * question at all (`override` hint under `confirm`; never under `refuse`).
 */
import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';
import { useEffect, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../i18n';
import { TillClient, type Err, type RestResponse, type Transport } from '../lib/client';
import { TillClientProvider } from '../lib/client-context';
import { WorkspaceProvider } from '../app/workspace';
import { hasHeldMarker, isBookAgainRefusal, isReceiptAssignedRefusal, parseAssignmentHolders, parseReceiptHolders } from '../lib/receiptHolders';
import { ReceiptHolderNotice, useBookAgain, type BookAgainAct, type BookAgainRetry } from './BookAgain';

const HOLDERS = [
  { entityKind: 'journal_entry', entityId: 'je_1', reservedBy: null },
  { entityKind: 'drafted_action', entityId: 'act_2', reservedBy: 'act_2' },
];
const CONFIRMABLE: Err = { ok: false, error: 'receipt_already_booked', holders: HOLDERS, override: 'bookAgain with overrideReason' };

function Harness({ refusal, retry, act }: { refusal: Err; retry: BookAgainRetry; act?: BookAgainAct }) {
  const { ask, dialog } = useBookAgain();
  useEffect(() => {
    ask(refusal, retry, act);
  }, [ask, refusal, retry, act]);
  return <>{dialog}</>;
}

describe('BookAgain (N02 R1)', () => {
  it('only a refusal with the override hint is a question', () => {
    expect(isBookAgainRefusal(CONFIRMABLE)).toBe(true);
    expect(isBookAgainRefusal({ ok: false, error: 'receipt_already_booked', holders: HOLDERS, setting: 'files.duplicate_beleg' })).toBe(false);
    expect(isBookAgainRefusal({ ok: false, error: 'holders_changed' })).toBe(false);
    expect(parseReceiptHolders([{ entityKind: 'payment', entityId: 7 }, 'noise', { entityId: 'x' }])).toEqual([{ entityKind: 'payment', entityId: null, reservedBy: null }]);
  });

  it('the card warning names where the receipt is booked, each kind once', () => {
    render(
      <I18nProvider>
        <ReceiptHolderNotice holders={[...HOLDERS, { entityKind: 'journal_entry', entityId: 'je_3', reservedBy: null }]} />
      </I18nProvider>,
    );
    expect(screen.getByText('Dieser Beleg ist bereits gebucht (Buchung, anderer Vorschlag, wartet).')).toBeInTheDocument();
  });

  it('D204 confirms with no reason field, stays open on a refused retry, and closes once the retry landed', async () => {
    const sent: unknown[] = [];
    let answer: Err | null = { ok: false, error: 'store_busy', retryable: true };
    const retry: BookAgainRetry = async (confirmation) => {
      sent.push(confirmation);
      return answer;
    };
    const { container } = render(
      <I18nProvider>
        <Harness refusal={CONFIRMABLE} retry={retry} />
      </I18nProvider>,
    );
    const dialog = await screen.findByRole('alertdialog', { name: 'Beleg schon gebucht' });
    expect(within(dialog).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Buchung', 'anderer Vorschlag, wartet']);
    expect(within(dialog).queryByLabelText('Notiz (freiwillig)')).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Trotzdem buchen' }));
    await waitFor(() => expect(sent).toEqual([{ bookAgain: true }]));
    // Refused: the dialog stays.
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    answer = null;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Trotzdem buchen' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });
});

describe('the dialog says what the click does and who holds the receipt', () => {
  const retry: BookAgainRetry = () => new Promise(() => {});
  function show(refusal: Err, act: BookAgainAct | undefined, answers: Record<string, RestResponse>) {
    const calls: { action: string; input: Record<string, unknown> }[] = [];
    const transport: Transport = async (action, input) => {
      calls.push({ action, input });
      return answers[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
    };
    render(
      <MemoryRouter>
        <TillClientProvider client={new TillClient(transport)}>
          <I18nProvider initialLocale="de-CH">
            <WorkspaceProvider initialId="ws_test">
              <Harness refusal={refusal} retry={retry} {...(act !== undefined ? { act } : {})} />
            </WorkspaceProvider>
          </I18nProvider>
        </TillClientProvider>
      </MemoryRouter>,
    );
    return calls;
  }
  const held = (entityKind: string, entityId: string): Err => ({ ...CONFIRMABLE, holders: [{ entityKind, entityId, reservedBy: null }] });
  const ENTRY: RestResponse = {
    status: 200,
    body: {
      ok: true,
      entry: { id: 'entry_225', number: '225', date: '2026-10-14', description: 'Papier Erfunden AG' },
      lines: [{ baseDebit: 1000, baseCredit: 0, baseCurrency: 'CHF' }, { baseDebit: 250, baseCredit: 0, baseCurrency: 'CHF' }, { baseDebit: 0, baseCredit: 1250, baseCurrency: 'CHF' }],
    },
  };

  it('a caller that only attaches reads as attaching, before and during the act, and names the booking, linked, without its id', async () => {
    show(held('journal_entry', 'entry_225'), 'attach', { get_entry: ENTRY });
    const dialog = await screen.findByRole('alertdialog', { name: 'Beleg schon gebucht' });
    const link = await within(dialog).findByRole('link', { name: /^Buchung 225, 14\.10\.2026, Papier Erfunden AG, CHF\s12\.50$/ });
    expect(link).toHaveAttribute('href', '/journal?entry=entry_225');
    expect(dialog).not.toHaveTextContent('entry_225');
    expect(dialog).not.toHaveTextContent(/buchen|zweites Mal/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Trotzdem anhängen' }));
    expect(await within(dialog).findByRole('button', { name: 'Wird angehängt …' })).toBeDisabled();
  });

  it('following the link to the record closes the question', async () => {
    show(held('journal_entry', 'entry_225'), 'attach', { get_entry: ENTRY });
    fireEvent.click(await screen.findByRole('link', { name: /^Buchung 225/ }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('a caller that books says booking', async () => {
    show(held('journal_entry', 'entry_225'), undefined, { get_entry: ENTRY });
    const dialog = await screen.findByRole('alertdialog', { name: 'Beleg schon gebucht' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Trotzdem buchen' }));
    expect(await within(dialog).findByRole('button', { name: 'Wird gebucht …' })).toBeDisabled();
  });

  it('a seat that may not read the record learns its kind and nothing else', async () => {
    const calls = show(held('vendor_bill', 'vbill_7'), 'attach', { get_vendor_bill: { status: 403, body: { ok: false, error: 'permission_denied' } } });
    const dialog = await screen.findByRole('alertdialog', { name: 'Beleg schon gebucht' });
    await waitFor(() => expect(calls.some((c) => c.action === 'get_vendor_bill' && c.input.vendorBillId === 'vbill_7')).toBe(true));
    expect(within(dialog).getByRole('listitem')).toHaveTextContent(/^Kreditorenrechnung$/);
    expect(within(dialog).queryByRole('link')).toBeNull();
    expect(dialog).not.toHaveTextContent('vbill_7');
  });

  it.each([
    ['vendor_bill', 'get_vendor_bill', { vendorBill: { vendorName: 'Erfunden AG', billDate: '2026-07-01', vendorReference: 'RE-9', currency: 'CHF', grossMinor: 1250 } }, /^Kreditorenrechnung RE-9, 01\.07\.2026, Erfunden AG, CHF\s12\.50$/, '/bills?bill=x_1'],
    ['document', 'get_document', { document: { number: 'R-2026-0001', issueDate: '2026-07-19', currency: 'EUR', totalMinor: 5405 } }, /^Rechnung R-2026-0001, 19\.07\.2026, EUR\s54\.05$/, '/documents/x_1'],
    ['payment', 'get_payment', { payment: { date: '2026-07-20', currency: 'CHF', amountMinor: 1250, counterparty: { name: 'Erfunden AG' } } }, /^Zahlung, 20\.07\.2026, Erfunden AG, CHF\s12\.50$/, '/payments?payment=x_1'],
    ['bank_txn', 'list_bank_inbox', { lines: [{ bookingDate: '2026-10-14', amountMinor: -1250, currency: 'CHF', counterparty: { name: 'Erfunden AG' } }] }, /^Bankzeile, 14\.10\.2026, Erfunden AG, CHF\s?.12\.50$/, '/bank?line=x_1'],
    ['expense_claim', 'expense_claim_get', { claim: { number: 'SP-3', title: 'Messe' } }, /^Spesenabrechnung SP-3, Messe$/, '/personal'],
  ])('%s is read with its own verb', async (kind, verb, body, words, href) => {
    show(held(kind, 'x_1'), 'attach', { [verb]: { status: 200, body: { ok: true, ...body } } });
    expect(await screen.findByRole('link', { name: words })).toHaveAttribute('href', href);
  });
});

describe('D204: the optional note when audit.ask_reason is optional', () => {
  it('offers the note, never blocks the button, and sends overrideReason only when written', async () => {
    const sent: unknown[] = [];
    const transport: Transport = async (action) =>
      action === 'settings_get'
        ? { status: 200, body: { ok: true, setting: { key: 'audit.ask_reason', value: 'optional' } } }
        : { status: 404, body: { ok: false, error: 'unknown_action' } };
    render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider initialLocale="de-CH">
          <WorkspaceProvider initialId="ws_test">
            <Harness
              refusal={CONFIRMABLE}
              retry={async (c) => {
                sent.push(c);
                return null;
              }}
            />
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    const dialog = await screen.findByRole('alertdialog', { name: 'Beleg schon gebucht' });
    fireEvent.change(await within(dialog).findByLabelText('Notiz (freiwillig)'), { target: { value: '  Zwei Positionen  ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Trotzdem buchen' }));
    await waitFor(() => expect(sent).toEqual([{ bookAgain: true, overrideReason: 'Zwei Positionen' }]));
  });
});

describe('A41.3 re-cut v3: a receipt assigned to a bank line (receipt_assigned)', () => {
  const ASSIGNED: Err = { ok: false, error: 'receipt_assigned', holders: [{ bankTxnId: 'bt_7', assignmentId: 'ba_7', source: 'person' }] };

  function withEngine(ui: ReactNode, calls: { action: string; input: Record<string, unknown> }[], release: RestResponse = { status: 200, body: { ok: true, bankTxnId: 'bt_7', releasedAssignmentId: 'ba_7', alreadyReleased: false } }) {
    const transport: Transport = async (action, input) => {
      calls.push({ action, input });
      if (action === 'list_bank_inbox')
        return { status: 200, body: { ok: true, lines: [{ bankTxnId: 'bt_7', bookingDate: '2026-10-14', amountMinor: -1_250, currency: 'CHF', counterparty: { name: 'Wolkenhaus Hosting AG', iban: null } }], summary: [] } };
      if (action === 'release_beleg') return release;
      return { status: 404, body: { ok: false, error: 'unknown_action' } };
    };
    return render(
      <MemoryRouter>
        <TillClientProvider client={new TillClient(transport)}>
          <I18nProvider initialLocale="de-CH">
            <WorkspaceProvider initialId="ws_test">{ui}</WorkspaceProvider>
          </I18nProvider>
        </TillClientProvider>
      </MemoryRouter>,
    );
  }

  it('names the line that holds it; Lösen releases it there, and only then Nochmals sends the act again, once', async () => {
    const calls: { action: string; input: Record<string, unknown> }[] = [];
    const sent: unknown[] = [];
    const retry: BookAgainRetry = async (confirmation) => {
      sent.push(confirmation);
      return null;
    };
    withEngine(<Harness refusal={ASSIGNED} retry={retry} />, calls);
    const dialog = await screen.findByRole('alertdialog', { name: 'Beleg einer Bankzeile zugeordnet' });
    expect(await within(dialog).findByText(/Bankzeile vom 14\.10\.2026, Wolkenhaus Hosting AG, CHF\s?-?12\.50/)).toBeInTheDocument();
    expect(within(dialog).getByText('von dir zugeordnet')).toBeInTheDocument();
    expect(within(dialog).getByRole('link', { name: 'Bankzeile öffnen' })).toHaveAttribute('href', '/bank?line=bt_7');
    // Nothing is sent again before the person released the receipt and asked for it.
    expect(within(dialog).queryByRole('button', { name: 'Nochmals' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lösen' }));
    await waitFor(() => expect(calls.find((c) => c.action === 'release_beleg')?.input).toMatchObject({ workspaceId: 'ws_test', bankTxnId: 'bt_7' }));
    expect(sent).toEqual([]);
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Nochmals' }));
    await waitFor(() => expect(sent).toEqual([undefined]));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('a refused release is said, and the act is never sent again; closing sends nothing', async () => {
    const calls: { action: string; input: Record<string, unknown> }[] = [];
    const sent: unknown[] = [];
    const retry: BookAgainRetry = async (confirmation) => {
      sent.push(confirmation);
      return null;
    };
    withEngine(<Harness refusal={ASSIGNED} retry={retry} />, calls, { status: 403, body: { ok: false, error: 'human_only' } });
    const dialog = await screen.findByRole('alertdialog', { name: 'Beleg einer Bankzeile zugeordnet' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lösen' }));
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Nochmals' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(sent).toEqual([]);
  });

  it('the holder kind beleg_assignment has its words on a card, and the refusal parses defensively', () => {
    render(
      <I18nProvider>
        <ReceiptHolderNotice holders={[{ entityKind: 'beleg_assignment', entityId: 'ba_7', reservedBy: null }]} />
      </I18nProvider>,
    );
    expect(screen.getByText('Dieser Beleg ist einer Bankzeile zugeordnet.')).toBeInTheDocument();
    expect(screen.queryByText(/bereits gebucht/)).toBeNull();
    expect(isReceiptAssignedRefusal(ASSIGNED)).toBe(true);
    expect(isReceiptAssignedRefusal({ ok: false, error: 'receipt_already_booked', holders: [] })).toBe(false);
    expect(parseAssignmentHolders([{ bankTxnId: 'bt_1', source: 'machine' }, { source: 'person' }])).toEqual([{ bankTxnId: 'bt_1', assignmentId: null, source: null }]);
  });
});

describe('A41.3 v3: the drafted card names the assignment hold and offers Lösen', () => {
  it('a beleg_assignment holder with its bank line: the line in words, its link, Lösen (release_beleg)', async () => {
    const calls: { action: string; input: Record<string, unknown> }[] = [];
    const transport: Transport = async (action, input) => {
      calls.push({ action, input });
      if (action === 'list_bank_inbox')
        return { status: 200, body: { ok: true, lines: [{ bankTxnId: 'bt_7', bookingDate: '2026-10-14', amountMinor: -1_250, currency: 'CHF', counterparty: { name: 'Wolkenhaus Hosting AG', iban: null } }], summary: [] } };
      if (action === 'release_beleg') return { status: 200, body: { ok: true, bankTxnId: 'bt_7', releasedAssignmentId: 'ba_7', alreadyReleased: false } };
      return { status: 404, body: { ok: false, error: 'unknown_action' } };
    };
    const holders = parseReceiptHolders([{ entityKind: 'beleg_assignment', entityId: 'ba_7', reservedBy: null, assignmentId: 'ba_7', bankTxnId: 'bt_7', source: 'engine_unique' }]);
    render(
      <MemoryRouter>
        <TillClientProvider client={new TillClient(transport)}>
          <I18nProvider initialLocale="de-CH">
            <WorkspaceProvider initialId="ws_test">
              <ReceiptHolderNotice holders={holders} />
            </WorkspaceProvider>
          </I18nProvider>
        </TillClientProvider>
      </MemoryRouter>,
    );
    expect(screen.getByText('Dieser Beleg ist einer Bankzeile zugeordnet.')).toBeInTheDocument();
    expect(screen.queryByText(/bereits gebucht/)).toBeNull();
    expect(await screen.findByText(/Bankzeile vom 14\.10\.2026, Wolkenhaus Hosting AG/)).toBeInTheDocument();
    expect(screen.getByText('von TILL zugeordnet')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Bankzeile öffnen' })).toHaveAttribute('href', '/bank?line=bt_7');
    fireEvent.click(screen.getByRole('button', { name: 'Lösen' }));
    await waitFor(() => expect(calls.find((c) => c.action === 'release_beleg')?.input).toMatchObject({ bankTxnId: 'bt_7' }));
    expect(await screen.findByText('Gelöst. Die Bankzeile wartet wieder auf einen Beleg.')).toBeInTheDocument();
    // Approving stays the person's own next click: nothing else was sent.
    expect(calls.map((c) => c.action).filter((a) => a !== 'list_bank_inbox')).toEqual(['release_beleg']);
  });
});

describe('A41.3 r4 C1: the redacted hold (receipt_held) for a seat without the receipt read right', () => {
  const MARKER = { entityKind: 'receipt_held', entityId: null, reservedBy: null };

  it('the card says it in words, with no line, no link and no Lösen', () => {
    render(
      <MemoryRouter>
        <I18nProvider initialLocale="de-CH">
          <ReceiptHolderNotice holders={parseReceiptHolders([MARKER])} />
        </I18nProvider>
      </MemoryRouter>,
    );
    expect(screen.getByText('Dieser Beleg ist einer Bankzeile zugeordnet.')).toBeInTheDocument();
    expect(screen.queryByText(/bereits gebucht/)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Lösen' })).toBeNull();
    expect(hasHeldMarker([MARKER])).toBe(true);
  });

  it('the refusal opens the dialog with the marker in words, and offers neither a line, a link, Lösen nor Nochmals', async () => {
    const sent: unknown[] = [];
    const calls: string[] = [];
    const transport: Transport = async (action) => {
      calls.push(action);
      return { status: 404, body: { ok: false, error: 'unknown_action' } };
    };
    render(
      <MemoryRouter>
        <TillClientProvider client={new TillClient(transport)}>
          <I18nProvider initialLocale="de-CH">
            <WorkspaceProvider initialId="ws_test">
              <Harness
                refusal={{ ok: false, error: 'receipt_assigned', holders: [MARKER] }}
                retry={async (c) => {
                  sent.push(c);
                  return null;
                }}
              />
            </WorkspaceProvider>
          </I18nProvider>
        </TillClientProvider>
      </MemoryRouter>,
    );
    const dialog = await screen.findByRole('alertdialog', { name: 'Beleg einer Bankzeile zugeordnet' });
    expect(within(dialog).getByText('Beleg ist einer Bankzeile zugeordnet')).toBeInTheDocument();
    expect(within(dialog).getByText('Wer die Belege sehen darf, kann ihn auf der Bankzeile lösen.')).toBeInTheDocument();
    expect(within(dialog).queryByRole('link')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Lösen' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Nochmals' })).toBeNull();
    // No line is read and nothing is released or sent again.
    expect(calls.filter((c) => c !== 'settings_get')).toEqual([]); // D204: only the reason setting is read
    fireEvent.click(within(dialog).getByRole('button', { name: 'Abbrechen' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(sent).toEqual([]);
  });
});

describe('A41.3: the card tells a booked receipt from an assigned one', () => {
  it('a booking holder says "bereits gebucht", an assignment holder says "zugeordnet", each once', () => {
    render(
      <MemoryRouter>
        <I18nProvider initialLocale="de-CH">
          <ReceiptHolderNotice holders={parseReceiptHolders([{ entityKind: 'journal_entry', entityId: 'je_1' }, { entityKind: 'receipt_held', entityId: null, reservedBy: null }])} />
        </I18nProvider>
      </MemoryRouter>,
    );
    expect(screen.getByText('Dieser Beleg ist bereits gebucht (Buchung).')).toBeInTheDocument();
    expect(screen.getByText('Dieser Beleg ist einer Bankzeile zugeordnet.')).toBeInTheDocument();
  });
});

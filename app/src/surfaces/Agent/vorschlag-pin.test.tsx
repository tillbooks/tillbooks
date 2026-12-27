/**
 * WHAT YOU APPROVED IS WHAT RUNS (critic N1) at the surface. The card used to show `invoiceId` and
 * nothing else for an `issue_invoice` Vorschlag, so the person could not see that the draft behind it
 * was CHF 99,999 rather than the CHF 1,000 the agent had talked about. The engine now freezes the
 * record's key figures at the proposal; these tests hold that the card leads with them, says when the
 * record changed since (and holds the approve), and that a `vorschlag_stale` refusal is named in words
 * on both decision surfaces instead of landing silently.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider, useI18n } from '../../i18n';
import { CapabilitiesContext, ALLOW_ALL } from '../../lib/capabilities';
import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { Departures } from '../Attention/Departures';
import { Agent } from './index';
import { VorschlagDetail } from './VorschlagDetail';
import { itemOf, kindOf } from './vorschlagView';
import type { AccountNameMap } from './vorschlagDetails';

/** D197: the read-back a person judges before approving is the detail pane of the Vorschläge screen. */
function Detail({ action, accountNames }: { action: DraftedAction; accountNames?: AccountNameMap; onApprove?: unknown; onReject?: unknown }) {
  return <VorschlagDetail item={itemOf(action, action)} {...(accountNames !== undefined ? { accountNames } : {})} onApprove={() => undefined} onReject={() => undefined} />;
}
import { Turn } from './TurnList';
import { parseDrafted, parseFigures, type AgentTurn, type DraftedAction, type VorschlagFigures } from './model';

const quiet: Transport = async () => ({ status: 200, body: { ok: true } });

function wrap(node: React.ReactNode, transport: Transport = quiet) {
  return render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesContext.Provider value={ALLOW_ALL}>
            <MemoryRouter initialEntries={['/agent']}>{node}</MemoryRouter>
          </CapabilitiesContext.Provider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

/** D309 (R1-3): the sentence for a Vorschlag that is older than a check TILL makes now. */
const NO_PIN = 'Dieser Vorschlag ist älter als eine Prüfung, die TILL jetzt macht. Lass ihn neu vorschlagen.';

/** A synthetic issue_invoice Vorschlag on a draft: CHF 1,000.00 net, two lines, Muster AG. */
const issueDraft: DraftedAction = {
  actionId: 'act_1',
  actor: 'agent',
  dialCapability: 'issue',
  actionTool: 'issue_invoice',
  payload: { workspaceId: 'ws_test', invoiceId: 'doc_1', idempotencyKey: 'k1' },
  status: 'pending',
  createdAt: '2026-10-11T09:00:00.000Z',
  rejectReason: null,
  figures: {
    number: null,
    numberPending: true,
    counterparty: 'Muster AG',
    recipient: 'buchhaltung@muster.example',
    amountMinor: 100000,
    amountBasis: 'net',
    currency: 'CHF',
    taxMinor: 8100,
    grossMinor: 108100,
    lineCount: 2,
  },
  changedSinceProposal: false,
};

/** D167: the figures live in the line's Details disclosure, one click on the title. */
function openDetails() {
  // D197: the detail pane shows the read-back without a disclosure.
}

const rows = () =>
  [...document.querySelectorAll('.vorschlag-readback-row')].map((row) => [
    row.querySelector('dt')?.textContent ?? '',
    row.querySelector('dd')?.textContent ?? '',
  ]);

beforeEach(() => {
  window.localStorage.clear();
});

describe('D162 point 1 on the line\'s face: the essentials without opening Details', () => {
  const names = new Map([
    ['acc_6500', '6500 Büromaterial'],
    ['acc_1020', '1020 Bank'],
    ['acc_6570', '6570 Informatik'],
  ]);
  // D197: the amount stands on its own above, the accounts and parties on the facts line beneath it.
  const face = () => [document.querySelector('.vdet-amount')?.textContent, document.querySelector('[data-figure="key"]')?.textContent].filter(Boolean).join(' · ');

  it('an issue: the pinned counterparty, the recipient and the total', () => {
    wrap(<Detail action={issueDraft} onApprove={() => undefined} onReject={() => undefined} />);
    // On the face, above the read-back: never behind a disclosure.
    // The counterparty is the subject above, so the facts line names only what the subject does not.
    expect(screen.getByRole('heading', { name: 'Muster AG' })).toBeInTheDocument();
    expect(face()).toBe("CHF 1'081.00 · an buchhaltung@muster.example");
  });

  it('a posting with two lines: debit an credit in words, and the total', () => {
    const post: DraftedAction = { ...issueDraft, actionId: 'act_p', actionTool: 'post_entry', dialCapability: 'post', figures: null, payload: { workspaceId: 'ws_test', date: '2026-10-10', lines: [{ account: 'acc_6500', debit: 4850 }, { account: 'acc_1020', credit: 4850 }] } };
    wrap(<Detail action={post} accountNames={names} onApprove={() => undefined} onReject={() => undefined} />);
    expect(face()).toBe('CHF 48.50 · 6500 Büromaterial an 1020 Bank');
  });

  it('a posting with more lines says how many accounts; a bank booking says where it books', () => {
    const many: DraftedAction = { ...issueDraft, actionId: 'act_m', actionTool: 'post_entry', dialCapability: 'post', figures: null, payload: { lines: [{ account: 'acc_6500', debit: 4000 }, { account: 'acc_6570', debit: 850 }, { account: 'acc_1020', credit: 4850 }] } };
    const { unmount } = wrap(<Detail action={many} accountNames={names} onApprove={() => undefined} onReject={() => undefined} />);
    expect(face()).toBe('CHF 48.50 · 3 Konten');
    unmount();
    const bank: DraftedAction = { ...issueDraft, actionId: 'act_b', actionTool: 'book_bank_line', dialCapability: 'post', figures: null, payload: { bankTxnId: 'bt_1', target: { kind: 'accounts', legs: [{ accountId: 'acc_6570', amountMinor: 1654, taxCode: 'VST-I' }] } } };
    wrap(<Detail action={bank} accountNames={names} onApprove={() => undefined} onReject={() => undefined} />);
    expect(face()).toBe('CHF 16.54 · auf 6570 Informatik');
  });

  it('without the chart a posting still names its sides as "Konto", never an id', () => {
    const post: DraftedAction = { ...issueDraft, actionId: 'act_n', actionTool: 'post_entry', dialCapability: 'post', figures: null, payload: { lines: [{ account: 'acc_6500aaaa-0000-4000-8000-000000000001', debit: 4850 }, { account: 'acc_1020bbbb-0000-4000-8000-000000000002', credit: 4850 }] } };
    wrap(<Detail action={post} onApprove={() => undefined} onReject={() => undefined} />);
    expect(face()).toBe('CHF 48.50 · Konto an Konto');
  });
});

describe('an issue at another price than agreed', () => {
  const departing: DraftedAction = {
    ...issueDraft,
    figures: {
      ...(issueDraft.figures as VorschlagFigures),
      departures: [
        { position: 1, agreedOn: 'quote', field: 'unitPriceMinor', order: 10000, invoice: 9000 },
        { position: 3, agreedOn: 'line', field: 'unitPriceMinor', order: 3000, invoice: 0 },
      ],
    },
  };

  it('says every line on the card, and its row says the act and the recipient', () => {
    wrap(<Detail action={departing} onApprove={() => undefined} onReject={() => undefined} />);
    expect(rows()).toContainEqual(['Anders als in der Offerte', 'Position 1: Preis 90.00 statt 100.00']);
    expect(rows()).toContainEqual(['Anders als vereinbart', 'Position 3: Preis 0.00 statt 30.00']);
    const Row = () => <p data-testid="row">{kindOf(useI18n().t, itemOf(departing, departing), undefined, 'Muster AG')}</p>;
    wrap(<Row />);
    expect(screen.getByTestId('row')).toHaveTextContent(/^an buchhaltung@muster\.example$/);
  });

  it('the line under the row names four lines and how many more there are, and every one when open', () => {
    const d = (position: number) => ({ position, agreedOn: 'quote', field: 'unitPriceMinor', order: 10000, invoice: 9000 });
    const many = { actionId: 'a1', figures: { ...(issueDraft.figures as VorschlagFigures), departures: [1, 2, 3, 4, 5, 6].map(d) } };
    wrap(<><div data-testid="closed"><Departures action={many} open={false} /></div><div data-testid="open"><Departures action={many} open /></div><div data-testid="none"><Departures action={{ actionId: 'a1', figures: issueDraft.figures ?? null }} open /></div></>);
    expect(screen.getByTestId('closed').textContent?.trim()).toMatch(/^Position 1: .* Position 4: Preis 90\.00 statt 100\.00 \(\+2\)$/);
    expect(screen.getByTestId('closed')).not.toHaveTextContent('Position 5');
    expect(screen.getByTestId('open')).toHaveTextContent('Position 6: Preis 90.00 statt 100.00');
    expect(screen.getByTestId('open')).not.toHaveTextContent('(+');
    expect(screen.getByTestId('none')).toBeEmptyDOMElement();
  });

  it('the engine\'s answer keeps the lines, and an answer without them has none', () => {
    expect(parseFigures(departing.figures)?.departures).toHaveLength(2);
    expect(parseFigures(issueDraft.figures)).not.toHaveProperty('departures');
  });
});

describe('the card shows what is being approved', () => {
  it('leads with the frozen figures: Netto with currency, draft number, counterparty, line count', () => {
    wrap(<Detail action={issueDraft} onApprove={() => undefined} onReject={() => undefined} />);
    openDetails();
    const shown = rows();
    expect(shown[0]?.[0]).toBe('Netto');
    expect(shown[0]?.[1]).toContain("1'000.00");
    expect(shown[0]?.[1]).toContain('CHF');
    expect(shown).toContainEqual(['Nummer', 'Entwurf, noch ohne Nummer']);
    // The pinned counterparty is the detail's subject; the read-back does not repeat it (the judge, D197).
    expect(screen.getByRole('heading', { name: 'Muster AG' })).toBeInTheDocument();
    expect(shown.some(([, value]) => value === 'Muster AG')).toBe(false);
    expect(shown).toContainEqual(['Positionen', '2']);
    // Critic round 2: the recipient the send goes to, and VAT and gross beside the net.
    expect(shown).toContainEqual(['An', 'buchhaltung@muster.example']);
    expect(shown.find(([term]) => term === 'MWST')?.[1]).toContain('81.00');
    expect(shown.find(([term]) => term === 'Total')?.[1]).toContain("1'081.00");
    // The figure is the lead: it is not repeated by the payload-derived amount row.
    expect(shown.filter(([, value]) => value.includes("1'000.00"))).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Freigeben' })).not.toHaveAttribute('aria-disabled');
  });

  it('an issued number, a foreign currency and the plain amount label render as given', () => {
    const run: DraftedAction = {
      ...issueDraft,
      actionTool: 'payment_batch_transmit',
      figures: { number: 'R-2026-0007', numberPending: false, counterparty: null, recipient: null, amountMinor: 250050, amountBasis: 'amount', currency: 'EUR', taxMinor: null, grossMinor: null, lineCount: 3 },
    };
    wrap(<Detail action={run} onApprove={() => undefined} onReject={() => undefined} />);
    openDetails();
    const shown = rows();
    // D197: the plain amount is the header's, in its own currency, said once.
    expect(document.querySelector('.vdet-amount')?.textContent).toBe("EUR 2'500.50");
    expect(shown.some(([, value]) => value.includes("2'500.50"))).toBe(false);
    expect(shown).toContainEqual(['Nummer', 'R-2026-0007']);
    expect(shown.some(([term]) => term === 'Gegenpartei')).toBe(false);
    expect(shown.some(([term]) => term === 'MWST' || term === 'An')).toBe(false);
  });

  it('a Vorschlag with no frozen figures keeps the payload read-back it always had', () => {
    const plain: DraftedAction = { ...issueDraft, actionTool: 'record_payment', figures: null, payload: { workspaceId: 'ws_test', amountMinor: 120000 } };
    wrap(<Detail action={plain} onApprove={() => undefined} onReject={() => undefined} />);
    openDetails();
    expect(document.querySelector('.vdet-amount')?.textContent).toBe("CHF 1'200.00");
    expect(rows().some(([term]) => term === 'Nummer')).toBe(false);
  });

  it('when the record changed since the proposal the card says so and holds the approve', () => {
    wrap(<Detail action={{ ...issueDraft, changedSinceProposal: true }} onApprove={() => undefined} onReject={() => undefined} />);
    // D197 (DESIGN.md rule 3 as amended by D177): Freigeben stays in
    // place DISABLED with the whole reason on its tooltip, and Ablehnen stays possible.
    // The reason is the disabled Freigeben's tooltip, said once (the judge: no caption repeating it).
    const approve = screen.getByRole('button', { name: 'Freigeben' });
    expect(approve).toHaveAttribute('aria-disabled', 'true');
    expect(approve).toHaveAccessibleDescription('Seit dem Vorschlag geändert: Freigeben würde nichts ausführen');
    expect(screen.getByRole('button', { name: 'Ablehnen' })).toBeEnabled();
    // No standing grant on a changed record.
    expect(screen.queryByRole('button', { name: /^Mehr zu:/ })).toBeNull();
  });

  it('D309: a Vorschlag older than a check TILL makes now says that, never that something changed', () => {
    wrap(<Detail action={{ ...issueDraft, figures: null, changedSinceProposal: true, staleReason: 'no_pin' }} onApprove={() => undefined} onReject={() => undefined} />);
    const approve = screen.getByRole('button', { name: 'Freigeben' });
    expect(approve).toHaveAttribute('aria-disabled', 'true');
    expect(approve).toHaveAccessibleDescription(NO_PIN);
    expect(screen.queryByText(/geändert/i)).toBeNull();
  });

  it('parseDrafted reads the figures defensively: a malformed shape is absent, never guessed', () => {
    const [good, bad] = parseDrafted({
      actions: [
        { actionId: 'a', actionTool: 'issue_invoice', figures: { amountMinor: 5000, amountBasis: 'net', currency: 'CHF', numberPending: true }, changedSinceProposal: true },
        { actionId: 'b', actionTool: 'issue_invoice', figures: 'oops' },
      ],
    });
    expect(good?.figures?.amountMinor).toBe(5000);
    expect(good?.figures?.numberPending).toBe(true);
    expect(good?.figures?.counterparty).toBeNull();
    expect(good?.changedSinceProposal).toBe(true);
    expect(bad?.figures).toBeNull();
    expect(bad?.changedSinceProposal).toBe(false);
  });
});

describe('the stale refusal is named in words', () => {
  const STALE: RestResponse = {
    status: 409,
    body: { ok: false, error: 'vorschlag_stale', actionId: 'act_1', actionTool: 'issue_invoice' },
  };

  it('the Vorschläge queue: approving a Vorschlag whose record changed shows that nothing ran', async () => {
    let decided = false;
    const transport: Transport = async (action) => {
      if (action === 'list_agent_sessions') return { status: 200, body: { ok: true, sessions: [] } };
      if (action === 'list_drafted_actions') return { status: 200, body: { ok: true, actions: decided ? [] : [issueDraft] } };
      if (action === 'approve_drafted_action') {
        decided = true;
        return STALE;
      }
      return { status: 200, body: { ok: true } };
    };
    const { container } = wrap(<Agent />, transport);
    fireEvent.click(await screen.findByRole('tab', { name: 'Vorschläge' }));
    fireEvent.click(await screen.findByRole('button', { name: /Muster AG/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Freigeben' }));
    // D197: the outcome is the transient toast naming the row; it says nothing ran, never an approval.
    const toast = await screen.findByText(/Nicht ausgeführt, seit dem Vorschlag geändert: Muster AG/);
    expect(toast.closest('.vtoast')?.getAttribute('data-tone')).toBe('warn');
    expect(container.querySelector('[data-just-committed]')).toBeNull();
    expect(screen.queryByText(/^Freigegeben:/)).toBeNull();
    await waitFor(() => expect(container.querySelectorAll('.vq-list .vrow')).toHaveLength(0));
  });

  it('D309: the queue lists one older than a check with its own word, and the refusal says its own sentence', async () => {
    const old = { ...issueDraft, figures: null, changedSinceProposal: false };
    let decided = false;
    const transport: Transport = async (action) => {
      if (action === 'list_agent_sessions') return { status: 200, body: { ok: true, sessions: [] } };
      if (action === 'list_drafted_actions') return { status: 200, body: { ok: true, actions: [decided ? { ...old, changedSinceProposal: true, staleReason: 'no_pin' } : old] } };
      if (action === 'approve_drafted_action') {
        decided = true;
        return { status: 409, body: { ...STALE.body, reason: 'no_pin' } as RestResponse['body'] };
      }
      return { status: 200, body: { ok: true } };
    };
    const { container } = wrap(<Agent />, transport);
    fireEvent.click(await screen.findByRole('tab', { name: 'Vorschläge' }));
    await waitFor(() => expect(container.querySelector('.vq-list .vrow')).not.toBeNull());
    fireEvent.click(container.querySelector('.vq-list .vrow button') as HTMLElement);
    fireEvent.click(screen.getByRole('button', { name: 'Freigeben' }));
    const toast = await waitFor(() => {
      const el = container.ownerDocument.querySelector('.vtoast');
      expect(el?.textContent).toContain(NO_PIN);
      return el;
    });
    expect(toast?.textContent).not.toMatch(/geändert/);
    await waitFor(() => expect(container.querySelector('.vrow-stale')?.textContent).toContain('Veraltet'));
  });

  it.each([
    [undefined, 'Verfallen: nach dem Vorschlag geändert'],
    ['no_pin' as const, NO_PIN],
  ])('the trace names a void proposal beside its drafting call (reason %s)', (staleReason, words) => {
    const turn: AgentTurn = {
      turnId: 't1',
      seq: 1,
      role: 'agent',
      text: null,
      at: '2026-10-11T09:00:00.000Z',
      calls: [
        {
          callId: 'c1',
          seq: 1,
          verb: 'issue_invoice',
          kind: 'write',
          args: { invoiceId: 'doc_1' },
          mode: 'draft',
          decisionReason: 'dial_ask',
          dialCapability: 'issue',
          ok: true,
          errorCode: null,
          entityRef: null,
          durationMs: 3,
          at: '2026-10-11T09:00:00.000Z',
          agentActionId: 'act_1',
          draftStatus: 'stale',
          ...(staleReason !== undefined ? { staleReason } : {}),
          rejectReason: null,
        },
      ],
    };
    wrap(<Turn turn={turn} />);
    const decision = document.querySelector('[data-decision="stale"]');
    expect(decision?.textContent).toBe(words);
    expect(within(document.body).queryByText('Genehmigt')).toBeNull();
  });
});

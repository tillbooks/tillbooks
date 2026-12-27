/**
 * D346: what the issue dialog says when the company asks something before an invoice goes out (one reason for everything,
 * none where the company refuses), and the booking that stands on it (US-A11.34, US-A11.35).
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe } from 'jest-axe';
import { MemoryRouter } from 'react-router-dom';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import { TillClient, type Err, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { IssueDialog } from './IssueDialog';
import de from './messages.de-CH.json';

const words = de.invoice.issue;

function show({ error = null, preview, held, setting = 'always' }: { error?: Err | null; preview?: Record<string, unknown>; held?: string[]; setting?: string } = {}) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const transport: Transport = async (action, input): Promise<RestResponse> => {
    calls.push({ action, input });
    if (action === 'settings_get') return { status: 200, body: { ok: true, setting: { key: input.key, value: setting } } as RestResponse['body'] };
    return { status: 200, body: (preview ?? { ok: false, error: 'unknown_action' }) as RestResponse['body'] };
  };
  const onConfirm = vi.fn();
  const dialog = (
    <TillClientProvider client={new TillClient(transport)}>
      <WorkspaceProvider initialId="ws_test">
        <I18nProvider>
          <MemoryRouter>
            <IssueDialog posts isInvoice totalMinor={24863} currency="CHF" previewId={preview === undefined ? null : 'doc_1'} busy={false} error={error} onConfirm={onConfirm} onCancel={() => undefined} />
          </MemoryRouter>
        </I18nProvider>
      </WorkspaceProvider>
    </TillClientProvider>
  );
  const seat: Capabilities | null = held === undefined ? null : ({ status: 'ready', whoami: null, can: (c: string) => held.includes(c) } as unknown as Capabilities);
  render(seat === null ? dialog : <CapabilitiesContext.Provider value={seat}>{dialog}</CapabilitiesContext.Provider>);
  return { calls, onConfirm };
}

const questions = [
  { code: 'due_before_issue', dueDate: '2026-07-01', issueDate: '2026-07-16' },
  { code: 'supply_date_far', dates: [{ position: 2, field: 'supplyDate', date: '2022-07-01' }] },
  { code: 'possible_duplicate', reference: 'B-77', documents: [{ number: 'RE-2026-0004' }, { number: 'RE-2026-0002' }] },
  { code: 'reference_missing' },
  { code: 'cost_centre_missing', positions: [1, 3] },
  { code: 'price_change_unexplained', lines: [{ position: 1, firstPriceMinor: 25000, unitPriceMinor: 20000 }] },
];
const asks: Err = { ok: false, error: 'due_before_issue', overrideWith: 'overrideReason', questions } as unknown as Err;

describe('IssueDialog: the questions before an invoice goes out', () => {
  it('names every open question and issues with the one reason that answers them', async () => {
    const { onConfirm } = show({ error: asks });
    const said = screen.getByRole('alert');
    for (const line of ['Zahlbar bis 01.07.2026, das ist vor dem Rechnungsdatum 16.07.2026.', 'Position 2: Leistungsdatum 01.07.2022', 'Referenz B-77 und gleichem Betrag: RE-2026-0004, RE-2026-0002.', words.ask.reference_missing, 'Kostenstelle fehlt auf Position 1, 3.', 'Position 1: Preis 200.00 statt 250.00.']) {
      expect(said).toHaveTextContent(line);
    }
    const issue = screen.getByRole('button', { name: de.document.issue.confirm });
    await userEvent.click(issue);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: 'Grund' })).toHaveFocus();
    await userEvent.type(screen.getByRole('textbox', { name: 'Grund' }), 'so vereinbart');
    await userEvent.click(issue);
    expect(onConfirm).toHaveBeenCalledWith('so vereinbart');
  });

  it('offers no reason where the company refuses, beside a deviation from the order too', () => {
    show({ error: { ok: false, error: 'reference_missing', questions: [{ code: 'reference_missing' }] } as unknown as Err });
    expect(screen.getByRole('alert')).toHaveTextContent(words.ask.change);
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('a deviation from the order and a question beside it: both named, one reason; none once a question is refused', () => {
    const order = { ok: false, error: 'order_line_differs', deviations: [{ position: 1, soLineId: 's1', field: 'unitPriceMinor', order: 90000, invoice: 80000 }], alsoAsked: [{ code: 'reference_missing' }] };
    show({ error: { ...order, overrideWith: 'overrideReason' } as unknown as Err });
    expect(screen.getByRole('alert')).toHaveTextContent(words.ask.reference_missing);
    expect(screen.getByRole('textbox', { name: 'Grund' })).toBeInTheDocument();
  });
  it('and without a way past it, no field', () => {
    show({ error: { ok: false, error: 'order_line_differs', deviations: [], alsoAsked: [{ code: 'reference_missing' }] } as unknown as Err });
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});

const line = (more: Record<string, unknown>) => ({ accountNumber: '1100', accountName: 'Forderungen', costCenterName: null, debit: 0, credit: 0, currency: 'CHF', ...more });
const booking = {
  ok: true,
  number: 'RE-2026-0005',
  issueDate: '2026-07-16',
  entry: { lines: [line({ debit: 24863 }), line({ accountNumber: '3200', accountName: 'Handelserlöse', costCenterName: 'Filiale Nord', credit: 23000 }), line({ accountNumber: '2200', accountName: 'Geschuldete MWST', credit: 1863 })] },
  warnings: [{ code: 'cost_centre_missing', positions: [1] }, { code: 'vat_number_missing' }],
  refusals: [{ error: 'reference_missing', questions: [{ code: 'reference_missing' }] }],
};

describe('EntryPreview: the booking on the issue window', () => {
  const read = (calls: { action: string }[]) => calls.filter((c) => c.action === 'issue_preview');

  it('stands there without a click: accounts, Soll, Haben, the cost centre and the total, and what would be asked', async () => {
    const { calls } = show({ preview: booking });
    const table = await screen.findByRole('table');
    expect(read(calls)).toEqual([{ action: 'issue_preview', input: { workspaceId: 'ws_test', documentId: 'doc_1' } }]);
    expect(screen.queryByRole('button', { name: words.preview.show })).toBeNull();
    expect(table).toHaveTextContent('RE-2026-0005 am 16.07.2026');
    const rows = within(table).getAllByRole('row').map((r) => [...r.children].map((c) => (c.textContent ?? '').trim()));
    expect(rows).toEqual([
      ['Konto', 'Soll CHF', 'Haben CHF'],
      ['1100 Forderungen', '248.63', ''],
      ['3200 HandelserlöseFiliale Nord', '', '230.00'],
      ['2200 Geschuldete MWST', '', '18.63'],
      ['Total', '248.63', '248.63'],
    ]);
    expect(screen.getByText(words.ask.reference_missing)).toBeInTheDocument();
    expect(screen.getByText('Kostenstelle fehlt auf Position 1.')).toBeInTheDocument();
    expect(await axe(document.body)).toHaveNoViolations();
  });

  it('a booking in two currencies names each and adds nothing up', async () => {
    show({ preview: { ...booking, entry: { lines: [line({ debit: 10000, currency: 'EUR' }), line({ credit: 9400 })] } } });
    const table = await screen.findByRole('table');
    expect(table).toHaveTextContent(/EUR.100\.00/);
    expect(table).toHaveTextContent(/CHF.94\.00/);
    expect(table).not.toHaveTextContent('Total');
  });

  it('a company that wants it on request has it behind the icon, and nothing is read before the press', async () => {
    const { calls } = show({ preview: booking, setting: 'on_request' });
    const button = await screen.findByRole('button', { name: words.preview.show });
    expect(read(calls)).toEqual([]);
    await userEvent.click(button);
    await screen.findByRole('table');
    await userEvent.click(button);
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('a refusal that leaves no booking is said in words', async () => {
    show({ preview: { ...booking, entry: null, warnings: [], refusals: [{ ok: false, error: 'needs_customer' }] } });
    expect(await screen.findByText((_t, el) => el?.className === 'entry-preview-said' && (el.textContent ?? '').length > 0)).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('is there only with both reading rights', async () => {
    const { calls } = show({ preview: booking, held: ['read_sales', 'issue'] });
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toEqual([]);
  });
});

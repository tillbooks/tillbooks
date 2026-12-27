/**
 * E02 Personal surface: the three tabs render, the roster reads, the AHV mask shows, the empty
 * states name the first action, and the four-eyes approve CTA is gated by capability.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import Hr from './index';

type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const whoamiWith = (caps: string[]): RestResponse =>
  ok({ actor: 'boss', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: caps });

function fakeTransport(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>): Transport {
  return async (action, input) => {
    asked?.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const EMPLOYEE = { id: 'emp_1', firstName: 'Alex', lastName: 'Muster', employmentPct: 80, startsOn: '2026-01-01', ahvNr: '756-...', ahvRestricted: true };
const CLAIM = { id: 'clm_1', employeeId: 'emp_1', title: 'Reise Zürich', status: 'submitted', currency: 'CHF', totalBaseMinor: 4000 };

const base = (caps: string[], over: Canned = {}): Canned => ({
  whoami: whoamiWith(caps),
  hr_employee_list: ok({ employees: [EMPLOYEE] }),
  hr_absence_list: ok({ absences: [], selfScoped: false }),
  expense_claim_list: ok({ claims: [CLAIM], selfScoped: false }),
  ...over,
});

function tree(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>, path = '/personal') {
  return (
    <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter initialEntries={[path]}>
              <Hr />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
}

/** Layout A: a claim's decisions sit in the row that opens below it. */
async function decide(name: string, title = 'Reise Zürich') {
  await userEvent.click(await screen.findByRole('button', { name: new RegExp(`^Abrechnung ${title} öffnen`) }));
  await userEvent.click(await screen.findByRole('button', { name }));
}

describe('Personal surface', () => {
  it('renders the three tabs and the roster, with the AHV masked', async () => {
    render(tree(base(['hr.read', 'hr.manage'])));
    expect(await screen.findByRole('tab', { name: /^Mitarbeitende/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /^Abwesenheiten/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /^Spesen/ })).toBeInTheDocument();
    expect(await screen.findByText('Alex Muster')).toBeInTheDocument();
    // The AHV number lives in the open row, masked.
    await userEvent.click(screen.getByRole('button', { name: /^Alex Muster bearbeiten/ }));
    expect(await screen.findByDisplayValue(/zugriffsbeschränkt/)).toBeInTheDocument();
  });

  it('an address that names the claims opens them (D334: the year\'s refusal leads there)', async () => {
    render(tree(base(['hr.read', 'hr.manage', 'spesen.approve', 'post', 'cancel_bookings']), undefined, '/personal?tab=claims'));
    expect(await screen.findByRole('tab', { name: /^Spesen/ })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByText('Reise Zürich')).toBeInTheDocument();
  });

  it('shows the Spesen approve CTA for an approver and hides it otherwise', async () => {
    const { unmount } = render(tree(base(['hr.read', 'spesen.approve', 'post', 'cancel_bookings'])));
    await userEvent.click(await screen.findByRole('tab', { name: /^Spesen/ }));
    // Layout A: the decision sits in the opened claim, under its lines; approving is brass (it posts).
    await userEvent.click(await screen.findByRole('button', { name: /^Abrechnung Reise Zürich öffnen/ }));
    expect(await screen.findByRole('button', { name: 'Genehmigen & buchen' })).toHaveClass('btn--primary');
    unmount();

    render(tree(base(['hr.read'])));
    await userEvent.click(await screen.findByRole('tab', { name: /^Spesen/ }));
    await screen.findByText('Reise Zürich');
    await userEvent.click(screen.getByRole('button', { name: /^Abrechnung Reise Zürich öffnen/ }));
    // Without the right no decision is offered.
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: 'Genehmigen & buchen' })).not.toBeInTheDocument();
  });

  it('empty roster names the first action', async () => {
    render(tree(base(['hr.read', 'hr.manage'], { hr_employee_list: ok({ employees: [] }) })));
    expect(await screen.findByText('Noch keine Mitarbeitenden.')).toBeInTheDocument();
    // K-33: the empty roster offers the first step, and it mirrors the header action.
    expect(screen.getAllByRole('button', { name: 'Mitarbeitende hinzufügen' }).length).toBeGreaterThan(0);
  });

  // sp-rep-approve-preview (D240, a Fix row): the menu opens the preview; only the dialog's confirm books.
  it('calls expense_claim_approve with confirm only after the preview, from the dialog', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree(base(['hr.read', 'spesen.approve', 'post', 'cancel_bookings'], {
      expense_claim_approve: (input) =>
        input.confirm === true
          ? ok({ claimId: 'clm_1', postedEntryId: 'je_1', confirmed: true })
          : ok({ preview: { date: '2026-03-31', totalBaseMinor: 4000, lines: [{ account: 'acc_6200', debit: 4000 }, { account: 'acc_2260', credit: 4000 }], payableAccountNumber: '2260', payeeContactId: 'c1', warnings: [], forPayroll: [] }, confirmed: false }),
    }), asked));
    await userEvent.click(await screen.findByRole('tab', { name: /^Spesen/ }));
    await decide('Genehmigen & buchen');
    const dialog = await screen.findByRole('alertdialog');
    expect(await within(dialog).findByText(/Buchung vom 31\.03\.2026/)).toBeInTheDocument();
    expect(asked.filter((a) => a.action === 'expense_claim_approve').every((a) => a.input.confirm !== true)).toBe(true);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Genehmigen & buchen' }));
    await waitFor(() => {
      const call = asked.find((a) => a.action === 'expense_claim_approve' && a.input.confirm === true);
      expect(call).toBeDefined();
      expect(typeof call?.input.idempotencyKey).toBe('string');
      // One key per act (D153): the confirm never replays the preview's key.
      const previewKey = asked.find((a) => a.action === 'expense_claim_approve' && a.input.confirm !== true)?.input.idempotencyKey;
      expect(call?.input.idempotencyKey).not.toBe(previewKey);
    });
  });

  // D168: the approved claim's undo. It sits in the row overflow, marked destructive, and runs only
  // after an explicit confirm with a reason; nothing is sent before.
  const APPROVED = { ...CLAIM, status: 'approved' };

  it('D204 offers Stornieren on an approved claim and calls expense_claim_reverse after the confirm, with no reason', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree(base(['hr.read', 'spesen.approve', 'post', 'cancel_bookings'], {
      expense_claim_list: ok({ claims: [APPROVED], selfScoped: false }),
      expense_claim_reverse: ok({ claimId: 'clm_1', reversalEntryId: 'je_2' }),
    }), asked));
    await userEvent.click(await screen.findByRole('tab', { name: /^Spesen/ }));
    await decide('Stornieren');

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Korrekturbuchung');
    expect(asked.some((a) => a.action === 'expense_claim_reverse')).toBe(false);
    const confirm = screen.getByRole('button', { name: 'Abrechnung stornieren' });
    expect(confirm).toBeEnabled();
    expect(confirm.className).toContain('btn--danger');
    expect(confirm).not.toHaveAttribute('data-money-commit');
    expect(screen.queryByLabelText('Grund')).toBeNull();
    await userEvent.click(confirm);
    await waitFor(() => {
      const call = asked.find((a) => a.action === 'expense_claim_reverse');
      expect(call).toBeDefined();
      expect(call?.input.claimId).toBe('clm_1');
      expect(call?.input).not.toHaveProperty('reason');
      expect(typeof call?.input.idempotencyKey).toBe('string');
    });
  });

  it('cancelling the confirm sends nothing', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree(base(['hr.read', 'spesen.approve', 'post', 'cancel_bookings'], { expense_claim_list: ok({ claims: [APPROVED], selfScoped: false }) }), asked));
    await userEvent.click(await screen.findByRole('tab', { name: /^Spesen/ }));
    await decide('Stornieren');
    await screen.findByRole('alertdialog');
    const footerCancel = screen.getAllByRole('button', { name: 'Abbrechen' }).find((b) => b.className.includes('btn--secondary'));
    expect(footerCancel).toBeDefined();
    await userEvent.click(footerCancel as HTMLElement);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(asked.some((a) => a.action === 'expense_claim_reverse')).toBe(false);
  });

  it('offers no Stornieren on a reimbursed or reversed claim, and names the reimbursed refusal in words', async () => {
    const { unmount } = render(tree(base(['hr.read', 'spesen.approve', 'post', 'cancel_bookings'], {
      expense_claim_list: ok({ claims: [{ ...CLAIM, status: 'reimbursed' }, { ...CLAIM, id: 'clm_2', title: 'Alt', status: 'reversed' }], selfScoped: false }),
    })));
    await userEvent.click(await screen.findByRole('tab', { name: /^Spesen/ }));
    // Both are closed claims: the view «Alle» shows them.
    await userEvent.click(await screen.findByRole('combobox', { name: 'Ansicht' }));
    await userEvent.click(await screen.findByRole('option', { name: /^Alle/ }));
    expect(await screen.findByText('Storniert')).toBeInTheDocument();
    for (const title of ['Reise Zürich', 'Alt']) {
      await userEvent.click(screen.getByRole('button', { name: new RegExp(`^Abrechnung ${title} öffnen`) }));
      await screen.findByRole('alert');
      expect(screen.queryByRole('button', { name: 'Stornieren' })).not.toBeInTheDocument();
    }
    unmount();

    render(tree(base(['hr.read', 'spesen.approve', 'post', 'cancel_bookings'], {
      expense_claim_list: ok({ claims: [APPROVED], selfScoped: false }),
      expense_claim_reverse: { status: 422, body: { ok: false, error: 'claim_reimbursed', claimId: 'clm_1', paymentId: 'pay_1' } },
    })));
    await userEvent.click(await screen.findByRole('tab', { name: /^Spesen/ }));
    await decide('Stornieren');
    await userEvent.click(await screen.findByRole('button', { name: 'Abrechnung stornieren' }));
    expect(await screen.findByText(/zuerst die Auszahlung stornieren/)).toBeInTheDocument();
  });
});

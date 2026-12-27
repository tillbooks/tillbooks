/**
 * E02 Spesen tab, D240 area 10 (US-E02.7, US-E02.9): the approve preview and its four-eyes questions,
 * the reimbursement's Bankkonto and payee check, the list's columns and filters, the row detail that
 * edits a draft, the reasons, the copy, the export, and bulk approval behind its setting.
 *
 * Fixtures are synthetic: invented people, invented ids, no real book.
 */
import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import Hr from './index';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';

/**
 * The account rows are the A01 recording (`../Accounts/list-accounts.fixture.json`, pinned value for value by
 * `test/accounts/studio-list-accounts-fixture.test.mjs`), never hand-typed: a typed row agrees with its author,
 * not with the shipped chart.
 */
const chartAccount = (number: string) => {
  const row = listAccountsFixture.accounts.find((a) => a.number === number);
  if (row === undefined) throw new Error(`account ${number} is not in the recorded chart`);
  return row;
};


type Handler = RestResponse | ((input: Record<string, unknown>) => RestResponse);
type Canned = Record<string, Handler>;
type Asked = Array<{ action: string; input: Record<string, unknown> }>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const refuse = (error: string, extra: Record<string, unknown> = {}): RestResponse => ({ status: 422, body: { ok: false, error, ...extra } });

function fakeTransport(canned: Canned, asked: Asked): Transport {
  return async (action, input) => {
    asked.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const EMPLOYEE = { id: 'emp_1', firstName: 'Mira', lastName: 'Beispiel', employmentPct: 100, startsOn: '2026-01-01', ahvNr: null, ahvRestricted: false, contactId: 'c_mira', actorRef: null };
const LINE = {
  id: 'ln_1', expenseDate: '2026-03-12', category: 'meals', description: 'Mittagessen', amountMinor: 4000, currency: 'CHF', amountBaseMinor: 4000,
  taxCode: 'VST-I', receiptDocumentId: null, projectId: null, merchant: 'Gasthaus Linde', quantityMilli: null, unitPriceMinor: null, ownNote: null, warnings: ['vat_without_receipt'],
};
const CLAIM = {
  id: 'clm_1', employeeId: 'emp_1', employeeName: 'Mira Beispiel', title: 'Kundentermin Bern', number: 'SP-0001', period: '2026-03', status: 'submitted',
  currency: 'CHF', totalBaseMinor: 4000, lineCount: 1, postedEntryId: null, submittedAt: '2026-03-13T08:00:00.000Z', lines: [LINE],
};
const PREVIEW = {
  preview: {
    claimId: 'clm_1', date: '2026-03-31', totalBaseMinor: 4000,
    lines: [{ account: chartAccount('6700').id, debit: 3700 }, { account: chartAccount('1170').id, debit: 300 }, { account: chartAccount('2260').id, credit: 4000 }],
    payableAccountNumber: '2260', payeeContactId: 'c_mira', warnings: [{ lineId: 'ln_1', code: 'vat_without_receipt' }], forPayroll: [],
  },
  confirmed: false,
};
const ACCOUNTS = ok(listAccountsFixture);

function settings(values: Record<string, unknown>): Handler {
  return (input) => ok({ setting: { key: input.key, value: values[String(input.key)] ?? null } });
}

const base = (caps: string[], over: Canned = {}): Canned => ({
  whoami: ok({ actor: 'boss', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: caps }),
  hr_employee_list: ok({ employees: [EMPLOYEE, { ...EMPLOYEE, id: 'emp_2', firstName: 'Noah', lastName: 'Probe' }] }),
  hr_employee_balance: ok({ currency: 'CHF', balances: [] }),
  expense_claim_list: ok({ claims: [CLAIM] }),
  expense_claim_get: ok({ claim: CLAIM, history: [] }),
  expense_category_list: ok({
    categories: [
      { id: 'meals', label: 'Verpflegung', defaultTaxCode: 'VST-I', unit: 'amount', unitPriceMinor: null, archived: false },
      { id: 'car_km', label: 'Auto km', defaultTaxCode: null, unit: 'km', unitPriceMinor: 75, archived: false },
    ],
  }),
  vat_codes: ok({ taxCodes: [{ code: 'VST-I', kind: 'input', rateBp: 0, label: 'Vorsteuer Investitionen', active: true }, { code: 'UST81', kind: 'output', rateBp: 810, label: 'Umsatzsteuer', active: true }] }),
  project_list: ok({ projects: [] }),
  settings_get: settings({}),
  list_accounts: ACCOUNTS,
  files_list_linked: ok({ files: [] }),
  ...over,
});

const APPROVER = ['hr.read', 'spesen.approve', 'spesen.submit', 'post', 'pay'];

function renderHr(canned: Canned, asked: Asked = []) {
  render(
    <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>
              <Hr />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  return asked;
}

async function openClaims() {
  await userEvent.click(await screen.findByRole('tab', { name: /^Spesen/ }));
  await screen.findByText('Kundentermin Bern');
}

/** Layout A: a claim's decisions sit under its lines, in the row that opens below it. */
async function openRow(title = 'Kundentermin Bern') {
  const toggle = screen.getByRole('button', { name: new RegExp(`^Abrechnung ${title} öffnen`) });
  if (toggle.getAttribute('aria-expanded') !== 'true') await userEvent.click(toggle);
  await screen.findByRole('table', { name: `Positionen von ${title}` });
}

async function rowAction(name: string, title = 'Kundentermin Bern') {
  await openRow(title);
  await userEvent.click(await screen.findByRole('button', { name }));
}

const calls = (asked: Asked, action: string) => asked.filter((a) => a.action === action);

describe('Spesen: approve shows the booking first (sp-rep-approve-preview)', () => {
  it('shows the legs by account number, the total and the warning in words, before anything books', async () => {
    const asked = renderHr(base(APPROVER, { expense_claim_approve: (i) => (i.confirm === true ? ok({ confirmed: true }) : ok(PREVIEW)) }));
    await openClaims();
    await rowAction('Genehmigen & buchen');
    const dialog = await screen.findByRole('alertdialog');
    expect(await within(dialog).findByText(`6700 ${chartAccount('6700').name}`)).toBeInTheDocument();
    expect(within(dialog).getByText('2260 Verbindlichkeiten gegenüber Personal')).toBeInTheDocument();
    expect(within(dialog).getByText(/Buchung vom 31\.03\.2026 · gegen 2260/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Vorsteuer ohne Beleg/)).toBeInTheDocument();
    const confirm = within(dialog).getByRole('button', { name: 'Genehmigen & buchen' });
    expect(confirm).toHaveAttribute('data-money-commit', 'expense_claim_approve');
    expect(calls(asked, 'expense_claim_approve').every((c) => c.input.confirm !== true)).toBe(true);
    await userEvent.click(confirm);
    await waitFor(() => expect(calls(asked, 'expense_claim_approve').some((c) => c.input.confirm === true)).toBe(true));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  });

  it('claimant_unlinked: the person states they are not the claimant, with a reason, and the engine is asked again', async () => {
    const asked = renderHr(
      base(APPROVER, {
        expense_claim_approve: (i) => (i.confirmNotClaimant !== true ? refuse('claimant_unlinked', { claimId: 'clm_1' }) : i.confirm === true ? ok({ confirmed: true }) : ok(PREVIEW)),
      }),
    );
    await openClaims();
    await rowAction('Genehmigen & buchen');
    const dialog = await screen.findByRole('alertdialog');
    const box = await within(dialog).findByRole('checkbox', { name: 'Ich bin nicht die Person dieser Abrechnung' });
    expect(within(dialog).getByRole('button', { name: 'Genehmigen & buchen' })).toBeDisabled();
    await userEvent.click(box);
    await userEvent.type(within(dialog).getByLabelText('Grund (optional)'), 'Ich bin die Vorgesetzte');
    expect(await within(dialog).findByText(`6700 ${chartAccount('6700').name}`)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Genehmigen & buchen' }));
    await waitFor(() => {
      const confirmed = calls(asked, 'expense_claim_approve').find((c) => c.input.confirm === true);
      expect(confirmed?.input).toMatchObject({ confirmNotClaimant: true, reason: 'Ich bin die Vorgesetzte' });
    });
  });

  it('self_approval is a question only when the engine names confirmSelfApproval; otherwise it reads as final', async () => {
    renderHr(base(APPROVER, { expense_claim_approve: refuse('self_approval', { claimId: 'clm_1' }) }));
    await openClaims();
    await rowAction('Genehmigen & buchen');
    const dialog = await screen.findByRole('alertdialog');
    expect(await within(dialog).findByText('Eigene Spesen können nicht selbst genehmigt werden.')).toBeInTheDocument();
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
  });

  it('self_approval under allow_with_reason: the sole approver confirms their own claim', async () => {
    const asked = renderHr(
      base(APPROVER, {
        expense_claim_approve: (i) =>
          i.confirmSelfApproval !== true ? refuse('self_approval', { hint: 'confirm with confirmSelfApproval when nobody else can approve' }) : i.confirm === true ? ok({ confirmed: true }) : ok(PREVIEW),
      }),
    );
    await openClaims();
    await rowAction('Genehmigen & buchen');
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(await within(dialog).findByRole('checkbox', { name: /Ich genehmige meine eigene Abrechnung/ }));
    await within(dialog).findByText(`6700 ${chartAccount('6700').name}`);
    // Critic 25.11 P1: your own claim needs your reason before it can be booked.
    expect(within(dialog).getByRole('button', { name: 'Genehmigen & buchen' })).toBeDisabled();
    await userEvent.type(within(dialog).getByRole('textbox'), 'Einzelfirma');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Genehmigen & buchen' }));
    await waitFor(() => expect(calls(asked, 'expense_claim_approve').find((c) => c.input.confirm === true)?.input).toMatchObject({ confirmSelfApproval: true, reason: 'Einzelfirma' }));
  });

  it('needs_employee_contact reads in its own words and nothing can be confirmed', async () => {
    renderHr(base(APPROVER, { expense_claim_approve: refuse('needs_employee_contact', { employeeId: 'emp_1' }) }));
    await openClaims();
    await rowAction('Genehmigen & buchen');
    const dialog = await screen.findByRole('alertdialog');
    expect(await within(dialog).findByText(/Verknüpfe zuerst einen Kontakt/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Genehmigen & buchen' })).toBeDisabled();
  });

  it('an approver without the posting right may return or reject, but is not offered the approval the engine would refuse', async () => {
    renderHr(base(['hr.read', 'spesen.approve']));
    await openClaims();
    await openRow();
    expect(await screen.findByRole('button', { name: 'Zurückgeben' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Genehmigen & buchen' })).toBeNull();
  });
});

describe('Spesen: the reimbursement asks for the Bankkonto (sp-pay-studio-bank)', () => {
  const APPROVED = { ...CLAIM, status: 'approved', postedEntryId: 'je_9' };
  // The shipped chart's 1000 Kassenbestand is a cash account no Bankkonto covers, so it is a second choice
  // beside the register's Hausbank. These cases are about ONE usable account becoming the default, so the
  // recording is read with 1000 archived: derived from the recording, never a typed row.
  const bankOnlyChart = ok({ ...listAccountsFixture, accounts: listAccountsFixture.accounts.map((a) => (a.number === '1000' ? { ...a, archived: true } : a)) });
  const banks = ok({ bankAccounts: [{ id: 'ba_1', name: 'Hausbank', currency: 'CHF', ledgerAccountId: chartAccount('1020').id, receiveOnly: false, archived: false }, { id: 'ba_2', name: 'QR', currency: 'CHF', ledgerAccountId: 'acc_1021', receiveOnly: true, archived: false }] });

  it('one usable account is the default; the preview names amount, date and payee; the confirm sends bankAccountId', async () => {
    const asked = renderHr(
      base(APPROVER, {
        expense_claim_list: ok({ claims: [APPROVED] }),
        expense_claim_get: ok({ claim: APPROVED, history: [] }),
        list_bank_accounts: banks,
        list_accounts: bankOnlyChart,
        list_contacts: ok({ contacts: [{ id: 'c_mira', name: 'Mira Beispiel' }] }),
        expense_claim_reimburse: (i) =>
          i.confirm === true
            ? ok({ confirmed: true, paymentId: 'pay_1' })
            : ok({ preview: { claimId: 'clm_1', date: '2026-04-02', amountMinor: 4000, bankAccountId: i.bankAccountId }, artifact: { creditorContactId: 'c_mira', currency: 'CHF' }, confirmed: false }),
      }),
    );
    await openClaims();
    // The opened claim's Buchung links the posted entry.
    await openRow();
    await userEvent.click(screen.getByText('Buchung'));
    expect(await screen.findByRole('link', { name: 'Buchung öffnen' })).toHaveAttribute('href', '/journal?entry=je_9');
    await rowAction('Rückerstattung vorbereiten');
    const dialog = await screen.findByRole('alertdialog');
    expect(await within(dialog).findByText("CHF 40.00 am 02.04.2026 an Mira Beispiel")).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Bankkonto')).toHaveTextContent('Hausbank');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Rückerstattung buchen' }));
    await waitFor(() => expect(calls(asked, 'expense_claim_reimburse').find((c) => c.input.confirm === true)?.input).toMatchObject({ claimId: 'clm_1', bankAccountId: chartAccount('1020').id }));
  });

  it('payee_changed: a person confirms the new payee with a reason, then the preview shows', async () => {
    const asked = renderHr(
      base(APPROVER, {
        expense_claim_list: ok({ claims: [APPROVED] }),
        list_bank_accounts: banks,
        list_accounts: bankOnlyChart,
        list_contacts: ok({ contacts: [] }),
        expense_claim_reimburse: (i) =>
          i.confirmPayeeChange !== true
            ? refuse('payee_changed', { approvedPayeeContactId: 'c_old', currentContactId: 'c_mira' })
            : ok({ preview: { claimId: 'clm_1', date: '2026-04-02', amountMinor: 4000 }, artifact: { creditorContactId: 'c_mira', currency: 'CHF' }, confirmed: false }),
      }),
    );
    await openClaims();
    await rowAction('Rückerstattung vorbereiten');
    const dialog = await screen.findByRole('alertdialog');
    expect(await within(dialog).findByText('Der Kontakt der Person hat sich seit der Genehmigung geändert.')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Rückerstattung buchen' })).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText('Grund (optional)'), 'Neues Konto');
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Neuen Kontakt als Empfänger bestätigen' }));
    await within(dialog).findByText(/CHF 40\.00 am 02\.04\.2026/);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Rückerstattung buchen' }));
    await waitFor(() => expect(calls(asked, 'expense_claim_reimburse').find((c) => c.input.confirm === true)?.input).toMatchObject({ confirmPayeeChange: true, reason: 'Neues Konto' }));
  });
});

describe('Spesen: the list (sp-list-columns, sp-list-filters, sp-io-export, sp-list-bulk-approve)', () => {
  it('layout A: number, person, title, lines, status, submitted, total in the book currency', async () => {
    renderHr(base(APPROVER));
    await openClaims();
    const table = screen.getByRole('table', { name: 'Spesen' });
    for (const header of ['Nr.', 'Person', 'Abrechnung', 'Positionen', 'Status', 'Eingereicht', 'Total CHF']) {
      expect(within(table).getByRole('columnheader', { name: header })).toBeInTheDocument();
    }
    expect(within(table).queryByRole('columnheader', { name: 'Monat' })).toBeNull();
    expect(within(table).getByText('SP-0001')).toBeInTheDocument();
    expect(within(table).getByText('Mira Beispiel')).toBeInTheDocument();
    expect(within(table).getByText('13.03.2026')).toBeInTheDocument();
    expect(within(table).getByText('40.00')).toBeInTheDocument();
    // The line's warning shows as a glyph in front of the title, its words on hover.
    expect(within(table).getByRole('img', { name: '1 Zeilen mit Hinweis' })).toBeInTheDocument();
  });

  it('the view «Offen» hides a closed claim; «Alle» shows it, dim', async () => {
    renderHr(base(APPROVER, { expense_claim_list: ok({ claims: [CLAIM, { ...CLAIM, id: 'clm_2', title: 'Alt', number: 'SP-0002', status: 'reimbursed' }] }) }));
    await openClaims();
    expect(screen.queryByText('Alt')).toBeNull();
    await userEvent.click(screen.getByRole('combobox', { name: 'Ansicht' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Alle 2' }));
    const row = (await screen.findByText('Alt')).closest('tr');
    expect(row).toHaveClass('hr-row--closed');
  });

  it('a status facet narrows the engine read', async () => {
    const asked = renderHr(base(APPROVER));
    await openClaims();
    await userEvent.click(screen.getByRole('button', { name: 'Filter hinzufügen' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Status: Genehmigt' }));
    await waitFor(() => expect(calls(asked, 'expense_claim_list').some((c) => c.input.status === 'approved')).toBe(true));
    await userEvent.click(screen.getByRole('button', { name: 'Filter hinzufügen' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Betrag: über 500' }));
    await waitFor(() => expect(calls(asked, 'expense_claim_list').some((c) => c.input.minTotalMinor === 50000 && c.input.status === 'approved')).toBe(true));
  });

  it('the download icon asks expense_claim_export with the filters in force', async () => {
    const asked = renderHr(base(APPROVER, { expense_claim_export: ok({ filename: 'spesen.csv', csv: 'a;b\r\n' }) }));
    await openClaims();
    await userEvent.click(screen.getByRole('button', { name: 'Als CSV exportieren' }));
    await waitFor(() => expect(calls(asked, 'expense_claim_export')).toHaveLength(1));
  });

  it('bulk approval is absent while spesen.bulk_approve is off, and nothing is pre-ticked when it is on', async () => {
    renderHr(base(APPROVER));
    await openClaims();
    expect(screen.queryByRole('checkbox', { name: 'Kundentermin Bern auswählen' })).toBeNull();
  });

  it('bulk approval, when on: tick, confirm, one expense_claim_approve_many call with the ticked ids', async () => {
    const asked = renderHr(base(APPROVER, { settings_get: settings({ 'spesen.bulk_approve': 'on' }), expense_claim_approve_many: ok({ results: [] }) }));
    await openClaims();
    const box = await screen.findByRole('checkbox', { name: 'Kundentermin Bern auswählen' });
    expect(box).not.toBeChecked();
    await userEvent.click(box);
    await userEvent.click(within(screen.getByRole('toolbar', { name: 'Ausgewählte Abrechnungen' })).getByRole('button', { name: 'Genehmigen & buchen' }));
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Genehmigen & buchen' }));
    await waitFor(() => expect(calls(asked, 'expense_claim_approve_many')[0]?.input).toMatchObject({ claimIds: ['clm_1'], confirm: true }));
  });
});

describe('Spesen: a bulk approval the engine refuses in part', () => {
  it('says which claim was not approved and why, and keeps only that one ticked', async () => {
    const two = [CLAIM, { ...CLAIM, id: 'clm_2', title: 'Material Thun', number: 'SP-0002' }];
    let done = false;
    renderHr(base(APPROVER, {
      settings_get: settings({ 'spesen.bulk_approve': 'on' }),
      expense_claim_list: () => ok({ claims: done ? [{ ...CLAIM, status: 'approved' }, two[1]] : two }),
      expense_claim_approve_many: () => {
        done = true;
        return ok({ results: [{ claimId: 'clm_1', ok: true, postedEntryId: 'je_1' }, { claimId: 'clm_2', ok: false, error: 'needs_single_confirm' }], approved: 1, refused: 1, confirmed: true });
      },
    }));
    await openClaims();
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Kundentermin Bern auswählen' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Material Thun auswählen' }));
    await userEvent.click(within(screen.getByRole('toolbar', { name: 'Ausgewählte Abrechnungen' })).getByRole('button', { name: 'Genehmigen & buchen' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Genehmigen & buchen' }));
    const said = await screen.findByRole('alert');
    expect(said).toHaveTextContent('1 von 2 nicht genehmigt.');
    expect(said).toHaveTextContent('«Material Thun»: Die Person hat kein Login. Genehmige diese Abrechnung einzeln.');
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Material Thun auswählen' })).toBeChecked());
    expect(screen.getByText('1 ausgewählt')).toBeInTheDocument();
  });
});

describe('Spesen: the heads (the shared table)', () => {
  const THREE = [
    { ...CLAIM, id: 'clm_1', title: 'Bern Termin', number: 'SP-0001' },
    { ...CLAIM, id: 'clm_2', title: 'Aarau Messe', number: 'SP-0002', totalBaseMinor: 9000 },
    { ...CLAIM, id: 'clm_3', title: 'Chur Montage', number: 'SP-0003', totalBaseMinor: 100 },
  ];
  const titles = () => within(screen.getByRole('table', { name: 'Spesen' })).getAllByText(/^(Aarau Messe|Bern Termin|Chur Montage)$/).map((x) => x.textContent);
  const openThree = async () => {
    await userEvent.click(await screen.findByRole('tab', { name: /^Spesen/ }));
    await screen.findByText('Bern Termin');
  };
  const filterTitle = async (text: string) => {
    await userEvent.click(screen.getByRole('button', { name: 'Filter Abrechnung' }));
    fireEvent.change(within(screen.getByRole('group', { name: 'Filter Abrechnung' })).getByRole('textbox'), { target: { value: text } });
  };

  it('sorts by the total and filters by the title', async () => {
    renderHr(base(APPROVER, { expense_claim_list: ok({ claims: THREE }) }));
    await openThree();
    await userEvent.click(screen.getByRole('button', { name: 'Total CHF' }));
    expect(titles()).toEqual(['Chur Montage', 'Bern Termin', 'Aarau Messe']);
    await filterTitle('Chur');
    await waitFor(() => expect(titles()).toEqual(['Chur Montage']));
  });

  it('the bulk approval under a filter takes the ticked rows that show, never a hidden one', async () => {
    const asked = renderHr(base(APPROVER, { settings_get: settings({ 'spesen.bulk_approve': 'on' }), expense_claim_list: ok({ claims: THREE }), expense_claim_approve_many: ok({ results: [] }) }));
    await openThree();
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Alle auswählen' }));
    await filterTitle('Chur');
    const bar = screen.getByRole('toolbar', { name: 'Ausgewählte Abrechnungen' });
    await userEvent.click(within(bar).getByRole('button', { name: 'Genehmigen & buchen' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Genehmigen & buchen' }));
    await waitFor(() => expect(calls(asked, 'expense_claim_approve_many')[0]?.input).toMatchObject({ claimIds: ['clm_3'], confirm: true }));
  });
});

describe('Spesen: the row detail (sp-list-lines, sp-rep-editor, sp-rep-history)', () => {
  const DRAFT = { ...CLAIM, status: 'draft', totalBaseMinor: null, lines: [LINE] };

  it('shows the lines with their VAT code and warnings, and the history in words', async () => {
    renderHr(
      base(APPROVER, {
        expense_claim_get: ok({
          claim: CLAIM,
          history: [
            { action: 'create', actor: 'mira', at: '2026-03-12T09:00:00.000Z', reason: null },
            { action: 'return', actor: 'boss', at: '2026-03-13T09:00:00.000Z', reason: 'Beleg fehlt' },
          ],
        }),
      }),
    );
    await openClaims();
    await userEvent.click(screen.getByRole('button', { name: /^Abrechnung Kundentermin Bern öffnen/ }));
    const lines = await screen.findByRole('table', { name: 'Positionen von Kundentermin Bern' });
    expect(within(lines).getByText('Gasthaus Linde, Mittagessen')).toBeInTheDocument();
    // The short code in the cell, the long name on hover.
    expect(within(lines).getByText('VST-I')).toHaveAttribute('title', 'VST-I, Vorsteuer Investitionen');
    expect(within(lines).getByRole('columnheader', { name: 'Vorsteuer' })).toBeInTheDocument();
    expect(within(lines).getByRole('img', { name: 'Kein Beleg' })).toBeInTheDocument();
    expect(within(lines).getByText('Vorsteuer ohne Beleg')).toBeInTheDocument();
    // An actor the roster does not name reads as a seat kind, never as its raw id (class i).
    expect(screen.getByText(/Zurückgegeben, Unbekannte Person: Beleg fehlt/)).toBeInTheDocument();
    expect(screen.queryByText(/boss/)).toBeNull();
  });

  it('a draft: add a line (category, amount, the category default VAT code), then submit', async () => {
    const asked = renderHr(
      base(APPROVER, {
        expense_claim_list: ok({ claims: [DRAFT] }),
        expense_claim_get: ok({ claim: DRAFT, history: [] }),
        expense_line_upsert: ok({ lineId: 'ln_2' }),
        expense_claim_submit: ok({ claimId: 'clm_1' }),
      }),
    );
    await openClaims();
    await userEvent.click(screen.getByRole('button', { name: /^Abrechnung Kundentermin Bern öffnen/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Position hinzufügen' }));
    const form = screen.getByRole('form', { name: 'Position hinzufügen' });
    await userEvent.click(within(form).getByLabelText('Kategorie'));
    await userEvent.click(await screen.findByRole('option', { name: 'Verpflegung' }));
    expect(within(form).getByLabelText('MWST')).toHaveTextContent('VST-I');
    await userEvent.type(within(form).getByLabelText('Betrag (CHF)'), '25,50');
    await userEvent.type(within(form).getByLabelText('Händler'), 'Bäckerei Sonne');
    await userEvent.click(within(form).getByRole('button', { name: 'Speichern' }));
    await waitFor(() =>
      expect(calls(asked, 'expense_line_upsert')[0]?.input).toMatchObject({ claimId: 'clm_1', line: { category: 'meals', amountMinor: 2550, taxCode: 'VST-I', merchant: 'Bäckerei Sonne' } }),
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Spesen einreichen' }));
    await waitFor(() => expect(calls(asked, 'expense_claim_submit')).toHaveLength(1));
  });

  it('an edited line in euros says so, and what is emptied goes out as null', async () => {
    const euro = { ...LINE, currency: 'EUR', fxRate: '0.95', amountBaseMinor: 3800, ownNote: 'Quittung verloren' };
    const asked = renderHr(
      base(APPROVER, {
        expense_claim_list: ok({ claims: [DRAFT] }),
        expense_claim_get: ok({ claim: { ...DRAFT, lines: [euro] }, history: [] }),
        expense_line_upsert: ok({ lineId: 'ln_1' }),
      }),
    );
    await openClaims();
    await userEvent.click(screen.getByRole('button', { name: /^Abrechnung Kundentermin Bern öffnen/ }));
    await userEvent.click(await screen.findByRole('button', { name: /^Aktionen für Mittagessen|^Aktionen/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Bearbeiten' }));
    const form = screen.getByRole('form', { name: 'Bearbeiten' });
    expect(within(form).getByLabelText('Betrag (EUR)')).toHaveValue('40.00');
    for (const value of ['Gasthaus Linde', 'Mittagessen', 'Quittung verloren']) await userEvent.clear(within(form).getByDisplayValue(value));
    await userEvent.click(within(form).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(calls(asked, 'expense_line_upsert')).toHaveLength(1));
    const line = calls(asked, 'expense_line_upsert')[0]?.input.line as Record<string, unknown>;
    expect(line).toMatchObject({ lineId: 'ln_1', amountMinor: 4000, merchant: null, description: null, ownNote: null });
    // Had none, has none: not said. And what the form does not show is never its to say.
    for (const key of ['projectId', 'receiptDocumentId', 'currency', 'paidBy']) expect(line[key]).toBeUndefined();
  });

  it('a line with a receipt and an own note keeps the note, which the form does not show', async () => {
    const both = { ...LINE, receiptDocumentId: 'file_1', ownNote: 'zu zweit' };
    const asked = renderHr(
      base(APPROVER, {
        expense_claim_list: ok({ claims: [DRAFT] }),
        expense_claim_get: ok({ claim: { ...DRAFT, lines: [both] }, history: [] }),
        expense_line_upsert: ok({ lineId: 'ln_1' }),
      }),
    );
    await openClaims();
    await userEvent.click(screen.getByRole('button', { name: /^Abrechnung Kundentermin Bern öffnen/ }));
    await userEvent.click(await screen.findByRole('button', { name: /^Aktionen für Mittagessen|^Aktionen/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Bearbeiten' }));
    await userEvent.click(within(screen.getByRole('form', { name: 'Bearbeiten' })).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(calls(asked, 'expense_line_upsert')).toHaveLength(1));
    const line = calls(asked, 'expense_line_upsert')[0]?.input.line as Record<string, unknown>;
    expect(line).toMatchObject({ receiptDocumentId: 'file_1' });
    expect(line.ownNote).toBeUndefined();
  });

  it('a line in euros is cut in euros, and «no VAT» for the new half is said', async () => {
    const asked = renderHr(
      base(APPROVER, {
        expense_claim_list: ok({ claims: [DRAFT] }),
        expense_claim_get: ok({ claim: { ...DRAFT, lines: [{ ...LINE, currency: 'EUR', taxCode: null }] }, history: [] }),
        expense_line_split: ok({ lineIds: ['ln_1', 'ln_2'] }),
      }),
    );
    await openClaims();
    await userEvent.click(screen.getByRole('button', { name: /^Abrechnung Kundentermin Bern öffnen/ }));
    await userEvent.click(await screen.findByRole('button', { name: /^Aktionen für Mittagessen|^Aktionen/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Aufteilen' }));
    const form = screen.getByRole('form', { name: 'Aufteilen' });
    await userEvent.type(within(form).getByLabelText('Abzuspaltender Betrag (EUR)'), '10.00');
    await userEvent.click(within(form).getByRole('button', { name: 'Aufteilen' }));
    await waitFor(() => expect(calls(asked, 'expense_line_split')).toHaveLength(1));
    expect(calls(asked, 'expense_line_split')[0]?.input).toMatchObject({ lineId: 'ln_1', splitAmountMinor: 1000, taxCode: 'none' });
  });

  it('a km line asks for kilometres, never a VAT code', async () => {
    const asked = renderHr(
      base(APPROVER, {
        expense_claim_list: ok({ claims: [DRAFT] }),
        expense_claim_get: ok({ claim: DRAFT, history: [] }),
        expense_line_upsert: ok({ lineId: 'ln_2' }),
      }),
    );
    await openClaims();
    await userEvent.click(screen.getByRole('button', { name: /^Abrechnung Kundentermin Bern öffnen/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Position hinzufügen' }));
    const form = screen.getByRole('form', { name: 'Position hinzufügen' });
    await userEvent.click(within(form).getByLabelText('Kategorie'));
    await userEvent.click(await screen.findByRole('option', { name: 'Auto km' }));
    expect(within(form).queryByLabelText('MWST')).toBeNull();
    await userEvent.type(within(form).getByLabelText('Kilometer'), '42');
    await userEvent.click(within(form).getByRole('button', { name: 'Speichern' }));
    await waitFor(() => {
      const line = calls(asked, 'expense_line_upsert')[0]?.input.line as Record<string, unknown>;
      expect(line).toMatchObject({ category: 'car_km', quantity: 42 });
      expect(line).not.toHaveProperty('taxCode');
    });
  });

  it('receipt_required names the threshold and marks the line', async () => {
    renderHr(
      base(APPROVER, {
        expense_claim_list: ok({ claims: [DRAFT] }),
        expense_claim_get: ok({ claim: { ...DRAFT, lines: [{ ...LINE, warnings: [] }] }, history: [] }),
        expense_claim_submit: refuse('receipt_required', { lineIds: ['ln_1'], thresholdMinor: 5000 }),
      }),
    );
    await openClaims();
    await userEvent.click(screen.getByRole('button', { name: /^Abrechnung Kundentermin Bern öffnen/ }));
    await userEvent.click(await screen.findByRole('button', { name: 'Spesen einreichen' }));
    expect(await screen.findByText('Für Positionen über CHF 50.00 ist ein Beleg erforderlich.')).toBeInTheDocument();
    expect(screen.getByText('Beleg fehlt')).toBeInTheDocument();
  });
});

describe('Spesen: reasons, return, cancel, copy (sp-rep-reject-reason, sp-rep-return, sp-rep-cancel, sp-exp-duplicate)', () => {
  it('reject asks for the optional reason when the workspace asks, and sends it', async () => {
    const asked = renderHr(base(APPROVER, { settings_get: settings({ 'audit.ask_reason': 'optional' }), expense_claim_reject: ok({ claimId: 'clm_1' }) }));
    await openClaims();
    await rowAction('Ablehnen');
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.type(await within(dialog).findByLabelText('Grund'), 'Privat');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Ablehnen' }));
    await waitFor(() => expect(calls(asked, 'expense_claim_reject')[0]?.input).toMatchObject({ claimId: 'clm_1', reason: 'Privat' }));
  });

  it('return sends the claim back to draft, with no reason when none is asked', async () => {
    const asked = renderHr(base(APPROVER, { expense_claim_return: ok({ claimId: 'clm_1' }) }));
    await openClaims();
    await rowAction('Zurückgeben');
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).queryByLabelText('Grund')).toBeNull();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Zurückgeben' }));
    await waitFor(() => expect(calls(asked, 'expense_claim_return')[0]?.input).not.toHaveProperty('reason'));
  });

  it('a draft is discarded through expense_claim_cancel, and a rejected claim is copied', async () => {
    const asked = renderHr(
      base(APPROVER, {
        expense_claim_list: ok({ claims: [{ ...CLAIM, status: 'draft' }, { ...CLAIM, id: 'clm_2', title: 'Alt', number: null, status: 'rejected' }] }),
        expense_claim_cancel: ok({ claimId: 'clm_1' }),
        expense_claim_duplicate: ok({ claimId: 'clm_3' }),
      }),
    );
    await openClaims();
    await rowAction('Verwerfen');
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Verwerfen' }));
    await waitFor(() => expect(calls(asked, 'expense_claim_cancel')[0]?.input.claimId).toBe('clm_1'));
    await userEvent.click(screen.getByRole('combobox', { name: 'Ansicht' }));
    await userEvent.click(await screen.findByRole('option', { name: /^Alle/ }));
    await userEvent.click(screen.getByRole('button', { name: /^Abrechnung Alt öffnen/ }));
    const copies = await screen.findAllByRole('button', { name: 'Kopieren' });
    await userEvent.click(copies[copies.length - 1]!);
    await waitFor(() => expect(calls(asked, 'expense_claim_duplicate')[0]?.input.claimId).toBe('clm_2'));
  });

  it('a new claim is created for the person, with the month', async () => {
    const asked = renderHr(base(APPROVER, { expense_claim_create: ok({ claimId: 'clm_9' }) }));
    await openClaims();
    // The page head's «+ Spesen».
    await userEvent.click(screen.getByRole('button', { name: 'Spesen' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByLabelText('Person'));
    await userEvent.click(await screen.findByRole('option', { name: 'Noah Probe' }));
    await userEvent.type(within(dialog).getByLabelText('Abrechnung'), 'Messe Basel');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Erstellen' }));
    await waitFor(() => expect(calls(asked, 'expense_claim_create')[0]?.input).toMatchObject({ employeeId: 'emp_2', title: 'Messe Basel' }));
    expect(calls(asked, 'expense_claim_create')[0]?.input.period).toMatch(/^\d{4}-\d{2}$/);
  });
});

/**
 * The Lohn page (owner pick 25.11.2026): A "Monate mit Zeile" by default, C "Monate links, Monat rechts" through
 * the person setting `payroll.page_layout`. The head carries the export and "Lohndatei"; a month opens under its
 * row with its four steps, and a standing journal is reversed from its Buchung step. SYNTHETIC data only.
 */
import { beforeEach, describe, it, expect } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { PrefsProvider, resetPrefsModuleForTests } from '../../lib/prefs';
import Hr from './index';
import { nextWageMonth } from './PayrollPage';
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


type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const whoamiWith = (caps: string[]): RestResponse =>
  ok({ actor: 'boss', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: caps });

/** Holds an answer back until its promise resolves, to play a late one. */
type Gate = (action: string) => Promise<void> | undefined;

function fakeTransport(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>, gate?: Gate): Transport {
  return async (action, input) => {
    asked?.push({ action, input: input ?? {} });
    await gate?.(action);
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const base = (caps: string[], over: Canned = {}): Canned => ({
  whoami: whoamiWith(caps),
  hr_employee_list: ok({ employees: [] }),
  hr_absence_list: ok({ absences: [] }),
  expense_claim_list: ok({ claims: [] }),
  list_payroll_handoffs: ok({ handoffs: [], total: 0 }),
  ...over,
});

function tree(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>, gate?: Gate) {
  return (
    <TillClientProvider client={new TillClient(fakeTransport(canned, asked, gate))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <PrefsProvider>
              <MemoryRouter>
                <Hr />
              </MemoryRouter>
            </PrefsProvider>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
}

/** The shared Select: open the combobox, then pick the option by its name. */
async function pickRunKind(picker: HTMLElement, option: string) {
  await userEvent.click(picker);
  await userEvent.click(await screen.findByRole('option', { name: option }));
}

async function openLohn() {
  await userEvent.click(await screen.findByRole('tab', { name: 'Lohn' }));
}

/** The head's "Lohndatei" opens the upload above the months. */
async function openImport() {
  await userEvent.click(await screen.findByRole('button', { name: 'Lohndatei' }));
}

const layoutPref = (value: string) => ({
  key: 'payroll.page_layout', value, default: 'rows', isDefault: value === 'rows', stale: false, scope: 'person',
  schema: { type: 'enum', values: ['rows', 'split'] },
  area: { id: 'payroll', label: { en: 'Payroll', 'de-CH': 'Lohn' } },
  label: { en: 'Show page as', 'de-CH': 'Seite zeigen als' }, description: { en: 'x', 'de-CH': 'x' }, valueLabels: null,
});

beforeEach(() => resetPrefsModuleForTests());

describe('Lohn page, layout A (Monate mit Zeile)', () => {
  it('shows the local-only note and the empty history, and exports on the CTA', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree(base(['hr.read', 'hr.manage'], {
      payroll_handoff_export: ok({ exportId: 'phe_1', artifactDocumentId: 'sf_1', ahvIncluded: false, ahvExcludedReason: 'missing_hr_sensitive' }),
    }), asked));
    await openLohn();
    // The four tabs of pick A, and the empty months with their way forward.
    for (const name of [/^Lohnmonate/, 'Abrechnungen', 'Lohnstammdaten', 'Lohnjahr']) expect(await screen.findByRole('tab', { name })).toBeInTheDocument();
    expect(await screen.findByText('Noch kein Lohnmonat gebucht')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Übergabe exportieren' }));
    await waitFor(() => {
      const call = asked.find((a) => a.action === 'payroll_handoff_export');
      expect(call).toBeDefined();
      expect(call?.input.format).toBe('json');
      expect(typeof call?.input.idempotencyKey).toBe('string');
    });
    // Produced without AHV, and the surface says so (glyph + text, never silent).
    expect(await screen.findByText(/Ohne AHV-Nummern erstellt/)).toBeInTheDocument();
  });

  it('the export CTA is disabled without hr.manage', async () => {
    render(tree(base(['hr.read'])));
    await openLohn();
    expect((await screen.findByRole('button', { name: 'Übergabe exportieren' })).getAttribute('disabled')).not.toBeNull();
  });

  it('previews an uploaded wage file, then posts through wage_journal_post with confirm', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree(base(['hr.read', 'post', 'cancel_bookings'], {
      wage_file_upload: ok({ fileRef: 'sf_wage', wageFileId: 'pwf_1' }),
      wage_journal_post: (input) =>
        input.confirm === true
          ? ok({ wageJournalPostId: 'wjp_1', postedEntryId: 'je_1', entryId: 'je_1' })
          : ok({ preview: { entryDate: '2026-07-05', lines: [{ accountNumber: '5000', debitMinor: 500000, creditMinor: 0 }, { accountNumber: '2260', debitMinor: 0, creditMinor: 500000 }], totalDebitMinor: 500000, balanced: true } }),
    }), asked));
    await openLohn();
    await openImport();

    const file = new File(['account_number,debit_rappen,credit_rappen\n5000,500000,0\n2260,0,500000\n'], 'lohn.csv', { type: 'text/csv' });
    await userEvent.upload(screen.getByLabelText('Lohndatei hochladen'), file);

    // The preview renders the balanced entry.
    expect(await screen.findByText('5000')).toBeInTheDocument();
    const postBtn = await screen.findByRole('button', { name: 'Buchen' });
    await userEvent.click(postBtn);

    await waitFor(() => {
      const confirmCall = asked.find((a) => a.action === 'wage_journal_post' && a.input.confirm === true);
      expect(confirmCall).toBeDefined();
      expect(confirmCall?.input.fileRef).toBe('sf_wage');
      expect(typeof confirmCall?.input.idempotencyKey).toBe('string');
    });
  });

  it('an empty booking date is asked for at the field, never read as today', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree(base(['hr.read', 'post', 'cancel_bookings'], {
      wage_file_upload: ok({ fileRef: 'sf_wage', wageFileId: 'pwf_1' }),
      wage_journal_post: (input) => (input.confirm === true ? ok({ wageJournalPostId: 'wjp_1', postedEntryId: 'je_1' }) : ok({ preview: pvLines })),
    }), asked));
    await openLohn();
    await openImport();
    const date = screen.getByLabelText('Buchungsdatum');
    await userEvent.clear(date);
    await userEvent.upload(screen.getByLabelText('Lohndatei hochladen'), new File(['account_number,debit_rappen,credit_rappen\n5000,1,0\n'], 'lohn.csv', { type: 'text/csv' }));
    expect(await screen.findByText('Wähl das Buchungsdatum.')).toBeInTheDocument();
    expect(date).toHaveAttribute('aria-invalid', 'true');
    expect(screen.queryByRole('button', { name: 'Buchen' })).toBeNull();
    expect(asked.some((a) => a.action === 'wage_journal_post')).toBe(false);

    // The file waits: with a date it goes on, and the booking carries that date.
    fireEvent.change(date, { target: { value: '2026-07-31' } });
    expect(screen.queryByText('Wähl das Buchungsdatum.')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Vorschau' }));
    await screen.findByRole('button', { name: 'Buchen' });
    // A date changed after the preview takes the preview with it: no booking on a date the field does not show.
    fireEvent.change(date, { target: { value: '2026-07-30' } });
    expect(screen.queryByRole('button', { name: 'Buchen' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Vorschau' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(asked.find((a) => a.action === 'wage_journal_post' && a.input.confirm === true)?.input.entryDate).toBe('2026-07-30'));
  });

  it('a preview never books another date than the field shows, whoever moved the date', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    let answer: (() => void) | null = null;
    let hold = false;
    const canned = base(['hr.read', 'post', 'cancel_bookings'], {
      prefs_list: ok({ prefs: [layoutPref('split')] }),
      list_payroll_handoffs: ok({ handoffs: [postingRowForKind({ entryDate: '2026-09-05', wageMonth: '2026-09' })], total: 1 }),
      wage_file_upload: ok({ fileRef: 'sf_wage', wageFileId: 'pwf_1' }),
      wage_journal_post: ok({ preview: pvLines }),
    });
    const file = () => new File(['account_number,debit_rappen,credit_rappen\n5000,1,0\n'], 'lohn.csv', { type: 'text/csv' });
    const august = async () => {
      await userEvent.click(await screen.findByRole('button', { name: 'August 2026, Noch nichts gebucht' }));
      const cta = await screen.findAllByRole('button', { name: 'Lohndatei hochladen' });
      await userEvent.click(cta[cta.length - 1] as HTMLElement);
    };
    render(tree(canned, asked, (action) => (hold && action === 'wage_journal_post' ? new Promise<void>((r) => { answer = r; }) : undefined)));
    await openLohn();
    await openImport();
    const date = await screen.findByLabelText('Buchungsdatum');
    fireEvent.change(date, { target: { value: '2026-12-25' } });
    hold = true;
    await userEvent.upload(screen.getByLabelText('Lohndatei hochladen', { selector: 'input' }), file());
    await waitFor(() => expect(answer).not.toBeNull());
    // Another month is chosen while the preview is on its way: its answer is for a date the field no longer shows.
    await august();
    await waitFor(() => expect(date).toHaveValue('25.08.2026'));
    hold = false;
    (answer as unknown as () => void)();
    await waitFor(() => expect(date).toBeEnabled());
    expect(screen.queryByRole('button', { name: 'Buchen' })).toBeNull();
    // Previewed for August, then the head's button without a month: the date stays, and so does the preview.
    await userEvent.click(screen.getByRole('button', { name: 'Vorschau' }));
    expect(await screen.findByRole('button', { name: 'Buchen' })).toBeInTheDocument();
    await openImport();
    expect(date).toHaveValue('25.08.2026');
    await userEvent.click(screen.getByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(asked.find((a) => a.action === 'wage_journal_post' && a.input.confirm === true)?.input.entryDate).toBe('2026-08-25'));
  });

  it('a proposal arriving late never replaces the date the person chose', async () => {
    let answer: (() => void) | null = null;
    render(tree(base(['hr.read', 'post', 'cancel_bookings'], { list_payroll_handoffs: ok({ handoffs: [], total: 0 }) }), [], (action) => (action === 'list_payroll_handoffs' ? new Promise<void>((r) => { answer = r; }) : undefined)));
    await openLohn();
    await openImport();
    const date = screen.getByLabelText('Buchungsdatum');
    expect(date).toHaveValue('');
    fireEvent.change(date, { target: { value: '2026-07-31' } });
    (answer as unknown as () => void)();
    await screen.findByText('Noch kein Lohnmonat gebucht');
    expect(date).toHaveValue('2026-07-31');
  });

  it('proposes the date from the wage month that comes next', () => {
    const p = (wageMonth: string, over: Record<string, unknown> = {}) => ({ type: 'posting' as const, id: wageMonth, createdAt: '', wageMonth, runKind: 'regular', reversalEntryId: null, ...over });
    expect(nextWageMonth([], '2026-12')).toBe('2026-12');
    expect(nextWageMonth([p('2026-10'), p('2026-09')], '2026-12')).toBe('2026-11');
    expect(nextWageMonth([p('2026-12')], '2027-01')).toBe('2027-01');
    expect(nextWageMonth([p('2026-12')], '2026-12')).toBeNull();
    expect(nextWageMonth([p('2026-10'), p('2026-11', { reversalEntryId: 'je_x' }), p('2026-12', { runKind: 'thirteenth' })], '2026-12')).toBe('2026-11');
  });

  it('D173: a second wage journal for the month is refused in plain words, naming the way out', async () => {
    render(tree(base(['hr.read', 'post', 'cancel_bookings'], {
      wage_file_upload: ok({ fileRef: 'sf_wage', wageFileId: 'pwf_1' }),
      wage_journal_post: (input) =>
        input.confirm === true
          ? { status: 409, body: { ok: false, error: 'month_already_posted', month: '2026-07', wageJournalPostId: 'wjp_1', postedEntryId: 'je_1' } }
          : ok({ preview: { entryDate: '2026-07-05', lines: [{ accountNumber: '5000', debitMinor: 500000, creditMinor: 0 }, { accountNumber: '2260', debitMinor: 0, creditMinor: 500000 }], totalDebitMinor: 500000, balanced: true } }),
    })));
    await openLohn();
    await openImport();
    const file = new File(['account_number,debit_rappen,credit_rappen\n5000,500000,0\n2260,0,500000\n'], 'lohn.csv', { type: 'text/csv' });
    await userEvent.upload(screen.getByLabelText('Lohndatei hochladen'), file);
    await userEvent.click(await screen.findByRole('button', { name: 'Buchen' }));
    expect(await screen.findByText(/Für diesen Monat ist bereits ein Lohnjournal gebucht\. Storniere es zuerst/)).toBeInTheDocument();
  });

  const postingRowForKind = (over: Record<string, unknown> = {}) => ({
    type: 'posting', id: 'wjp_9', actor: 'boss', createdAt: '2026-11-25T08:00:00Z', entryDate: '2026-11-25',
    postedEntryId: 'je_9', reversalEntryId: null, lineCount: 3, ...over,
  });
  const pvLines = { entryDate: '2026-07-05', lines: [{ accountNumber: '5000', debitMinor: 500000, creditMinor: 0 }, { accountNumber: '2260', debitMinor: 0, creditMinor: 500000 }], totalDebitMinor: 500000, balanced: true };
  const standingWarning = { code: 'month_already_posted', month: '2026-07', standing: [{ wageJournalPostId: 'wjp_1', postedEntryId: 'je_1', entryDate: '2026-07-05' }] };

  it('D173 warn: the preview and the posted result name the standing journal of the month', async () => {
    render(tree(base(['hr.read', 'post', 'cancel_bookings'], {
      wage_file_upload: ok({ fileRef: 'sf_wage', wageFileId: 'pwf_1' }),
      wage_journal_post: (input) =>
        input.confirm === true
          ? ok({ wageJournalPostId: 'wjp_2', postedEntryId: 'je_2', warnings: [standingWarning] })
          : ok({ preview: pvLines, warnings: [standingWarning] }),
    })));
    await openLohn();
    await openImport();
    await userEvent.upload(screen.getByLabelText('Lohndatei hochladen'), new File(['account_number,debit_rappen,credit_rappen\n5000,1,0\n'], 'lohn.csv', { type: 'text/csv' }));
    expect(await screen.findByText(/Für 2026-07 steht bereits ein Lohnjournal/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Buchen' }));
    expect(await screen.findByText(/Gebucht\. Für 2026-07 steht nun mehr als ein Lohnjournal/)).toBeInTheDocument();
  });

  it('D204 supplementary: the toggle needs no reason, and the post carries supplementary without one', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree(base(['hr.read', 'post', 'cancel_bookings'], {
      wage_file_upload: ok({ fileRef: 'sf_wage', wageFileId: 'pwf_1' }),
      wage_journal_post: (input) =>
        input.confirm === true ? ok({ wageJournalPostId: 'wjp_2', postedEntryId: 'je_2' }) : ok({ preview: pvLines }),
    }), asked));
    await openLohn();
    await openImport();
    await userEvent.upload(screen.getByLabelText('Lohndatei hochladen'), new File(['account_number,debit_rappen,credit_rappen\n5000,1,0\n'], 'lohn.csv', { type: 'text/csv' }));
    await userEvent.click(await screen.findByLabelText(/Nachtragsbuchung \(/));
    const postBtn = screen.getByRole('button', { name: 'Buchen' });
    expect(postBtn).toBeEnabled();
    expect(screen.queryByLabelText('Grund der Nachtragsbuchung')).toBeNull();
    await userEvent.click(postBtn);
    await waitFor(() => {
      const sent = asked.find((a) => a.action === 'wage_journal_post' && a.input.confirm === true);
      expect(sent?.input.supplementary).toBe(true);
      expect(sent?.input).not.toHaveProperty('supplementaryReason');
    });
  });

  it('D173 run kind: the picker defaults to Regulär, sends the chosen kind, and the history names a non-regular run', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree(base(['hr.read', 'post', 'cancel_bookings'], {
      wage_file_upload: ok({ fileRef: 'sf_wage', wageFileId: 'pwf_1' }),
      list_payroll_handoffs: ok({ handoffs: [postingRowForKind({ runKind: 'thirteenth' })], total: 1 }),
      wage_journal_post: (input) =>
        input.confirm === true ? ok({ wageJournalPostId: 'wjp_2', postedEntryId: 'je_2', runKind: input.runKind }) : ok({ preview: pvLines }),
    }), asked));
    await openLohn();
    expect(await screen.findByRole('cell', { name: '13. Monatslohn' })).toBeInTheDocument();
    await openImport();
    const picker = screen.getByRole('combobox', { name: 'Lohnlauf' });
    expect(picker).toHaveTextContent('Regulär');
    await pickRunKind(picker, 'Bonus');
    await userEvent.upload(screen.getByLabelText('Lohndatei hochladen'), new File(['account_number,debit_rappen,credit_rappen\n5000,1,0\n'], 'lohn.csv', { type: 'text/csv' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Buchen' }));
    await waitFor(() => {
      const sent = asked.find((a) => a.action === 'wage_journal_post' && a.input.confirm === true);
      expect(sent?.input.runKind).toBe('bonus');
    });
    expect(asked.find((a) => a.action === 'wage_journal_post' && a.input.confirm !== true)?.input.runKind).toBe('bonus');
  });

  it('D204: a correction run needs no reason; the upload is ready and both calls carry the run kind only', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree(base(['hr.read', 'post', 'cancel_bookings'], {
      wage_file_upload: ok({ fileRef: 'sf_wage', wageFileId: 'pwf_1' }),
      wage_journal_post: (input) =>
        input.confirm === true ? ok({ wageJournalPostId: 'wjp_3', postedEntryId: 'je_3', runKind: input.runKind }) : ok({ preview: pvLines }),
    }), asked));
    await openLohn();
    await openImport();
    await pickRunKind(await screen.findByRole('combobox', { name: 'Lohnlauf' }), 'Korrektur');
    expect(screen.queryByLabelText('Grund für diesen Lohnlauf (optional)')).toBeNull();
    expect(screen.getByLabelText('Lohndatei hochladen')).toBeEnabled();
    await userEvent.upload(screen.getByLabelText('Lohndatei hochladen'), new File(['account_number,debit_rappen,credit_rappen\n5000,1,0\n'], 'lohn.csv', { type: 'text/csv' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Buchen' }));
    await waitFor(() => {
      const calls = asked.filter((a) => a.action === 'wage_journal_post');
      expect(calls).toHaveLength(2);
      for (const c of calls) {
        expect(c.input.runKind).toBe('correction');
        expect(c.input).not.toHaveProperty('runKindReason');
      }
    });
  });

  it('D204: with audit.ask_reason = optional a bonus offers the optional note, and a given one is sent', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree(base(['hr.read', 'post', 'cancel_bookings'], {
      settings_get: ok({ setting: { key: 'audit.ask_reason', value: 'optional' } }),
      wage_file_upload: ok({ fileRef: 'sf_wage', wageFileId: 'pwf_1' }),
      wage_journal_post: (input) =>
        input.confirm === true ? ok({ wageJournalPostId: 'wjp_4', postedEntryId: 'je_4', runKind: input.runKind }) : ok({ preview: pvLines }),
    }), asked));
    await openLohn();
    await openImport();
    await waitFor(() => expect(asked.some((a) => a.action === 'settings_get')).toBe(true));
    await pickRunKind(await screen.findByRole('combobox', { name: 'Lohnlauf' }), 'Bonus');
    expect(screen.getByLabelText('Lohndatei hochladen')).toBeEnabled();
    await userEvent.type(await screen.findByLabelText('Grund für diesen Lohnlauf (optional)'), 'Jahresbonus');
    await userEvent.upload(screen.getByLabelText('Lohndatei hochladen'), new File(['account_number,debit_rappen,credit_rappen\n5000,1,0\n'], 'lohn.csv', { type: 'text/csv' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Buchen' }));
    await waitFor(() => {
      const sent = asked.find((a) => a.action === 'wage_journal_post' && a.input.confirm === true);
      expect(sent?.input.runKindReason).toBe('Jahresbonus');
    });
  });

  // D171: a standing posting is reversed from its month's Buchung step, through a confirm (D204: no reason).
  const postingRow = (over: Record<string, unknown> = {}) => ({
    type: 'posting', id: 'wjp_1', actor: 'boss', createdAt: '2026-07-05T08:00:00Z', entryDate: '2026-07-05', wageMonth: '2026-07',
    postedEntryId: 'je_1', reversalEntryId: null, lineCount: 3, runKind: 'regular', ...over,
  });
  const ENTRY = ok({
    entry: { id: 'je_1' },
    lines: [
      { account: chartAccount('5000').id, debit: 500000, credit: 0, baseDebit: 500000, baseCredit: 0 },
      { account: chartAccount('2260').id, debit: 0, credit: 500000, baseDebit: 0, baseCredit: 500000 },
    ],
  });
  const ACCOUNTS = ok(listAccountsFixture);
  const openJuly = async () => userEvent.click(await screen.findByRole('button', { name: 'Lohnmonat Juli 2026: Aufklappen' }));

  it('a month opens under its row with the four steps and the entry as booked by hand', async () => {
    render(tree(base(['hr.read', 'post', 'cancel_bookings'], {
      list_payroll_handoffs: ok({ handoffs: [postingRow(), { type: 'export', id: 'phe_1', createdAt: '2026-07-01T08:00:00Z', mutationCount: 2, ahvIncluded: true }], total: 2 }),
      get_entry: ENTRY,
      list_accounts: ACCOUNTS,
    })));
    await openLohn();
    expect(await screen.findByRole('tab', { name: 'Lohnmonate 1' })).toBeInTheDocument();
    expect(await screen.findByText('Gebucht, Zahlung offen')).toBeInTheDocument();
    await openJuly();
    for (const step of ['1 Übergabe', '2 Lohndatei', '3 Buchung 05.07.2026, Regulär', '4 Nettolöhne']) expect(await screen.findByText(step)).toBeInTheDocument();
    expect(screen.getByText(/Änderungen seit letzter Übergabe: 2/)).toBeInTheDocument();
    expect(screen.getByText('Lohndatei mit 3 Zeilen')).toBeInTheDocument();
    expect(await screen.findByText(`5000 ${chartAccount('5000').name}`)).toBeInTheDocument();
    expect(screen.getAllByText("CHF 5'000.00").length).toBeGreaterThanOrEqual(3);
  });

  it('a month with nothing paid and money owed back says «Forderung» with the open amount, never «Bezahlt»', async () => {
    const claimRun = { runId: 'pcr_1', kind: 'claim_only', runMonth: '2026-07', executionDate: '2026-07-25', totalClaimMinor: 26000, nbOfTxs: 0, status: 'standing', transfers: [] };
    const { unmount } = render(tree(base(['hr.read', 'hr.payroll', 'post'], {
      list_payroll_handoffs: ok({ handoffs: [postingRow()], total: 1 }),
      list_payroll_net_pay_runs: ok({ runs: [claimRun], total: 1 }),
      list_payroll_net_claims: ok({ claims: [{ claimId: 'ncl_1', employeeId: 'emp_9', claimMonth: '2026-07', claimedMinor: 26000, openMinor: 26000 }] }),
      get_entry: ENTRY,
      list_accounts: ACCOUNTS,
    })));
    await openLohn();
    expect(await screen.findByText('Forderung CHF 260.00')).toBeInTheDocument();
    expect(screen.queryByText('Bezahlt')).toBeNull();
    await openJuly();
    expect(await screen.findByRole('button', { name: /^Forderung von .+ begleichen$/ })).toBeInTheDocument();
    unmount();

    render(tree(base(['hr.read', 'hr.payroll', 'post'], {
      list_payroll_handoffs: ok({ handoffs: [postingRow()], total: 1 }),
      list_payroll_net_pay_runs: ok({ runs: [claimRun], total: 1 }),
      list_payroll_net_claims: ok({ claims: [{ claimId: 'ncl_1', employeeId: 'emp_9', claimMonth: '2026-07', claimedMinor: 26000, openMinor: 0 }] }),
    })));
    await openLohn();
    expect(await screen.findByText('Forderung beglichen')).toBeInTheDocument();
  });

  /** A month whose run paid somebody, with the claims given. */
  const paidMonth = (claims: Canned[string], over: Partial<{ handoffs: unknown[]; runs: unknown[]; layout: string }> = {}) => tree(base(['hr.read', 'hr.payroll', 'post'], {
    list_payroll_handoffs: ok({ handoffs: over.handoffs ?? [postingRow()], total: 1 }),
    list_payroll_net_pay_runs: ok({ runs: over.runs ?? [{ runId: 'pnr_1', runMonth: '2026-07', executionDate: '2026-07-25', fileTotalMinor: 500000, nbOfTxs: 1, status: 'standing', transfers: [] }], total: 1 }),
    list_payroll_net_claims: claims,
    ...(over.layout === undefined ? {} : { prefs_list: ok({ prefs: [layoutPref(over.layout)] }) }),
    get_entry: ENTRY,
    list_accounts: ACCOUNTS,
  }));
  const claim = (over: Record<string, unknown> = {}) => ({ claimId: 'ncl_1', employeeId: 'emp_9', claimMonth: '2026-07', claimedMinor: 26000, openMinor: 26000, owedMinor: 0, excessWriteoffMinor: 0, moves: [], ...over });
  const stepNet = () => screen.getByText('4 Nettolöhne').closest('h3') as HTMLElement;

  it('a month that paid others and holds open claims says both, with the sum of every claim of the month', async () => {
    render(paidMonth(ok({ claims: [claim(), claim({ claimId: 'ncl_2', employeeId: 'emp_8', claimedMinor: 9000, openMinor: 4000 }), claim({ claimId: 'ncl_x', claimMonth: '2026-06', openMinor: 77700 })] })));
    await openLohn();
    expect(await screen.findByText('Bezahlt, Forderung CHF 300.00')).toBeInTheDocument();
    expect(screen.queryByText('Bezahlt')).toBeNull();
    await openJuly();
    await waitFor(() => expect(stepNet()).toHaveTextContent('Bezahlt, Forderung CHF 300.00'));
    expect(stepNet()).not.toHaveTextContent('erledigt');
    expect(screen.getAllByRole('button', { name: /^Forderung von .+ begleichen$/ })).toHaveLength(2);
  });

  it('payment runs or a year that could not be read are said, never «Zahlung offen» or a column gone without a word', async () => {
    const gone = { status: 0, body: { ok: false, error: 'transport_error' } };
    const asked: string[] = [];
    let down = true;
    render(tree(base(['hr.read', 'hr.payroll', 'post'], {
      list_payroll_handoffs: ok({ handoffs: [postingRow()], total: 1 }),
      list_payroll_net_pay_runs: () => {
        asked.push('runs');
        return down ? gone : ok({ runs: [{ runId: 'pnr_1', runMonth: '2026-07', executionDate: '2026-07-25', fileTotalMinor: 500000, nbOfTxs: 1, status: 'standing', transfers: [] }], total: 1 });
      },
      list_payroll_net_claims: ok({ claims: [] }),
      payroll_year: () => (down ? gone : ok({ year: 2026, months: [], totals: { postings: 0 } })),
      get_entry: ENTRY,
      list_accounts: ACCOUNTS,
    })));
    await openLohn();
    expect(await screen.findByText('Zahlungen nicht geladen')).toBeInTheDocument();
    expect(screen.queryByText('Gebucht, Zahlung offen')).toBeNull();
    expect(await screen.findByText(/Lohnaufwand.*Ausbezahlt|Ausbezahlt.*Lohnaufwand/)).toBeInTheDocument();
    down = false;
    await userEvent.click(screen.getByRole('button', { name: /[Ee]rneut|[Nn]ochmals/ }));
    expect(await screen.findByText('Bezahlt')).toBeInTheDocument();
    expect(asked.length).toBeGreaterThan(1);
  });

  it('layout C: unread payment runs are no 0.00 paid, and the month offers to read again instead of paying', async () => {
    let down = true;
    render(tree(base(['hr.read', 'hr.payroll', 'post'], {
      prefs_list: ok({ prefs: [layoutPref('split')] }),
      list_payroll_handoffs: ok({ handoffs: [postingRow()], total: 1 }),
      list_payroll_net_pay_runs: () => (down ? { status: 0, body: { ok: false, error: 'transport_error' } } : ok({ runs: [{ runId: 'pnr_1', runMonth: '2026-07', executionDate: '2026-07-25', fileTotalMinor: 500000, nbOfTxs: 1, status: 'standing', transfers: [] }], total: 1 })),
      list_payroll_net_claims: ok({ claims: [] }),
      get_entry: ENTRY,
      list_accounts: ACCOUNTS,
    })));
    await openLohn();
    const box = (await screen.findByText('Nettolöhne bezahlt', { selector: '.payroll-kpi-k' })).closest('.payroll-kpi') as HTMLElement;
    const again = await within(box).findByRole('button', { name: 'Nochmals lesen' });
    expect(box).not.toHaveTextContent('0.00');
    expect(screen.queryByText('Nettolohnliste einlesen')).toBeNull();
    down = false;
    await userEvent.click(again);
    await waitFor(() => expect(box).toHaveTextContent("5'000.00"));
  });

  it('what the company owes and unread claims stand beside «Bezahlt»; a claim of 0.00 is not listed', async () => {
    const owed = render(paidMonth(ok({ claims: [claim({ claimedMinor: 10000, openMinor: 0, owedMinor: 20000 })] })));
    await openLohn();
    expect(await screen.findByText('Bezahlt, Firma schuldet CHF 200.00')).toBeInTheDocument();
    owed.unmount();
    const failed = render(paidMonth({ status: 0, body: { ok: false, error: 'transport_error' } }));
    await openLohn();
    expect(await screen.findByText('Bezahlt, Forderungen nicht geladen')).toBeInTheDocument();
    await openJuly();
    expect(await screen.findByText('Die Forderungen konnten nicht geladen werden.')).toBeInTheDocument();
    failed.unmount();
    render(paidMonth(ok({ claims: [claim({ claimedMinor: 0, openMinor: 0 })] })));
    await openLohn();
    expect(await screen.findByText('Bezahlt')).toBeInTheDocument();
    await openJuly();
    await waitFor(() => expect(stepNet()).toHaveTextContent('erledigt'));
    expect(screen.queryByRole('columnheader', { name: 'Offen' })).toBeNull();
  });

  it('a failed fresh read leaves no old claim standing: neither the list nor the step shows the figure read before', async () => {
    let up = true;
    render(paidMonth(() => (up ? ok({ claims: [claim()] }) : { status: 0, body: { ok: false, error: 'transport_error' } })));
    await openLohn();
    expect(await screen.findByText('Bezahlt, Forderung CHF 260.00')).toBeInTheDocument();
    await openJuly();
    await userEvent.click(await screen.findByRole('button', { name: /^Forderung von .+ begleichen$/ }));
    await screen.findByRole('dialog');
    up = false;
    await userEvent.keyboard('{Escape}');
    expect(await screen.findByText('Die Forderungen konnten nicht geladen werden.')).toBeInTheDocument();
    expect(screen.queryByText(/CHF 260\.00/)).toBeNull();
    expect(screen.queryByRole('button', { name: /^Forderung von .+ begleichen$/ })).toBeNull();
  });

  it('a reversed run does not count: the month is booked with the payment open, not paid and not a claim', async () => {
    const reversed = { runId: 'pnr_0', runMonth: '2026-07', executionDate: '2026-07-25', fileTotalMinor: 500000, nbOfTxs: 1, status: 'reversed', transfers: [] };
    const { unmount } = render(paidMonth(ok({ claims: [claim({ claimedMinor: 0, openMinor: 0 })] }), { runs: [reversed] }));
    await openLohn();
    expect(await screen.findByText('Gebucht, Zahlung offen')).toBeInTheDocument();
    expect(screen.queryByText("5'000.00")).toBeNull();
    unmount();
    // Beside a standing claim-only run the reversed payment stays silent: nobody was paid.
    render(paidMonth(ok({ claims: [claim()] }), { runs: [reversed, { runId: 'pcr_1', kind: 'claim_only', runMonth: '2026-07', nbOfTxs: 0, status: 'standing', transfers: [] }] }));
    await openLohn();
    expect(await screen.findByText('Forderung CHF 260.00')).toBeInTheDocument();
  });

  it('a month without a standing run still says what the company owes and what was written off too much, in both layouts', async () => {
    const left = ok({ claims: [claim({ claimedMinor: 0, openMinor: 0, owedMinor: 8000, excessWriteoffMinor: 2000 })] });
    const run = { runId: 'pnr_0', runMonth: '2026-07', executionDate: '2026-07-25', fileTotalMinor: 500000, nbOfTxs: 1, status: 'reversed', transfers: [] };
    const words = 'Gebucht, Zahlung offen, Firma schuldet CHF 80.00, Zu viel abgeschrieben: CHF 20.00';
    for (const layout of ['rows', 'split']) {
      for (const runs of [[run], []]) {
        const { unmount } = render(paidMonth(left, { runs, layout }));
        await openLohn();
        if (layout === 'rows') await openJuly();
        await waitFor(() => expect(stepNet()).toHaveTextContent(words));
        expect(screen.getAllByText(words, { exact: true }).length).toBeGreaterThan(0);
        // The person is named with both amounts, above the next list of the month, which stays offered.
        const row = screen.getByRole('rowheader', { name: 'emp_9' }).closest('tr') as HTMLElement;
        expect(row).toHaveTextContent('Firma schuldet CHF 80.00');
        expect(row).toHaveTextContent('Zu viel abgeschrieben: CHF 20.00');
        const drop = screen.getByText('Nettolohnliste einlesen');
        expect(row.compareDocumentPosition(drop) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        if (layout === 'split') expect(screen.getByRole('button', { name: `Juli 2026, ${words}` })).toBeInTheDocument();
        unmount();
        resetPrefsModuleForTests();
      }
    }
  });

  it('a month without a run and with unread claims says so; without any claim it stays as it was', async () => {
    const failed = render(paidMonth({ status: 0, body: { ok: false, error: 'transport_error' } }, { runs: [] }));
    await openLohn();
    expect(await screen.findByText('Gebucht, Zahlung offen, Forderungen nicht geladen')).toBeInTheDocument();
    await openJuly();
    expect(await screen.findByText('Die Forderungen konnten nicht geladen werden.')).toBeInTheDocument();
    failed.unmount();
    render(paidMonth(ok({ claims: [] }), { runs: [] }));
    await openLohn();
    expect(await screen.findByText('Gebucht, Zahlung offen')).toBeInTheDocument();
    await openJuly();
    await screen.findByText('4 Nettolöhne');
    expect(screen.queryByRole('group', { name: 'Forderungen' })).toBeNull();
  });

  it('beside a later reversed journal of the month the claims stand with the one that stands', async () => {
    const standing = postingRow();
    const later = postingRow({ id: 'wjp_9', postedEntryId: 'je_9', reversalEntryId: 'je_90', createdAt: '2026-07-20T08:00:00Z' });
    for (const handoffs of [[standing, later], [later, standing]]) {
      const { unmount } = render(paidMonth(ok({ claims: [claim()] }), { handoffs }));
      await openLohn();
      expect(await screen.findByText('Bezahlt, Forderung CHF 260.00')).toBeInTheDocument();
      expect(screen.getByText('Storniert')).toBeInTheDocument();
      unmount();
    }
  });

  it('a reversed journal still says what its month left open, once, and settles it there', async () => {
    render(paidMonth(ok({ claims: [claim()] }), { handoffs: [
      postingRow({ reversalEntryId: 'je_2' }),
      postingRow({ id: 'wjp_0', postedEntryId: 'je_0', reversalEntryId: 'je_00', createdAt: '2026-07-04T08:00:00Z' }),
    ] }));
    await openLohn();
    expect(await screen.findByText('Storniert, Forderung CHF 260.00')).toBeInTheDocument();
    expect(screen.getByText('Storniert')).toBeInTheDocument();
    await userEvent.click(screen.getAllByRole('button', { name: 'Lohnmonat Juli 2026: Aufklappen' })[0]);
    expect(await screen.findByRole('button', { name: /^Forderung von .+ begleichen$/ })).toBeInTheDocument();
  });

  it('D204 D171: reverses a standing posting only through the confirm, with no reason', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    let reversed = false;
    render(tree(base(['hr.read', 'post', 'cancel_bookings'], {
      list_payroll_handoffs: () => ok({ handoffs: [postingRow(reversed ? { reversalEntryId: 'je_2' } : {})], total: 1 }),
      get_entry: ENTRY,
      wage_journal_reverse: () => { reversed = true; return ok({ wageJournalPostId: 'wjp_1', postedEntryId: 'je_1', reversalEntryId: 'je_2' }); },
    }), asked));
    await openLohn();
    await openJuly();
    await userEvent.click(await screen.findByRole('button', { name: 'Stornieren' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Lohnjournal vom 05.07.2026 stornieren?');
    expect(dialog).toHaveTextContent(/Lohnzahlungen, Meldungen an AHV, BVG und Quellensteuer/);
    const confirm = screen.getByRole('button', { name: 'Lohnjournal stornieren' });
    expect(confirm).toBeEnabled();
    expect(screen.queryByLabelText('Grund')).toBeNull();
    expect(asked.some((a) => a.action === 'wage_journal_reverse')).toBe(false);
    await userEvent.click(confirm);
    await waitFor(() => {
      const call = asked.find((a) => a.action === 'wage_journal_reverse');
      expect(call?.input.wageJournalPostId).toBe('wjp_1');
      expect(call?.input).not.toHaveProperty('reason');
      expect(typeof call?.input.idempotencyKey).toBe('string');
    });
    expect(await screen.findByText('Das Lohnjournal ist storniert.')).toBeInTheDocument();
    // The reload shows the month reversed, and it no longer offers the action.
    expect((await screen.findAllByText('Storniert')).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Stornieren' })).toBeNull();
  });

  it('D171: a refusal is said in words (a bank line holds the entry)', async () => {
    render(tree(base(['hr.read', 'post', 'cancel_bookings'], {
      list_payroll_handoffs: ok({ handoffs: [postingRow()], total: 1 }),
      wage_journal_reverse: { status: 422, body: { ok: false, error: 'owned_by', verb: 'reopen_bank_line', bankTxnId: 'bt_1' } },
    })));
    await openLohn();
    await openJuly();
    await userEvent.click(await screen.findByRole('button', { name: 'Stornieren' }));
    await userEvent.click(screen.getByRole('button', { name: 'Lohnjournal stornieren' }));
    expect(await screen.findByText(/Öffne zuerst die Bankzeile unter Bank wieder/)).toBeInTheDocument();
  });

  it('D171: no reverse is offered without post', async () => {
    render(tree(base(['hr.read', 'hr.manage'], {
      list_payroll_handoffs: ok({ handoffs: [postingRow()], total: 1 }),
    })));
    await openLohn();
    await openJuly();
    // The entry could not be read here (no canned get_entry): its number is said instead.
    expect(await screen.findByText('Buchung je_1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stornieren' })).toBeNull();
  });

  it('Lohndatei is disabled without the post capability (belt and braces)', async () => {
    render(tree(base(['hr.read', 'hr.manage'])));
    await openLohn();
    expect(await screen.findByRole('button', { name: 'Lohndatei' })).toBeDisabled();
    // The empty months offer no upload to someone who may not post.
    expect(await screen.findByText('Noch kein Lohnmonat gebucht')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Lohndatei hochladen' })).toBeNull();
  });

  it('the empty months offer the upload as their way forward', async () => {
    render(tree(base(['hr.read', 'post', 'cancel_bookings'])));
    await openLohn();
    await userEvent.click(await screen.findByRole('button', { name: 'Lohndatei hochladen' }));
    expect(await screen.findByLabelText('Lohndatei hochladen')).toBeInTheDocument();
  });
});

describe('Lohn page, layout C (Monate links, Monat rechts)', () => {
  const posting = { type: 'posting', id: 'wjp_1', actor: 'boss', createdAt: '2026-07-05T08:00:00Z', entryDate: '2026-07-05', wageMonth: '2026-07', postedEntryId: 'je_1', reversalEntryId: null, lineCount: 3, runKind: 'regular' };

  it('payroll.page_layout = split shows the year figures, the month strip and the chosen month', async () => {
    render(tree(base(['hr.read', 'post', 'cancel_bookings'], {
      prefs_list: ok({ prefs: [layoutPref('split')] }),
      list_payroll_handoffs: ok({ handoffs: [posting], total: 1 }),
      payroll_year: ok({ year: 2026, months: [{ month: '2026-07', wageCostRappen: 600000, entries: [{ wageJournalPostId: 'wjp_1', wageCostRappen: 600000, reversed: false }] }], totals: { postings: 1 }, recon: { bookedRappen: 500000, declaredRappen: null, differenceRappen: null } }),
    })));
    await openLohn();
    expect(await screen.findByRole('group', { name: 'Lohnjahr 2026' })).toBeInTheDocument();
    expect(await screen.findByText('Lohnaufwand 2026', { selector: '.payroll-kpi-k' })).toBeInTheDocument();
    const strip = await screen.findByRole('list', { name: 'Lohnmonate 2026' });
    expect(strip.querySelectorAll('button')).toHaveLength(12);
    // The booked month is chosen first; its steps show on the right.
    expect(await screen.findByRole('button', { name: 'Juli 2026, Gebucht, Zahlung offen' })).toHaveAttribute('aria-pressed', 'true');
    expect(await screen.findByText('3 Buchung 05.07.2026, Regulär')).toBeInTheDocument();
    // An empty month offers the upload, preset to that month.
    await userEvent.click(screen.getByRole('button', { name: 'August 2026, Noch nichts gebucht' }));
    expect(await screen.findByText('Für August 2026 ist noch nichts gebucht')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Lohndatei hochladen' }));
    expect(await screen.findByLabelText('Buchungsdatum')).toHaveValue('25.08.2026');
  });

  it('the default stays layout A (no strip)', async () => {
    render(tree(base(['hr.read'], { list_payroll_handoffs: ok({ handoffs: [posting], total: 1 }) })));
    await openLohn();
    expect(await screen.findByRole('button', { name: 'Lohnmonat Juli 2026: Aufklappen' })).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: /Lohnmonate/ })).toBeNull();
  });
});

/** Type into the funnel of a head, and close it again. */
async function filterHead(column: string, text: string) {
  await userEvent.click(screen.getByRole('button', { name: `Filter ${column}` }));
  fireEvent.change(within(screen.getByRole('group', { name: `Filter ${column}` })).getByRole('textbox'), { target: { value: text } });
  await userEvent.keyboard('{Escape}');
}

describe('Lohn page, the months on the shared table', () => {
  const posting = (id: string, month: string) => ({
    type: 'posting', id, actor: 'boss', createdAt: `${month}-05T08:00:00Z`, entryDate: `${month}-05`, wageMonth: month,
    postedEntryId: `je_${id}`, reversalEntryId: null, lineCount: 2, runKind: 'regular',
  });
  const canned = () =>
    base(['hr.read', 'post', 'cancel_bookings'], {
      list_payroll_handoffs: ok({ handoffs: [posting('wjp_6', '2026-06'), posting('wjp_7', '2026-07')], total: 2 }),
      get_entry: ok({ entry: { id: 'je' }, lines: [] }),
      list_accounts: ok(listAccountsFixture),
      wage_journal_reverse: ok({ reversalEntryId: 'je_r' }),
    });
  const months = () => within(screen.getByRole('table', { name: 'Lohnmonate' })).getAllByRole('rowheader').map((x) => x.textContent);

  it('sorts the months by the calendar, filters them, and reverses the month that shows', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree(canned(), asked));
    await openLohn();
    await screen.findByText('Juli 2026');
    await userEvent.click(within(screen.getByRole('table', { name: 'Lohnmonate' })).getByRole('button', { name: /^Lohnmonat$/ }));
    expect(months()).toEqual(['Juni 2026', 'Juli 2026']);
    await filterHead('Lohnmonat', 'Juni');
    await waitFor(() => expect(months()).toEqual(['Juni 2026']));
    await userEvent.click(screen.getByRole('button', { name: 'Lohnmonat Juni 2026: Aufklappen' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Stornieren' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Lohnjournal stornieren' }));
    await waitFor(() => expect(asked.find((a) => a.action === 'wage_journal_reverse')?.input.wageJournalPostId).toBe('wjp_6'));
  });

  it('a month booked under a filter is shown, so it is not booked a second time', async () => {
    let booked = false;
    render(tree(base(['hr.read', 'post'], {
      list_payroll_handoffs: () => ok({ handoffs: booked ? [posting('wjp_6', '2026-06'), posting('wjp_9', '2026-07')] : [posting('wjp_6', '2026-06')], total: booked ? 2 : 1 }),
      wage_file_upload: ok({ fileRef: 'sf_wage', wageFileId: 'pwf_1' }),
      wage_journal_post: (input) => {
        if (input.confirm !== true) return ok({ preview: { lines: [{ accountNumber: '5000', debitMinor: 100, creditMinor: 0 }, { accountNumber: '2260', debitMinor: 0, creditMinor: 100 }], totalDebitMinor: 100, balanced: true } });
        booked = true;
        return ok({ wageJournalPostId: 'wjp_9', postedEntryId: 'je_9' });
      },
    })));
    await openLohn();
    await screen.findByText('Juni 2026');
    await filterHead('Lohnmonat', 'Juni');
    await openImport();
    await userEvent.upload(screen.getByLabelText('Lohndatei hochladen'), new File(['account_number,debit_rappen,credit_rappen\n5000,100,0\n2260,0,100\n'], 'lohn.csv', { type: 'text/csv' }));
    await screen.findByText('5000');
    // The entry is booked whole: its lines have no filter.
    expect(screen.queryByRole('button', { name: 'Filter Konto' })).toBeNull();
    await userEvent.click(await screen.findByRole('button', { name: 'Buchen' }));
    expect(await screen.findByText('Juli 2026')).toBeInTheDocument();
  });
});

describe('Lohn page, an act inside an opened month under a filter', () => {
  it('keeps the month and its open step on screen when what it is filtered by changes', async () => {
    let claims = [{ claimId: 'ncl_1', employeeId: 'emp_9', claimMonth: '2026-07', claimedMinor: 26000, openMinor: 26000, owedMinor: 0, excessWriteoffMinor: 0, moves: [] }];
    render(tree(base(['hr.read', 'hr.payroll', 'post'], {
      list_payroll_handoffs: ok({ handoffs: [{ type: 'posting', id: 'wjp_1', createdAt: '2026-07-05T08:00:00Z', entryDate: '2026-07-05', wageMonth: '2026-07', postedEntryId: 'je_1', reversalEntryId: null, runKind: 'regular' }], total: 1 }),
      list_payroll_net_pay_runs: ok({ runs: [], total: 0 }),
      list_payroll_net_claims: () => ok({ claims }),
      list_bank_accounts: ok({ bankAccounts: [] }),
      get_entry: ok({ entry: { id: 'je_1' }, lines: [] }),
      list_accounts: ok(listAccountsFixture),
    })));
    await openLohn();
    await screen.findByText('Gebucht, Zahlung offen, Forderung CHF 260.00');
    await filterHead('Zustand', 'Forderung');
    await userEvent.click(screen.getByRole('button', { name: 'Lohnmonat Juli 2026: Aufklappen' }));
    await userEvent.click(await screen.findByRole('button', { name: /^Forderung von .+ begleichen$/ }));
    await screen.findByRole('dialog');
    claims = [];
    // Closing the form reads the claims again: the state says no «Forderung» any more, and the month stays.
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Forderung von .+ begleichen$/ })).toBeNull());
    expect(screen.getByRole('rowheader', { name: 'Juli 2026' })).toBeInTheDocument();
  });
});

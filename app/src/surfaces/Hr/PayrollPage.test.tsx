/**
 * The Lohn page (owner pick 25.11.2026): A "Monate mit Zeile" by default, C "Monate links, Monat rechts" through
 * the person setting `payroll.page_layout`. The head carries the export and "Lohndatei"; a month opens under its
 * row with its four steps, and a standing journal is reversed from its Buchung step. SYNTHETIC data only.
 */
import { beforeEach, describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { PrefsProvider, resetPrefsModuleForTests } from '../../lib/prefs';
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

const base = (caps: string[], over: Canned = {}): Canned => ({
  whoami: whoamiWith(caps),
  hr_employee_list: ok({ employees: [] }),
  hr_absence_list: ok({ absences: [] }),
  expense_claim_list: ok({ claims: [] }),
  list_payroll_handoffs: ok({ handoffs: [], total: 0 }),
  ...over,
});

function tree(canned: Canned, asked?: Array<{ action: string; input: Record<string, unknown> }>) {
  return (
    <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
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
    render(tree(base(['hr.read', 'post'], {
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

  it('D173: a second wage journal for the month is refused in plain words, naming the way out', async () => {
    render(tree(base(['hr.read', 'post'], {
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
  const pvLines ={ entryDate: '2026-07-05', lines: [{ accountNumber: '5000', debitMinor: 500000, creditMinor: 0 }, { accountNumber: '2260', debitMinor: 0, creditMinor: 500000 }], totalDebitMinor: 500000, balanced: true };
  const standingWarning = { code: 'month_already_posted', month: '2026-07', standing: [{ wageJournalPostId: 'wjp_1', postedEntryId: 'je_1', entryDate: '2026-07-05' }] };

  it('D173 warn: the preview and the posted result name the standing journal of the month', async () => {
    render(tree(base(['hr.read', 'post'], {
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
    render(tree(base(['hr.read', 'post'], {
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
    render(tree(base(['hr.read', 'post'], {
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
    render(tree(base(['hr.read', 'post'], {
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
    render(tree(base(['hr.read', 'post'], {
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
    render(tree(base(['hr.read', 'post'], {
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

  it('D204 D171: reverses a standing posting only through the confirm, with no reason', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    let reversed = false;
    render(tree(base(['hr.read', 'post'], {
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
    render(tree(base(['hr.read', 'post'], {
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
    render(tree(base(['hr.read', 'post'])));
    await openLohn();
    await userEvent.click(await screen.findByRole('button', { name: 'Lohndatei hochladen' }));
    expect(await screen.findByLabelText('Lohndatei hochladen')).toBeInTheDocument();
  });
});

describe('Lohn page, layout C (Monate links, Monat rechts)', () => {
  const posting = { type: 'posting', id: 'wjp_1', actor: 'boss', createdAt: '2026-07-05T08:00:00Z', entryDate: '2026-07-05', wageMonth: '2026-07', postedEntryId: 'je_1', reversalEntryId: null, lineCount: 3, runKind: 'regular' };

  it('payroll.page_layout = split shows the year figures, the month strip and the chosen month', async () => {
    render(tree(base(['hr.read', 'post'], {
      prefs_list: ok({ prefs: [layoutPref('split')] }),
      list_payroll_handoffs: ok({ handoffs: [posting], total: 1 }),
      payroll_year: ok({ year: 2026, months: [{ month: '2026-07', wageCostRappen: 600000, entries: [{ wageJournalPostId: 'wjp_1', wageCostRappen: 600000, reversed: false }] }], totals: { postings: 1 }, recon: { bookedRappen: 500000, declaredRappen: null, differenceRappen: null } }),
    })));
    await openLohn();
    expect(await screen.findByRole('group', { name: 'Lohnjahr 2026' })).toBeInTheDocument();
    expect(await screen.findByText('Lohnaufwand 2026')).toBeInTheDocument();
    const strip = await screen.findByRole('list', { name: 'Lohnmonate 2026' });
    expect(strip.querySelectorAll('button')).toHaveLength(12);
    // The booked month is chosen first; its steps show on the right.
    expect(await screen.findByRole('button', { name: 'Juli 2026, Gebucht, Zahlung offen' })).toHaveAttribute('aria-pressed', 'true');
    expect(await screen.findByText('3 Buchung 05.07.2026, Regulär')).toBeInTheDocument();
    // An empty month offers the upload, preset to that month.
    await userEvent.click(screen.getByRole('button', { name: 'August 2026, Noch nichts gebucht' }));
    expect(await screen.findByText('Für August 2026 ist noch nichts gebucht')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Lohndatei hochladen' }));
    expect(await screen.findByLabelText('Buchungsdatum')).toHaveValue('2026-08-25');
  });

  it('the default stays layout A (no strip)', async () => {
    render(tree(base(['hr.read'], { list_payroll_handoffs: ok({ handoffs: [posting], total: 1 }) })));
    await openLohn();
    expect(await screen.findByRole('button', { name: 'Lohnmonat Juli 2026: Aufklappen' })).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: /Lohnmonate/ })).toBeNull();
  });
});

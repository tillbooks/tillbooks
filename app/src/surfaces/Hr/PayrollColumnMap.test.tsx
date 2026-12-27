/**
 * Q05 (D242), the column mapping step of the Lohnbuchung card: a provider file with its own headers opens the step,
 * a saved mapping that fits is pre-selected, the chosen columnMap (and mappingId) ride the preview and the posting,
 * a mapping is saved per provider, and a file with the canonical columns goes straight to the preview.
 * Synthetic data only.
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
import { csvTable, decodeWageFile, unitInFile } from './PayrollColumnMap';
import wageTables from '../../../../test/payroll/fixtures/wage-tables.json';

type Asked = Array<{ action: string; input: Record<string, unknown> }>;
type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function transport(canned: Canned, asked: Asked): Transport {
  return async (action, input) => {
    asked.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const PREVIEW = ok({ preview: { entryDate: '2026-07-05', lines: [{ accountNumber: '5000', debitMinor: 500000, creditMinor: 0 }, { accountNumber: '2260', debitMinor: 0, creditMinor: 500000 }], totalDebitMinor: 500000, balanced: true } });

function base(over: Canned = {}): Canned {
  return {
    whoami: ok({ actor: 'boss', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: ['hr.read', 'post'] }),
    hr_employee_list: ok({ employees: [] }),
    hr_absence_list: ok({ absences: [] }),
    expense_claim_list: ok({ claims: [] }),
    list_payroll_handoffs: ok({ handoffs: [], total: 0 }),
    wage_file_upload: ok({ fileRef: 'sf_wage', wageFileId: 'pwf_1' }),
    wage_journal_post: (input) => (input.confirm === true ? ok({ wageJournalPostId: 'wjp_1', postedEntryId: 'je_1', entryId: 'je_1' }) : PREVIEW),
    list_payroll_mappings: ok({ mappings: [] }),
    payroll_year: ok({ months: [], totals: { postings: 0 }, recon: { bookedRappen: 0, declaredRappen: null, differenceRappen: null } }),
    ...over,
  };
}

function tree(canned: Canned, asked: Asked) {
  return (
    <TillClientProvider client={new TillClient(transport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>
              <Hr />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
}

const providerFile = () => new File(['Konto,Soll,Haben,Text\n5000,500000,0,Brutto\n2260,0,500000,Netto\n'], 'lohn.csv', { type: 'text/csv' });

async function upload(file: File) {
  await userEvent.click(await screen.findByRole('tab', { name: 'Lohn' }));
  // The head's "Lohndatei" opens the upload above the months (owner pick 25.11.2026).
  await userEvent.click(await screen.findByRole('button', { name: 'Lohndatei' }));
  await userEvent.upload(await screen.findByLabelText('Lohndatei hochladen'), file);
}

async function choose(field: string, option: string) {
  await userEvent.click(await screen.findByRole('combobox', { name: field }));
  await userEvent.click(await screen.findByRole('option', { name: option }));
}

const UNIT = 'Sind das Franken oder Rappen?';

describe('Q05 column mapping step', () => {
  it.each(wageTables)('reads the same cells as the engine: $name', ({ text, table }) => {
    expect(csvTable(text)).toEqual(table);
  });

  it('reads Windows-1252 where the file is not UTF-8', () => {
    expect(decodeWageFile(Uint8Array.of(0x36, 0x92, 0x30, 0xe4).buffer)).toBe('6\u20190ä');
    expect(decodeWageFile(Uint8Array.of(0xc3, 0xa4).buffer)).toBe('ä');
    expect(decodeWageFile(Uint8Array.of(0xff, 0xfe, 0xe4, 0).buffer)).toBe('ä');
  });

  it('takes the unit from the file only where the file says it', () => {
    const unit = (head: string, soll: string) => unitInFile(csvTable(`Konto,${head},Haben\n5000,${soll},\n`), head, 'Haben');
    expect(unit('Soll', '6000')).toBe('');
    expect(unit('Soll', "6'000")).toBe('');
    expect(unit('Soll', '6000.00')).toBe('francs');
    expect(unit('Soll', '6000.-')).toBe('francs');
    expect(unit('Soll', '0.05')).toBe('francs');
    expect(unit('Soll', '0.00')).toBe('');
    // A header in francs over whole figures proves nothing.
    expect(unit('Soll CHF', '6000')).toBe('');
    expect(unit('Soll (Rappen)', '600000')).toBe('rappen');
    expect(unit('Soll Rp.', '6000.00')).toBe('rappen');
    expect(unit('SollRp', '6000')).toBe('rappen');
    expect(unit('Soll Cts.', '6000')).toBe('rappen');
    expect(unit('Transfer', '6000')).toBe('');
  });

  it('maps a provider file by hand and sends the columnMap with the preview and the posting', async () => {
    const asked: Asked = [];
    render(tree(base(), asked));
    await upload(providerFile());
    expect(await screen.findByRole('dialog', { name: 'Spalten zuordnen' })).toBeInTheDocument();
    const preview = screen.getByRole('button', { name: 'Vorschau' });
    expect(preview).toBeDisabled();

    await choose('Konto', 'Konto');
    await choose('Soll', 'Soll');
    await choose('Haben', 'Haben');
    // Whole figures: francs or Rappen is asked, and nothing goes on before the answer.
    expect(preview).toBeDisabled();
    await choose(UNIT, "Rappen: CHF 5'000.00");
    await choose('Text', 'Text');
    await userEvent.click(screen.getByRole('button', { name: 'Vorschau' }));

    await waitFor(() => expect(asked.some((a) => a.action === 'wage_journal_post')).toBe(true));
    const pv = asked.find((a) => a.action === 'wage_journal_post');
    expect(pv?.input.columnMap).toEqual({ account_number: 'Konto', debit_rappen: 'Soll', credit_rappen: 'Haben', description: 'Text' });
    expect(pv?.input.mappingId).toBeUndefined();

    await userEvent.click(await screen.findByRole('button', { name: 'Buchen' }));
    await waitFor(() => expect(asked.some((a) => a.action === 'wage_journal_post' && a.input.confirm === true)).toBe(true));
    const posted = asked.find((a) => a.action === 'wage_journal_post' && a.input.confirm === true);
    expect(posted?.input.columnMap).toEqual({ account_number: 'Konto', debit_rappen: 'Soll', credit_rappen: 'Haben', description: 'Text' });
  });

  it('pre-selects a saved mapping that fits and sends its mappingId', async () => {
    const asked: Asked = [];
    const columnMap = { account_number: 'Konto', debit_rappen: 'Soll', credit_rappen: 'Haben' };
    render(tree(base({ list_payroll_mappings: ok({ mappings: [{ mappingId: 'pcm_1', name: 'Lohnprogramm X', columnMap }] }) }), asked));
    await upload(providerFile());
    // The columns are the saved ones; the unit is asked for this file.
    expect(await screen.findByRole('button', { name: 'Vorschau' })).toBeDisabled();
    await choose(UNIT, "Rappen: CHF 5'000.00");
    await userEvent.click(screen.getByRole('button', { name: 'Vorschau' }));
    await waitFor(() => expect(asked.some((a) => a.action === 'wage_journal_post')).toBe(true));
    const pv = asked.find((a) => a.action === 'wage_journal_post');
    expect(pv?.input.columnMap).toEqual(columnMap);
    expect(pv?.input.mappingId).toBe('pcm_1');
  });

  it('saves the mapping under a name', async () => {
    const asked: Asked = [];
    const columnMap = { account_number: 'Konto', debit_rappen: 'Soll', credit_rappen: 'Haben' };
    render(tree(base({
      list_payroll_mappings: ok({ mappings: [{ mappingId: 'pcm_1', name: 'Alt', columnMap }] }),
      payroll_mapping_save: ok({ mappingId: 'pcm_2' }),
    }), asked));
    await upload(providerFile());
    await choose(UNIT, "Rappen: CHF 5'000.00");
    await userEvent.click(await screen.findByRole('button', { name: /Hinzufügen/ }));
    await userEvent.type(screen.getByLabelText('Name des Lohnprogramms'), 'Lohnprogramm Y');
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(asked.some((a) => a.action === 'payroll_mapping_save')).toBe(true));
    const save = asked.find((a) => a.action === 'payroll_mapping_save');
    expect(save?.input.name).toBe('Lohnprogramm Y');
    expect(save?.input.columnMap).toEqual(columnMap);
    expect(typeof save?.input.idempotencyKey).toBe('string');
  });

  it('a file with the canonical columns goes straight to the preview without the step', async () => {
    const asked: Asked = [];
    render(tree(base(), asked));
    await upload(new File(['account_number,debit_rappen,credit_rappen\n5000,500000,0\n2260,0,500000\n'], 'lohn.csv', { type: 'text/csv' }));
    expect(await screen.findByRole('button', { name: 'Buchen' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Spalten zuordnen' })).toBeNull();
    expect(asked.find((a) => a.action === 'wage_journal_post')?.input.columnMap).toBeUndefined();
  });

  it('opens the step for a canonical file when the setting says always', async () => {
    const asked: Asked = [];
    render(tree(base({ settings_get: (input) => ok({ setting: { key: input.key, value: input.key === 'payroll.column_map_step' ? 'always' : 'never' } }) }), asked));
    await upload(new File(['account_number,debit_rappen,credit_rappen\n5000,500000,0\n2260,0,500000\n'], 'lohn.csv', { type: 'text/csv' }));
    expect(await screen.findByRole('dialog', { name: 'Spalten zuordnen' })).toBeInTheDocument();
    // Pre-filled by name, so the preview is ready at once.
    expect(screen.getByRole('button', { name: 'Vorschau' })).not.toBeDisabled();
  });

  const sent = (asked: Asked) => asked.filter((a) => a.action === 'wage_journal_post');
  const FRANCS = { account_number: 'Konto', debit: 'Soll', credit: 'Haben' };
  const mapThree = async () => { await choose('Konto', 'Konto'); await choose('Soll', 'Soll'); await choose('Haben', 'Haben'); };

  it('whole figures are francs when the person says so, with the first amount read both ways', async () => {
    const asked: Asked = [];
    render(tree(base(), asked));
    await upload(new File(['Konto;Soll CHF;Haben\n5000;0;0\n5000;6000;0\n2260;0;6000\n'], 'lohn.csv', { type: 'text/csv' }));
    await screen.findByRole('dialog', { name: 'Spalten zuordnen' });
    await choose('Konto', 'Konto'); await choose('Soll', 'Soll CHF'); await choose('Haben', 'Haben');
    expect(screen.getByRole('button', { name: 'Vorschau' })).toBeDisabled();
    await userEvent.click(screen.getByRole('combobox', { name: UNIT }));
    expect(screen.getByRole('option', { name: 'Rappen: CHF 60.00' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('option', { name: "Franken: CHF 6'000.00" }));
    await userEvent.click(screen.getByRole('button', { name: 'Vorschau' }));
    await waitFor(() => expect(sent(asked)[0]?.input.columnMap).toEqual({ ...FRANCS, debit: 'Soll CHF' }));
  });

  it('decimals say francs: nothing is asked, and a mapping saved in Rappen is not named', async () => {
    const asked: Asked = [];
    render(tree(base({ list_payroll_mappings: ok({ mappings: [{ mappingId: 'pcm_1', name: 'Alt', columnMap: { account_number: 'Konto', debit_rappen: 'Soll', credit_rappen: 'Haben' } }] }) }), asked));
    await upload(new File(["Konto;Soll;Haben\n5000;6'000.00;\n2260;;6'000.00\n"], 'lohn.csv', { type: 'text/csv' }));
    await screen.findByRole('dialog', { name: 'Spalten zuordnen' });
    expect(screen.queryByRole('combobox', { name: UNIT })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Vorschau' }));
    await waitFor(() => expect(sent(asked)[0]?.input.columnMap).toEqual(FRANCS));
    expect(sent(asked)[0]?.input.mappingId).toBeUndefined();
  });

  it('a mapping saved in francs is no answer either; answered so, the posting names it', async () => {
    const asked: Asked = [];
    render(tree(base({ list_payroll_mappings: ok({ mappings: [{ mappingId: 'pcm_1', name: 'Neu', columnMap: FRANCS }] }) }), asked));
    await upload(new File(['Konto;Soll;Haben\n5000;6000;0\n2260;0;6000\n'], 'lohn.csv', { type: 'text/csv' }));
    expect(await screen.findByRole('button', { name: 'Vorschau' })).toBeDisabled();
    await choose(UNIT, "Franken: CHF 6'000.00");
    await userEvent.click(screen.getByRole('button', { name: 'Vorschau' }));
    await waitFor(() => expect(sent(asked)[0]?.input).toMatchObject({ columnMap: FRANCS, mappingId: 'pcm_1' }));
  });

  it('a refused preview keeps the step open with the choice, names the row, and stores the file once', async () => {
    const asked: Asked = [];
    let refuse = true;
    render(tree(base({
      wage_journal_post: () => (refuse ? { status: 400, body: { ok: false, error: 'invalid_amount', row: 1, line: 2, unit: 'francs', value: '6.000' } } : PREVIEW),
    }), asked));
    await upload(new File(['Konto;Soll;Haben\n5000;6.000;0\n2260;0;6.000\n'], 'lohn.csv', { type: 'text/csv' }));
    await screen.findByRole('dialog', { name: 'Spalten zuordnen' });
    await mapThree();
    await choose(UNIT, "Franken: CHF 6'000.00");
    await userEvent.click(screen.getByRole('button', { name: 'Vorschau' }));
    expect(await screen.findByText(/Zeile 2: «6\.000» ist als Betrag nicht eindeutig/)).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Soll' })).toHaveTextContent('Soll');
    expect(screen.getByRole('combobox', { name: UNIT })).toHaveTextContent('Franken');
    await userEvent.click(screen.getByRole('button', { name: 'Vorschau' }));
    await waitFor(() => expect(sent(asked)).toHaveLength(2));
    expect(asked.filter((a) => a.action === 'wage_file_upload')).toHaveLength(1);
    // Closed on the refusal: the card still says what is wrong with the file.
    await userEvent.click(screen.getAllByRole('button', { name: 'Abbrechen' })[0] as HTMLElement);
    expect(screen.getByText(/Zeile 2: «6\.000» ist als Betrag nicht eindeutig/)).toBeInTheDocument();
    // The corrected file has the same columns: they stand, the unit is asked again, and its name stays at the preview.
    refuse = false;
    await userEvent.upload(screen.getByLabelText('Lohndatei hochladen'), new File(['Konto,Soll,Haben\n5000,6000,0\n2260,0,6000\n'], 'lohn-neu.csv', { type: 'text/csv' }));
    expect(await screen.findByRole('combobox', { name: 'Soll' })).toHaveTextContent('Soll');
    await choose(UNIT, "Franken: CHF 6'000.00");
    await userEvent.click(screen.getByRole('button', { name: 'Vorschau' }));
    expect(await screen.findByRole('button', { name: 'Buchen' })).toBeInTheDocument();
    expect(screen.getByText('lohn-neu.csv')).toBeInTheDocument();
    expect(asked.filter((a) => a.action === 'wage_file_upload')).toHaveLength(2);
  });

  it('closing the step keeps the file and its columns for the next try', async () => {
    render(tree(base(), []));
    await upload(new File(['Konto,Soll,Haben\n5000,6000,0\n2260,0,6000\n'], 'lohn.csv', { type: 'text/csv' }));
    await screen.findByRole('dialog', { name: 'Spalten zuordnen' });
    await choose('Konto', 'Konto');
    await userEvent.click(screen.getAllByRole('button', { name: 'Abbrechen' })[0] as HTMLElement);
    expect(await screen.findByText('lohn.csv')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Vorschau' }));
    expect(await screen.findByRole('combobox', { name: 'Konto' })).toHaveTextContent('Konto');
  });

  it.each([
    ['debit and credit over whole figures', 'account_number,debit,credit\n5000,6000,0\n2260,0,6000\n'],
    ['one column in francs beside one in Rappen', 'account_number,debit,credit_rappen\n5000,6000.00,0\n2260,0,600000\n'],
  ])('asks before the preview for %s', async (_name, csv) => {
    const asked: Asked = [];
    render(tree(base(), asked));
    await upload(new File([csv], 'lohn.csv', { type: 'text/csv' }));
    expect(await screen.findByRole('dialog', { name: 'Spalten zuordnen' })).toBeInTheDocument();
    expect(sent(asked)).toHaveLength(0);
  });

  it('decimals without a saved mapping ask nothing', async () => {
    render(tree(base(), []));
    await upload(new File(['Konto,Soll,Haben\n5000,6000.00,\n2260,,6000.00\n'], 'lohn.csv', { type: 'text/csv' }));
    await screen.findByRole('dialog', { name: 'Spalten zuordnen' });
    await mapThree();
    expect(screen.queryByRole('combobox', { name: UNIT })).toBeNull();
    expect(screen.getByRole('button', { name: 'Vorschau' })).toBeEnabled();
  });

  it.each([
    [{ error: 'comma_without_quotes', line: 2 }, 'Diese Datei trennt mit Kommas. Speichere sie als CSV mit Strichpunkt.'],
    [{ error: 'row_length', row: 3, line: 4, cells: 6, columns: 7 }, 'Zeile 4 hat 6 Werte, die Kopfzeile 7. Jede Zeile braucht gleich viele, und ein Text mit Strichpunkt gehört in Anführungszeichen. Berichtige die Datei und lad sie neu hoch.'],
    [{ error: 'text_before_column', row: 1, line: 2, header: 'Bezeichnung', value: 'Lohn' }, 'Zeile 2: Setz die Spalte «Bezeichnung» in der Datei ans Ende oder die Texte in Anführungszeichen und lad sie neu hoch.'],
    [{ error: 'text_before_column', row: 3, line: 4, header: 'Konto', value: 'Total', column: 'account_number' }, 'Zeile 4: «Total» ist keine Kontonummer. Berichtige oder lösch die Zeile in der Datei und lad sie neu hoch.'],
    [{ error: 'text_before_column', row: 2, line: 3, header: 'Soll', value: '-' }, 'Zeile 3: Schreib in der Datei unter «Soll» 0 statt des Strichs und lad sie neu hoch.'],
    [{ error: 'invalid_amount', row: 1, line: 2, unit: 'francs', value: '-150.00', negative: true }, 'Zeile 2: «-150.00» ist negativ. Setz den Betrag in der Datei ohne Minus in die andere Spalte und lad sie neu hoch.'],
    [{ error: 'invalid_line', index: 1, line: 3, sides: 'none' }, 'Zeile 3 hat keinen Betrag. Trag ihn in der Datei ein oder lösch die Zeile und lad sie neu hoch.'],
    [{ error: 'invalid_line', index: 1, line: 3, sides: 'both' }, 'Zeile 3 hat Soll und Haben. Mach in der Datei zwei Zeilen daraus und lad sie neu hoch.'],
    [{ error: 'missing_account', row: 2, line: 3 }, 'Zeile 3 hat kein Konto.'],
    [{ error: 'unknown_account', index: 1, line: 3, accountNumber: '9998' }, 'Zeile 3: Das Konto 9998 ist nicht im Kontenplan.'],
    [{ error: 'invalid_date', row: 1, line: 2, value: '32.07.2026' }, 'Zeile 2: «32.07.2026» ist kein Datum. Schreib 31.12.2026.'],
    [{ error: 'hash_row', row: 8, line: 9 }, 'Zeile 9 beginnt mit #. Lösch sie oder berichtige sie.'],
    [{ error: 'unsupported_currency', header: 'Währung', currency: 'EUR' }, 'Eine Lohnbuchung wird in CHF gebucht; die Datei nennt «EUR».'],
  ])('a refused file says in its step what to do: %o', async (error, words) => {
    render(tree(base({ wage_journal_post: () => ({ status: 422, body: { ok: false, ...error } }) }), []));
    await upload(new File(['Konto,Soll,Haben\n5000,6000.00,\n2260,,6000.00\n'], 'lohn.csv', { type: 'text/csv' }));
    await screen.findByRole('dialog', { name: 'Spalten zuordnen' });
    await mapThree();
    await userEvent.click(screen.getByRole('button', { name: 'Vorschau' }));
    expect(await screen.findByText(words)).toBeInTheDocument();
    // The help beside the refusal shows one good file.
    await userEvent.click(within(screen.getByRole('dialog', { name: 'Spalten zuordnen' })).getByRole('button', { name: 'Hilfe zur Lohndatei' }));
    expect(screen.getByText(/Konto;Soll;Haben;Text/)).toBeInTheDocument();
    // Escape closes the help, not the step with its choices.
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByText(/Konto;Soll;Haben;Text/)).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Spalten zuordnen' })).toBeInTheDocument();
  });

  it('a file without columns to choose from goes to the engine, and the card says why', async () => {
    render(tree(base({ wage_journal_post: () => ({ status: 422, body: { ok: false, error: 'separator_unclear', line: 1 } }) }), []));
    await upload(new File(['Konto;Soll\tCHF;Haben\n5000;6000;\n'], 'lohn.csv', { type: 'text/csv' }));
    expect(await screen.findByText(/trennt mit Strichpunkt und mit Tabulator/)).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Spalten zuordnen' })).toBeNull();
  });
});

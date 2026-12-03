/**
 * Q05 (D242), the column mapping step of the Lohnbuchung card: a provider file with its own headers opens the step,
 * a saved mapping that fits is pre-selected, the chosen columnMap (and mappingId) ride the preview and the posting,
 * a mapping is saved per provider, and a file with the canonical columns goes straight to the preview.
 * Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import Hr from './index';
import { csvHeaders } from './PayrollColumnMap';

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

describe('Q05 column mapping step', () => {
  it('reads the header line of a CSV', () => {
    expect(csvHeaders('# Kommentar\n"Konto","Soll",Haben\n1,2,3\n')).toEqual(['Konto', 'Soll', 'Haben']);
  });

  it('maps a provider file by hand and sends the columnMap with the preview and the posting', async () => {
    const asked: Asked = [];
    render(tree(base(), asked));
    await upload(providerFile());
    expect(await screen.findByRole('dialog', { name: 'Spalten zuordnen' })).toBeInTheDocument();
    const preview = screen.getByRole('button', { name: 'Vorschau' });
    expect(preview).toBeDisabled();

    await choose('Konto', 'Konto');
    await choose('Soll (Rappen)', 'Soll');
    await choose('Haben (Rappen)', 'Haben');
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
    await userEvent.click(await screen.findByRole('button', { name: 'Vorschau' }));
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
});

/**
 * Q02 Nettolöhne, step 4 of a wage month: locked without hr.payroll (no per-person read is even asked), a paid
 * month shows its run's transfers and total, and reading a net-pay list previews (no confirm) before Zahlen
 * confirms. The engine is
 * the real gate; this only pre-hides. SYNTHETIC: invented people and IBANs.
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
import { PayrollNetPay, asRun, type Run } from './PayrollNetPay';

type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;
const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const whoamiWith = (caps: string[]): RestResponse =>
  ok({ actor: 'boss', role: null, isMember: true, provisioned: true, memberId: 'm1', userId: 'u1', capabilities: caps });

function fakeTransport(canned: Canned, asked: Array<{ action: string; input: Record<string, unknown> }>): Transport {
  return async (action, input) => {
    asked.push({ action, input: input ?? {} });
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input ?? {}) : entry;
  };
}

const TRANSFER = { seq: 1, employeeId: 'emp_1', kind: 'net', creditorName: 'Lena Beispiel', creditorIban: 'CH8600762000000100001', amountMinor: 512345 };
const RUN = { runId: 'pnr_1', runMonth: '2026-10', executionDate: '2026-10-26', fileTotalMinor: 512345, totalOffsetMinor: 0, nbOfTxs: 1, status: 'standing', transfers: [TRANSFER] };

function tree(canned: Canned, asked: Array<{ action: string; input: Record<string, unknown> }>, run: Run | null = null, onPaid: () => void = () => undefined) {
  return (
    <TillClientProvider client={new TillClient(fakeTransport(canned, asked))}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_test">
          <CapabilitiesProvider>
            <MemoryRouter>
              <PayrollNetPay runMonth="2026-11" run={run} onPaid={onPaid} />
            </MemoryRouter>
          </CapabilitiesProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
}

describe('PayrollNetPay', () => {
  it('is locked without hr.payroll and asks for no per-person data', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree({ whoami: whoamiWith(['hr.read', 'pay', 'post']) }, asked));
    expect(await screen.findByText('Nur mit Lohnrecht')).toBeTruthy();
    expect(asked.some((a) => a.action === 'list_bank_accounts')).toBe(false);
  });

  it('a paid month shows its transfers and the file total, and reads no bank accounts', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    render(tree({ whoami: whoamiWith(['hr.payroll', 'pay', 'post']) }, asked, asRun(RUN)));
    expect(await screen.findByText('Lena Beispiel')).toBeTruthy();
    expect(screen.getAllByText("CHF 5'123.45").length).toBeGreaterThan(0);
    expect(screen.queryByLabelText('Nettolohnliste einlesen')).toBeNull();
    expect(asked.some((a) => a.action === 'list_bank_accounts')).toBe(false);
  });

  it('previews a net-pay list without confirm, then Zahlen confirms', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const preview = { runMonth: '2026-11', executionDate: '2026-11-25', totalNetMinor: 512345, totalOffsetMinor: 0, fileTotalMinor: 512345, transfers: [TRANSFER] };
    let paidCalls = 0;
    const { container } = render(
      tree(
        {
          whoami: whoamiWith(['hr.payroll', 'pay', 'post']),
          list_bank_accounts: ok({ bankAccounts: [{ id: 'ba_1', name: 'Lohnkonto', currency: 'CHF', receiveOnly: false }] }),
          files_upload: ok({ file: { id: 'sf_list' } }),
          payroll_net_pay: (input) => (input.confirm === true ? ok({ runId: 'pnr_2', filename: 'pain001.xml', xmlBase64: '' }) : ok({ preview })),
        },
        asked,
        null,
        () => { paidCalls += 1; },
      ),
    );
    await waitFor(() => expect(asked.some((a) => a.action === 'list_bank_accounts')).toBe(true));
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    await userEvent.upload(input, new File(['employee_id,net_rappen\nemp_1,512345\n'], 'nettolohn.csv', { type: 'text/csv' }));
    expect(await screen.findByText('Lena Beispiel')).toBeTruthy();
    const previewCall = asked.find((a) => a.action === 'payroll_net_pay');
    expect(previewCall?.input.confirm).toBeUndefined();
    expect(previewCall?.input.fileRef).toBe('sf_list');
    expect(previewCall?.input.bankAccountId).toBe('ba_1');
    expect(previewCall?.input.runMonth).toBe('2026-11');
    await userEvent.click(screen.getByRole('button', { name: 'Zahlen' }));
    await waitFor(() => expect(asked.filter((a) => a.action === 'payroll_net_pay' && a.input.confirm === true).length).toBe(1));
    expect(await screen.findByText('Zahlungsdatei erstellt')).toBeTruthy();
    expect(paidCalls).toBe(1);
  });

  it('labels a Spesen transfer and says how many Spesen claims stay open (Q03 lo-use-spesen-salary)', async () => {
    const asked: Array<{ action: string; input: Record<string, unknown> }> = [];
    const spesen = { ...TRANSFER, seq: 2, kind: 'spesen', amountMinor: 4000 };
    const preview = { runMonth: '2026-11', executionDate: '2026-11-25', totalNetMinor: 512345, totalOffsetMinor: 0, fileTotalMinor: 516345, transfers: [TRANSFER, spesen] };
    const warnings = [{ code: 'spesen_left_open', claims: [{ employeeId: 'emp_1', claimId: 'clm_2', reason: 'needs_spesen_approve' }] }];
    const { container } = render(
      tree(
        {
          whoami: whoamiWith(['hr.payroll', 'pay', 'post']),
          list_bank_accounts: ok({ bankAccounts: [{ id: 'ba_1', name: 'Lohnkonto', currency: 'CHF', receiveOnly: false }] }),
          files_upload: ok({ file: { id: 'sf_list' } }),
          payroll_net_pay: ok({ preview, warnings }),
        },
        asked,
      ),
    );
    await waitFor(() => expect(asked.some((a) => a.action === 'list_bank_accounts')).toBe(true));
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    await userEvent.upload(input, new File(['employee_id,net_rappen\nemp_1,512345\n'], 'nettolohn.csv', { type: 'text/csv' }));
    expect(await screen.findByText('Spesen')).toBeTruthy();
    expect(await screen.findByText('1 Spesenabrechnungen bleiben offen')).toBeTruthy();
  });
});

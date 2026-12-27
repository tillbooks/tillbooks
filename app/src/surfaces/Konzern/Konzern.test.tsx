/**
 * A46 K2, Verwaltung › Gruppe: the page opens from the seat's own facts. Outside a group it is its empty state and
 * calls no group verb (D278); in a group the bar names the companies, the open company leads with its mapping, the
 * group shows the chart, and a partial viewer reads «verborgen» instead of a chart (US-A46.62). Synthetic companies.
 */
import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import Konzern from './index';
import listAccountsFixture from '../Accounts/list-accounts.fixture.json';
import { recordedOk } from '../../lib/test-support';

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

const SEAT = {
  groupId: 'grp_1',
  depth: 'view',
  members: [{ companyWorkspaceId: 'ws_tochter', relation: 'held' }],
  partners: [],
};
const OVERVIEW = {
  group: { name: 'Muster Gruppe', currency: 'CHF' },
  members: [
    { companyWorkspaceId: 'ws_holding', member: true },
    { companyWorkspaceId: 'ws_tochter', member: true },
  ],
  accounts: [
    { number: '1140', nameDe: 'Forderungen Konzern', type: 'asset', icRole: 'receivable', archived: false },
    { number: '1020', nameDe: 'Bank', type: 'asset', icRole: null, archived: false },
  ],
  mappings: [{ companyWorkspaceId: 'ws_holding', accountNumber: '1000', validFrom: null, groupAccountNumber: '1020', excluded: false }],
  rates: [],
};

function renderWith(canned: Record<string, RestResponse>, calls: string[], inputs: [string, Record<string, unknown>][] = [], views: Record<string, string> = {}, onCall?: (action: string, input: Record<string, unknown>) => void) {
  const prefs = new PrefsStore(null, null, { useCache: false });
  for (const [key, value] of Object.entries(views)) prefs.seed(key, value);
  const transport: Transport = async (action, input) => {
    calls.push(action);
    inputs.push([action, input as Record<string, unknown>]);
    onCall?.(action, input);
    return canned[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  return render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_holding">
          <MemoryRouter>
            <PrefsProvider store={prefs}>
              <Konzern />
            </PrefsProvider>
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

const inGroup = (overview: Record<string, unknown> = OVERVIEW, depth = 'view') => ({
  ic_vat_map_list: ok({ rows: [], seat: { ...SEAT, depth } }),
  group_get: ok(overview),
  list_workspaces: ok({ workspaces: [{ workspaceId: 'ws_holding', name: 'Muster Holding AG' }, { workspaceId: 'ws_tochter', name: 'Muster Handel AG' }] }),
  // The pinned A01 recording, never a literal (test/accounts/studio-list-accounts-fixture.test.mjs).
  list_accounts: { status: 200, body: recordedOk(listAccountsFixture) },
  group_check: ok({ findings: [] }),
});

describe('Konzern (A46 K2)', () => {
  it('outside a group: the empty state and no group verb', async () => {
    const calls: string[] = [];
    renderWith({ ic_vat_map_list: ok({ rows: [] }) }, calls);
    expect(await screen.findByText('Diese Firma gehört zu keiner Gruppe')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Zu den Einstellungen' })).toHaveAttribute('href', '/settings');
    // Nothing can be entered here, so no «Lege den ersten Eintrag an».
    expect(screen.queryByText(/ersten Eintrag/)).toBeNull();
    expect(calls.filter((c) => c.startsWith('group_'))).toEqual([]);
  });

  // A company in a switched-off group read «keiner Gruppe», and nothing in the Studio could switch the group on.
  it('in a switched-off group: names the group, counts its companies and switches it on', async () => {
    const calls: string[] = [];
    const sent: Record<string, unknown>[] = [];
    const canned: Record<string, RestResponse> = {
      ...inGroup(),
      ic_vat_map_list: ok({ rows: [], groupOff: { groupId: 'grp_1', canSwitchOn: true } }),
    };
    renderWith(canned, calls, [], {}, (action, input) => {
      if (action !== 'group_setting_set') return;
      sent.push(input);
      canned.group_setting_set = ok({ unchanged: false });
      canned.ic_vat_map_list = ok({ rows: [], seat: SEAT });
    });
    expect(await screen.findByText('Der Konzern ist ausgeschaltet')).toBeInTheDocument();
    expect(screen.getByText('Muster Gruppe, 2 Firmen')).toBeInTheDocument();
    expect(screen.queryByText('Diese Firma gehört zu keiner Gruppe')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Gruppensicht einschalten' }));
    expect(await screen.findByRole('radio', { name: 'Muster Handel AG' })).toBeInTheDocument();
    expect(sent).toEqual([expect.objectContaining({ groupId: 'grp_1', key: 'group.depth', value: 'view' })]);
  });

  it('in a switched-off group: no switch for a person who may not, and no count beside companies hidden from them', async () => {
    renderWith({ ...inGroup({ ...OVERVIEW, hidden: 3 }), ic_vat_map_list: ok({ rows: [], groupOff: { groupId: 'grp_1', canSwitchOn: false } }) }, []);
    expect(await screen.findByText('Der Konzern ist ausgeschaltet')).toBeInTheDocument();
    expect(screen.getByText('Muster Gruppe')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Gruppensicht einschalten' })).toBeNull();
  });

  it('in a switched-off group: a group somebody else took deeper meanwhile is never set back', async () => {
    const calls: string[] = [];
    const canned: Record<string, RestResponse> = { ...inGroup(), ic_vat_map_list: ok({ rows: [], groupOff: { groupId: 'grp_1', canSwitchOn: true } }), group_setting_set: ok({ unchanged: false }) };
    renderWith(canned, calls);
    const on = await screen.findByRole('button', { name: 'Gruppensicht einschalten' });
    canned.group_get = ok({ ...OVERVIEW, settings: { 'group.depth': 'consolidation' } });
    canned.ic_vat_map_list = ok({ rows: [], seat: { ...SEAT, depth: 'consolidation' } });
    await userEvent.click(on);
    expect(await screen.findByRole('radio', { name: 'Muster Handel AG' })).toBeInTheDocument();
    expect(calls).not.toContain('group_setting_set');
  });

  it('in a switched-off group: a double click is one act', async () => {
    const calls: string[] = [];
    renderWith({ ...inGroup(), ic_vat_map_list: ok({ rows: [], groupOff: { groupId: 'grp_1', canSwitchOn: true } }), group_setting_set: ok({ unchanged: false }) }, calls);
    const on = await screen.findByRole('button', { name: 'Gruppensicht einschalten' });
    fireEvent.click(on);
    fireEvent.click(on);
    await waitFor(() => expect(calls).toContain('group_setting_set'));
    await screen.findByRole('button', { name: 'Gruppensicht einschalten' });
    expect(calls.filter((c) => c === 'group_setting_set')).toHaveLength(1);
  });

  it('a read that fails says so and can be tried again: never «keine Gruppe»', async () => {
    const calls: string[] = [];
    const canned: Record<string, RestResponse> = { ...inGroup(), ic_vat_map_list: { status: 0, body: { ok: false, error: 'transport_error' } } };
    renderWith(canned, calls);
    const again = await screen.findByRole('button', { name: /Erneut|noch einmal/i });
    expect(screen.queryByText('Diese Firma gehört zu keiner Gruppe')).toBeNull();
    canned.ic_vat_map_list = inGroup().ic_vat_map_list;
    await userEvent.click(again);
    expect(await screen.findByRole('radio', { name: 'Muster Handel AG' })).toBeInTheDocument();
  });

  it('in a group: the bar names the companies and the open company leads with its mapping', async () => {
    const calls: string[] = [];
    renderWith(inGroup(), calls);
    expect(await screen.findByRole('radio', { name: 'Muster Handel AG' })).toBeInTheDocument();
    expect(await screen.findByRole('tab', { name: 'Zuordnung 1' })).toHaveAttribute('aria-selected', 'true');
    expect(await screen.findByText('Kassenbestand')).toBeInTheDocument();
    // The group chart holds 1140 and 1020: only 1020 has a group account of its own number; the others leave
    // the cell empty, no repeated number.
    expect(screen.getAllByText('Gleiche Nummer')).toHaveLength(1);
    // MWST needs intercompany: no tab at view.
    expect(screen.queryByRole('tab', { name: /MWST/ })).toBeNull();
  });

  it('the group: the chart with its count, and the chart hidden from a partial viewer', async () => {
    const user = userEvent.setup();
    renderWith(inGroup(), []);
    await user.click(await screen.findByRole('radio', { name: 'Gruppe' }));
    expect(await screen.findByRole('tab', { name: 'Konzernkonten 2' })).toBeInTheDocument();
    expect(await screen.findByText('Forderungen Konzern')).toBeInTheDocument();
  });

  it('chartHidden: no account, the reason instead', async () => {
    const user = userEvent.setup();
    const { accounts: _a, ...rest } = OVERVIEW;
    renderWith(inGroup({ ...rest, chartHidden: true }), []);
    await user.click(await screen.findByRole('radio', { name: 'Gruppe' }));
    expect(await screen.findByText(/Den Konzernkontenplan siehst du erst/)).toBeInTheDocument();
    expect(screen.queryByText('Forderungen Konzern')).toBeNull();
  });

  it('at intercompany the open company also shows its MWST map', async () => {
    renderWith(inGroup(OVERVIEW, 'intercompany'), []);
    await waitFor(() => expect(screen.getByRole('tab', { name: 'MWST 0' })).toBeInTheDocument());
  });

  it('a reader without group.view: no group id, so only the seat\'s own MWST map and no group verb', async () => {
    const calls: string[] = [];
    const { groupId: _g, depth: _d, ...readerSeat } = SEAT;
    renderWith({ ic_vat_map_list: ok({ rows: [], seat: readerSeat }) }, calls);
    expect(await screen.findByRole('tab', { name: 'MWST 0' })).toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'Gruppe' })).toBeNull();
    expect(calls.filter((c) => c.startsWith('group_'))).toEqual([]);
  });
});

const FINDINGS = {
  periodEnd: '2026-12-22',
  findings: [{ company: 'ws_tochter', code: 'unmapped_balance', accountNumber: '1000', groupAccountNumber: '1000', amountMinor: 12345 }],
};

async function openFinding(canned: Record<string, RestResponse>, inputs: [string, Record<string, unknown>][] = [], views: Record<string, string> = {}) {
  renderWith(canned, [], inputs, views);
  await userEvent.click(await screen.findByRole('radio', { name: 'Gruppe' }));
  await userEvent.click(await screen.findByRole('tab', { name: 'Prüfung 1' }));
  await userEvent.click(await screen.findByRole('button', { name: /^1000 öffnen/ }));
}

describe('Konzern, fix a finding where it is found (group-2)', () => {
  const checked = (overview: Record<string, unknown> = OVERVIEW) => ({ ...inGroup(overview), group_check: ok(FINDINGS), account_mapping_set: ok({}) });

  it('the line names the account, shows the amount and no repeated number', async () => {
    renderWith(checked(), []);
    await userEvent.click(await screen.findByRole('radio', { name: 'Gruppe' }));
    await userEvent.click(await screen.findByRole('tab', { name: 'Prüfung 1' }));
    expect(await screen.findByText('Kassenbestand')).toBeInTheDocument();
    const row = screen.getByText('Saldo ohne Konzernkonto').closest('tr') as HTMLElement;
    // No finding has a group account, so the column does not stand.
    expect(screen.queryByRole('columnheader', { name: 'Konzernkonto' })).not.toBeInTheDocument();
    // One currency: it stands in the head.
    expect(within(row).getByText('123.45')).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Betrag CHF' })).toBeInTheDocument();
  });

  it('opens below the row: group account, date, «Zuordnen» writes the mapping through the existing verb', async () => {
    const inputs: [string, Record<string, unknown>][] = [];
    await openFinding(checked(), inputs);
    const assign = await screen.findByRole('button', { name: 'Zuordnen' });
    expect(assign).toBeDisabled();
    await userEvent.click(screen.getByRole('combobox', { name: 'Konzernkonto' }));
    await userEvent.click(screen.getByRole('option', { name: '1020 Bank' }));
    await userEvent.click(assign);
    await waitFor(() => expect(inputs.some(([a]) => a === 'account_mapping_set')).toBe(true));
    const sent = inputs.find(([a]) => a === 'account_mapping_set')![1];
    expect(sent).toMatchObject({ groupId: 'grp_1', companyWorkspaceId: 'ws_tochter', accountNumber: '1000', groupAccountNumber: '1020' });
    expect(sent).not.toHaveProperty('validFrom');
  });

  it('starts at the date of the mapping in force, so the new one is not overruled', async () => {
    const inputs: [string, Record<string, unknown>][] = [];
    await openFinding(checked({ ...OVERVIEW, mappings: [{ companyWorkspaceId: 'ws_tochter', accountNumber: '1000', validFrom: '2026-07-01', groupAccountNumber: '1000', excluded: true }] }), inputs);
    await userEvent.click(await screen.findByRole('combobox', { name: 'Konzernkonto' }));
    await userEvent.click(screen.getByRole('option', { name: '1020 Bank' }));
    await userEvent.click(screen.getByRole('button', { name: 'Zuordnen' }));
    await waitFor(() => expect(inputs.some(([a]) => a === 'account_mapping_set')).toBe(true));
    expect(inputs.find(([a]) => a === 'account_mapping_set')![1]).toMatchObject({ validFrom: '2026-07-01' });
  });

  it('without the chart right in that company: the padlock and no button', async () => {
    await openFinding({ ...checked(), whoami: ok({ capabilities: ['read_books'] }) });
    expect(await screen.findByText('Zum Zuordnen fehlt dir das Kontenplanrecht in dieser Firma')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Zuordnen' })).not.toBeInTheDocument();
  });

  it('«Zuordnung»: the accounts that need a group account come first', async () => {
    renderWith(inGroup({ ...OVERVIEW, accounts: [{ number: '1000', nameDe: 'Kasse', type: 'asset', icRole: null, archived: false }], mappings: [] }), []);
    await screen.findByText('Kassenbestand');
    const rows = screen.getAllByRole('row').slice(1);
    // 1000 has its group account, so it moves below every account that has none.
    expect(rows.at(-1)).toHaveTextContent('1000');
    expect(rows.at(-1)).toHaveTextContent('Gleiche Nummer');
    expect(rows[0]).not.toHaveTextContent('Gleiche Nummer');
  });

  it.each(['31.06.2026', 'Juli 2026'])('a date that is no date writes nothing, by click or Enter (%s)', async (typed) => {
    const inputs: [string, Record<string, unknown>][] = [];
    await openFinding(checked(), inputs);
    await userEvent.click(await screen.findByRole('combobox', { name: 'Konzernkonto' }));
    await userEvent.click(screen.getByRole('option', { name: '1020 Bank' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Gültig ab, optional' }), `${typed}{Enter}`);
    await userEvent.click(screen.getByRole('button', { name: 'Zuordnen' }));
    expect(inputs.filter(([a]) => a === 'account_mapping_set')).toEqual([]);
  });

  it('a typed date is the date written, also on Enter', async () => {
    const inputs: [string, Record<string, unknown>][] = [];
    await openFinding(checked(), inputs);
    await userEvent.click(await screen.findByRole('combobox', { name: 'Konzernkonto' }));
    await userEvent.click(screen.getByRole('option', { name: '1020 Bank' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'Gültig ab, optional' }), '01.07.2026{Enter}');
    await waitFor(() => expect(inputs.some(([a]) => a === 'account_mapping_set')).toBe(true));
    expect(inputs.find(([a]) => a === 'account_mapping_set')![1]).toMatchObject({ validFrom: '2026-07-01' });
  });

  it('a refused check is a padlock, never «Keine Befunde»', async () => {
    renderWith({ ...inGroup(), group_check: { status: 403, body: { ok: false, error: 'permission_denied' } } }, []);
    await userEvent.click(await screen.findByRole('radio', { name: 'Gruppe' }));
    await userEvent.click(await screen.findByRole('tab', { name: 'Prüfung' }));
    expect(await screen.findByText('Zum Prüfen brauchst du das Recht, die Gruppe zu verwalten.')).toBeInTheDocument();
    expect(screen.queryByText('Keine Befunde')).not.toBeInTheDocument();
  });

  it('a company left out is said, never «every balance»', async () => {
    renderWith({ ...inGroup(), group_check: ok({ findings: [], hidden: 2 }) }, []);
    await userEvent.click(await screen.findByRole('radio', { name: 'Gruppe' }));
    await userEvent.click(await screen.findByRole('tab', { name: 'Prüfung 0' }));
    expect(await screen.findByText('Nicht geprüft: 2 Firmen, die du nicht lesen darfst.')).toBeInTheDocument();
    expect(screen.queryByText(/Jeder Saldo/)).not.toBeInTheDocument();
  });

  it('«Zuordnung» shows the dated mapping in force and corrects it under its date', async () => {
    const inputs: [string, Record<string, unknown>][] = [];
    const row = (validFrom: string | null, groupAccountNumber: string) => ({ companyWorkspaceId: 'ws_holding', accountNumber: '1000', validFrom, groupAccountNumber, excluded: false });
    renderWith({ ...inGroup({ ...OVERVIEW, mappings: [row('2026-07-01', '1020'), row(null, '1140')] }), account_mapping_set: ok({}) }, [], inputs);
    const cell = await screen.findByText('Kassenbestand');
    expect(cell.closest('tr')).toHaveTextContent('1020');
    expect(cell.closest('tr')).not.toHaveTextContent('1140');
    await userEvent.click(within(cell.closest('tr') as HTMLElement).getByRole('button', { name: /^1000 öffnen/ }));
    await userEvent.click(screen.getByRole('combobox', { name: 'Konzernkonto' }));
    await userEvent.click(screen.getByRole('option', { name: '1140 Forderungen Konzern' }));
    await waitFor(() => expect(inputs.some(([a]) => a === 'account_mapping_set')).toBe(true));
    expect(inputs.find(([a]) => a === 'account_mapping_set')![1]).toMatchObject({ validFrom: '2026-07-01', groupAccountNumber: '1140' });
  });

  it('an emptied bad date clears its mark and frees «Zuordnen»', async () => {
    await openFinding(checked());
    await userEvent.click(await screen.findByRole('combobox', { name: 'Konzernkonto' }));
    await userEvent.click(screen.getByRole('option', { name: '1020 Bank' }));
    const date = screen.getByRole('textbox', { name: 'Gültig ab, optional' });
    await userEvent.type(date, '31.06.2026{Enter}');
    expect(screen.getByRole('button', { name: 'Zuordnen' })).toBeDisabled();
    await userEvent.clear(date);
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'Zuordnen' })).toBeEnabled();
    expect(date).not.toHaveAttribute('aria-invalid');
  });

  it('one company left out is «1 Firma»', async () => {
    renderWith({ ...inGroup(), group_check: ok({ findings: [], hidden: 1 }) }, []);
    await userEvent.click(await screen.findByRole('radio', { name: 'Gruppe' }));
    await userEvent.click(await screen.findByRole('tab', { name: 'Prüfung 0' }));
    expect(await screen.findByText('Nicht geprüft: 1 Firma, die du nicht lesen darfst.')).toBeInTheDocument();
  });

  it('a failed account read offers no group account and says so', async () => {
    const inputs: [string, Record<string, unknown>][] = [];
    await openFinding({ ...checked(), list_accounts: { status: 500, body: { ok: false, error: 'internal' } } }, inputs);
    expect(await screen.findByText('Die Konten dieser Firma konnten nicht gelesen werden.')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Konzernkonto' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Zuordnen' })).not.toBeInTheDocument();
    const before = inputs.filter(([a]) => a === 'list_accounts').length;
    await userEvent.click(screen.getByRole('button', { name: 'Erneut lesen' }));
    await waitFor(() => expect(inputs.filter(([a]) => a === 'list_accounts').length).toBeGreaterThan(before));
  });

  it('on a phone the line is firm, finding, account and amount in two columns', async () => {
    const before = window.matchMedia;
    window.matchMedia = ((query: string) => ({ matches: query === '(max-width: 600px)', media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
    try {
      renderWith(checked(), []);
      await userEvent.click(await screen.findByRole('radio', { name: 'Gruppe' }));
      await userEvent.click(await screen.findByRole('tab', { name: 'Prüfung 1' }));
      const row = (await screen.findByText('Kassenbestand')).closest('tr') as HTMLElement;
      for (const text of ['Muster Handel AG', 'Saldo ohne Konzernkonto', '123.45']) expect(row).toHaveTextContent(text);
      expect(screen.queryByRole('columnheader', { name: 'Konzernkonto' })).not.toBeInTheDocument();
      // One account: no word before it.
      expect(row).not.toHaveTextContent('Konto 1000');
    } finally {
      window.matchMedia = before;
    }
  });

  const mismatch = {
    ...checked(),
    group_check: ok({ ...FINDINGS, findings: [{ company: 'ws_tochter', code: 'ic_role_mismatch', accountNumber: '1000', groupAccountNumber: '1140', reason: 'role_without_flag' }] }),
  };
  async function openCheck(canned: Record<string, RestResponse>, views: Record<string, string> = {}) {
    renderWith(canned, [], [], views);
    await userEvent.click(await screen.findByRole('radio', { name: 'Gruppe' }));
    await userEvent.click(await screen.findByRole('tab', { name: 'Prüfung 1' }));
    await screen.findByText(/Kassenbestand/);
  }

  it('the group account column stands when a finding has one', async () => {
    await openCheck(mismatch);
    expect(screen.getByRole('columnheader', { name: 'Konzernkonto' })).toBeInTheDocument();
    expect(screen.getByText('1140 Forderungen Konzern')).toBeInTheDocument();
  });

  it('«Spalte Konzernkonto: Immer» keeps the column without one', async () => {
    await openCheck(checked(), { 'konzern.check_group_column': 'always' });
    expect(screen.getByRole('columnheader', { name: 'Konzernkonto' })).toBeInTheDocument();
  });

  it('the empty date says «Ab Beginn», and a screen reader hears that it is optional', async () => {
    await openFinding(checked());
    const date = await screen.findByRole('textbox', { name: 'Gültig ab, optional' });
    expect(date).toHaveValue('');
    expect(date).toHaveAttribute('placeholder', 'Ab Beginn');
  });

  it('«Leeres Datum: Datumsformat» shows the format instead', async () => {
    await openFinding(checked(), [], { 'konzern.check_empty_date': 'format' });
    expect(await screen.findByRole('textbox', { name: 'Gültig ab, optional' })).toHaveAttribute('placeholder', 'TT.MM.JJJJ');
  });

  it('with a dated mapping in force the date is not optional and says no «Ab Beginn», also once emptied', async () => {
    await openFinding(checked({ ...OVERVIEW, mappings: [{ companyWorkspaceId: 'ws_tochter', accountNumber: '1000', validFrom: '2026-07-01', groupAccountNumber: '1000', excluded: true }] }));
    const date = await screen.findByRole('textbox', { name: 'Ab' });
    await userEvent.clear(date);
    await userEvent.tab();
    expect(date).toHaveAttribute('placeholder', 'TT.MM.JJJJ');
  });

  it('the gear of the check holds both choices and stands on that tab only', async () => {
    renderWith(checked(), []);
    await screen.findByText('Kassenbestand');
    // The other tabs' gear holds their list's columns and none of the check's choices.
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    expect(screen.queryByRole('radio', { name: 'Nur wenn gefüllt' })).not.toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(screen.getByRole('radio', { name: 'Gruppe' }));
    await userEvent.click(await screen.findByRole('tab', { name: 'Prüfung 1' }));
    await userEvent.click(screen.getByRole('button', { name: 'Ansicht anpassen' }));
    expect(screen.getByRole('radio', { name: 'Nur wenn gefüllt' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Ab Beginn' })).toBeChecked();
  });

  it('on a phone two accounts each say which they are', async () => {
    const before = window.matchMedia;
    window.matchMedia = ((query: string) => ({ matches: query === '(max-width: 600px)', media: query, addEventListener: () => undefined, removeEventListener: () => undefined })) as unknown as typeof window.matchMedia;
    try {
      await openCheck(mismatch);
      const row = screen.getByText(/Kassenbestand/).closest('tr') as HTMLElement;
      expect(row).toHaveTextContent('Konto 1000 Kassenbestand');
      expect(row).toHaveTextContent('Konzernkonto 1140 Forderungen Konzern');
    } finally {
      window.matchMedia = before;
    }
  });
});

describe('Konzern, the group chart stands on the shared table', () => {
  it('sorts by number and filters by name', async () => {
    renderWith(inGroup(), []);
    await userEvent.click(await screen.findByRole('radio', { name: 'Gruppe' }));
    await userEvent.click((await screen.findAllByRole('tab'))[0]);
    await screen.findByText('Forderungen Konzern');
    const numbers = () => Array.from(screen.getByRole('table').querySelectorAll('tbody tr')).map((r) => r.textContent?.slice(0, 4));
    expect(numbers()).toEqual(['1140', '1020']);
    await userEvent.click(within(screen.getByRole('table')).getByRole('button', { name: 'Konto' }));
    expect(numbers()).toEqual(['1020', '1140']);
    await userEvent.click(screen.getByRole('button', { name: 'Filter Name' }));
    await userEvent.type(within(screen.getByRole('group', { name: 'Filter Name' })).getByRole('textbox'), 'Bank');
    await waitFor(() => expect(numbers()).toEqual(['1020']));
  });
});

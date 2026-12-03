/**
 * A10 US-A10.15 (owner, 02.12.2026): the Nummernkreise rows of Einstellungen › Verkauf. The generic number field
 * per series, the migration hint as an icon with its words on hover, the refusal in words with its numbers, and
 * the reason a rule asks for, saved with the same change. SYNTHETIC BY CONSTRUCTION: the catalogue, the series
 * and the source number below are invented.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { render, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext, ALLOW_ALL } from '../../lib/capabilities';
import { resetSettingsCatalogForTests, type SettingEntryView, type SettingsAreaEntry } from '../../lib/settings-index';
import { Settings } from './Settings';

const T = (en: string, de: string) => ({ en, 'de-CH': de });
const NO_KW = { en: [], 'de-CH': [] };
const KEY = 'documents.number_start.invoice';

const AREAS: SettingsAreaEntry[] = [{ id: 'verkauf', label: T('Sales', 'Verkauf'), icon: 'setup', keywords: NO_KW, pages: [], agentMayChange: false }];

const START: SettingEntryView = {
  key: KEY,
  value: 1,
  default: 1,
  overridden: false,
  schema: { type: 'integer', min: 1, max: 999999 },
  section: 'verkauf',
  owningCapability: 'manage_settings',
  dialCapability: 'issue',
  label: T('Start number of invoices', 'Startnummer der Rechnungen'),
  description: T('The next invoice takes at least this number.', 'Die nächste Nummer der Rechnungen ist mindestens diese.'),
  humanOnly: true,
  askFirst: false,
  answered: true,
  updatedAt: null,
  updatedBy: null,
  presentation: { subgroup: T('Number ranges', 'Nummernkreise'), label: T('Invoices from number', 'Rechnungen ab Nummer'), keywords: { en: [], 'de-CH': ['Nummernkreis'] } },
} as unknown as SettingEntryView;

type Call = { action: string; input: Record<string, unknown> };

function engine(opts: { refuse?: (input: Record<string, unknown>) => Record<string, unknown> | null } = {}) {
  let row = { ...START };
  const calls: Call[] = [];
  const transport: Transport = async (action, input): Promise<RestResponse> => {
    calls.push({ action, input });
    if (action === 'settings_list') return { status: 200, body: { ok: true, settings: [row], unanswered: [], areas: AREAS } };
    if (action === 'list_number_ranges') {
      return {
        status: 200,
        body: {
          ok: true,
          year: '2026',
          followsMigration: true,
          ranges: [
            {
              type: 'invoice',
              prefix: 'R',
              year: '2026',
              settingKey: KEY,
              start: row.value,
              highestIssued: null,
              highestNumber: null,
              nextNumber: `R-2026-${String(row.value).padStart(4, '0')}`,
              minimumStart: 1,
              migrated: { highestNumber: 'RE-00346', suggestedStart: 347 },
            },
          ],
        },
      };
    }
    if (action === 'settings_set') {
      const refusal = opts.refuse?.(input) ?? null;
      if (refusal !== null) return { status: 422, body: { ok: false, ...refusal } as RestResponse['body'] };
      const previous = row.value;
      row = { ...row, value: input.value as number, overridden: true };
      return { status: 200, body: { ok: true, key: KEY, value: input.value, previousValue: previous, overridden: true, changed: true } };
    }
    if (action === 'settings_history') return { status: 200, body: { ok: true, changes: [], nextBefore: null } };
    if (action === 'list_members') return { status: 200, body: { ok: true, members: [] } };
    return { status: 404, body: { ok: false, error: 'unknown_action' } };
  };
  return { transport, calls };
}

function renderSettings(transport: Transport) {
  return render(
    <MemoryRouter initialEntries={['/settings/verkauf']}>
      <TillClientProvider client={new TillClient(transport)}>
        <CapabilitiesContext.Provider value={{ ...ALLOW_ALL, can: () => true }}>
          <I18nProvider>
            <WorkspaceProvider initialId="ws_test">
              <Settings />
            </WorkspaceProvider>
          </I18nProvider>
        </CapabilitiesContext.Provider>
      </TillClientProvider>
    </MemoryRouter>,
  );
}

const rowOf = () => document.querySelector(`.setting-row[data-key="${KEY}"]`) as HTMLElement;
async function shownRow(): Promise<HTMLElement> {
  await waitFor(() => expect(rowOf()).not.toBeNull());
  return rowOf();
}

beforeEach(() => resetSettingsCatalogForTests());

describe('Nummernkreise (A10 US-A10.15)', () => {
  it('one number field per series, and the migration hint is an icon whose words say the number it takes', async () => {
    const e = engine();
    renderSettings(e.transport);
    await waitFor(() => expect(rowOf()).not.toBeNull());
    expect(within(rowOf()).getByRole('textbox')).toHaveValue('1');
    const take = await within(rowOf()).findByRole('button', { name: 'Vorschlag aus der Migration übernehmen: 347' });
    // The source number is the icon's description (its tooltip), not a caption on the row.
    expect(take).toHaveAccessibleDescription(/Höchste übernommene Nummer: RE-00346/);
  });

  it('a reason_required answer opens a reason field on the row; the check saves the same value with that reason', async () => {
    const user = userEvent.setup();
    const e = engine({ refuse: (input) => (typeof input.reason === 'string' ? null : { error: 'reason_required', key: KEY, value: input.value, why: 'after_migration' }) });
    renderSettings(e.transport);
    await user.click(await within(await shownRow()).findByRole('button', { name: 'Vorschlag aus der Migration übernehmen: 347' }));
    expect(await within(rowOf()).findByRole('alert')).toHaveTextContent('Gib einen Grund an. Er bleibt in den Änderungen.');
    const field = within(rowOf()).getByRole('textbox', { name: 'Grund' });
    const save = within(rowOf()).getByRole('button', { name: 'Mit Grund speichern' });
    expect(save).toBeDisabled();
    await user.type(field, 'Fortsetzung der alten Rechnungen');
    await user.click(save);
    await waitFor(() => expect(e.calls.filter((c) => c.action === 'settings_set')).toHaveLength(2));
    const retried = e.calls.filter((c) => c.action === 'settings_set')[1]!;
    expect(retried.input).toMatchObject({ key: KEY, value: 347, reason: 'Fortsetzung der alten Rechnungen' });
    await waitFor(() => expect(within(rowOf()).queryByRole('alert')).toBeNull());
  });

  it('a start below the issued numbers is refused in words, with the highest number and the minimum', async () => {
    const user = userEvent.setup();
    const e = engine({ refuse: () => ({ error: 'number_start_below_issued', key: KEY, value: 5, highestIssued: 348, highestNumber: 'R-2026-0348', minimum: 349 }) });
    renderSettings(e.transport);
    const field = within(await shownRow()).getByRole('textbox');
    await user.clear(field);
    await user.type(field, '5{Enter}');
    expect(await within(rowOf()).findByRole('alert')).toHaveTextContent(
      'Die Startnummer muss über R-2026-0348 liegen, der höchsten Nummer dieses Jahres: mindestens 349.',
    );
    expect(within(rowOf()).queryByRole('textbox', { name: 'Grund' })).toBeNull();
  });
});

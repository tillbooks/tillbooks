/**
 * D126 Phase C component tests: the Umgebungen surface, its dialogs and the shell indicator, covering
 * the states in the section 7 blocks (loading, empty, error, at-scale, success) and the matrix error
 * rows (E7/E1c target=main, E1a source unreachable, E8a mandate not found, E9a standard-tier delete,
 * E9b active-env delete). The transport is keyed by verb; a LOADING assertion proves the read started
 * through the shared `watchReads` seam (loading-state-convention.test.ts).
 */
import de from './messages.de-CH.json';
import { CreateEnvironmentDrawer } from './CreateEnvironmentDrawer';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../../i18n';
import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type Transport, type RestResponse } from '../../lib/client';
import { watchReads, neverSettles } from '../../test-transport';
import { WorkspaceProvider } from '../../app/workspace';
import { CapabilitiesContext, type Capabilities } from '../../lib/capabilities';
import { Environments } from './Environments';
import { CopyRefreshDialog } from './CopyRefreshDialog';
import { maskedCopiesOf } from './useMaskedCopies';
import { DeleteDialog } from './DeleteDialog';
import { ResetDialog } from './ResetDialog';
import { RailStatusMenu } from '../../app/RailStatusMenu';
import { DensityProvider } from '../../app/density';
import type { EnvironmentRow } from './model';

type Body = RestResponse['body'];
const at = (payload: unknown, status = 200): RestResponse => ({ status, body: payload as Body });

function envRow(name: string, o: Partial<EnvironmentRow> = {}): EnvironmentRow {
  return {
    name,
    codeChannel: name,
    dbPath: `/data/${name}/till.db`,
    dataPolicy: 'synthetic',
    sourceEnv: null,
    sanitization: null,
    guardTier: 'open',
    runtimeTarget: 'local',
    tierRank: 100,
    createdAt: '2026-09-01T00:00:00.000Z',
    lastRefreshAt: '2026-09-05T00:00:00.000Z',
    seed: 'seeblick',
    current: false,
    readOnly: false,
    exists: true,
    sizeBytes: 1_048_576,
    ...o,
  };
}

const MAIN = envRow('main', { guardTier: 'protected', runtimeTarget: 'served', readOnly: true, current: true, tierRank: 400, dataPolicy: 'live' });
// D135: a LOCAL main is the real books, writable, protected against env-wide destruction but NOT a
// read-only face. It gets the calm Live chip, never the "nur lesen" wording.
const MAIN_LOCAL = envRow('main', { guardTier: 'protected', runtimeTarget: 'local', readOnly: false, current: true, tierRank: 400, dataPolicy: 'live' });
const TEST = envRow('test', { tierRank: 300, dataPolicy: 'copy', sanitization: 'pseudonymize' });
const DEVELOP = envRow('develop', { tierRank: 200 });

function listOf(rows: EnvironmentRow[], active = 'main'): RestResponse {
  return at({ ok: true, environments: rows, active, count: rows.length });
}

function transportFor(table: Record<string, RestResponse>): Transport {
  return async (action) => table[action] ?? at({ ok: false, error: 'unknown_action' }, 404);
}

const STANDARD = listOf([MAIN, TEST, DEVELOP]);

const ALLOW: Capabilities = { whoami: null, can: () => true, refresh: () => undefined };
const READ_ONLY: Capabilities = { whoami: null, can: (c) => c === 'landscape.read', refresh: () => undefined };
const NO_READ: Capabilities = { whoami: null, can: (c) => c !== 'landscape.read', refresh: () => undefined };

function renderSurface(
  transport: Transport,
  opts: { workspaceId?: string | null; capabilities?: Capabilities } = {},
) {
  const { workspaceId = 'ws_1', capabilities = ALLOW } = opts;
  return render(
    <CapabilitiesContext.Provider value={capabilities}>
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId={workspaceId}>
            <MemoryRouter initialEntries={['/environments']}>
              <Environments />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </CapabilitiesContext.Provider>,
  );
}

function renderNode(node: React.ReactElement, transport: Transport, capabilities: Capabilities = ALLOW) {
  return render(
    <CapabilitiesContext.Provider value={capabilities}>
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_1">
            <MemoryRouter>{node}</MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </CapabilitiesContext.Provider>,
  );
}

afterEach(() => vi.restoreAllMocks());

describe('Environments surface: the states', () => {
  it('shows a skeleton while the env_list read is in flight (loading)', async () => {
    const transport = watchReads(neverSettles);
    const { container } = renderSurface(transport);
    await transport.started('env_list');
    const skeleton = container.querySelector('[aria-busy="true"]');
    expect(skeleton).toBeInTheDocument();
  });

  it('lists the three standard tiers, with main pinned, active and padlocked (success + E7)', async () => {
    renderSurface(transportFor({ env_list: STANDARD }));
    // The name cell is the row header (main also carries the Aktiv chip in its accessible name).
    expect(await screen.findByRole('rowheader', { name: /Echte Bücher/ })).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: /^Test/ })).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: /Übung/ })).toBeInTheDocument();
    // main carries the padlock affordance with its "Live, geschützt" label (E7).
    expect(screen.getAllByLabelText('Live, geschützt').length).toBeGreaterThan(0);
    // main is the active environment.
    expect(screen.getByText('Aktiv')).toBeInTheDocument();
  });

  it('shows the first-test-environment card when only main exists (empty)', async () => {
    renderSurface(transportFor({ env_list: listOf([MAIN]) }));
    expect(await screen.findByText('Erstelle deine erste Testumgebung')).toBeInTheDocument();
  });

  it('surfaces a read error rather than an empty grid (error)', async () => {
    renderSurface(transportFor({ env_list: at({ ok: false, error: 'landscape_integrity_failed', reason: 'checksum' }, 422) }));
    // DataTable renders the shared error banner with a retry control.
    expect(await screen.findByText('Erneut versuchen')).toBeInTheDocument();
  });

  it('groups named environments with a filter at scale, and filters by name (at-scale E5b)', async () => {
    const named = Array.from({ length: 15 }, (_, i) => envRow(`test-mig-${i}`, { tierRank: 100 + i }));
    renderSurface(transportFor({ env_list: listOf([MAIN, TEST, DEVELOP, ...named]) }));
    const filter = await screen.findByPlaceholderText('Nach Name suchen');
    expect(filter).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: 'test-mig-7' })).toBeInTheDocument();
    await userEvent.type(filter, 'test-mig-1');
    // test-mig-1, -10..-14 survive; test-mig-7 is filtered out.
    await waitFor(() => expect(screen.queryByRole('rowheader', { name: 'test-mig-7' })).toBeNull());
    expect(screen.getByRole('rowheader', { name: 'test-mig-10' })).toBeInTheDocument();
  });
});

describe('Environments surface: what a row says about its data', () => {
  // A fresh landscape as the engine seeds it: nothing copied yet, the test tier with its stored level.
  const FRESH = listOf([
    { ...MAIN_LOCAL, codeChannel: 'main', lastRefreshAt: null },
    { ...TEST, codeChannel: 'staging', lastRefreshAt: null, exists: false, sizeBytes: null },
    { ...DEVELOP, lastRefreshAt: null, exists: false, sizeBytes: null },
  ]);
  const setting = (value: string) => at({ ok: true, setting: { key: 'environments.masked_copies', value } });

  it('promises only the copy the engine will make: real names while masked copies are off', async () => {
    renderSurface(transportFor({ env_list: FRESH, settings_get: setting('off') }));
    const row = (await screen.findByRole('rowheader', { name: /^Test/ })).closest('tr')!;
    expect(row).toHaveTextContent('Kopie, echte Namen');
    expect(document.body).not.toHaveTextContent(/pseudonym|Namen ersetzt/i);
  });

  it('shows the stored level once masked copies are on', async () => {
    renderSurface(transportFor({ env_list: FRESH, settings_get: setting('on') }));
    expect(await screen.findByText('Kopie, Namen ersetzt')).toBeInTheDocument();
  });

  it('says what a copy that was made really is, whatever the setting says today', async () => {
    renderSurface(transportFor({ env_list: STANDARD, settings_get: setting('off') }));
    expect(await screen.findByText('Kopie, Namen ersetzt')).toBeInTheDocument();
  });

  it('speaks plain words: no code channel, no data root, no identifier of a fixed environment', async () => {
    renderSurface(transportFor({ env_list: FRESH, settings_get: setting('off') }));
    await screen.findByRole('rowheader', { name: /Übung/ });
    expect(screen.getAllByText('Noch leer')).toHaveLength(2);
    expect(document.body).not.toHaveTextContent(/Code-Kanal|staging|Datenwurzel|develop|\bmain\b/);
  });

  it('calls an environment whose data were there and are gone missing, not empty', async () => {
    renderSurface(transportFor({ env_list: listOf([MAIN_LOCAL, { ...TEST, exists: false, sizeBytes: null }, DEVELOP]) }));
    expect(await screen.findByText('Daten fehlen')).toBeInTheDocument();
    expect(screen.queryByText('Noch leer')).toBeNull();
  });
});

describe('Environments surface: capability gating', () => {
  it('hides the surface behind a padlock without landscape.read, the right named in words', async () => {
    renderSurface(transportFor({ env_list: STANDARD }), { capabilities: NO_READ });
    expect(await screen.findByText('Kein Zugriff')).toBeInTheDocument();
    expect(screen.getByText('Dafür brauchst du das Recht «Die Umgebungslandschaft ansehen».')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('landscape.');
  });

  it('pre-disables the create action without landscape.manage', async () => {
    renderSurface(transportFor({ env_list: STANDARD }), { capabilities: READ_ONLY });
    const create = await screen.findByRole('button', { name: 'Umgebung erstellen' });
    expect(create).toBeDisabled();
  });
});

describe('Copy / refresh dialog: the four phases and the error rows', () => {
  function renderCopy(target: string, transport: Transport, capabilities: Capabilities = ALLOW, maskedCopies = true, environments = [{ ...MAIN, open: true }, TEST, DEVELOP]) {
    return renderNode(
      <CopyRefreshDialog
        target={target}
        environments={environments}
        canRetainSecrets
        maskedCopies={maskedCopies}
        onClose={() => undefined}
        onDone={() => undefined}
      />,
      transport,
      capabilities,
    );
  }

  it('leads with the four named phases (snapshot, restore, sanitize, verify)', () => {
    renderCopy('test', transportFor({}));
    expect(screen.getByText('Quelle lesen')).toBeInTheDocument();
    expect(screen.getByText('Ins Ziel schreiben')).toBeInTheDocument();
    expect(screen.getByText('Namen und Schlüssel ersetzen')).toBeInTheDocument();
    expect(screen.getByText('Prüfen')).toBeInTheDocument();
  });

  it('refuses main as a target with a reason (E1c / E7)', () => {
    renderCopy('main', transportFor({}));
    expect(screen.getByText('Die echten Bücher sind geschützt und können kein Ziel sein.')).toBeInTheDocument();
  });

  it('shows the source-unreachable error with a recovering hint (E1a)', async () => {
    renderCopy('test', transportFor({ env_copy: at({ ok: false, error: 'source_unreachable', source: 'main' }, 422) }));
    await userEvent.click(screen.getByRole('button', { name: 'Kopieren und ersetzen' }));
    expect(await screen.findByText(/nicht erreichbar/)).toBeInTheDocument();
  });

  it('shows the mandate-not-found error (E8a)', async () => {
    renderCopy('test', transportFor({ env_copy: at({ ok: false, error: 'mandate_not_found', mandate: 'ws_9' }, 422) }));
    await userEvent.click(screen.getByRole('radio', { name: 'Nur ein Mandant' }));
    await userEvent.type(screen.getByLabelText('Mandant'), 'ws_9');
    await userEvent.click(screen.getByRole('button', { name: 'Kopieren und ersetzen' }));
    expect(await screen.findByText(/Mandant .* wurde in der Quelle nicht gefunden/)).toBeInTheDocument();
  });

  it('names the companies of the environment that runs, and sends the id of the one picked', async () => {
    const sent = vi.fn();
    const two = [{ workspaceId: 'ws_a', name: 'Muster AG' }, { workspaceId: 'ws_b', name: 'Beispiel GmbH' }];
    const engine = transportFor({ env_copy: at({ ok: true, summary: { workspacesCopied: 1, piiCellsMasked: 0 } }), list_workspaces: at({ ok: true, workspaces: two }) });
    renderCopy('test', async (action, input) => {
      if (action === 'env_copy') sent(input.scope);
      return engine(action, input);
    });
    await userEvent.click(screen.getByRole('radio', { name: 'Nur ein Mandant' }));
    await userEvent.click(await screen.findByRole('combobox', { name: 'Mandant' }));
    await userEvent.click(screen.getByRole('option', { name: 'Beispiel GmbH' }));
    await userEvent.click(screen.getByRole('button', { name: 'Kopieren und ersetzen' }));
    await waitFor(() => expect(sent).toHaveBeenCalled());
    expect(sent.mock.calls).toEqual([['mandate:ws_b']]);
  });

  it('asks for the id when the source is not the book that is open, also while it is set active', async () => {
    const two = [{ workspaceId: 'ws_a', name: 'Muster AG' }, { workspaceId: 'ws_b', name: 'Muster AG' }];
    renderCopy('develop', transportFor({ list_workspaces: at({ ok: true, workspaces: two }) }), ALLOW, true, [{ ...MAIN, current: false, open: true }, { ...TEST, current: true, open: false }, DEVELOP]);
    await userEvent.click(screen.getByRole('radio', { name: 'Nur ein Mandant' }));
    await userEvent.click(await screen.findByRole('combobox', { name: 'Mandant' }));
    // Two companies of one name carry their id.
    await userEvent.click(screen.getByRole('option', { name: 'Muster AG (ws_b)' }));
    expect(screen.getByRole('button', { name: 'Kopieren und ersetzen' })).toBeEnabled();
    await userEvent.click(screen.getByRole('combobox', { name: de.env.copy_dialog.source.label }));
    await userEvent.click(screen.getAllByRole('option')[1]!);
    expect(screen.getByRole('textbox', { name: 'Mandant' })).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Kopieren und ersetzen' })).toBeDisabled();
  });

  it('«Kopie» cannot be chosen for a new environment and says why', () => {
    renderNode(<CreateEnvironmentDrawer existingNames={[]} onClose={() => undefined} onDone={() => undefined} />, transportFor({}));
    expect(screen.getByRole('radio', { name: de.env.create_dialog.policy.copy })).toBeDisabled();
    expect(screen.getByRole('radio', { name: de.env.create_dialog.policy.live })).toBeEnabled();
    expect(screen.getAllByRole('button', { name: new RegExp(de.env.create_dialog.policy.copy) })).not.toHaveLength(0);
  });

  it('says the target is open elsewhere when the swap is refused with target_in_use, and that nothing changed', async () => {
    renderCopy('test', transportFor({ env_copy: at({ ok: false, error: 'copy_swap_refused', reason: 'target_in_use', target: 'test' }, 422) }));
    await userEvent.click(screen.getByRole('button', { name: 'Kopieren und ersetzen' }));
    expect(await screen.findByText(/«Test» ist gerade geöffnet\. Ist sie die aktive Umgebung, wechsle zuerst zu einer anderen Umgebung; sonst beende das Programm, das sie nutzt.* Es wurde nichts geändert\./)).toBeInTheDocument();
  });

  it('says a refused swap left the environment unchanged (any other swap reason)', async () => {
    renderCopy('test', transportFor({ env_copy: at({ ok: false, error: 'copy_swap_refused', reason: 'building_wal_not_folded', target: 'test' }, 422) }));
    await userEvent.click(screen.getByRole('button', { name: 'Kopieren und ersetzen' }));
    expect(await screen.findByText('Die neue Version konnte nicht sicher eingesetzt werden. Die bisherige Umgebung ist unverändert.')).toBeInTheDocument();
  });

  it('points a mandate copy into a target with a missing ledger at the rebuild (target_data_missing)', async () => {
    renderCopy('test', transportFor({ env_copy: at({ ok: false, error: 'target_data_missing', target: 'test', dbPath: '/data/test/till.db' }, 422) }));
    await userEvent.click(screen.getByRole('button', { name: 'Kopieren und ersetzen' }));
    expect(await screen.findByText(/Das Hauptbuch von «Test» fehlt\. Baue die Umgebung mit «Zurücksetzen»/)).toBeInTheDocument();
  });

  it('says the backup copy of an older target could not be saved, with the folder and the cause (copy_target_backup_failed)', async () => {
    const refusal = {
      ok: false,
      error: 'copy_target_backup_failed',
      target: 'test',
      folder: '/books/environments/test/backups/pre-upgrade',
      cause: 'ENOSPC: no space left on device',
      message: 'This book was not upgraded',
    };
    renderCopy('test', transportFor({ env_copy: at(refusal, 422) }));
    await userEvent.click(screen.getByRole('button', { name: 'Kopieren und ersetzen' }));
    expect(
      await screen.findByText(
        'Das Hauptbuch von «Test» stammt von einer älteren TILL-Version, und TILL konnte vorher keine Sicherungskopie davon in /books/environments/test/backups/pre-upgrade speichern: ENOSPC: no space left on device. Es wurde nichts geändert. Gib Speicherplatz frei oder mach den Ordner beschreibbar und kopiere danach erneut.',
      ),
    ).toBeInTheDocument();
  });

  it('says a copy that failed its final check was discarded (copy_gate_failed)', async () => {
    renderCopy('test', transportFor({ env_copy: at({ ok: false, error: 'copy_gate_failed', reason: 'unbalanced_entry' }, 422) }));
    await userEvent.click(screen.getByRole('button', { name: 'Kopieren und ersetzen' }));
    expect(await screen.findByText(/Schlussprüfung nicht bestanden und wurde verworfen/)).toBeInTheDocument();
  });

  it('marks every phase done and reports the summary on success', async () => {
    renderCopy('test', transportFor({ env_copy: at({ ok: true, summary: { workspacesCopied: 3, piiCellsMasked: 42 } }) }));
    await userEvent.click(screen.getByRole('button', { name: 'Kopieren und ersetzen' }));
    expect(await screen.findByText(/3 Buchhaltungen kopiert, 42 Felder ersetzt/)).toBeInTheDocument();
  });
});

describe('Copy / refresh dialog: D258, the masked copies stay hidden for the beta', () => {
  function renderCopy(transport: Transport, maskedCopies: boolean) {
    return renderNode(
      <CopyRefreshDialog
        target="test"
        environments={[MAIN, TEST, DEVELOP]}
        canRetainSecrets
        maskedCopies={maskedCopies}
        onClose={() => undefined}
        onDone={() => undefined}
      />,
      transport,
    );
  }

  it('offers neither masked level while environments.masked_copies is off, and copies raw after the name is typed', async () => {
    const seen: Record<string, unknown>[] = [];
    const transport: Transport = async (action, input) => {
      if (action === 'env_copy') seen.push(input);
      return action === 'env_copy' ? at({ ok: true, summary: { workspacesCopied: 1, piiCellsMasked: 0 } }) : at({ ok: false, error: 'unknown_action' }, 404);
    };
    renderCopy(transport, false);
    expect(screen.queryByRole('radio', { name: 'Namen ersetzt (empfohlen)' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'Namen und Beträge ersetzt' })).not.toBeInTheDocument();
    expect(screen.queryByRole('radio', { name: 'Echte Namen' })).not.toBeInTheDocument();
    // The default is raw, never a hidden level, with its existing warning in view.
    expect(screen.getByText('Echte Namen')).toBeInTheDocument();
    expect(screen.getByText(/Diese Kopie enthält echte Personendaten/)).toBeVisible();
    const submit = screen.getByRole('button', { name: 'Kopieren und ersetzen' });
    expect(submit).toBeDisabled();
    await userEvent.type(screen.getByLabelText(/Zielname zur Bestätigung/), 'Test');
    expect(submit).toBeEnabled();
    await userEvent.click(submit);
    await screen.findByText(/1 Buchhaltungen kopiert/);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.sanitize).toBe('raw');
    // The words are for the person: the engine still gets the identifiers.
    expect(seen[0]).toMatchObject({ source: 'main', target: 'test' });
  });

  it('offers the masked levels again, pseudonymized first, while the setting is on', () => {
    renderCopy(transportFor({}), true);
    expect(screen.getByRole('radio', { name: 'Namen ersetzt (empfohlen)' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Namen und Beträge ersetzt' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Echte Namen' })).toBeInTheDocument();
  });

  it('explains the engine refusal of a masked copy in words, nothing changed (masked_copy_unavailable)', async () => {
    renderCopy(transportFor({ env_copy: at({ ok: false, error: 'masked_copy_unavailable', sanitize: 'pseudonymize' }, 422) }), true);
    await userEvent.click(screen.getByRole('button', { name: 'Kopieren und ersetzen' }));
    expect(await screen.findByText(/Kopien mit ersetzten Namen sind ausgeschaltet.*Es wurde nichts geändert\./)).toBeInTheDocument();
  });

  it('explains the engine refusal of an agent raw copy in words (raw_copy_needs_person)', async () => {
    renderCopy(transportFor({ env_copy: at({ ok: false, error: 'raw_copy_needs_person', sanitize: 'raw' }, 422) }), false);
    await userEvent.type(screen.getByLabelText(/Zielname zur Bestätigung/), 'test');
    await userEvent.click(screen.getByRole('button', { name: 'Kopieren und ersetzen' }));
    expect(await screen.findByText(/Nur eine Person kann sie machen, nicht der Agent\./)).toBeInTheDocument();
  });

  it('reads the setting as on only for the value on (unread, unreadable or off is off)', () => {
    expect(maskedCopiesOf({ ok: true, setting: { value: 'on' } })).toBe(true);
    expect(maskedCopiesOf({ ok: true, setting: { value: 'off' } })).toBe(false);
    expect(maskedCopiesOf({ ok: false, error: 'unknown_setting' })).toBe(false);
    expect(maskedCopiesOf(null)).toBe(false);
  });
});

describe('Reset dialog: a refused swap names the environment', () => {
  it('says «Übung» is open elsewhere (swap_refused, target_in_use), never an empty «»', async () => {
    renderNode(
      <ResetDialog env={DEVELOP} onClose={() => undefined} onDone={() => undefined} />,
      transportFor({ env_reset: at({ ok: false, error: 'swap_refused', reason: 'target_in_use', name: 'develop', target: 'develop' }, 422) }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Zurücksetzen' }));
    expect(await screen.findByText(/«Übung» ist gerade geöffnet\./)).toBeInTheDocument();
    expect(screen.queryByText(/«»/)).not.toBeInTheDocument();
  });
});

describe('Delete dialog: the guarded refusals', () => {
  function renderDelete(env: EnvironmentRow, transport: Transport) {
    return renderNode(<DeleteDialog env={env} onClose={() => undefined} onDone={() => undefined} />, transport);
  }

  it('surfaces the standard-tier refusal inline (E9a)', async () => {
    renderDelete(DEVELOP, transportFor({ env_delete: at({ ok: false, error: 'standard_tier', name: 'develop' }, 422) }));
    await userEvent.click(screen.getByRole('button', { name: 'Löschen' }));
    expect(await screen.findByText(/feste Stufe/)).toBeInTheDocument();
  });

  it('surfaces the active-env refusal inline (E9b)', async () => {
    renderDelete(envRow('test-mig-1'), transportFor({ env_delete: at({ ok: false, error: 'environment_active', name: 'test-mig-1' }, 422) }));
    await userEvent.click(screen.getByRole('button', { name: 'Löschen' }));
    expect(await screen.findByText(/ist gerade aktiv/)).toBeInTheDocument();
  });
});

/** The rail footer's environment pill (K-01) needs the density context its menu toggles. */
function renderPill(transport: Transport) {
  return renderNode(
    <DensityProvider initialDensity="komfortabel">
      <RailStatusMenu onCollapse={() => undefined} />
    </DensityProvider>,
    transport,
  );
}

describe('Shell environment pill (D135 face marking, K-01 one footer row)', () => {
  it('marks a writable local main with the calm Live dot, its words in the name, never the read-only wording', async () => {
    const { container } = renderPill(transportFor({ env_list: listOf([MAIN_LOCAL, TEST, DEVELOP], 'main') }));
    const pill = await screen.findByRole('button', { name: /Umgebung: Live, Echte Bücher/ });
    // Calm, not loud: the Live pill is neutral, never the orange test marking.
    expect(pill).toHaveAttribute('data-face', 'live');
    expect(container.querySelector('[data-face="loud"]')).toBeNull();
    // D204 one-row footer: the face is a dot; its words live in the accessible name and the tooltip.
    expect(pill.getAttribute('aria-label') ?? '').toContain('Live');
    expect(pill.getAttribute('aria-label') ?? '').toContain('Echte Bücher');
    expect(screen.queryByText(/nur lesen/)).toBeNull();
  });

  it('marks a served main as a genuinely read-only (hosted) face, said in words in the menu', async () => {
    // STANDARD's main is served + protected and active: a hosted face, so it says read-only.
    renderPill(transportFor({ env_list: STANDARD }));
    const pill = await screen.findByRole('button', { name: /Umgebung: Gehostet, Echte Bücher/ });
    expect(pill).toHaveAttribute('data-face', 'served');
    await userEvent.click(pill);
    expect(screen.getByText(/nur lesen \(gehostet\)/)).toBeInTheDocument();
  });

  it('marks a test / sandbox environment with the loud orange pill, never the Live one', async () => {
    renderPill(transportFor({ env_list: listOf([MAIN, TEST, DEVELOP], 'test') }));
    const pill = await screen.findByRole('button', { name: /Umgebung: Test, Test/ });
    expect(pill).toHaveAttribute('data-face', 'loud');
    expect(screen.queryByText(/nur lesen/)).toBeNull();
  });

  it('carries the egress state in words, never the dot alone', async () => {
    renderPill(transportFor({ env_list: listOf([MAIN_LOCAL, TEST, DEVELOP], 'main') }));
    const pill = await screen.findByRole('button', { name: /^Lokal/ });
    await userEvent.click(pill);
    // The menu opens on the same dot and says the egress state in words.
    expect(screen.getAllByText('Lokal').length).toBeGreaterThan(0);
  });

  it('shows the egress word alone when the landscape is unavailable, and the menu stays reachable', async () => {
    renderPill(transportFor({}));
    const pill = await screen.findByRole('button', { name: /^Lokal/ });
    expect(pill).toHaveAttribute('data-face', 'none');
    expect(pill.getAttribute('aria-label') ?? '').toContain('Lokal');
    await userEvent.click(pill);
    expect(screen.getByRole('menuitemcheckbox', { name: 'Kompakte Ansicht' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: 'Navigation einklappen' })).toBeInTheDocument();
  });

  it('opens a menu with "Umgebungen verwalten" first, the environments as radio items, then the view items', async () => {
    renderPill(transportFor({ env_list: listOf([MAIN_LOCAL, TEST, DEVELOP], 'main') }));
    await userEvent.click(await screen.findByRole('button', { name: /Umgebung: Live, Echte Bücher/ }));
    const menu = screen.getByRole('menu');
    const items = [...menu.querySelectorAll('[role^="menuitem"]')].map((el) => el.textContent);
    expect(items).toEqual(['Umgebungen verwalten', 'Echte Bücher', 'Test', 'Übung', 'Kompakte Ansicht', 'Navigation einklappen', expect.stringMatching(/^TILL\b/)]);
    expect(screen.getByRole('menuitemradio', { name: 'Echte Bücher' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('menuitemradio', { name: 'Test' })).toHaveAttribute('aria-checked', 'false');
    // Focus lands on the first item, and Escape hands it back to the pill.
    expect(screen.getByRole('menuitem', { name: 'Umgebungen verwalten' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByRole('button', { name: /Umgebung: Live, Echte Bücher/ })).toHaveFocus();
  });

  it('toggles the density from its checkbox item', async () => {
    renderPill(transportFor({ env_list: listOf([MAIN_LOCAL, TEST, DEVELOP], 'main') }));
    await userEvent.click(await screen.findByRole('button', { name: /Umgebung: Live, Echte Bücher/ }));
    const item = screen.getByRole('menuitemcheckbox', { name: 'Kompakte Ansicht' });
    expect(item).toHaveAttribute('aria-checked', 'false');
    await userEvent.click(item);
    expect(document.documentElement.getAttribute('data-density')).toBe('kompakt');
    await userEvent.click(screen.getByRole('button', { name: /Umgebung: Live, Echte Bücher/ }));
    expect(screen.getByRole('menuitemcheckbox', { name: 'Kompakte Ansicht' })).toHaveAttribute('aria-checked', 'true');
  });

  it('names the engine fallback when the active environment is missing, and says why in the menu', async () => {
    renderPill(transportFor({ env_list: listOf([MAIN, TEST], 'gone') }));
    const pill = await screen.findByRole('button', { name: /Umgebung: Übung/ });
    await userEvent.click(pill);
    expect(screen.getByText(/Umgebung nicht gefunden/)).toBeInTheDocument();
  });
});

describe('a half-typed new environment (D315)', () => {
  it('survives a change of page and is gone once created', async () => {
    const transport: Transport = async (_action, input) => ({
      status: 200,
      body: (input?.confirmed === true ? { ok: true } : { ok: true, plan: { name: 'probe', policy: 'synthetic', codeChannel: 'probe', dbPath: '/tmp/probe.db', seed: null } }) as never,
    });
    const onDone = vi.fn();
    const open = () => renderNode(<CreateEnvironmentDrawer existingNames={[]} onClose={() => undefined} onDone={onDone} />, transport);
    const name = () => screen.getByRole('textbox', { name: de.env.create_dialog.name.label });
    let page = open();
    await userEvent.type(name(), 'probe');
    page.unmount();
    page = open();
    expect(name()).toHaveValue('probe');
    await userEvent.click(screen.getByRole('button', { name: de.env.create_dialog.submit }));
    await userEvent.click(await screen.findByRole('button', { name: de.env.create_dialog.confirm }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    page.unmount();
    open();
    expect(name()).toHaveValue('');
  });
});

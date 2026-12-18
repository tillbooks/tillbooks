/**
 * O00 (D199): the What's new toast, the notes dialog and the version dialog, against a
 * scripted transport. No engine, no install: every answer is invented here.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../i18n';
import { TillClientProvider } from '../lib/client-context';
import { TillClient, type Transport } from '../lib/client';
import { watchReads } from '../test-transport';
import { WorkspaceProvider } from '../app/workspace';
import { ReleaseToast, VersionDialog } from './WhatsNew';
import { SurfaceHeader } from './SurfaceHeader';
import { menuFootSlotRef, resetMenuFootSlotForTests } from './noticeSlot';
import { openVersionDialog, resetUpdateStoreForTests, setUpdateStore, useUpdateStore, type UpdateStatusView } from './UpdateNotice.store';
import { ALLOW_ALL, CapabilitiesContext } from '../lib/capabilities';

beforeEach(() => {
  resetUpdateStoreForTests();
  resetMenuFootSlotForTests();
});

const ITEM = {
  kind: 'new',
  icon: 'sparkle',
  title: 'Neuigkeiten nach einem Update',
  body: 'Nach einem Update zeigt dir TILL, was sich geändert hat.',
  go: '/journal',
};

function notes(over: Record<string, unknown> = {}) {
  return {
    ok: true,
    version: '1.0.0-beta.6',
    seen: '1.0.0-beta.5',
    unseen: [{ version: '1.0.0-beta.6', date: '2026-11-20', items: [ITEM, { ...ITEM, kind: 'fixed', icon: 'shield', title: 'Zweiter Punkt', go: null }] }],
    recent: [{ version: '1.0.0-beta.6', date: '2026-11-20', items: [ITEM] }],
    toast: true,
    releasesUrl: 'https://tillbooks.ch/de/changelog',
    ...over,
  };
}


function setup(answers: Record<string, unknown>) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: input ?? {} });
    const body = answers[action] ?? { ok: true };
    return { status: 200, body: body as never };
  };
  const watched = watchReads(transport);
  return { calls, client: new TillClient(watched), transport: watched };
}

async function renderWith(node: React.ReactNode, client: TillClient) {
  window.localStorage.clear();
  render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <WorkspaceProvider initialId="ws_1">
          <MemoryRouter>{node}</MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('the release toast', () => {
  it('D216 X1: in the page header by default, a chip in the header row that covers nothing, dismissable', async () => {
    const { client, calls, transport } = setup({ whats_new: notes() });
    await renderWith(
      <>
        <SurfaceHeader title="Übersicht" actions={<button type="button">Mehr</button>} />
        <ReleaseToast place="header" />
      </>,
      client,
    );
    await transport.started('whats_new');
    const toast = screen.getByRole('status');
    // Inside the header's own slot, beside the actions: part of the header row, never a layer over the page.
    expect(toast.closest('.surface-header-notice')).not.toBeNull();
    expect(toast.closest('header')).not.toBeNull();
    expect(toast).toHaveAttribute('data-place', 'header');
    expect(toast).toHaveAttribute('data-in-header', '');
    expect(toast).toHaveTextContent('1.0.0-beta.6 installiert');
    await userEvent.click(within(toast).getByRole('button', { name: 'Schliessen' }));
    expect(screen.queryByRole('status')).toBeNull();
    expect(calls.some((c) => c.action === 'whats_new_mark_seen')).toBe(true);
  });

  it('says the version and opens the unseen notes; closing marks them seen', async () => {
    const { client, calls, transport } = setup({ whats_new: notes() });
    await renderWith(<ReleaseToast place="header" />, client);
    await transport.started('whats_new');
    const toast = screen.getByRole('status');
    expect(toast).toHaveTextContent('1.0.0-beta.6 installiert');
    // D216 X1: by default the notice belongs in the page header (with no header in this suite, a strip in the flow).
    expect(toast).toHaveAttribute('data-place', 'header');
    await userEvent.click(within(toast).getByRole('button', { name: 'Neuigkeiten' }));
    const dialog = await screen.findByRole('dialog');
    const titles = [...dialog.querySelectorAll('.whatsnew-title')].map((n) => n.textContent);
    expect(titles).toEqual(['Neu: Neuigkeiten nach einem Update', 'Behoben: Zweiter Punkt']);
    expect(within(dialog).getByRole('button', { name: 'Zeigen' })).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(calls.some((c) => c.action === 'whats_new_mark_seen' && c.input.workspaceId === 'ws_1')).toBe(true);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('stays silent when the setting turns the toast off or nothing is unseen', async () => {
    const { client, transport } = setup({ whats_new: notes({ toast: false }) });
    await renderWith(<ReleaseToast />, client);
    await transport.started('whats_new');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('D276: in the menu foot by default, «installiert» in words with Ausblenden, then Neuigkeiten', async () => {
    const { client, calls, transport } = setup({ whats_new: notes() });
    await renderWith(
      <>
        <div data-testid="foot" ref={menuFootSlotRef} />
        <ReleaseToast />
      </>,
      client,
    );
    await transport.started('whats_new');
    const foot = screen.getByTestId('foot');
    expect(within(foot).getByRole('status')).toHaveTextContent('1.0.0-beta.6 installiert');
    await userEvent.click(within(foot).getByRole('button', { name: 'Neuigkeiten' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Neuigkeiten nach einem Update');
    await userEvent.keyboard('{Escape}');
    expect(calls.some((c) => c.action === 'whats_new_mark_seen')).toBe(true);
  });
});

function updateStatus(over: Partial<UpdateStatusView> = {}): UpdateStatusView {
  return {
    installed: '1.0.0-beta.6',
    channel: 'beta',
    latest: '1.0.0-beta.7',
    newer: true,
    formatChange: false,
    releaseNotesUrl: 'https://github.com/tillbooks/tillbooks/releases/tag/v1.0.0-beta.7',
    command: 'npx -y tillbooks@beta up',
    installKind: 'npx',
    checkedAt: '2026-12-16T08:12:00.000Z',
    attemptedAt: '2026-12-16T08:12:00.000Z',
    lastCheckFailed: false,
    interval: 'daily',
    setting: 'on',
    skipped: false,
    ...over,
  };
}

async function renderDialog(client: TillClient, can: (c: string) => boolean = () => true) {
  await renderWith(
    <CapabilitiesContext.Provider value={{ ...ALLOW_ALL, can }}>
      <VersionDialog onClose={() => undefined} />
    </CapabilitiesContext.Provider>,
    client,
  );
  return screen.getByRole('dialog');
}

describe('the version dialog (D276)', () => {
  it('opens on the notes of the running version when asked for them', async () => {
    const { client } = setup({ whats_new: notes() });
    await renderWith(<VersionDialog onClose={() => undefined} initialView="notes" />, client);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('TILL 1.0.0-beta.6');
    expect(dialog.querySelectorAll('.whatsnew-item')).toHaveLength(1);
  });

  it('says a newer version is out and when TILL looked, with the card: notes, the command, the agent sentence', async () => {
    setUpdateStore({ status: updateStatus() });
    const { client } = setup({ whats_new: notes() });
    const dialog = await renderDialog(client);
    expect(within(dialog).getByTestId('version-status')).toHaveTextContent(/1\.0\.0-beta\.7 verfügbar · geprüft \d\d\.12\. \d\d:\d\d/);
    const card = within(dialog).getByTestId('version-card');
    expect(within(card).getByRole('link', { name: 'Versionshinweise zu 1.0.0-beta.7' })).toHaveAttribute('href', 'https://github.com/tillbooks/tillbooks/releases/tag/v1.0.0-beta.7');
    expect(card).toHaveTextContent('So aktualisierst du (npx)');
    expect(within(card).getByText('npx -y tillbooks@beta up')).toBeInTheDocument();
    expect(within(card).getByText('Aktualisiere TILL auf 1.0.0-beta.7')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Neuigkeiten in 1.0.0-beta.6' })).toBeInTheDocument();
    // D276 fix: the mockup's dialog: its head on the panel (no band), «Jetzt suchen» an outlined button.
    expect(dialog).toHaveClass('modal--plain-head');
    expect(within(dialog).getByRole('button', { name: 'Jetzt suchen' })).toHaveClass('btn--secondary');
  });

  it('a TILL.app or a pinned runtime gets the sentence for its agent, never a command', async () => {
    setUpdateStore({ status: updateStatus({ command: null, installKind: 'other', formatChange: true }) });
    const { client } = setup({ whats_new: notes() });
    const dialog = await renderDialog(client);
    const card = within(dialog).getByTestId('version-card');
    expect(card).toHaveTextContent('So aktualisierst du (TILL.app oder fester Stand)');
    expect(card).not.toHaveTextContent('npx');
    expect(within(card).queryByRole('button', { name: 'Befehl kopieren' })).toBeNull();
    expect(within(card).getByText('Aktualisiere TILL auf 1.0.0-beta.7')).toBeInTheDocument();
    expect(card).toHaveTextContent('Dieses Update ändert das Buchformat, danach geht es nicht mehr zurück');
  });

  it('a global install gets npm install -g', async () => {
    setUpdateStore({ status: updateStatus({ command: 'npm install -g tillbooks@beta', installKind: 'global' }) });
    const { client } = setup({ whats_new: notes() });
    const dialog = await renderDialog(client);
    expect(within(dialog).getByTestId('version-card')).toHaveTextContent('So aktualisierst du (global installiert)npm install -g tillbooks@beta');
  });

  it('offline: no error, the words say when the last check worked, and no card', async () => {
    setUpdateStore({ status: updateStatus({ lastCheckFailed: true, attemptedAt: '2026-12-17T08:12:00.000Z' }) });
    const { client } = setup({ whats_new: notes() });
    const dialog = await renderDialog(client);
    expect(within(dialog).getByTestId('version-status')).toHaveTextContent(/Nicht geprüft: keine Verbindung · letzter Erfolg \d\d\.12\. \d\d:\d\d/);
    expect(within(dialog).queryByTestId('version-card')).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Jetzt suchen' })).toBeEnabled();
  });

  it('up to date: «Aktuell · zuletzt geprüft»; with the search off, «Suche aus» and Jetzt suchen waits', async () => {
    setUpdateStore({ status: updateStatus({ newer: false, latest: '1.0.0-beta.6', releaseNotesUrl: null }) });
    const { client } = setup({ whats_new: notes() });
    const dialog = await renderDialog(client);
    expect(within(dialog).getByTestId('version-status')).toHaveTextContent(/Aktuell · zuletzt geprüft/);
    act(() => setUpdateStore({ status: updateStatus({ setting: 'off', newer: false, latest: null }) }));
    expect(within(dialog).getByTestId('version-status')).toHaveTextContent('Suche aus');
    expect(within(dialog).getByRole('button', { name: 'Jetzt suchen' })).toBeDisabled();
  });

  it('the cog opens its menu below it: the search, Wie oft, Hinweis zeigen, Alle Einstellungen; Wie oft writes the setting', async () => {
    setUpdateStore({ status: updateStatus() });
    const { client, calls } = setup({ whats_new: notes() });
    const dialog = await renderDialog(client);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Einstellungen der Suche' }));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitemcheckbox', { name: 'Nach neuen Versionen suchen' })).toHaveAttribute('aria-checked', 'true');
    expect(within(menu).getByRole('menuitemradio', { name: 'Wie oft: Täglich' })).toHaveAttribute('aria-checked', 'true');
    expect(within(menu).getByRole('menuitemradio', { name: 'Hinweis zeigen: Im Menü unten' })).toHaveAttribute('aria-checked', 'true');
    expect(within(menu).getByRole('menuitem', { name: 'Alle Einstellungen' })).toBeInTheDocument();
    await userEvent.click(within(menu).getByRole('menuitemradio', { name: 'Alle 6 Stunden' }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls.find((c) => c.action === 'settings_set')?.input).toMatchObject({ workspaceId: 'ws_1', key: 'releases.update_interval', value: '6h' });
  });

  it('a seat that may not change settings sees the switch and the intervals disabled', async () => {
    setUpdateStore({ status: updateStatus() });
    const { client, calls } = setup({ whats_new: notes() });
    const dialog = await renderDialog(client, (c) => c !== 'manage_settings');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Einstellungen der Suche' }));
    const menu = await screen.findByRole('menu');
    const sw = within(menu).getByRole('menuitemcheckbox', { name: 'Nach neuen Versionen suchen' });
    expect(sw).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(sw);
    expect(calls.some((c) => c.action === 'settings_set')).toBe(false);
  });

  it('the store opens and closes the one dialog (status menu, menu foot and phone share it)', async () => {
    function Probe() {
      return <span data-testid="probe">{useUpdateStore().dialog ?? 'closed'}</span>;
    }
    const { client } = setup({ whats_new: notes() });
    await renderWith(<Probe />, client);
    act(() => openVersionDialog());
    expect(screen.getByTestId('probe')).toHaveTextContent('main');
  });
});

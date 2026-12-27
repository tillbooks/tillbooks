/**
 * O01 small notice (owner, 15.12.2026): the first-start question, the update chip and its card, against a
 * scripted transport. No engine, no network: every answer is invented here.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { I18nProvider } from '../i18n';
import { announceChange } from '../lib/live-settings';
import { TillClientProvider } from '../lib/client-context';
import { TillClient, type Transport } from '../lib/client';
import { watchReads } from '../test-transport';
import { WorkspaceProvider } from '../app/workspace';
import { ALLOW_ALL, CapabilitiesContext } from '../lib/capabilities';
import { UpdateMenuMark, UpdateNotice, type NoticePlace } from './UpdateNotice';
import { UPDATE_POLL_MS, resetUpdateStoreForTests, useUpdateStore } from './UpdateNotice.store';
import { menuFootSlotRef, resetMenuFootSlotForTests } from './noticeSlot';

beforeEach(() => {
  resetUpdateStoreForTests();
  resetMenuFootSlotForTests();
});

const FORMAT_LINE = 'Dieses Update ändert das Buchformat, danach geht es nicht mehr zurück';

function status(over: Record<string, unknown> = {}) {
  return {
    ok: true,
    installed: '1.0.0-beta.11',
    channel: 'beta',
    latest: '1.0.0-beta.12',
    newer: true,
    formatChange: false,
    releaseNotesUrl: 'https://github.com/tillbooks/tillbooks/releases/tag/v1.0.0-beta.12',
    command: 'npx -y tillbooks@beta up',
    checkedAt: '2026-12-15T08:00:00.000Z',
    setting: 'on',
    skipped: false,
    ...over,
  };
}

function setup(answers: Record<string, unknown>) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input: input ?? {} });
    const next = answers[action];
    const body = typeof next === 'function' ? (next as () => unknown)() : (next ?? { ok: true });
    return { status: 200, body: body as never };
  };
  const watched = watchReads(transport);
  return { calls, client: new TillClient(watched), transport: watched };
}

function DialogProbe() {
  return <span data-testid="dialog-probe">{useUpdateStore().dialog ?? 'closed'}</span>;
}

async function renderWith(client: TillClient, can: (capability: string) => boolean = () => true, place: NoticePlace = 'header') {
  window.localStorage.clear();
  render(
    <CapabilitiesContext.Provider value={{ ...ALLOW_ALL, can }}>
      <TillClientProvider client={client}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_1">
            <MemoryRouter>
              <div data-testid="foot" ref={menuFootSlotRef} />
              <UpdateNotice place={place} />
              <UpdateMenuMark />
              <DialogProbe />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </CapabilitiesContext.Provider>,
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function openCard() {
  await userEvent.click(screen.getByTestId('update-chip'));
  return screen.findByTestId('update-card');
}

describe('the first-start question', () => {
  it('asks while the setting is ask; Ja writes on and reads the status again', async () => {
    let answer = status({ setting: 'ask', latest: null, newer: false, releaseNotesUrl: null });
    const { client, calls, transport } = setup({ get_update_status: () => answer });
    await renderWith(client);
    await transport.started('get_update_status');
    expect(screen.getByText('Nach neuen Versionen suchen?', { selector: '.whatsnew-toast-title' })).toBeInTheDocument();
    expect(screen.queryByTestId('update-chip')).toBeNull();
    answer = status();
    await userEvent.click(screen.getByRole('button', { name: 'Ja' }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const set = calls.find((c) => c.action === 'settings_set');
    expect(set?.input).toMatchObject({ workspaceId: 'ws_1', key: 'releases.update_check', value: 'on' });
    expect(calls.filter((c) => c.action === 'get_update_status')).toHaveLength(2);
    expect(screen.queryByText('Nach neuen Versionen suchen?')).toBeNull();
    expect(await screen.findByTestId('update-chip')).toBeInTheDocument();
  });

  it('reads its status again when its setting changed anywhere else, and not for any other setting (D311 point 4)', async () => {
    let answer = status({ setting: 'ask', latest: null, newer: false, releaseNotesUrl: null });
    const { client, calls, transport } = setup({ get_update_status: () => answer });
    await renderWith(client);
    await transport.started('get_update_status');
    const change = (key: string) => act(async () => announceChange({ kind: 'settings', workspaceId: 'ws_1', origin: 'elsewhere', setting: { key, value: 'on', overridden: true } }));
    await change('bank.fx_mode');
    expect(calls.filter((c) => c.action === 'get_update_status')).toHaveLength(1);
    answer = status();
    await change('releases.update_check');
    expect(await screen.findByTestId('update-chip')).toBeInTheDocument();
    expect(calls.filter((c) => c.action === 'get_update_status')).toHaveLength(2);
  });

  it('Nein writes off and asks nothing more', async () => {
    const { client, calls, transport } = setup({ get_update_status: status({ setting: 'ask', latest: null, newer: false }) });
    await renderWith(client);
    await transport.started('get_update_status');
    await userEvent.click(screen.getByRole('button', { name: 'Nein' }));
    expect(calls.find((c) => c.action === 'settings_set')?.input).toMatchObject({ key: 'releases.update_check', value: 'off' });
    expect(screen.queryByText('Nach neuen Versionen suchen?')).toBeNull();
    expect(calls.filter((c) => c.action === 'get_update_status')).toHaveLength(1);
  });

  it('does not ask a seat that may not set the key (its answer would be refused)', async () => {
    const { client, transport } = setup({ get_update_status: status({ setting: 'ask', latest: null, newer: false }) });
    await renderWith(client, (capability) => capability !== 'manage_settings');
    await transport.started('get_update_status');
    expect(screen.queryByText('Nach neuen Versionen suchen?')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Ja' })).toBeNull();
  });

  it('does not ask once the setting is answered', async () => {
    const { client, transport } = setup({ get_update_status: status({ setting: 'off', latest: null, newer: false }) });
    await renderWith(client);
    await transport.started('get_update_status');
    expect(screen.queryByText('Nach neuen Versionen suchen?')).toBeNull();
    expect(screen.queryByTestId('update-chip')).toBeNull();
  });
});

describe('the update chip', () => {
  it('is one icon, its words on hover, and only when a newer version is out', async () => {
    const { client, transport } = setup({ get_update_status: status() });
    await renderWith(client);
    await transport.started('get_update_status');
    const chip = screen.getByTestId('update-chip');
    expect(chip).toHaveAccessibleName('1.0.0-beta.12 verfügbar');
    expect(chip.textContent).toBe('');
  });

  it('shows nothing when no newer version is known, when it is skipped, or when the read fails', async () => {
    for (const body of [status({ newer: false, latest: '1.0.0-beta.11' }), status({ skipped: true }), { ok: false, error: 'network' }]) {
      const { client, transport } = setup({ get_update_status: body });
      await renderWith(client);
      await transport.started('get_update_status');
      expect(screen.queryByTestId('update-chip')).toBeNull();
      cleanup();
    }
  });
});

describe('the update card', () => {
  it('names the version, links the notes, offers the command and the agent sentence', async () => {
    const { client, transport } = setup({ get_update_status: status() });
    await renderWith(client);
    await transport.started('get_update_status');
    const card = await openCard();
    expect(card).toHaveTextContent('1.0.0-beta.12 verfügbar');
    expect(within(card).getByRole('link', { name: 'Versionshinweise zu 1.0.0-beta.12' })).toHaveAttribute('href', 'https://github.com/tillbooks/tillbooks/releases/tag/v1.0.0-beta.12');
    // D276 fix: the copy actions are copy icons, their words on hover (no «Kopieren» text on the card).
    expect(within(card).getByRole('button', { name: 'Befehl kopieren' })).toHaveAttribute('data-icon', 'copy');
    expect(within(card).getByRole('button', { name: 'Satz für deinen Agenten kopieren' })).toHaveAttribute('data-icon', 'copy');
    expect(card).not.toHaveTextContent('Kopieren');
    for (const name of ['Später', 'Diese Version überspringen']) expect(within(card).getByRole('button', { name })).toHaveClass('btn--secondary');
    expect(within(card).getByText('npx -y tillbooks@beta up')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Befehl kopieren' })).toBeInTheDocument();
    expect(within(card).getByText('Aktualisiere TILL auf 1.0.0-beta.12')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Satz für deinen Agenten kopieren' })).toBeInTheDocument();
    expect(card).not.toHaveTextContent(FORMAT_LINE);
    // The card sits in the overlay layer, not inside the chip.
    expect(screen.getByTestId('update-chip').closest('.update-chip')?.contains(card)).toBe(false);
  });

  it('hides the command row when this install has no honest update line, and keeps the notes and the agent sentence', async () => {
    const { client, transport } = setup({ get_update_status: status({ command: null, installKind: 'other' }) });
    await renderWith(client);
    await transport.started('get_update_status');
    const card = await openCard();
    expect(card).not.toHaveTextContent('npx');
    expect(within(card).queryByRole('button', { name: 'Befehl kopieren' })).toBeNull();
    expect(within(card).getByRole('link', { name: 'Versionshinweise zu 1.0.0-beta.12' })).toBeInTheDocument();
    expect(within(card).getByText('Aktualisiere TILL auf 1.0.0-beta.12')).toBeInTheDocument();
  });

  it('shows the format line on a format change and when it is unknown', async () => {
    for (const formatChange of [true, 'unknown'] as const) {
      const { client, transport } = setup({ get_update_status: status({ formatChange }) });
      await renderWith(client);
      await transport.started('get_update_status');
      const card = await openCard();
      expect(card).toHaveTextContent(FORMAT_LINE);
      cleanup();
    }
  });

  it('Später hides the chip for now and writes nothing', async () => {
    const { client, calls, transport } = setup({ get_update_status: status() });
    await renderWith(client);
    await transport.started('get_update_status');
    const card = await openCard();
    await userEvent.click(within(card).getByRole('button', { name: 'Später' }));
    expect(screen.queryByTestId('update-chip')).toBeNull();
    expect(calls.some((c) => c.action === 'prefs_set' || c.action === 'settings_set')).toBe(false);
  });

  it('Diese Version überspringen hides the chip', async () => {
    const { client, transport } = setup({ get_update_status: status() });
    await renderWith(client);
    await transport.started('get_update_status');
    const card = await openCard();
    await userEvent.click(within(card).getByRole('button', { name: 'Diese Version überspringen' }));
    expect(screen.queryByTestId('update-chip')).toBeNull();
    expect(screen.queryByTestId('update-card')).toBeNull();
  });
});

describe('D276: the menu foot (the default place)', () => {
  it('asks in words in a small card with a ? that says what it sends; Ja checks at once and says «TILL ist aktuell»', async () => {
    let answer = status({ setting: 'ask', latest: null, newer: false, releaseNotesUrl: null });
    const { client, calls, transport } = setup({ get_update_status: () => answer });
    await renderWith(client, () => true, 'menu_foot');
    await transport.started('get_update_status');
    const foot = screen.getByTestId('foot');
    const card = within(foot).getByTestId('update-ask');
    expect(card).toHaveTextContent('Nach neuen Versionen suchen?');
    expect(within(card).getByRole('button', { name: 'Was wird gesendet?' })).toBeInTheDocument();
    // The phone's Menü dot says the question waits.
    expect(screen.getByTestId('update-menu-mark')).toHaveTextContent('Nach neuen Versionen suchen?');
    answer = status({ newer: false, latest: '1.0.0-beta.11', releaseNotesUrl: null });
    await userEvent.click(within(card).getByRole('button', { name: 'Ja' }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls.find((c) => c.action === 'settings_set')?.input).toMatchObject({ key: 'releases.update_check', value: 'on' });
    expect(calls.filter((c) => c.action === 'get_update_status').at(-1)?.input).toMatchObject({ refresh: true });
    expect(within(foot).getByRole('status')).toHaveTextContent('TILL ist aktuell');
    expect(screen.queryByTestId('update-menu-mark')).toBeNull();
  });

  it('D276 fix: Ja and Nein are the outlined secondary buttons of the mockup, never flat grey', async () => {
    const { client, transport } = setup({ get_update_status: status({ setting: 'ask', latest: null, newer: false, releaseNotesUrl: null }) });
    await renderWith(client, () => true, 'menu_foot');
    await transport.started('get_update_status');
    const card = within(screen.getByTestId('foot')).getByTestId('update-ask');
    for (const name of ['Ja', 'Nein']) expect(within(card).getByRole('button', { name })).toHaveClass('btn--secondary');
  });

  it('D276 fix (U3): Nein says so in a toast with Rückgängig, which asks again (the setting back to ask)', async () => {
    let answer = status({ setting: 'ask', latest: null, newer: false, releaseNotesUrl: null });
    const { client, calls, transport } = setup({ get_update_status: () => answer });
    await renderWith(client, () => true, 'menu_foot');
    await transport.started('get_update_status');
    answer = status({ setting: 'off', latest: null, newer: false, releaseNotesUrl: null });
    await userEvent.click(within(screen.getByTestId('update-ask')).getByRole('button', { name: 'Nein' }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByTestId('update-ask')).toBeNull();
    const toast = screen.getByTestId('update-undo-toast');
    expect(toast).toHaveTextContent('Keine Suche. Einschalten im Versionsdialog');
    answer = status({ setting: 'ask', latest: null, newer: false, releaseNotesUrl: null });
    await userEvent.click(within(toast).getByRole('button', { name: 'Rückgängig' }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const sets = calls.filter((c) => c.action === 'settings_set').map((c) => c.input.value);
    expect(sets).toEqual(['off', 'ask']);
    expect(screen.queryByTestId('update-undo-toast')).toBeNull();
    expect(within(screen.getByTestId('foot')).getByTestId('update-ask')).toBeInTheDocument();
  });

  it('a newer version is one line in words, «1.0.0-beta.12 verfügbar»; its click opens the version dialog', async () => {
    const { client, transport } = setup({ get_update_status: status() });
    await renderWith(client, () => true, 'menu_foot');
    await transport.started('get_update_status');
    const line = within(screen.getByTestId('foot')).getByTestId('update-line');
    expect(line).toHaveTextContent('1.0.0-beta.12 verfügbar');
    expect(screen.queryByTestId('update-chip')).toBeNull();
    expect(screen.getByTestId('update-menu-mark')).toHaveTextContent('1.0.0-beta.12 verfügbar');
    await userEvent.click(line);
    expect(screen.getByTestId('dialog-probe')).toHaveTextContent('main');
  });

  it('shows nothing in the foot when skipped, current, or the read fails', async () => {
    for (const body of [status({ skipped: true }), status({ newer: false, latest: '1.0.0-beta.11' }), { ok: false, error: 'network' }]) {
      resetUpdateStoreForTests();
      const { client, transport } = setup({ get_update_status: body });
      await renderWith(client, () => true, 'menu_foot');
      await transport.started('get_update_status');
      expect(screen.getByTestId('foot')).toBeEmptyDOMElement();
      expect(screen.queryByTestId('update-menu-mark')).toBeNull();
      cleanup();
    }
  });

  it('while TILL runs it reads again: on a timer and when the window comes back into view', async () => {
    const spy = vi.spyOn(window, 'setInterval');
    const { client, calls, transport } = setup({ get_update_status: status({ newer: false, latest: '1.0.0-beta.11' }) });
    await renderWith(client, () => true, 'menu_foot');
    await transport.started('get_update_status');
    expect(spy.mock.calls.some((c) => c[1] === UPDATE_POLL_MS)).toBe(true);
    spy.mockRestore();
    expect(calls.filter((c) => c.action === 'get_update_status')).toHaveLength(1);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls.filter((c) => c.action === 'get_update_status')).toHaveLength(2);
    expect(calls.at(-1)?.input).not.toHaveProperty('refresh');
  });
});

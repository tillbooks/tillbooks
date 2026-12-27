/**
 * D311 point 4, a setting shows its effect at once: the shared store hears a change wherever it was made (a call of
 * this window, another tab, the agent), and every reader of the catalog, of a preference and of one setting follows
 * without a reload. The fake engine keeps the values, so a test reads what the engine would answer. SYNTHETIC BY
 * CONSTRUCTION.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';

import { TillClient, type RestResponse, type Transport } from './client';
import { TillClientProvider } from './client-context';
import { announceChange, onAnsweredCall, onLiveChange, type LiveChange } from './live-settings';
import { PrefsProvider, resetPrefsModuleForTests, usePref } from './prefs';
import { SETTINGS_CHANNEL, SettingsLive } from './SettingsLive';
import { resetSettingsCatalogForTests, useSettingsCatalog } from './settings-index';
import { useSetting } from './useSetting';
import { ASK_REASON_SETTING, useAskReason } from './useAskReason';
import { WorkspaceProvider } from '../app/workspace';
import { I18nProvider } from '../i18n';
import { WorkspaceSwitcher, forgetWorkspaceNames } from '../components/WorkspaceSwitcher';
import { PREF_DEFS } from '../../../src/core/customization/prefDefs/index.js';

const WS = 'ws_test';
const AREA = 'areas.projekte';

/** Every open channel of this file's fake `BroadcastChannel`; a message reaches all but its sender. */
class FakeChannel {
  static open: FakeChannel[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(readonly name: string) {
    FakeChannel.open.push(this);
  }
  postMessage(data: unknown): void {
    for (const c of FakeChannel.open) if (c !== this && c.name === this.name) c.onmessage?.({ data } as MessageEvent);
  }
  close(): void {
    FakeChannel.open = FakeChannel.open.filter((c) => c !== this);
  }
}

function fakeEngine({ mayReadSettings = true } = {}) {
  /** What a test puts between the engine and the window: a refusal, a lost line, a slow answer. */
  let between: (action: string, answer: RestResponse) => RestResponse | Promise<RestResponse> = (_action, answer) => answer;
  const settings = new Map<string, unknown>([
    [AREA, true],
    [ASK_REASON_SETTING, 'never'],
  ]);
  let theme: string | null = null;
  let name = 'Muster Kaffee GmbH';
  let changes = 3;
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const ok = (body: Record<string, unknown>): RestResponse => ({ status: 200, body: { ok: true, ...body } });
  const denied: RestResponse = { status: 422, body: { ok: false, error: 'permission_denied', capability: 'read_master_data' } };
  const row = (key: string) => ({ key, value: settings.get(key), default: true, overridden: true, schema: { type: 'boolean' } });
  const transport: Transport = async (action, input) => {
    calls.push({ action, input });
    return between(action, answerTo(action, input));
  };
  const answerTo = (action: string, input: Record<string, unknown>): RestResponse => {
    const key = String(input.key);
    switch (action) {
      case 'settings_list':
        return mayReadSettings ? ok({ settings: [...settings.keys()].map(row), areas: [], unanswered: [] }) : denied;
      case 'settings_get':
        return mayReadSettings ? ok({ setting: row(key) }) : denied;
      case 'settings_history':
        return mayReadSettings ? ok({ changes: [{ id: `wsc_${changes}` }], nextBefore: null }) : denied;
      case 'settings_set': {
        const moved = settings.get(key) !== input.value;
        settings.set(key, input.value);
        if (moved) changes += 1;
        return ok({ key, value: input.value, previousValue: null, overridden: true, changed: moved, changeId: moved ? `wsc_${changes}` : null });
      }
      case 'prefs_list':
        return ok({
          prefs: PREF_DEFS.filter((d) => d.key === 'appearance.theme').map((d) => ({ ...d, value: theme ?? d.default, isDefault: theme === null, stale: false, updatedAt: null })),
          areas: [],
        });
      case 'prefs_set':
        theme = String(input.value);
        return ok({ key, value: theme, previousValue: null, isDefault: false, changed: true });
      case 'list_workspaces':
        return ok({ workspaces: [{ workspaceId: WS, name, legalForm: 'gmbh', baseCurrency: 'CHF', archived: false, createdAt: '2026-01-05T08:00:00.000Z' }] });
      case 'update_company_profile':
        name = String(input.name);
        return ok({});
      case 'approve_drafted_action':
        settings.set(AREA, false);
        changes += 1;
        return ok({});
      default:
        return { status: 404, body: { ok: false, error: 'unknown_action' } };
    }
  };
  return {
    client: new TillClient(transport),
    meet: (then: typeof between) => {
      between = then;
    },
    count: (action: string) => calls.filter((c) => c.action === action).length,
    /** What the agent or another device does: the book moves and this window is told nothing. */
    behindItsBack: {
      setting: (key: string, value: unknown) => {
        settings.set(key, value);
        changes += 1;
      },
      theme: (value: string) => {
        theme = value;
      },
      name: (value: string) => {
        name = value;
      },
    },
  };
}

function Readers() {
  const { catalog } = useSettingsCatalog(WS);
  const [theme] = usePref<string>('appearance.theme');
  const area = useSetting(WS, AREA);
  const ask = useAskReason();
  return (
    <dl>
      <dd data-testid="catalog">{String(catalog?.settings.find((s) => s.key === AREA)?.value)}</dd>
      <dd data-testid="setting">{String(area)}</dd>
      <dd data-testid="theme">{theme}</dd>
      <dd data-testid="ask">{String(ask)}</dd>
    </dl>
  );
}

const tree = (client: TillClient, node: ReactNode) => (
  <TillClientProvider client={client}>
    <I18nProvider>
      <WorkspaceProvider initialId={WS}>
        <PrefsProvider>
          <SettingsLive />
          <MemoryRouter>{node}</MemoryRouter>
        </PrefsProvider>
      </WorkspaceProvider>
    </I18nProvider>
  </TillClientProvider>
);

const shows = (id: string, text: string) => waitFor(() => expect(screen.getByTestId(id)).toHaveTextContent(text));
const ready = async () => {
  await shows('catalog', 'true');
  await shows('setting', 'true');
  await shows('theme', 'system');
};
const comeBack = () => act(async () => void window.dispatchEvent(new Event('focus')));

beforeEach(() => {
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  FakeChannel.open = [];
  resetPrefsModuleForTests();
  resetSettingsCatalogForTests();
  forgetWorkspaceNames();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a setting written in this window', () => {
  it('reaches the catalog and every reader of it, whoever wrote it and without the writer telling anybody', async () => {
    const e = fakeEngine();
    render(tree(e.client, <Readers />));
    await ready();
    await act(async () => void (await e.client.call('settings_set', { workspaceId: WS, key: AREA, value: false })));
    await shows('catalog', 'false');
    await shows('setting', 'false');
    await act(async () => void (await e.client.call('settings_set', { workspaceId: WS, key: ASK_REASON_SETTING, value: 'optional' })));
    await shows('ask', 'true');
  });

  it('a set to the value in force and a refused one are no change', async () => {
    const e = fakeEngine();
    const heard: LiveChange[] = [];
    const stop = onLiveChange((c) => heard.push(c));
    await e.client.call('settings_set', { workspaceId: WS, key: AREA, value: true });
    await e.client.call('settings_reset', { workspaceId: WS, key: AREA });
    expect(heard).toEqual([]);
    await e.client.call('settings_set', { workspaceId: WS, key: AREA, value: false });
    expect(heard).toEqual([{ kind: 'settings', workspaceId: WS, origin: 'here', setting: { key: AREA, value: false, overridden: true }, changeId: 'wsc_4' }]);
    stop();
  });

  it('a company renamed on its page carries its new name in the foot of the menu', async () => {
    const e = fakeEngine();
    render(tree(e.client, <WorkspaceSwitcher />));
    expect(await screen.findByText('Muster Kaffee GmbH')).toBeInTheDocument();
    await act(async () => void (await e.client.call('update_company_profile', { workspaceId: WS, name: 'Muster Rösterei GmbH' })));
    expect(await screen.findByText('Muster Rösterei GmbH')).toBeInTheDocument();
  });

  it('an approved Vorschlag that carried a setting is found right after it', async () => {
    const e = fakeEngine();
    render(tree(e.client, <Readers />));
    await ready();
    await act(async () => void (await e.client.call('approve_drafted_action', { workspaceId: WS, id: 'act_1' })));
    await shows('catalog', 'false');
    await shows('setting', 'false');
  });
});

describe('another tab', () => {
  it('a preference, a setting and a company name changed there move here, and what is changed here goes out', async () => {
    const e = fakeEngine();
    render(tree(e.client, <><Readers /><WorkspaceSwitcher /></>));
    await ready();
    await screen.findByText('Muster Kaffee GmbH');
    const other = new FakeChannel(SETTINGS_CHANNEL);
    const got: unknown[] = [];
    other.onmessage = (event) => got.push(event.data);

    e.behindItsBack.theme('dark');
    act(() => other.postMessage({ kind: 'prefs', workspaceId: WS }));
    await shows('theme', 'dark');
    e.behindItsBack.setting(AREA, false);
    act(() => other.postMessage({ kind: 'settings', workspaceId: WS, changeId: 'wsc_4' }));
    await shows('catalog', 'false');
    await shows('setting', 'false');
    e.behindItsBack.name('Muster Rösterei GmbH');
    act(() => other.postMessage({ kind: 'company', workspaceId: WS }));
    expect(await screen.findByText('Muster Rösterei GmbH')).toBeInTheDocument();
    // What came from there is not sent back.
    expect(got).toEqual([]);

    await act(async () => void (await e.client.call('settings_set', { workspaceId: WS, key: AREA, value: true })));
    expect(got).toEqual([{ kind: 'settings', workspaceId: WS, changeId: 'wsc_5', setting: { key: AREA, value: true, overridden: true } }]);
    await shows('catalog', 'true');
  });

  it('a value that comes with the message shows before the settings are read again, and only in the same book', async () => {
    const e = fakeEngine();
    render(tree(e.client, <Readers />));
    await ready();
    const reads = e.count('settings_list');
    const other = new FakeChannel(SETTINGS_CHANNEL);
    const setting = { key: AREA, value: false, overridden: true };
    act(() => other.postMessage({ kind: 'settings', workspaceId: 'ws_other', setting }));
    expect(screen.getByTestId('catalog')).toHaveTextContent('true');
    act(() => other.postMessage({ kind: 'settings', workspaceId: WS, setting }));
    expect(screen.getByTestId('catalog')).toHaveTextContent('false');
    expect(e.count('settings_list')).toBe(reads);
    await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
  });

  it('anything else on the channel is ignored', async () => {
    const e = fakeEngine();
    render(tree(e.client, <Readers />));
    await ready();
    const reads = e.count('settings_list');
    act(() => {
      const other = new FakeChannel(SETTINGS_CHANNEL);
      for (const junk of [null, 'settings', {}, { kind: 'toString' }]) other.postMessage(junk);
    });
    await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
    expect(e.count('settings_list')).toBe(reads);
  });
});

describe('the agent or another device', () => {
  it('is seen when the person comes back to the window', async () => {
    const e = fakeEngine();
    render(tree(e.client, <Readers />));
    await ready();
    e.behindItsBack.theme('dark');
    e.behindItsBack.setting(AREA, false);
    await comeBack();
    await shows('theme', 'dark');
    await shows('catalog', 'false');
    await shows('setting', 'false');
  });

  it('is seen within a minute in a window that stays in front, and the settings are read again only when one changed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const e = fakeEngine();
    render(tree(e.client, <Readers />));
    await ready();
    const reads = e.count('settings_list');
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    expect(e.count('settings_list')).toBe(reads);
    e.behindItsBack.setting(AREA, false);
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    await shows('catalog', 'false');
    expect(e.count('settings_list')).toBe(reads + 1);
  });

  it('a person who may not read the settings is refused once and not asked every minute', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const e = fakeEngine({ mayReadSettings: false });
    render(tree(e.client, <Readers />));
    await shows('theme', 'system');
    await waitFor(() => expect(e.count('settings_history')).toBe(1));
    await act(async () => void (await vi.advanceTimersByTimeAsync(180_000)));
    expect(e.count('settings_history')).toBe(1);
    expect(screen.getByTestId('setting')).toHaveTextContent('undefined');
  });
});

describe('what goes wrong on the way', () => {
  const LOST: RestResponse = { status: 0, body: { ok: false, error: 'transport_error' } };
  const REFUSED: RestResponse = { status: 422, body: { ok: false, error: 'permission_denied', capability: 'read_master_data' } };
  const again = () => act(async () => announceChange({ kind: 'settings', workspaceId: WS, origin: 'elsewhere' }));

  it('a lost read of one setting keeps the known value, a refusal clears it', async () => {
    const e = fakeEngine();
    render(tree(e.client, <Readers />));
    await ready();
    e.meet((action, answer) => (action === 'settings_get' ? LOST : answer));
    const reads = e.count('settings_get');
    await again();
    await waitFor(() => expect(e.count('settings_get')).toBeGreaterThan(reads));
    expect(screen.getByTestId('setting')).toHaveTextContent('true');
    e.meet((action, answer) => (action === 'settings_get' ? REFUSED : answer));
    await again();
    await shows('setting', 'undefined');
  });

  it('a change of another company makes no reader of this one ask', async () => {
    const e = fakeEngine();
    render(tree(e.client, <Readers />));
    await ready();
    const reads = e.count('settings_get');
    await act(async () => announceChange({ kind: 'settings', workspaceId: 'ws_other', origin: 'elsewhere' }));
    expect(e.count('settings_get')).toBe(reads);
    await again();
    expect(e.count('settings_get')).toBeGreaterThan(reads);
  });

  it('the list of companies in hand stays when it cannot be read again', async () => {
    const e = fakeEngine();
    render(tree(e.client, <WorkspaceSwitcher />));
    // One company is plain text in the foot of the menu; without its list the switch and its error would stand there.
    await screen.findByText('Muster Kaffee GmbH');
    await waitFor(() => expect(screen.queryByRole('button')).not.toBeInTheDocument());
    e.meet((action, answer) => (action === 'list_workspaces' ? LOST : answer));
    const reads = e.count('list_workspaces');
    await act(async () => announceChange({ kind: 'company', workspaceId: WS, origin: 'elsewhere' }));
    expect(e.count('list_workspaces')).toBe(reads + 1);
    expect(screen.getByText('Muster Kaffee GmbH')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('a listener that throws leaves the written call as it was answered, and the next listener hears it', async () => {
    const e = fakeEngine();
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const heard: string[] = [];
    const bad = () => {
      throw new Error('a broken reader');
    };
    const stops = [onLiveChange(bad), onLiveChange((c) => heard.push(c.kind)), onAnsweredCall(bad), onAnsweredCall((action) => heard.push(action))];
    const written = await e.client.call('settings_set', { workspaceId: WS, key: AREA, value: false });
    expect(written.body).toMatchObject({ ok: true, changed: true });
    expect((await e.client.call('approve_drafted_action', { workspaceId: WS, id: 'act_1' })).body).toMatchObject({ ok: true });
    expect(heard).toEqual(['settings', 'approve_drafted_action']);
    expect(said).toHaveBeenCalledTimes(2);
    for (const stop of stops) stop();
    said.mockRestore();
  });

  it('a look that began before the last change says nothing about it', async () => {
    const e = fakeEngine();
    render(tree(e.client, <Readers />));
    await ready();
    let release!: () => void;
    const slow = new Promise<void>((r) => {
      release = r;
    });
    e.meet(async (action, answer) => {
      if (action === 'settings_history') await slow;
      return answer;
    });
    // The look starts, a write overtakes it, and its old answer arrives last.
    await comeBack();
    e.meet((_action, answer) => answer);
    const heard: LiveChange[] = [];
    const stop = onLiveChange((c) => heard.push(c));
    await act(async () => void (await e.client.call('settings_set', { workspaceId: WS, key: AREA, value: false })));
    release();
    await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
    expect(heard.filter((c) => c.kind === 'settings')).toHaveLength(1);
    stop();
  });
});

describe('what a window that only stands there costs', () => {
  it('asks for the newest change once a minute, and for the person and the company every ten minutes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const e = fakeEngine();
    render(tree(e.client, <><Readers /><WorkspaceSwitcher /></>));
    await ready();
    const before = { history: e.count('settings_history'), prefs: e.count('prefs_list'), list: e.count('list_workspaces') };
    await act(async () => void (await vi.advanceTimersByTimeAsync(9 * 60_000)));
    expect(e.count('settings_history')).toBe(before.history + 9);
    expect(e.count('prefs_list')).toBe(before.prefs);
    expect(e.count('list_workspaces')).toBe(before.list);
    e.behindItsBack.theme('dark');
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    await shows('theme', 'dark');
    expect(e.count('prefs_list')).toBe(before.prefs + 1);
    expect(e.count('list_workspaces')).toBe(before.list + 1);
  });

  it('asks for all three when the minute finds a change', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const e = fakeEngine();
    render(tree(e.client, <Readers />));
    await ready();
    e.behindItsBack.theme('dark');
    e.behindItsBack.setting(AREA, false);
    await act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));
    await shows('catalog', 'false');
    await shows('theme', 'dark');
  });
});

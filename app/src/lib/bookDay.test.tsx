/**
 * The Studio's book zone seam (engine-book-day; the re-cut of `docs/planning/book-day-studio-zone-recut.md`, built
 * with the paper critic's five changes and critic r2's invariant). The Studio has NO zone of its own, not even a
 * default: the engine states the book's zone on every answer (ok or refusal) to a seated caller, `TillClient.call`
 * stores it per workspace, and every cutter reads the ACTIVE book's stamped zone at call time or throws.
 * `BookZoneGate` names the active book in its render, shows the loading state until the book's zone is stamped, the
 * error state with a retry when no stamp comes (no answer, or an answer without one), re-renders the surface when an
 * answer moves the zone, and re-reads the zone when the tab becomes visible. Every test here opts out of the shared
 * test stamp (`withoutTestStamp`): only the stamps this fake engine returns count.
 *
 * The instant: 2026-12-31T23:30:00.000Z, already 01.01.2027 in Zurich, still 31.12.2026 in UTC.
 *
 * SYNTHETIC BY CONSTRUCTION: invented workspace ids, no engine.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useState } from 'react';

import { TillClientProvider } from './client-context';
import { TillClient, type RestResponse, type Transport } from './client';
import { WorkspaceProvider, useWorkspace } from '../app/workspace';
import { I18nProvider } from '../i18n';
import { BookZoneUnknownError, bookToday, bookTimeZone, noteBookZone, setActiveBook } from './bookDay';
import { BookZoneGate } from './BookZoneGate';
import { watchReads, withoutTestStamp } from '../test-transport';
import { allowConsole } from '../test-console';

const AT = new Date('2026-12-31T23:30:00.000Z');

/** Every default day a mounted surface computed, in mount order, with the workspace it was mounted for. */
let seen: { workspaceId: string | null; day: string }[] = [];

function Surface() {
  const { workspaceId } = useWorkspace();
  // The pattern the finding names: a default day computed once, at mount.
  const [day] = useState(() => {
    const d = bookToday(AT);
    seen.push({ workspaceId, day: d });
    return d;
  });
  // A day computed in render (a label, the picker's today): it follows the zone without a remount.
  return (
    <>
      <p data-testid="day">{day}</p>
      <p data-testid="label">{bookToday(AT)}</p>
    </>
  );
}

let switchTo: (id: string) => void = () => undefined;
function Switcher() {
  const { setWorkspaceId } = useWorkspace();
  switchTo = setWorkspaceId;
  return null;
}

/**
 * A fake engine: every answer for a workspace carries that book's zone (the stamp), as the real doors do for a seated
 * caller, ok or refusal. `zones` is the engine's truth and a test may change it (an agent over MCP). `zoneRead` shapes
 * the gate's `settings_get`: answered ok, refused with the stamp (a role without `read_master_data`), answered without
 * a stamp (not seated, a transport fault), or held until released.
 */
type ZoneRead = 'ok' | 'refused' | 'unstamped' | 'hold';
function engine(options: { zoneRead?: ZoneRead | ZoneRead[] } = {}) {
  const zones: Record<string, string> = { ws_zurich: 'Europe/Zurich', ws_utc: 'UTC' };
  const reads: ZoneRead[] = Array.isArray(options.zoneRead) ? [...options.zoneRead] : [];
  const fixed: ZoneRead = Array.isArray(options.zoneRead) ? 'ok' : options.zoneRead ?? 'ok';
  const pending: (() => void)[] = [];
  const inner: Transport = (action, input) =>
    new Promise<RestResponse>((resolve) => {
      const ws = String(input.workspaceId ?? '');
      const zone = zones[ws];
      const stamp = zone === undefined ? {} : { bookZone: zone };
      if (action === 'settings_get') {
        const shape = reads.shift() ?? fixed;
        if (shape === 'unstamped') {
          resolve({ status: 500, body: { ok: false, error: 'unexpected_error' } });
          return;
        }
        if (shape === 'refused') {
          resolve({ status: 403, body: { ok: false, error: 'permission_denied', capability: 'read_master_data' }, ...stamp });
          return;
        }
        const answer = () => resolve({ status: 200, body: { ok: true, setting: { key: 'time.zone', value: zone } }, ...stamp });
        if (shape === 'hold') pending.push(answer);
        else answer();
        return;
      }
      resolve({ status: 200, body: { ok: true }, ...stamp });
    });
  const transport = watchReads(inner);
  return { client: new TillClient(transport), transport, zones, release: () => pending.splice(0).forEach((go) => go()) };
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function mount(client: TillClient, initialId: string | null, readTimeoutMs?: number) {
  return render(
    <MemoryRouter>
      <I18nProvider>
        <TillClientProvider client={client}>
          <WorkspaceProvider initialId={initialId}>
            <Switcher />
            <BookZoneGate {...(readTimeoutMs === undefined ? {} : { readTimeoutMs })}>
              <Surface />
            </BookZoneGate>
          </WorkspaceProvider>
        </TillClientProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
}

function setVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  document.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  withoutTestStamp();
});

afterEach(() => {
  seen = [];
  // Back to jsdom's own property.
  delete (document as unknown as { visibilityState?: unknown }).visibilityState;
});

describe('the zone store: the active book\'s stamp, read at call time, and nothing else', () => {
  it('no active book, or an active book with no stamp: the cutter throws, it never guesses a zone', () => {
    expect(() => bookToday(AT)).toThrow(BookZoneUnknownError);
    noteBookZone('ws_utc', 'UTC');
    expect(() => bookTimeZone()).toThrow(BookZoneUnknownError);
    setActiveBook('ws_zurich');
    expect(() => bookToday(AT)).toThrow(/ws_zurich/);
  });

  it('a stamp for another book never moves the active one', () => {
    setActiveBook('ws_zurich');
    noteBookZone('ws_zurich', 'Europe/Zurich');
    noteBookZone('ws_utc', 'UTC');
    expect(bookToday(AT)).toBe('2027-01-01');
    setActiveBook('ws_utc');
    expect(bookToday(AT)).toBe('2026-12-31');
  });

  it('anything that is not a zone is not a stamp: it is ignored, never coerced', () => {
    setActiveBook('ws_a');
    for (const junk of [undefined, null, '', 'Mars/Olympus', 42]) noteBookZone('ws_a', junk);
    expect(() => bookTimeZone()).toThrow(BookZoneUnknownError);
    noteBookZone('ws_a', 'UTC');
    noteBookZone('ws_a', 'Mars/Olympus');
    expect(bookTimeZone()).toBe('UTC');
  });

  it('TillClient.call stores the zone an answer states for the book it named, ok or refusal', async () => {
    const replies: RestResponse[] = [
      { status: 200, body: { ok: true }, bookZone: 'UTC' },
      { status: 403, body: { ok: false, error: 'permission_denied' }, bookZone: 'Europe/Zurich' },
      { status: 500, body: { ok: false, error: 'unexpected_error' } },
    ];
    const client = new TillClient(async () => replies.shift() as RestResponse);
    setActiveBook('ws_a');
    await client.call('list_journal', { workspaceId: 'ws_a' });
    expect(bookTimeZone()).toBe('UTC');
    await client.call('settings_get', { workspaceId: 'ws_a' });
    expect(bookTimeZone()).toBe('Europe/Zurich');
    await client.call('list_journal', { workspaceId: 'ws_a' });
    expect(bookTimeZone()).toBe('Europe/Zurich');
  });
});

describe('BookZoneGate: no default day before the active book\'s zone is known', () => {
  it('LOADING: a UTC book shows the loading state while its zone read is in flight, then the UTC day', async () => {
    const { client, transport, release } = engine({ zoneRead: 'hold' });
    mount(client, 'ws_utc');
    await transport.started('settings_get');
    // The zone has not answered: the loading state, no surface, so no default day was cut.
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByTestId('day')).toBeNull();
    expect(seen).toEqual([]);
    await act(async () => release());
    await flush();
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByTestId('day')).toHaveTextContent('2026-12-31');
    expect(seen).toEqual([{ workspaceId: 'ws_utc', day: '2026-12-31' }]);
  });

  it('a read the role is refused still lifts the gate, in the zone its stamp states, never the payload\'s', async () => {
    const { client, transport } = engine({ zoneRead: 'refused' });
    mount(client, 'ws_utc');
    await transport.started('settings_get');
    expect(await screen.findByTestId('day')).toHaveTextContent('2026-12-31');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('an answer without a stamp shows the error state with a retry, never the surface; the retry opens the book', async () => {
    const { client, transport } = engine({ zoneRead: ['unstamped', 'ok'] });
    mount(client, 'ws_utc');
    await transport.started('settings_get');
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByTestId('day')).toBeNull();
    expect(seen).toEqual([]);
    const retry = screen.getByRole('button', { name: 'Neu laden' });
    await act(async () => retry.click());
    await transport.started('settings_get', 2);
    expect(await screen.findByTestId('day')).toHaveTextContent('2026-12-31');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('LOADING: a zone read that never answers shows the loading state, then the error state at the timeout, never the surface', async () => {
    const { client, transport, release } = engine({ zoneRead: 'hold' });
    mount(client, 'ws_utc', 50);
    await transport.started('settings_get');
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByTestId('day')).toBeNull();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByTestId('day')).toBeNull();
    // The late answer still brings the stamp, and the book opens.
    await act(async () => release());
    await flush();
    expect(screen.getByTestId('day')).toHaveTextContent('2026-12-31');
  });

  it('LOADING: a held zone read is asked again when the tab becomes visible', async () => {
    const { client, transport } = engine({ zoneRead: 'hold' });
    mount(client, 'ws_utc');
    await transport.started('settings_get');
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
    await act(async () => setVisibility('visible'));
    await transport.started('settings_get', 2);
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
  });

  it('with no book at all the surface renders, and a book day asked for there shows the no-workspace state', async () => {
    // React reports the error the boundary caught; that report is expected here.
    allowConsole(/An error occurred in the <Surface> component|The above error occurred|book zone unknown|Uncaught \[/);
    const { client } = engine();
    mount(client, null);
    await waitFor(() => expect(screen.getByRole('link')).toHaveAttribute('href', '/setup'));
    expect(screen.queryByTestId('day')).toBeNull();
    expect(seen).toEqual([]);
  });

  it('a switch to a book not yet read drops the old surface and mounts the new one under the new zone', async () => {
    const { client, release } = engine({ zoneRead: 'hold' });
    mount(client, 'ws_zurich');
    await act(async () => release());
    await flush();
    expect(screen.getByTestId('day')).toHaveTextContent('2027-01-01');
    await act(async () => switchTo('ws_utc'));
    // The same render that names the new workspace shows no surface: nothing is cut with the Zurich zone for it.
    expect(screen.queryByTestId('day')).toBeNull();
    await act(async () => release());
    await flush();
    expect(screen.getByTestId('day')).toHaveTextContent('2026-12-31');
    expect(seen).toEqual([
      { workspaceId: 'ws_zurich', day: '2027-01-01' },
      { workspaceId: 'ws_utc', day: '2026-12-31' },
    ]);
  });

  it('change 3: A to B, both known, B\'s first render cuts in B\'s zone (the gate names the book in render, not in an effect)', async () => {
    const { client } = engine();
    noteBookZone('ws_zurich', 'Europe/Zurich');
    noteBookZone('ws_utc', 'UTC');
    mount(client, 'ws_zurich');
    expect(seen).toEqual([{ workspaceId: 'ws_zurich', day: '2027-01-01' }]);
    // A known book renders in the same commit as the switch: B's `useState` default is cut before any effect runs.
    await act(async () => switchTo('ws_utc'));
    expect(seen).toEqual([
      { workspaceId: 'ws_zurich', day: '2027-01-01' },
      { workspaceId: 'ws_utc', day: '2026-12-31' },
    ]);
    await act(async () => switchTo('ws_zurich'));
    expect(seen[seen.length - 1]).toEqual({ workspaceId: 'ws_zurich', day: '2027-01-01' });
  });
});

describe('BookZoneGate: the zone follows the engine while the surface is open', () => {
  it('change 4: an answer that moves the active book\'s zone re-renders the mounted surface; its mount default stays', async () => {
    const { client, zones } = engine();
    mount(client, 'ws_zurich');
    await flush();
    expect(screen.getByTestId('label')).toHaveTextContent('2027-01-01');
    // Another client (the Settings screen in another tab, an agent over MCP) sets time.zone to UTC.
    zones.ws_zurich = 'UTC';
    // A call for ANOTHER book changes nothing here.
    await act(async () => {
      await client.call('list_journal', { workspaceId: 'ws_other' });
    });
    expect(screen.getByTestId('label')).toHaveTextContent('2027-01-01');
    // The next answer for this book brings its zone, and the surface re-renders without a remount.
    await act(async () => {
      await client.call('list_journal', { workspaceId: 'ws_zurich' });
    });
    expect(screen.getByTestId('label')).toHaveTextContent('2026-12-31');
    expect(bookToday(AT)).toBe('2026-12-31');
    // Honest bound (paper §4): a default cut at mount is as old as the mount.
    expect(screen.getByTestId('day')).toHaveTextContent('2027-01-01');
    expect(seen).toHaveLength(1);
  });

  it('change 4: the Studio idle while an agent changes the zone; the tab becoming visible re-reads it before the person opens a form', async () => {
    const { client, transport, zones } = engine();
    mount(client, 'ws_zurich');
    await flush();
    await transport.started('settings_get');
    expect(screen.getByTestId('label')).toHaveTextContent('2027-01-01');
    zones.ws_zurich = 'UTC';
    await act(async () => setVisibility('hidden'));
    expect(transport.asked.filter((a) => a === 'settings_get')).toHaveLength(1);
    await act(async () => setVisibility('visible'));
    await transport.started('settings_get', 2);
    await flush();
    expect(screen.getByTestId('label')).toHaveTextContent('2026-12-31');
    expect(bookToday(AT)).toBe('2026-12-31');
  });
});

/**
 * The kept entry beside the padlock (train 12): the real `KeptEntry`, the real client and the real MCP transport over an
 * invented engine that books by key as the real one does. Whatever the way out does to an answer, the entry is booked at
 * most once, never leaves the form unsaved, and never says "nothing happened" about a save that may stand in the books.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { WorkspaceProvider } from '../app/workspace';
import { I18nProvider } from '../i18n';
import { KeptMark } from '../components/KeptMark';
import { CapabilitiesContext, type Capabilities, type Whoami } from './capabilities';
import { TillClient } from './client';
import { mcpTransportOver } from './mcp-transport';
import { PageGate } from './PageGate';
import { usePadlockOnPage } from './page-gate';
import { forgetPerson } from './person';
import { useKept, useKeptForm } from './useKeptForm';

vi.mock('./prefs', () => ({ usePref: () => ['browser', () => undefined, {}] }));

type Way = 'ok' | 'lost-after' | 401 | 403 | 'not-allowed' | 'no-right' | 500 | 'partial';

function engine() {
  const books = new Map<string, string>();
  const keys: string[] = [];
  const state = { way: 'ok' as Way, hold: null as Promise<void> | null };
  const reply = (body: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(body) }] });
  const client = new TillClient(
    mcpTransportOver(() =>
      Promise.resolve({
        callTool: async ({ arguments: input }: { name: string; arguments?: Record<string, unknown> }) => {
          const { way } = state;
          const key = String(input?.['idempotencyKey']);
          const text = String(input?.['text']);
          keys.push(key);
          if (state.hold !== null) await state.hold;
          if (way === 401 || way === 403) throw Object.assign(new Error('refused'), { code: way });
          if (way === 'not-allowed') return reply({ ok: false, error: 'origin_not_allowed' });
          if (way === 'no-right') return reply({ ok: false, error: 'permission_denied', capability: 'write' });
          if (way === 500) return reply({ ok: false, error: 'unexpected_error' });
          if (books.has(key) && books.get(key) !== text) return reply({ ok: false, error: 'idempotency_key_conflict' });
          books.set(key, text);
          if (way === 'lost-after') throw new Error('socket hang up');
          if (way === 'partial') return reply({ ok: false, error: 'later_step_failed', partial: true });
          return reply({ ok: true });
        },
      }),
    ),
  );
  return { books, keys, state, client };
}

function Form({ client }: { client: TillClient }) {
  const kept = useKeptForm('ws_1', 'demo.padlock', { on: true });
  const [text, setText] = useKept(kept, 'text', '');
  return (
    <div {...kept.mark}>
      <KeptMark form={kept} />
      <input aria-label="Text" value={text} onChange={(e) => setText(e.target.value)} />
      <button onClick={() => void client.call('post_entry', { idempotencyKey: kept.key(), text })}>Buchen</button>
    </div>
  );
}

const field = () => screen.getByLabelText('Text');
const book = () => userEvent.click(screen.getByText('Buchen'));
const show = (client: TillClient) => render(<I18nProvider><Form client={client} /></I18nProvider>);

afterEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  forgetPerson();
});

describe('a kept entry whose save met a closed door', () => {
  it.each(['lost-after', 401, 403, 'not-allowed', 'no-right', 500, 'partial'] as const)('%s: the entry stays, and the next save books it once', async (way) => {
    const e = engine();
    const page = show(e.client);
    await userEvent.type(field(), 'Miete');
    e.state.way = way;
    await book();
    expect(field()).toHaveValue('Miete');
    page.unmount();
    show(e.client);
    expect(field()).toHaveValue('Miete');
    e.state.way = 'ok';
    await book();
    expect([...e.books.values()]).toEqual(['Miete']);
    expect(field()).toHaveValue('');
  });

  it('a missing right after an answer that never came keeps the key: what may be booked is not booked again', async () => {
    const e = engine();
    show(e.client);
    await userEvent.type(field(), 'Miete');
    for (const way of ['lost-after', 'no-right', 401, 'not-allowed'] as const) {
      e.state.way = way;
      await book();
    }
    e.state.way = 'ok';
    await book();
    expect(new Set(e.keys).size).toBe(1);
    expect(e.books.size).toBe(1);
  });

  it.each([
    ['lost-after', true], ['partial', true], [401, true], [403, true],
    ['not-allowed', false], ['no-right', false], [500, false],
  ] as const)('%s: asks "Schon gespeichert?" (%s) unless the engine itself said that nothing was written', async (way, asks) => {
    const e = engine();
    show(e.client);
    await userEvent.type(field(), 'Miete');
    e.state.way = way;
    await book();
    expect(document.body.textContent?.includes('Schon gespeichert?')).toBe(asks);
  });
});

describe('a kept entry on a page that is mounted anew because a right was given', () => {
  const rights = (list: string[]): Capabilities => ({ whoami: { actor: 'user_1', capabilities: list } as unknown as Whoami, can: (c) => list.includes(c), refresh: () => undefined, status: 'ready', refreshIfStale: () => undefined });
  function Padlock() {
    usePadlockOnPage('read');
    return null;
  }
  const page = (client: TillClient, list: string[]) => (
    <I18nProvider>
      <WorkspaceProvider initialId="ws_1">
        <CapabilitiesContext.Provider value={rights(list)}>
          <PageGate navId="/journal">
            <Padlock />
            <Form client={client} />
          </PageGate>
        </CapabilitiesContext.Provider>
      </WorkspaceProvider>
    </I18nProvider>
  );

  it('while its save is on the way: one booking, and the form is empty when the answer comes', async () => {
    const e = engine();
    const first = show(e.client);
    await userEvent.type(field(), 'Miete');
    first.unmount();
    const view = render(page(e.client, ['write']));
    expect(field()).toHaveValue('Miete');
    let go = (): void => undefined;
    e.state.hold = new Promise((r) => { go = r; });
    await book();
    const before = field();
    view.rerender(page(e.client, ['write', 'read']));
    expect(field() === before).toBe(false);
    expect(field()).toHaveValue('Miete');
    await book();
    await act(async () => { go(); await e.state.hold; await new Promise((r) => setTimeout(r, 0)); });
    expect(e.books.size).toBe(1);
    expect(field()).toHaveValue('');
  });
});

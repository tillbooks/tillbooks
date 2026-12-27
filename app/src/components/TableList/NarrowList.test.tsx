/** `tables.narrow_rows`: a list with little room stands on two lines, or stays a table for who wants that. */
import { cleanup, render, screen } from '@testing-library/react';
import { useContext, useLayoutEffect, useRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { ListAsks } from './listForm';
import { MeasuredList, NarrowList } from './NarrowList';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const show = (width: number, { form, ...sizes }: { form?: string; room?: number; least?: number } = {}) => {
  cleanup();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width } as DOMRect);
  const store = new PrefsStore(null, null, { useCache: false });
  if (form !== undefined) store.seed('tables.narrow_rows', form);
  render(
    <TillClientProvider client={new TillClient(() => new Promise(() => {}))}>
      <WorkspaceProvider initialId="ws_test">
        <PrefsProvider store={store}>
          <NarrowList {...sizes}>
            <p>Liste</p>
          </NarrowList>
        </PrefsProvider>
      </WorkspaceProvider>
    </TillClientProvider>,
  );
  return screen.getByText('Liste').parentElement?.className;
};

it('with less room the cells stand closer, then every row stands on two lines', () => {
  expect(show(936)).toBe('narrow-list');
  expect(show(840)).toBe('narrow-list narrow-list--close');
  expect(show(700)).toBe('narrow-list narrow-list--lines');
});

it('each list says how much room its columns need', () => {
  expect(show(936, { room: 1020, least: 924 })).toBe('narrow-list narrow-list--close');
  expect(show(900, { room: 1020, least: 924 })).toBe('narrow-list narrow-list--lines');
});

it('a person who chose the table keeps it at every width', () => {
  expect(show(300, { form: 'table' })).toBe('narrow-list narrow-list--close');
});

const placed = (frame: number, asks: number, form?: string, least = asks) => {
  cleanup();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const Table = () => {
    const say = useContext(ListAsks);
    const at = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
      const el = at.current as HTMLDivElement;
      Object.defineProperty(el, 'clientWidth', { value: frame });
      say?.(asks, least, el);
    }, [say]);
    return <div ref={at}>Tabelle</div>;
  };
  const store = new PrefsStore(null, null, { useCache: false });
  if (form !== undefined) store.seed('tables.narrow_rows', form);
  render(
    <TillClientProvider client={new TillClient(() => new Promise(() => {}))}>
      <WorkspaceProvider initialId="ws_test">
        <PrefsProvider store={store}>
          <MeasuredList>
            <Table />
          </MeasuredList>
        </PrefsProvider>
      </WorkspaceProvider>
    </TillClientProvider>,
  );
  return screen.getByText('Tabelle').parentElement?.className;
};

it('a list of any columns goes to two lines by what its columns ask for', () => {
  expect(placed(700, 700)).toBe('');
  expect(placed(699, 700)).toBe('narrow-list narrow-list--lines narrow-list--placed');
  expect(placed(300, 700, 'table')).toBe('');
  // Columns that may leave do so first.
  expect(placed(500, 700, undefined, 500)).toBe('');
  expect(placed(499, 700, undefined, 500)).toBe('narrow-list narrow-list--lines narrow-list--placed');
});

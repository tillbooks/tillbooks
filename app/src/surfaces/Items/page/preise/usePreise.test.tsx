/** The reads behind «Preise», on their own: what they hold while the item changes, and how they page. Invented data only. */
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

import { WorkspaceProvider } from '../../../../app/workspace';
import { bookToday, noteBookZone, setActiveBook } from '../../../../lib/bookDay';
import { TillClient, type RestResponse, type Transport } from '../../../../lib/client';
import { TillClientProvider } from '../../../../lib/client-context';
import { ItemRoom } from '../parts/ItemRoom';
import { useItemFigures } from '../figures/FiguresRoom';
import { usePreise, useSheet } from './usePreise';

type Input = Record<string, any>;
const ok = (data: Input = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const never = () => new Promise<RestResponse>(() => {});

function wrap(answer: (verb: string, input: Input) => RestResponse | Promise<RestResponse>) {
  const calls: { verb: string; input: Input }[] = [];
  const transport: Transport = async (verb, input) => {
    calls.push({ verb, input: (input ?? {}) as Input });
    return answer(verb, (input ?? {}) as Input);
  };
  const client = new TillClient(transport);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <TillClientProvider client={client}>
      <WorkspaceProvider initialId="ws_test">
        <ItemRoom id="it_1">{children}</ItemRoom>
      </WorkspaceProvider>
    </TillClientProvider>
  );
  return { wrapper, sent: (verb: string) => calls.filter((c) => c.verb === verb).map((c) => c.input) };
}

const rule = (id: string) => ({ id, origin: 'item', kind: 'price', who: {}, where: {}, priceMinor: 150, currency: 'CHF', unit: null, minQtyMilli: null, from: null, to: null, state: 'live' });
const book = (verb: string): RestResponse => {
  if (verb === 'price_rules_list') return ok({ rules: [rule('r1')], nextOffset: null });
  if (verb === 'list_contacts') return ok({ contacts: [] });
  if (verb === 'item_unit_list') return ok({ stockUnit: 'm', units: [] });
  if (verb === 'whoami') return ok({ capabilities: ['read_books'] });
  if (verb === 'get_item') return ok({ item: { id: 'it_1', unit: 'm', stockType: 'stocked' }, components: [] });
  if (verb === 'inventory_valuation_preview') return ok({ items: [{ unitCostMinor: 77 }] });
  return ok({ profile: { baseCurrency: 'CHF' } });
};

beforeEach(() => {
  noteBookZone('ws_test', 'Europe/Zurich');
  setActiveBook('ws_test');
});

describe('the item changes', () => {
  it('the cost of the item before never stands for the next one', async () => {
    const { wrapper } = wrap((verb, input) => (input.itemIds?.[0] === 'it_2' || input.itemId === 'it_2' ? never() : book(verb)));
    const seen: [string, number | null][] = [];
    const hook = renderHook(
      ({ id }) => {
        const out = useItemFigures(id);
        seen.push([id, out.cost.at === 'ok' ? (out.cost.value?.minor ?? null) : null]);
        return out;
      },
      { wrapper, initialProps: { id: 'it_1' } },
    );
    await waitFor(() => expect(hook.result.current.cost).toMatchObject({ at: 'ok', value: { minor: 77, currency: 'CHF' } }));
    hook.rerender({ id: 'it_2' });
    // Every render counts, the first one with the new id too.
    expect(seen.filter(([id]) => id === 'it_2').map(([, minor]) => minor)).not.toContain(77);
    expect(hook.result.current.cost.at).toBe('wait');
  });
  it('the rules of the item before never stand for the next one', async () => {
    const { wrapper } = wrap((verb, input) => (input.itemId === 'it_2' ? never() : book(verb)));
    const hook = renderHook(({ id }) => usePreise(id), { wrapper, initialProps: { id: 'it_1' } });
    await waitFor(() => expect(hook.result.current.data?.rules).toHaveLength(1));
    hook.rerender({ id: 'it_2' });
    expect(hook.result.current.data).toBeNull();
  });
});

describe('another question', () => {
  it('as many columns for others are another question: no answer of the last ones stands under them', async () => {
    const { wrapper } = wrap((_, input) => (input.columns[0].contactId === 'b' ? never() : ok({ rows: [{ cells: [{ priceMinor: 148, currency: 'CHF' }] }] })));
    const hook = renderHook(({ who }) => useSheet('it_1', [{ contactId: who }]), { wrapper, initialProps: { who: 'a' } });
    await waitFor(() => expect(hook.result.current.cells).toHaveLength(1));
    hook.rerender({ who: 'b' });
    expect(hook.result.current.cells).toBeNull();
  });
  it('what goods are worth is asked as of today', async () => {
    const { wrapper, sent } = wrap(book);
    const hook = renderHook(() => useItemFigures('it_1'), { wrapper });
    await waitFor(() => expect(hook.result.current.cost.at).toBe('ok'));
    expect(sent('inventory_valuation_preview')).toEqual([expect.objectContaining({ itemIds: ['it_1'], asOf: bookToday() })]);
  });
});

describe('more than one call takes', () => {
  it('rules are read to the last page', async () => {
    const all = Array.from({ length: 1001 }, (_, i) => rule(`r${i}`));
    const { wrapper, sent } = wrap((verb, input) => {
      if (verb !== 'price_rules_list') return book(verb);
      const next = input.offset + input.limit;
      return ok({ rules: all.slice(input.offset, next), nextOffset: next < all.length ? next : null });
    });
    const hook = renderHook(() => usePreise('it_1'), { wrapper });
    await waitFor(() => expect(hook.result.current.data?.rules).toHaveLength(1001));
    expect(sent('price_rules_list').map((i) => i.offset)).toEqual([0, 1000]);
  });
  it('1001 columns are asked in two questions and answered in their order', async () => {
    const { wrapper, sent } = wrap((_, input) =>
      input.columns.length > 1000 ? { status: 422, body: { ok: false, error: 'invalid_input' } } : ok({ rows: [{ cells: input.columns.map((c: Input) => ({ priceMinor: Number(c.contactId), currency: 'CHF' })) }] }),
    );
    const columns = Array.from({ length: 1001 }, (_, i) => ({ contactId: String(i) }));
    const hook = renderHook(() => useSheet('it_1', columns), { wrapper });
    await waitFor(() => expect(hook.result.current.cells).not.toBeNull());
    expect(hook.result.current.cells!.map((c) => c.priceMinor)).toEqual(columns.map((_, i) => i));
    expect(sent('price_sheet').map((i) => i.columns.length)).toEqual([1000, 1]);
  });
});

/**
 * Round 2 of the critic of «Stammdaten geändert» (docs/critics/item-changes-r2.md at a47de0b25, 22.12.2026), the real
 * engine under the Studio. Every finding it left as `it.fails` holds now, on the page (D311) and in the classic editor:
 * the engine names the version a take answers to, and the ids of lines stay. Synthetic data only.
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import DocumentsSurface from './index';

const layout = vi.hoisted(() => ({ now: 'page' as 'page' | 'classic' }));
vi.mock('./editorLayout', async (load) => ({ ...(await load<typeof import('./editorLayout')>()), useEditorLayout: () => layout.now }));

const DIST = `${resolve(process.cwd(), '..', 'dist')}/`;
const nodeRequire = createRequire(`${DIST}probe.cjs`);
/* eslint-disable @typescript-eslint/no-explicit-any */
const { SqliteStore } = nodeRequire(`${DIST}core/store/sqlite-store.js`) as Record<string, any>;
const { sequenceIdGen } = nodeRequire(`${DIST}core/ids.js`) as Record<string, any>;
const { getAction } = nodeRequire(`${DIST}api/registry.js`) as Record<string, any>;
const { handleRest } = nodeRequire(`${DIST}api/rest.js`) as Record<string, any>;
/* eslint-enable @typescript-eslint/no-explicit-any */

type Row = Record<string, unknown>;
type Line = Row & { id: string; description: string | null; unitPriceMinor: number };

type ItemStep = (must: (verb: string, input: Row) => Row, items: { a: string; b: string; c: string }) => void;

/** A book with items A 100.00, B 120.00, C 50.00, D 70.00 and a draft filled from A, B, C; then B is 130.00 and C 55.00. */
function world(mode: 'hint' | 'refresh', opts: { leadingBlank?: boolean; units?: boolean; prepare?: ItemStep; changed?: ItemStep } = {}) {
  const clock = { now: () => new Date().toISOString() };
  const deps = { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen(), actor: 'user_1' };
  const ws = getAction('create_workspace').run(deps, { name: 'Probe GmbH', idempotencyKey: 'ws' }) as Row;
  const workspaceId = ws.workspaceId as string;
  deps.store.db
    .prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'invoices.issue_without_payment_part', '\"allow\"', '2026-01-01T00:00:00.000Z', 'system')")
    .run(workspaceId);
  let n = 0;
  const must = (verb: string, input: Row): Row => {
    n += 1;
    const res = handleRest(verb, { workspaceId, idempotencyKey: `k${n}`, ...input }, deps) as RestResponse;
    if (res.body.ok !== true) throw new Error(`${verb}: ${JSON.stringify(res.body)}`);
    return res.body as Row;
  };
  must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true });
  must('settings_set', { key: 'masterdata.drafts', value: mode });
  const contactId = (must('create_contact', { partyRole: 'customer', name: 'Muster AG' }).contact as Row).id as string;
  const item = (name: string, price: number) => {
    const r = must('create_item', { name, defaultUnitPriceMinor: price, defaultTaxCode: 'UST81' });
    return ((r.item as Row | undefined)?.id ?? r.itemId) as string;
  };
  const [a, b, c] = [item('A', 10000), item('B', 12000), item('C', 5000)];
  item('D', 7000);
  opts.prepare?.(must, { a, b, c });
  const fill = (itemId: string) => ({ itemId, fillFromItem: true, quantityMilli: 1000 });
  if (opts.units === true) {
    must('settings_set', { key: 'items.units', value: 'on' });
    must('update_item', { itemId: b, patch: { unit: 'piece' } });
    must('item_unit_set', { itemId: b, unit: 'box', num: 12, den: 1 });
    const list = (must('price_lists_upsert', { name: 'Kundenliste', contactId }).priceList as Row).id;
    must('price_lists_set_price', { priceListId: list, itemId: b, priceMinor: 110000, validFrom: '2026-01-01', unit: 'box' });
  }
  const lines: Row[] = [fill(a), { ...fill(b), ...(opts.units === true ? { unit: 'box' } : {}) }, fill(c)];
  if (opts.leadingBlank === true) lines.unshift({ quantityMilli: 1000, unitPriceMinor: 0 });
  const documentId = (must('create_document', { type: 'invoice', contactId, currency: 'CHF', lines }).document as Row).id as string;
  if (opts.changed !== undefined) opts.changed(must, { a, b, c });
  else {
    must('update_item', { itemId: b, patch: { defaultUnitPriceMinor: 13000 } });
    must('update_item', { itemId: c, patch: { defaultUnitPriceMinor: 5500 } });
  }

  const held = new Map<string, () => void>();
  const holding = new Set<string>();
  const before = new Map<string, () => void>();
  const errors: string[] = [];
  const transport: Transport = async (verb, input) => {
    const hook = before.get(verb);
    if (hook !== undefined) {
      before.delete(verb);
      hook();
    }
    const res = handleRest(verb, { ...input, workspaceId }, deps) as RestResponse;
    if (res.body.ok !== true) errors.push(`${verb}: ${String((res.body as Row).error)}`);
    if (holding.has(verb)) {
      holding.delete(verb);
      await new Promise<void>((r) => held.set(verb, r));
    }
    return res;
  };
  const storedLines = () => must('get_document', { documentId }).lines as Line[];
  const hinted = () => (must('document_item_changes', { documentId }).changes as Row[]).map((x) => [x.position, x.field]);
  const stored = () => storedLines().map((l) => [l.description, l.unitPriceMinor / 100]);
  return {
    must, transport, documentId, stored, storedLines, hinted, errors, before,
    hold: (verb: string) => void holding.add(verb),
    isHeld: (verb: string) => held.has(verb),
    release: async (verb: string) => {
      await act(async () => {
        held.get(verb)?.();
        held.delete(verb);
        await new Promise((r) => setTimeout(r, 20));
      });
    },
    open: () =>
      render(
        <TillClientProvider client={new TillClient(transport)}>
          <I18nProvider>
            <WorkspaceProvider initialId={workspaceId}>
              <MemoryRouter initialEntries={[`/documents/${documentId}`]}>
                <Routes>
                  <Route path="/documents/*" element={<DocumentsSurface />} />
                </Routes>
              </MemoryRouter>
            </WorkspaceProvider>
          </I18nProvider>
        </TillClientProvider>,
      ),
  };
}

afterEach(cleanup);

const onPage = () => layout.now === 'page';
/** What the person sees: [text, price] per row. */
const shown = () => {
  const values = (name: RegExp) => screen.getAllByLabelText(name).filter((el): el is HTMLInputElement | HTMLTextAreaElement => el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement).map((el) => el.value);
  const prices = values(onPage() ? /^Preis, Position \d/ : /^Einzelpreis \d/);
  return values(onPage() ? /^Beschreibung, Position \d/ : /^Bezeichnung \d/).map((text, i) => [text, Number(prices[i])]);
};
const signs = () => [...document.querySelectorAll<HTMLButtonElement>('[data-change]')];
const waitTake = async () => {
  if (onPage()) await waitFor(() => expect(signs().length).toBeGreaterThan(0));
  else await screen.findByRole('button', { name: /^(alle )?übernehmen$/i });
};
/** One line on the page (its sign), all of them in the classic editor (its one button). */
const take = async (nth = 0) => {
  await waitTake();
  await userEvent.click(onPage() ? signs()[nth] : screen.getByRole('button', { name: /^(alle )?übernehmen$/i }));
};
const remove = async (i: number) => userEvent.click(screen.getByRole('button', { name: new RegExp(`Position ${i} .*entfernen|entfernen.*${i}`, 'i') }));
/** The page saves by itself; the classic editor has its button. */
const save = async () => {
  if (!onPage()) await userEvent.click(screen.getByRole('button', { name: /speichern/i }));
};
type World = ReturnType<typeof world>;
/** Ausstellen and confirm; the confirm must name the total the engine then books. */
const issue = async (w: World) => {
  await settle();
  await userEvent.click(screen.getByRole('button', { name: 'Ausstellen' }));
  const dialog = await screen.findByRole(onPage() ? 'dialog' : 'alertdialog');
  await waitFor(() => expect(within(dialog).getByRole('button', { name: /^Ausstellen/ })).toBeEnabled());
  await settle();
  const named = (dialog.textContent ?? '').replace(/'/g, '');
  await userEvent.click(within(dialog).getByRole('button', { name: /^Ausstellen/ }));
  await waitFor(() => expect((w.must('get_document', { documentId: w.documentId }).document as Row).status).toBe('issued'));
  const doc = w.must('get_document', { documentId: w.documentId }).document as Row;
  expect(named).toContain((Number(doc.totalMinor) / 100).toFixed(2));
};
const settle = () => act(async () => new Promise<void>((r) => setTimeout(r, 60)));


describe.each(['page', 'classic'] as const)('ROUND 2, %s', (which) => {
  beforeEach(() => {
    layout.now = which;
  });

  for (const mode of ['hint', 'refresh'] as const) {
    it(`ABA, mode ${mode}: 120, 130, 120, 130 with a take each time: the screen and the draft agree on the last take`, async () => {
      const w = world(mode, { changed: (must, i) => void must('update_item', { itemId: i.b, patch: { defaultUnitPriceMinor: 13000 } }) });
      const b = w.storedLines()[1].itemId as string;
      for (const p of [130, 120, 130]) {
        w.must('update_item', { itemId: b, patch: { defaultUnitPriceMinor: p * 100 } });
        const view = w.open();
        if (mode === 'hint') await take();
        await settle();
        await settle();
        expect(w.stored()[1][1]).toBe(shown()[1][1]);
        expect(w.stored()[1][1]).toBe(p);
        view.unmount();
      }
    });
  }

  it('ABA under refresh: the replayed take does not repeat itself for ever', async () => {
    const w = world('refresh', { changed: () => undefined });
    const b = w.storedLines()[1].itemId as string;
    let calls = 0;
    const count = () => {
      calls += 1;
      w.before.set('document_item_changes_apply', count);
    };
    for (const p of [130, 120, 130]) {
      w.must('update_item', { itemId: b, patch: { defaultUnitPriceMinor: p * 100 } });
      calls = 0;
      w.before.set('document_item_changes_apply', count);
      const view = w.open();
      await act(async () => new Promise<void>((r) => setTimeout(r, 1000)));
      const seen = calls;
      view.unmount();
      expect(seen).toBeLessThan(3);
    }
  });

  it('an agent re-saves the open draft (same lines, new ids), the person takes: the screen shows what was taken', async () => {
    const w = world('hint');
    w.open();
    await waitTake();
    const ls = w.storedLines().map((l) => {
      const { lineTotalMinor: _t, position: _p, creditedLinePosition: _c, sourceLinePosition: _s, optional: _o, ...rest } = l as Row;
      return { ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== null)), id: null };
    });
    w.must('update_document', { documentId: w.documentId, patch: { lines: ls } });
    await take(); // of lines that are gone: refused, and what is offered is read again
    await settle();
    expect(w.errors.filter((e) => e.startsWith('document_item_changes_apply'))).toHaveLength(1);
    await take();
    await settle();
    const taken = w.stored();
    expect(shown().map((x) => x[1])).toEqual(taken.map((x) => x[1]));
    await issue(w);
    expect(w.stored()).toEqual(taken);
  });

  it('twin lines of one item at one price: line 1 goes, the take lands on the twin and on nothing else', async () => {
    const w = world('hint');
    const [, b] = w.storedLines();
    const { lineTotalMinor: _t, position: _p, creditedLinePosition: _c, sourceLinePosition: _s, optional: _o, id: _i, ...rest } = b as Row;
    const clean = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== null));
    w.must('update_document', { documentId: w.documentId, patch: { lines: [{ description: 'Hand', quantityMilli: 1000, unitPriceMinor: 12000, taxCode: 'UST81' }, { itemId: clean.itemId, fillFromItem: true, quantityMilli: 1000 }, { itemId: clean.itemId, fillFromItem: true, quantityMilli: 1000 }] } });
    w.must('update_item', { itemId: clean.itemId as string, patch: { defaultUnitPriceMinor: 14000 } });
    w.open();
    await waitTake();
    w.hold('document_item_changes_apply');
    // The page takes one line at a time, so there it is the twin's own sign; the classic editor takes both at once.
    await take(1);
    await waitFor(() => expect(w.isHeld('document_item_changes_apply')).toBe(true));
    await remove(2);
    await w.release('document_item_changes_apply');
    await settle();
    expect(shown().map((x) => x[1])).toEqual([120, 140]);
    await save();
    await settle();
    expect(w.stored().map((x) => x[1])).toEqual([120, 140]);
  });
});

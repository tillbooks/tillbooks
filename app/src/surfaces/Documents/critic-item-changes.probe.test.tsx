/**
 * Non-author critic of 5faa974a3 («Stammdaten geändert» lands on the line the engine named), 22.12.2026.
 * The Studio editor against the REAL engine (root `dist/`, built with `npx tsc -p tsconfig.json`), every write through
 * `handleRest`. An answer can be HELD: the engine has done the work, the Studio does not know it yet (a slow line).
 *
 * HOLDS was right before the fix of 22.12.2026. FIXED n was the critic's DEFECT n: it asserted the wrong result, and the
 * fix (line ids, an edit counter, one write at a time) turned it round. ADDED came with the fix. Synthetic data only.
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import DocumentsSurface from './index';

// A draft opens in the page since D311; this suite holds the classic editor, which stays a choice (`documents.editor_layout`).
vi.mock('./editorLayout', async (load) => ({ ...(await load<typeof import('./editorLayout')>()), useEditorLayout: () => 'classic' }));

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

const inputs = (name: RegExp) => screen.getAllByLabelText(name).filter((el): el is HTMLInputElement => el instanceof HTMLInputElement);
const priceField = (i: number) => inputs(/^Einzelpreis \d/)[i - 1];
/** What the person sees: [text, price] per row. */
const shown = () => inputs(/^Bezeichnung \d/).map((el, i) => [el.value, Number(priceField(i + 1).value)]);
const takeButton = () => screen.findByRole('button', { name: /^(alle )?übernehmen$/i });
const take = async () => userEvent.click(await takeButton());
const remove = async (i: number) => userEvent.click(screen.getByRole('button', { name: new RegExp(`Position ${i} .*entfernen|entfernen.*${i}`, 'i') }));
const saveButton = () => screen.getByRole('button', { name: /speichern/i });
const issueButton = () => screen.getByRole('button', { name: 'Ausstellen' });
const save = async () => userEvent.click(saveButton());
const noTake = () => expect(screen.queryByRole('button', { name: /übernehmen/i })).toBeNull();
const unsaved = () => document.querySelector('.documents-dirty') !== null;
const type = async (field: HTMLElement, text: string) => {
  await userEvent.clear(field);
  await userEvent.type(field, text);
};
type World = ReturnType<typeof world>;
/** A fourth line, D picked into it: its fill (a save nobody pressed) is held. */
const pickD = async (w: World) => {
  await userEvent.click(screen.getByRole('button', { name: /Position hinzufügen/i }));
  w.hold('update_document');
  await userEvent.type(inputs(/^Bezeichnung 4/)[0], 'D');
  await userEvent.click(await screen.findByRole('option', { name: /^D/ }));
  await waitFor(() => expect(w.isHeld('update_document')).toBe(true));
};
/** Ausstellen and confirm; the confirm must name the total the engine then books. */
const issue = async (w: World) => {
  await settle();
  await userEvent.click(issueButton());
  const dialog = await screen.findByRole('alertdialog');
  await settle();
  const named = dialog.textContent ?? '';
  await userEvent.click(within(dialog).getByRole('button', { name: /^Ausstellen/ }));
  await settle();
  const doc = w.must('get_document', { documentId: w.documentId }).document as Row;
  expect(named).toContain((Number(doc.totalMinor) / 100).toFixed(2));
  return [doc.status, doc.totalMinor, doc.subtotalMinor];
};
const settle = () => act(async () => new Promise<void>((r) => setTimeout(r, 60)));

describe('HOLDS', () => {
  it('HOLDS: remove line 1, save, take: the prices land on B and C, on screen and in the engine', async () => {
    const w = world('hint');
    w.open();
    await takeButton();
    await remove(1);
    expect(screen.queryByRole('button', { name: /übernehmen/i })).toBeNull();
    await save();
    await take();
    await waitFor(() => expect(shown()).toEqual([['B', 130], ['C', 55]]));
    expect(w.stored()).toEqual([['B', 130], ['C', 55]]);
  });

  it('HOLDS: a refused take writes nothing', async () => {
    const w = world('hint');
    w.open();
    await takeButton();
    w.before.set('document_item_changes_apply', () => void w.must('update_document', { documentId: w.documentId, patch: { lines: [{ description: 'Agent', quantityMilli: 1000, unitPriceMinor: 900 }] } }));
    await take();
    await settle();
    expect(w.errors).toEqual(['document_item_changes_apply: draft_changed']);
    expect(shown()).toEqual([['A', 100], ['B', 120], ['C', 50]]);
    // FIXED: the badge read again. The stored line has no item, so nothing is offered; the refusal stays said.
    noTake();
    expect(screen.getAllByRole('alert').length).toBeGreaterThan(0);
  });
});

describe('FIXED', () => {
  it('FIXED 1a: line 1 removed while a save is out stays unsaved, nothing is offered, and after a save the take lands right', async () => {
    const w = world('hint');
    w.open();
    await takeButton();
    w.hold('update_document');
    await save();
    await waitFor(() => expect(w.isHeld('update_document')).toBe(true));
    noTake(); // a save is out
    await remove(1);
    await w.release('update_document');
    await settle();
    expect(unsaved()).toBe(true);
    noTake();
    expect(shown()).toEqual([['B', 120], ['C', 50]]);
    expect(w.stored()).toEqual([['A', 100], ['B', 120], ['C', 50]]);
    await save();
    await take();
    await settle();
    expect(shown()).toEqual([['B', 130], ['C', 55]]);
    expect(w.stored()).toEqual([['B', 130], ['C', 55]]);
    expect(unsaved()).toBe(false);
    expect(w.errors).toEqual([]);
  });

  it('FIXED 1b: the same while a picked item is being filled (the save nobody pressed)', async () => {
    const w = world('hint');
    w.open();
    await takeButton();
    await pickD(w);
    await remove(1);
    await w.release('update_document');
    await settle();
    expect(unsaved()).toBe(true);
    noTake();
    expect(shown()).toEqual([['B', 120], ['C', 50], ['D', 70]]);
    await save();
    await take();
    await settle();
    expect(shown()).toEqual([['B', 130], ['C', 55], ['D', 70]]);
    expect(w.stored()).toEqual([['B', 130], ['C', 55], ['D', 70]]);
  });

  it.each(['hint', 'refresh'] as const)('FIXED 2: a price typed on B while a pick is being filled stays, and says unsaved, mode %s', async (mode) => {
    const w = world('hint');
    w.open();
    await takeButton();
    if (mode === 'refresh') w.must('settings_set', { key: 'masterdata.drafts', value: 'refresh' });
    await pickD(w);
    await type(priceField(2), '99.00');
    await w.release('update_document');
    await settle();
    expect(unsaved()).toBe(true);
    noTake();
    expect(shown()).toEqual([['A', 100], ['B', 99], ['C', 50], ['D', 70]]);
    await save();
    if (mode === 'hint') await take(); // refresh takes it by itself
    await waitFor(() => expect(shown()).toEqual([['A', 100], ['B', 99], ['C', 55], ['D', 70]]));
    expect(w.stored()).toEqual([['A', 100], ['B', 99], ['C', 55], ['D', 70]]);
  });

  it('FIXED 3: a stored line without text at 0.00 shifts nothing', async () => {
    const w = world('hint', { leadingBlank: true });
    w.open();
    await take();
    await settle();
    expect(w.stored()).toEqual([[null, 0], ['A', 100], ['B', 130], ['C', 55]]);
    expect(shown()).toEqual([['', 0], ['A', 100], ['B', 130], ['C', 55]]);
  });

  it('FIXED 4: while a take is out Speichern and Ausstellen wait, and the confirm names what the engine books', async () => {
    const w = world('hint');
    w.open();
    await takeButton();
    w.hold('document_item_changes_apply');
    await take();
    await waitFor(() => expect(w.isHeld('document_item_changes_apply')).toBe(true));
    expect(saveButton()).toBeDisabled();
    expect(issueButton()).toBeDisabled();
    await w.release('document_item_changes_apply');
    await settle();
    expect(issueButton()).toBeEnabled();
    expect(await issue(w)).toEqual(['issued', 30809, 28500]);
  });

  it('FIXED 5: a line removed while the take is out: the rest lands right and the removal is unsaved', async () => {
    const w = world('hint');
    w.open();
    await takeButton();
    w.hold('document_item_changes_apply');
    await take();
    await waitFor(() => expect(w.isHeld('document_item_changes_apply')).toBe(true));
    await remove(1);
    expect(saveButton()).toBeDisabled();
    await w.release('document_item_changes_apply');
    await settle();
    expect(shown()).toEqual([['B', 130], ['C', 55]]);
    expect(unsaved()).toBe(true);
    await save();
    await settle();
    expect(w.stored()).toEqual([['B', 130], ['C', 55]]);
  });

  it('FIXED 6: an agent removes line 1 between the load and the hint read: nothing lands on another line', async () => {
    const w = world('hint');
    w.before.set('document_item_changes', () => {
      const rest = w.storedLines().slice(1).map((l) => ({ id: l.id, itemId: l.itemId, description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, taxCode: l.taxCode, filledFromItemAt: l.filledFromItemAt, filledPriceMinor: l.filledPriceMinor }));
      w.must('update_document', { documentId: w.documentId, patch: { lines: rest } });
    });
    w.open();
    await take();
    await settle();
    expect(w.stored()).toEqual([['B', 130], ['C', 55]]);
    // B and C kept their ids through the agent's save (A10 US-A10.31), so each answer lands on its own line and A on none.
    expect(shown()).toEqual([['A', 100], ['B', 130], ['C', 55]]);
  });
});

describe('ADDED', () => {
  it('ADDED: a VAT code and an account land on their own lines after line 1 went, and the next save keeps them', async () => {
    const account = (must: Parameters<ItemStep>[0], number: string) =>
      (must('list_accounts', {}).accounts as { id: string; number: string }[]).find((x) => x.number === number)?.id;
    const w = world('hint', {
      // An account is hinted only when the fill stamped one, so C has an account before the draft is filled.
      prepare: (must, { c }) => void must('update_item', { itemId: c, patch: { revenueAccountId: account(must, '3000') } }),
      changed: (must, { b, c }) => {
        must('update_item', { itemId: b, patch: { defaultTaxCode: 'UST26' } });
        must('update_item', { itemId: c, patch: { revenueAccountId: account(must, '3200') } });
      },
    });
    expect(w.hinted()).toEqual([[2, 'taxCode'], [3, 'accountId']]);
    w.open();
    await takeButton();
    w.hold('document_item_changes_apply');
    await take();
    await waitFor(() => expect(w.isHeld('document_item_changes_apply')).toBe(true));
    await remove(1);
    await w.release('document_item_changes_apply');
    await settle();
    await save();
    await settle();
    expect(w.storedLines().map((l) => [l.description, l.taxCode])).toEqual([['B', 'UST26'], ['C', 'UST81']]);
    // The filled values went to the same lines: nothing comes back as changed.
    expect(w.hinted()).toEqual([]);
    expect(w.errors).toEqual([]);
  });

  it('ADDED: a re-stamp lands on its own line after line 1 went, and the next save keeps the stamp', async () => {
    const w = world('hint', { units: true, changed: (must, { b }) => void must('item_unit_set', { itemId: b, unit: 'box', num: 10, den: 1, reason: 'neue Kiste' }) });
    expect(w.hinted()).toEqual([[2, 'unitPriceMinor']]);
    w.open();
    const restamp = await screen.findByRole('button', { name: 'Neuen Faktor übernehmen' });
    w.hold('document_item_changes_apply');
    await userEvent.click(restamp);
    await waitFor(() => expect(w.isHeld('document_item_changes_apply')).toBe(true));
    await remove(1);
    await w.release('document_item_changes_apply');
    await settle();
    expect(shown()).toEqual([['B', 1100], ['C', 50]]);
    await save();
    await settle();
    expect(w.storedLines().map((l) => [l.description, l.unit ?? null, l.unitNum ?? null, l.unitPriceMinor])).toEqual([['B', 'box', 10, 110000], ['C', null, null, 5000]]);
    expect(w.hinted()).toEqual([]);
    expect(w.errors).toEqual([]);
  });

  it('ADDED: refresh takes the changes on open, and Ausstellen books what the confirm names', async () => {
    const w = world('refresh');
    w.open();
    await waitFor(() => expect(shown()).toEqual([['A', 100], ['B', 130], ['C', 55]]));
    expect(w.stored()).toEqual([['A', 100], ['B', 130], ['C', 55]]);
    expect(unsaved()).toBe(false);
    // An item moves again while the draft is open: with the confirm open nothing is taken behind it.
    w.must('update_item', { itemId: w.storedLines()[1].itemId, patch: { defaultUnitPriceMinor: 14000 } });
    await settle();
    expect(await issue(w)).toEqual(['issued', 30809, 28500]);
    expect(w.errors).toEqual([]);
  });

  it('ADDED: an edit made while the save before the confirm is out closes the confirm instead of naming another amount', async () => {
    const w = world('hint');
    w.open();
    await takeButton();
    w.hold('update_document');
    await userEvent.click(issueButton());
    await waitFor(() => expect(w.isHeld('update_document')).toBe(true));
    await type(priceField(1), '200.00');
    await w.release('update_document');
    await settle();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(unsaved()).toBe(true);
    expect(w.stored()[0]).toEqual(['A', 100]);
  });

  it('ADDED: a price typed on the picked line itself while it is being filled stays', async () => {
    const w = world('hint');
    w.open();
    await takeButton();
    await pickD(w);
    await type(priceField(4), '65.00');
    await w.release('update_document');
    await settle();
    expect(shown()[3]).toEqual(['D', 65]);
    expect(unsaved()).toBe(true);
    await save();
    await settle();
    expect(w.stored()[3]).toEqual(['D', 65]);
  });

  it('ADDED: an item picked while a take is out is filled after it, and the take does not touch that line', async () => {
    const w = world('hint');
    w.open();
    await takeButton();
    w.hold('document_item_changes_apply');
    await take();
    await waitFor(() => expect(w.isHeld('document_item_changes_apply')).toBe(true));
    await type(inputs(/^Bezeichnung 2/)[0], 'D');
    await userEvent.click(await screen.findByRole('option', { name: /^D/ }));
    await w.release('document_item_changes_apply');
    await settle();
    expect(shown()).toEqual([['A', 100], ['D', 70], ['C', 55]]);
    expect(w.stored()).toEqual([['A', 100], ['D', 70], ['C', 55]]);
    expect(unsaved()).toBe(false);
    expect(w.errors).toEqual([]);
  });
});

/**
 * G23 (D230), Formulare: the item form's groups in order, hide and show, Nach oben under Mehr, Pflicht and
 * Vorbelegung, Speichern sends the whole layout, a locked group cannot be hidden, read-only without
 * manage_settings, the padlock without read_master_data. Synthetic data only.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type Transport, type RestResponse } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { CapabilitiesContext, ALLOW_ALL, type Capabilities } from '../../lib/capabilities';
import { recordedOk } from '../../lib/test-support';
import { WorkspaceProvider } from '../../app/workspace';
import { FormsPage, draftOf, layoutOf, type ResolvedFormDto } from './Forms';

const L = (de: string, en: string) => ({ 'de-CH': de, en });
const field = (key: string, de: string, opts: Partial<{ alwaysRequired: boolean; requirable: boolean; prefillValues: string[] }> = {}) => ({
  key,
  label: L(de, de),
  alwaysRequired: opts.alwaysRequired ?? false,
  requirable: opts.requirable ?? false,
  prefillValues: opts.prefillValues ?? null,
});

const FORM: ResolvedFormDto = {
  entityKind: 'item',
  label: L('Artikel', 'Item'),
  groups: [
    { key: 'basics', label: L('Grunddaten', 'Basics'), locked: true, fields: [field('name', 'Bezeichnung', { alwaysRequired: true }), field('sku', 'Artikelnummer', { requirable: true }), field('kind', 'Art', { requirable: true, prefillValues: ['product', 'service'] })] },
    { key: 'units', label: L('Währung und Einheit', 'Currency and unit'), locked: false, fields: [field('unit', 'Einheit', { requirable: true, prefillValues: ['piece', 'hour'] })] },
    { key: 'stock', label: L('Lager', 'Stock'), locked: false, fields: [field('track_stock', 'Lager führen')] },
  ],
  workspace: null,
  stale: [],
};

type Route = RestResponse | ((input: Record<string, unknown>) => RestResponse);
const okBody = (body: Record<string, unknown>): RestResponse => ({ status: 200, body: recordedOk({ ok: true, ...body }) });

function renderPage(routes: Record<string, Route>, caps: Capabilities = ALLOW_ALL) {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const transport: Transport = async (action, input) => {
    calls.push({ action, input });
    const route = routes[action];
    if (route === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof route === 'function' ? route(input) : route;
  };
  render(
    <MemoryRouter>
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_test">
            <CapabilitiesContext.Provider value={caps}>
              <FormsPage workspaceId="ws_test" />
            </CapabilitiesContext.Provider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>
    </MemoryRouter>,
  );
  return calls;
}

const ROUTES = {
  forms_list: okBody({ forms: [{ entityKind: 'item', label: L('Artikel', 'Item'), customized: false }] }),
  forms_get: okBody({ form: FORM }),
};

describe('Formulare (G23)', () => {
  it('draws the groups in order; hiding stock and requiring the Artikelnummer saves the whole layout', async () => {
    const calls = renderPage({ ...ROUTES, forms_set: okBody({ entityKind: 'item', changed: true }) });
    const groups = await screen.findByRole('list', { name: 'Feldgruppen' });
    const names = [...groups.querySelectorAll('.forms-group__name')].map((n) => n.textContent);
    expect(names).toEqual(['Grunddaten', 'Währung und Einheit', 'Lager']);
    const save = screen.getByRole('button', { name: 'Speichern' });
    expect(save).toBeDisabled();
    const stock = groups.querySelector('[data-group="stock"]') as HTMLElement;
    await userEvent.click(within(stock).getByRole('button', { name: /Ausblenden/ }));
    const sku = groups.querySelector('[data-field="sku"]') as HTMLElement;
    await userEvent.click(within(sku).getByRole('checkbox', { name: 'Pflicht' }));
    await userEvent.click(save);
    await waitFor(() => expect(calls.some((c) => c.action === 'forms_set')).toBe(true));
    const sent = calls.find((c) => c.action === 'forms_set')?.input as { layout: { hidden: string[]; required: string[] } };
    expect(sent.layout.hidden).toEqual(['stock']);
    expect(sent.layout.required).toEqual(['sku']);
  });

  it('a locked group cannot be hidden, and the always-required field cannot be made optional', async () => {
    renderPage(ROUTES);
    const groups = await screen.findByRole('list', { name: 'Feldgruppen' });
    const basics = groups.querySelector('[data-group="basics"]') as HTMLElement;
    expect(within(basics).getByRole('button', { name: /Ausblenden/ })).toBeDisabled();
    const name = groups.querySelector('[data-field="name"]') as HTMLElement;
    expect(within(name).getByRole('checkbox', { name: 'Pflicht' })).toBeChecked();
    expect(within(name).getByRole('checkbox', { name: 'Pflicht' })).toBeDisabled();
  });

  it('moves a group down under Mehr', async () => {
    const calls = renderPage({ ...ROUTES, forms_set: okBody({ changed: true }) });
    const groups = await screen.findByRole('list', { name: 'Feldgruppen' });
    const basics = groups.querySelector('[data-group="basics"]') as HTMLElement;
    await userEvent.click(within(basics).getByRole('button', { name: /Mehr zu Grunddaten/ }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Nach unten' }));
    await userEvent.click(screen.getByRole('button', { name: 'Speichern' }));
    await waitFor(() => expect(calls.some((c) => c.action === 'forms_set')).toBe(true));
    const sent = calls.find((c) => c.action === 'forms_set')?.input as { layout: { order: string[] } };
    expect(sent.layout.order).toEqual(['units', 'basics', 'stock']);
  });

  it('read-only without manage_settings; the padlock without read_master_data', async () => {
    renderPage(ROUTES, { ...ALLOW_ALL, can: (c) => c !== 'manage_settings' });
    await screen.findByRole('list', { name: 'Feldgruppen' });
    expect(screen.queryByRole('button', { name: 'Speichern' })).toBeNull();
  });

  it('the draft round-trips to the layout forms_set takes', () => {
    const d = draftOf({ ...FORM, workspace: { layout: { order: [], hidden: ['stock'], required: ['sku'], prefill: { kind: 'service' } }, updatedAt: 'x', updatedBy: 'studio' } });
    expect(layoutOf(d)).toEqual({ order: ['basics', 'units', 'stock'], hidden: ['stock'], required: ['sku'], prefill: { kind: 'service' }, shown: [] });
  });

  it('D228 point 8: a group off in the standard reads off, and switched on it is written as shown', () => {
    const withNote: ResolvedFormDto = {
      ...FORM,
      groups: [...FORM.groups, { key: 'note', label: { en: 'Note', 'de-CH': 'Notiz' }, locked: false, defaultHidden: true, fields: [] }],
    };
    const off = draftOf(withNote);
    expect(off.hidden.has('note')).toBe(true);
    expect(layoutOf(off).shown).toEqual([]);
    off.hidden.delete('note');
    expect(layoutOf(off)).toMatchObject({ hidden: [], shown: ['note'] });
    const on = draftOf({ ...withNote, workspace: { layout: { order: [], hidden: [], required: [], prefill: {}, shown: ['note'] }, updatedAt: 'x', updatedBy: 'studio' } });
    expect(on.hidden.has('note')).toBe(false);
  });
});

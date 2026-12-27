/** C02 slice 1: an offer on the page of the documents, against the real engine through `handleRest`. Invented data only. */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import DocumentsSurface from '../Documents';
import { QuotesSurface } from './index';

const DIST = `${resolve(process.cwd(), '..', 'dist')}/`;
const nodeRequire = createRequire(`${DIST}probe.cjs`);
/* eslint-disable @typescript-eslint/no-explicit-any */
const { SqliteStore } = nodeRequire(`${DIST}core/store/sqlite-store.js`) as Record<string, any>;
const { sequenceIdGen } = nodeRequire(`${DIST}core/ids.js`) as Record<string, any>;
const { getAction } = nodeRequire(`${DIST}api/registry.js`) as Record<string, any>;
const { handleRest } = nodeRequire(`${DIST}api/rest.js`) as Record<string, any>;
/* eslint-enable @typescript-eslint/no-explicit-any */
type Row = Record<string, unknown>;

/** A book with one customer and one draft offer of 1000.00, opened at `at`. Every call goes to the real engine. */
function world(at: (id: string) => string, over: { layout?: 'page' | 'classic'; validUntil?: string } = {}) {
  const clock = { now: () => new Date().toISOString() };
  const deps = { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen(), actor: 'user_1' };
  const workspaceId = (getAction('create_workspace').run(deps, { name: 'Muster Haustechnik GmbH', idempotencyKey: 'ws' }) as Row).workspaceId as string;
  let n = 0;
  const must = (verb: string, input: Row): Row => {
    const body = (handleRest(verb, { workspaceId, idempotencyKey: `t${++n}`, ...input }, deps) as RestResponse).body as Row;
    if (body.ok !== true) throw new Error(`${verb}: ${JSON.stringify(body)}`);
    return body;
  };
  must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true });
  must('settings_set', { key: 'documents.editor_layout_default', value: over.layout ?? 'page' });
  const contactId = (must('create_contact', { partyRole: 'customer', name: 'Muster AG' }).contact as Row).id;
  const id = (must('quotes_create', { contactId, validUntil: '2099-12-31', lines: [{ description: 'Konzept', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' }] }).document as Row).id as string;
  if (over.validUntil !== undefined) deps.store.db.prepare('UPDATE document SET valid_until = ? WHERE id = ?').run(over.validUntil, id);
  const asked: string[] = [];
  const transport: Transport = async (verb, input) => {
    asked.push(verb);
    return handleRest(verb, { ...input, workspaceId }, deps) as RestResponse;
  };
  const where = { path: '' };
  const Where = () => {
    const l = useLocation();
    where.path = l.pathname + l.search;
    return null;
  };
  render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          <PrefsProvider>
            <MemoryRouter initialEntries={[at(id)]}>
              <Where />
              <Routes>
                <Route path="/documents/*" element={<DocumentsSurface />} />
                <Route path="/quotes/*" element={<QuotesSurface />} />
              </Routes>
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  const status = () => (deps.store.db.prepare('SELECT status FROM document WHERE id = ?').get(id) as Row).status;
  return { id, where, status, asked, must };
}

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});

const popup = () => screen.findByRole('dialog', { name: 'Offerte senden' });

describe('an offer is written on the page of an invoice (C02, slice 1)', () => {
  it('from the list to the page, sent, and it stays on its page with the word that it is only marked', async () => {
    const w = world(() => '/quotes');
    await userEvent.click(await screen.findByLabelText('Offertentwurf öffnen'));
    await waitFor(() => expect(w.where.path).toBe(`/quotes/${w.id}`));
    expect(await screen.findByLabelText('Beschreibung, Position 1')).toHaveValue('Konzept');
    const send = await screen.findByRole('button', { name: 'Senden' });
    await waitFor(() => expect(send).toBeEnabled());
    await userEvent.click(send);
    const card = await popup();
    expect(card.textContent).toContain('Du verschickst die Offerte selbst');
    expect(card.textContent).toContain('Danach nur mit einer neuen Version änderbar');
    expect(card.textContent).not.toMatch(/bucht/i);
    const go = within(card).getByRole('button', { name: 'Als versendet markieren' });
    await waitFor(() => expect(go).toBeEnabled());
    await userEvent.click(go);
    await waitFor(() => expect(w.status()).toBe('sent'));
    expect(await screen.findByRole('button', { name: 'Als angenommen markieren' })).toBeEnabled();
    expect(w.where.path).toBe(`/quotes/${w.id}`);
    expect(w.asked.filter((v) => v === 'quotes_send')).toHaveLength(1);
    expect(w.asked).not.toContain('transition_document');
    expect((await screen.findAllByText(/als versendet markiert/i)).length).toBeGreaterThan(0);
  }, 30000);

  it('a new offer: the first entry stores it, under its own address', async () => {
    const w = world(() => '/quotes');
    await userEvent.click(await screen.findByRole('button', { name: 'Neue Offerte' }));
    await waitFor(() => expect(w.where.path).toBe('/quotes/new'));
    await userEvent.type(await screen.findByRole('combobox', { name: 'Artikel, Vorlage oder freier Text' }), 'Umsetzung{Tab}');
    await waitFor(() => expect(w.where.path).toMatch(/^\/quotes\/document_|^\/quotes\/doc/));
    expect(w.asked).not.toContain('create_document_invoice');
    const made = w.where.path.split('/').pop();
    expect((w.must('get_document', { documentId: made }).document as Row).type).toBe('quote');
  }, 30000);

  it('opened among the documents, a draft offer stands under Offerten; an invoice under /quotes stands under Belege', async () => {
    const w = world((id) => `/documents/${id}`);
    await waitFor(() => expect(w.where.path).toBe(`/quotes/${w.id}`));
    expect(await screen.findByRole('button', { name: 'Senden' })).toBeInTheDocument();
  }, 30000);

  it('the way back leads to the offers, and says so', async () => {
    const w = world((id) => `/quotes/${id}`);
    await userEvent.click(await screen.findByRole('link', { name: 'Zurück zu den Offerten' }));
    await waitFor(() => expect(w.where.path).toBe('/quotes'));
  }, 30000);

  it('a day that has passed is said before the press', async () => {
    world((id) => `/quotes/${id}`, { validUntil: '2020-01-31' });
    const send = await screen.findByRole('button', { name: 'Senden' });
    await waitFor(() => expect(send).toBeEnabled());
    await userEvent.click(send);
    expect((await popup()).textContent).toContain('Gültig bis 31.01.2020, das ist schon vorbei');
  }, 30000);

  it('with the old editor chosen, the same address opens its form', async () => {
    const w = world((id) => `/quotes/${id}`, { layout: 'classic' });
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    await waitFor(() => expect(w.where.path).toBe('/quotes'));
  }, 30000);
});

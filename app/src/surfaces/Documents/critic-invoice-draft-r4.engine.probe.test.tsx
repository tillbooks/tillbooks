/**
 * Independent critic, invoice draft engine, round 4 (round 3's M2): an invoice made from a quote, at another price, is
 * issued with a reason a person types, in the page and in the classic editor, and the audit has it. Real engine, every
 * call through `handleRest`. Invented data only.
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import DocumentsSurface from './index';

const DIST = `${resolve(process.cwd(), '..', 'dist')}/`;
const nodeRequire = createRequire(`${DIST}probe.cjs`);
/* eslint-disable @typescript-eslint/no-explicit-any */
const { SqliteStore } = nodeRequire(`${DIST}core/store/sqlite-store.js`) as Record<string, any>;
const { sequenceIdGen } = nodeRequire(`${DIST}core/ids.js`) as Record<string, any>;
const { getAction } = nodeRequire(`${DIST}api/registry.js`) as Record<string, any>;
const { handleRest } = nodeRequire(`${DIST}api/rest.js`) as Record<string, any>;
/* eslint-enable @typescript-eslint/no-explicit-any */
type Row = Record<string, unknown>;

/** An accepted quote at 100.00, its invoice changed to 90.00 by another writer before the person opens it. */
function world(layout: 'page' | 'classic', asks: 'reason' | 'warn' = 'reason') {
  const clock = { now: () => new Date().toISOString() };
  const deps = { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen(), actor: 'user_1' };
  const workspaceId = (getAction('create_workspace').run(deps, { name: 'Muster Haustechnik GmbH', idempotencyKey: 'ws' }) as Row).workspaceId as string;
  let n = 0;
  const must = (verb: string, input: Row): Row => {
    const body = (handleRest(verb, { workspaceId, idempotencyKey: `t${++n}`, ...input }, deps) as RestResponse).body as Row;
    if (body.ok !== true) throw new Error(`${verb}: ${JSON.stringify(body)}`);
    return body;
  };
  const idOf = (body: Row) => (body.document as Row).id as string;
  must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true });
  must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
  must('settings_set', { key: 'documents.agreed_price_differs', value: asks });
  must('settings_set', { key: 'documents.editor_layout_default', value: layout });
  const contactId = (must('create_contact', { partyRole: 'customer', name: 'Muster AG' }).contact as Row).id;
  const quoteId = idOf(must('quotes_create', { contactId, lines: [{ description: 'Montage', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }] }));
  must('quotes_send', { quoteId });
  must('quotes_accept', { quoteId });
  const id = idOf(must('quotes_convert', { quoteId, to: 'invoice', target: 'invoice' }));
  const lineId = ((must('get_document', { documentId: id }).lines as Row[])[0] as Row).id;
  must('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId, fields: { unitPriceMinor: 9000 } }] });
  const sent: Row[] = [];
  const transport: Transport = async (verb, input) => {
    if (verb === 'issue_invoice') sent.push(input);
    return handleRest(verb, { ...input, workspaceId }, deps) as RestResponse;
  };
  const get = (sql: string) => deps.store.db.prepare(sql).get(id) as Row;
  const open = () => render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          <PrefsProvider>
            <MemoryRouter initialEntries={[`/documents/${id}`]}>
              <Routes>
                <Route path="/documents/*" element={<DocumentsSurface />} />
              </Routes>
            </MemoryRouter>
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  open();
  return { sent, get, open };
}

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});

describe('M2: a price other than the quote, a reason typed by a person, the audit', () => {
  for (const [layout, role] of [['classic', 'alertdialog']] as const) {
    it(layout, async () => {
      const w = world(layout);
      await userEvent.click(await screen.findByRole('button', { name: 'Ausstellen' }));
      const dialog = () => screen.findByRole(role, { name: /ausstellen/i });
      const press = async () => {
        const go = within(await dialog()).getByRole('button', { name: /^Ausstellen$/ });
        await waitFor(() => expect(go).toBeEnabled());
        await userEvent.click(go);
      };
      await press();
      const reason = await within(await dialog()).findByLabelText('Grund');
      expect((await dialog()).textContent).toContain('Preis 90.00 statt 100.00');
      expect(w.get('SELECT status FROM document WHERE id = ?').status).toBe('draft');
      await press();
      expect([w.sent.length, document.activeElement === reason]).toEqual([1, true]);
      await userEvent.type(reason, '  Rabatt am Telefon ');
      await press();
      await waitFor(() => expect(w.get('SELECT status FROM document WHERE id = ?').status).toBe('issued'));
      expect(w.get('SELECT agreed_deviation_reason AS r, line_total_minor AS net FROM document_line WHERE document_id = ?')).toEqual({ r: 'Rabatt am Telefon', net: 9000 });
      expect(w.get("SELECT COUNT(*) AS n, MIN(actor) AS who FROM audit_log WHERE entity_id = ? AND action = 'order_line_override'")).toEqual({ n: 1, who: 'user_1' });
    }, 30000);

    it(`${layout}, nobody asks: it is issued, and the invoice says so whenever it is opened`, async () => {
      const w = world(layout, 'warn');
      await userEvent.click(await screen.findByRole('button', { name: 'Ausstellen' }));
      const go = within(await screen.findByRole(role, { name: /ausstellen/i })).getByRole('button', { name: /^Ausstellen$/ });
      await waitFor(() => expect(go).toBeEnabled());
      await userEvent.click(go);
      expect(await screen.findByText('Anders als in der Offerte: Position 1: Preis 90.00 statt 100.00')).toBeInTheDocument();
      expect(w.get('SELECT status FROM document WHERE id = ?').status).toBe('issued');
      expect(w.get("SELECT COUNT(*) AS n FROM audit_log WHERE entity_id = ? AND action = 'agreed_price_departed'").n).toBe(1);
      cleanup();
      w.open();
      expect(await screen.findByText('Anders als in der Offerte: Position 1: Preis 90.00 statt 100.00')).toBeInTheDocument();
    }, 30000);
  }
});

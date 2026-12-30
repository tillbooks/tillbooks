/**
 * A company without VAT issues a draft whose line still carries a VAT code, against the REAL engine: the confirm names the position, the
 * code and the day and says what to do, and nothing is issued. All names and figures are invented.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import DocumentsSurface from './index';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

// The root engine, loaded by NODE's own require (Node 22 requires ESM), not by vite, whose module
// order breaks an engine import cycle. `dist/` must be built first (`npx tsc -p tsconfig.json`).
const DIST = `${resolve(process.cwd(), '..', 'dist')}/`;
const nodeRequire = createRequire(`${DIST}probe.cjs`);
/* eslint-disable @typescript-eslint/no-explicit-any */
const { SqliteStore } = nodeRequire(`${DIST}core/store/sqlite-store.js`) as Record<string, any>;
const { sequenceIdGen } = nodeRequire(`${DIST}core/ids.js`) as Record<string, any>;
const { getAction } = nodeRequire(`${DIST}api/registry.js`) as Record<string, any>;
const { handleRest } = nodeRequire(`${DIST}api/rest.js`) as Record<string, any>;
/* eslint-enable @typescript-eslint/no-explicit-any */

type Row = Record<string, unknown>;

function setNow(iso: string) {
  vi.setSystemTime(new Date(iso));
}

/** One real engine, one workspace, MWST configured (effektiv, soll), one customer. */
function world() {
  const clock = { now: () => new Date().toISOString() };
  const deps = { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen(), actor: 'user_1' };
  const ws = getAction('create_workspace').run(deps, { name: 'Probe GmbH', idempotencyKey: 'ws' }) as Row;
  const workspaceId = ws.workspaceId as string;
  // Verkauf S1a (D232): this probe is about dates, not the issue preflight: the book issues as an existing one (the
  // U3 row generation 21 writes), so an invoice without a creditor profile still issues without a payment part.
  deps.store.db
    .prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'invoices.issue_without_payment_part', '\"allow\"', '2026-01-01T00:00:00.000Z', 'system')")
    .run(workspaceId);
  const run = (verb: string, input: Row) => handleRest(verb, { workspaceId, ...input }, deps) as RestResponse;
  const cfg = run('vat_configure', { method: 'none', timing: 'soll', registered: false, idempotencyKey: 'cfg' });
  if (cfg.body.ok !== true) throw new Error(`vat_configure: ${JSON.stringify(cfg.body)}`);
  if (run('vat_seed_defaults', { idempotencyKey: 'seed' }).body.ok !== true) throw new Error('vat_seed_defaults');
  const contact = run('create_contact', { partyRole: 'customer', name: 'Muster AG', idempotencyKey: 'ct' });
  if (contact.body.ok !== true) throw new Error(`create_contact: ${JSON.stringify(contact.body)}`);
  const calls: { verb: string; input: Row; body: Row }[] = [];
  const transport: Transport = async (verb, input) => {
    const res = handleRest(verb, { ...input, workspaceId }, deps) as RestResponse;
    calls.push({ verb, input, body: res.body as Row });
    return res;
  };
  const doc = (id: string) => (run('get_document', { documentId: id }).body as Row);
  const row = (id: string) =>
    deps.store.db.prepare('SELECT status, issue_date, tax_minor, total_minor FROM document WHERE id = ?').get(id) as Row;
  return { deps, workspaceId, run, transport, calls, doc, row, contactId: ((contact.body as Row).contact as Row).id as string };
}

function renderAt(transport: Transport, workspaceId: string, initial: string) {
  return render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={workspaceId}>
          <MemoryRouter initialEntries={[initial]}>
            <Routes>
              <Route path="/documents/*" element={<DocumentsSurface />} />
            </Routes>
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], shouldAdvanceTime: true });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('an invoice with VAT of a company that bears none', () => {
  it('is refused in words and stays a draft; without the code it goes out without VAT', async () => {
    setNow('2026-10-04T09:00:00.000Z');
    const w = world();
    const created = w.run('create_document', {
      type: 'invoice', contactId: w.contactId, currency: 'CHF',
      lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' }],
      idempotencyKey: 'vod',
    });
    const id = ((created.body as Row).document as Row).id as string;
    renderAt(w.transport, w.workspaceId, `/documents/${id}`);
    await screen.findByLabelText('Bezeichnung 1');
    await userEvent.click(await screen.findByRole('button', { name: 'Ausstellen' }));
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: /^Ausstellen/ }));
    expect(await within(dialog).findByText(/^Position 1 trägt den MWST-Code UST81, aber am 04\.10\.2026 ist die Firma nicht MWST-pflichtig\./)).toBeInTheDocument();
    expect(w.row(id).status).toBe('draft');

    const line = (w.doc(id).lines as Row[])[0]!;
    w.run('update_document', { documentId: id, patch: { lines: [{ id: line.id, description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'none' }] }, idempotencyKey: 'fix' });
    cleanup();
    renderAt(w.transport, w.workspaceId, `/documents/${id}`);
    await screen.findByLabelText('Bezeichnung 1');
    await userEvent.click(await screen.findByRole('button', { name: 'Ausstellen' }));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /^Ausstellen/ }));
    await waitFor(() => expect(w.row(id)).toMatchObject({ status: 'issued', total_minor: 10000, tax_minor: 0 }));
  });
});

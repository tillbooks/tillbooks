/**
 * Non-author critic, round 3, of `documents.agreed_price_differs` = `warn`: the same proposal in a person's `compact` list
 * (`attention.open_line`), real engine, every call through `handleRest`. Invented data only.
 * Report: docs/critics/agreed-price-warn-r3.md. Finding 1 needs a layout and was measured in Chromium.
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import { Attention } from '../Attention';
import { SuggestionsCard } from '../Uebersicht/SuggestionsCard';
import { parseVorschlaege } from './vorschlagView';

const DIST = `${resolve(process.cwd(), '..', 'dist')}/`;
const nodeRequire = createRequire(`${DIST}probe.cjs`);
/* eslint-disable @typescript-eslint/no-explicit-any */
const { SqliteStore } = nodeRequire(`${DIST}core/store/sqlite-store.js`) as Record<string, any>;
const { sequenceIdGen } = nodeRequire(`${DIST}core/ids.js`) as Record<string, any>;
const { getAction } = nodeRequire(`${DIST}api/registry.js`) as Record<string, any>;
const { handleRest } = nodeRequire(`${DIST}api/rest.js`) as Record<string, any>;
/* eslint-enable @typescript-eslint/no-explicit-any */
type Row = Record<string, unknown>;

/** Quoted 100.00, 50.00 and 30.00; the agent bills 90.00, 50.00 and 0.00 and proposes the issue. The person's line is `compact`. */
function world() {
  const clock = { now: () => new Date().toISOString() };
  const deps = { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen(), actor: 'studio' };
  const workspaceId = (getAction('create_workspace').run(deps, { name: 'Muster Haustechnik GmbH', idempotencyKey: 'ws' }) as Row).workspaceId as string;
  let seq = 0;
  const call = (name: string, input: Row, actor = 'studio'): Row => {
    const { body } = handleRest(name, { workspaceId, idempotencyKey: `k${(seq += 1)}`, ...input }, { ...deps, actor }) as { body: Row };
    if (body.ok !== true) throw new Error(`${name}: ${JSON.stringify(body)}`);
    return body;
  };
  const idOf = (body: Row) => (body.document as Row).id as string;
  call('vat_configure', { method: 'effektiv', timing: 'soll', registered: true });
  call('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
  const contactId = (call('create_contact', { partyRole: 'customer', name: 'Probe Halde AG' }).contact as Row).id;
  const line = (description: string, unitPriceMinor: number) => ({ description, quantityMilli: 1000, unitPriceMinor, taxCode: 'UST81' });
  const quoteId = idOf(call('quotes_create', { contactId, lines: [line('Montage', 10000), line('Fahrt', 5000), line('Material', 3000)] }));
  call('quotes_send', { quoteId });
  call('quotes_accept', { quoteId });
  const id = idOf(call('quotes_convert', { quoteId, to: 'invoice', target: 'invoice' }));
  const lines = call('get_document', { documentId: id }).lines as Row[];
  const op = (i: number, unitPriceMinor: number) => ({ op: 'line_set', lineId: lines[i]?.id, fields: { unitPriceMinor } });
  call('document_edit', { documentId: id, ops: [op(0, 9000), op(2, 0)] }, 'agent');
  call('issue_invoice', { invoiceId: id }, 'agent');
  call('prefs_set', { key: 'attention.open_line', value: 'compact' });
  const transport: Transport = async (name, input) => handleRest(name, { ...input, workspaceId }, deps) as RestResponse;
  const open = (where: 'attention' | 'card') => {
    const answer = parseVorschlaege(call('list_drafted_actions', { status: 'pending' }));
    return render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId={workspaceId}>
            <PrefsProvider>
              <MemoryRouter initialEntries={['/attention']}>
                {where === 'attention' ? <Attention /> : <SuggestionsCard load={{ state: 'ready', items: answer.items, batchMode: answer.batchMode, pendenzen: [] }} reload={() => {}} workspaceId={workspaceId} />}
              </MemoryRouter>
            </PrefsProvider>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
  };
  const status = () => (deps.store.db.prepare('SELECT status FROM document WHERE id = ?').get(id) as Row).status;
  return { open, status };
}

afterEach(cleanup);

const WORDS = 'Position 1: Preis 90.00 statt 100.00 Position 3: Preis 0.00 statt 30.00';
const isWords = (_: string, el: Element | null) => el?.matches('.pl-departs__words') === true && el.textContent?.trim() === WORDS;

/** The row once the person's choice has loaded: `.pl-line` is the compact line. */
const compactRow = () =>
  waitFor(() => {
    const row = screen.getByText(isWords).closest('article') as HTMLElement;
    expect(row.querySelector('.pl-line')).not.toBeNull();
    return row;
  }, { timeout: 5000 });

describe('an agent\'s invoice at another price in the compact list', () => {
  for (const where of ['attention', 'card'] as const) {
    it(`${where}: one click on the closed row issues it`, async () => {
      const w = world();
      w.open(where);
      const row = await compactRow();
      await userEvent.click(within(row).getByRole('button', { name: /^Freigeben/ }));
      await waitFor(() => expect(w.status()).toBe('issued'));
    }, 30000);

    // Finding 2, repaired: the words stand under the row, outside the line whose columns are cut, once, also when it is open.
    it(`${where}: every line at another price stands under the row, outside its cut columns`, async () => {
      world().open(where);
      const row = await compactRow();
      expect(within(row).getByText(isWords).closest('.pl-line')).toBeNull();
      await userEvent.click(within(row).getByText('Probe Halde AG'));
      await waitFor(() => expect(row).toHaveAttribute('data-open'));
      expect(within(row).getAllByText(/Position 3: Preis 0\.00 statt 30\.00/)).toHaveLength(1);
    }, 30000);
  }
});

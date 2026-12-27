/**
 * Non-author critic, round 4, of `documents.agreed_price_differs` = `warn`: the line of its own under the row, real engine,
 * every call through `handleRest`. Invented data only. Report: docs/critics/agreed-price-warn-r4.md. Widths were measured
 * in Chromium. The four about the description were `it.fails` in round 4 and hold since.
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import { cleanup, render, waitFor, within } from '@testing-library/react';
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

/** Six lines quoted at 100.00; the agent bills 90.01 to 90.06 and proposes the issue. */
function world(line: 'full' | 'compact') {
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
  const item = (description: string, unitPriceMinor: number) => ({ description, quantityMilli: 1000, unitPriceMinor, taxCode: 'UST81' });
  const quoteId = idOf(call('quotes_create', { contactId, lines: [1, 2, 3, 4, 5, 6].map((n) => item(`Arbeit ${n}`, 10000)) }));
  call('quotes_send', { quoteId });
  call('quotes_accept', { quoteId });
  const id = idOf(call('quotes_convert', { quoteId, to: 'invoice', target: 'invoice' }));
  const lines = call('get_document', { documentId: id }).lines as Row[];
  call('document_edit', { documentId: id, ops: lines.map((l, i) => ({ op: 'line_set', lineId: l.id, fields: { unitPriceMinor: 9001 + i } })) }, 'agent');
  call('issue_invoice', { invoiceId: id }, 'agent');
  call('prefs_set', { key: 'attention.open_line', value: line });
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
  return { open };
}

afterEach(cleanup);

const at = (n: number) => `Position ${n}: Preis 90.0${n} statt 100.00`;

for (const line of ['full', 'compact'] as const) {
  for (const where of ['attention', 'card'] as const) {
    describe(`${line} line, ${where}`, () => {
      const row = async () => {
        world(line).open(where);
        return waitFor(() => {
          const el = document.querySelector('.pl-departs__words')?.closest('article') as HTMLElement;
          expect(el.querySelector(line === 'full' ? '.bz-row' : '.pl-line')).not.toBeNull();
          return el;
        }, { timeout: 5000 });
      };
      const words = (el: HTMLElement) => el.querySelector('.pl-departs__words')?.textContent?.trim();

      it('names the first four and how many more, and every one when open', async () => {
        const el = await row();
        expect(words(el)).toBe(`${[1, 2, 3, 4].map(at).join(' ')} (+2)`);
        await userEvent.click(within(el).getAllByText('Probe Halde AG')[0] as HTMLElement);
        await waitFor(() => expect(words(el)).toBe([1, 2, 3, 4, 5, 6].map(at).join(' ')));
      }, 30000);

      // Finding 2 (LOW): a screen reader meets Freigeben before the words, and nothing ties them together.
      it('Freigeben is described by what departs', async () => {
        const el = await row();
        expect(within(el).getByRole('button', { name: /^Freigeben/ })).toHaveAccessibleDescription(/statt 100\.00/);
      }, 30000);
    });
  }
}

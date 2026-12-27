/**
 * Non-author critic, round 2, of `documents.agreed_price_differs` = `warn`: an agent lowers two prices of an invoice made
 * from a quote and proposes its issue. What the person reads in the three places that approve it, real engine, every call
 * through `handleRest`. Invented data only. Report: docs/critics/agreed-price-warn-r2.md.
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
import { Agent } from './index';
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

/** Quoted 100.00, 50.00 and 30.00; the agent bills 90.00, 50.00 and 0.00 and proposes the issue. */
function world(verb: 'issue_invoice' | 'transition_document' = 'issue_invoice') {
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
  call(verb, verb === 'issue_invoice' ? { invoiceId: id } : { documentId: id, to: 'issued' }, 'agent');
  const transport: Transport = async (name, input) => handleRest(name, { ...input, workspaceId }, deps) as RestResponse;
  const open = (where: 'agent' | 'attention' | 'card') => {
    const answer = parseVorschlaege(call('list_drafted_actions', { status: 'pending' }));
    return render(
      <TillClientProvider client={new TillClient(transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId={workspaceId}>
            <PrefsProvider>
              <MemoryRouter initialEntries={[where === 'agent' ? '/agent?tab=vorschlaege' : '/attention']}>
                {where === 'agent' ? <Agent /> : where === 'attention' ? <Attention /> : <SuggestionsCard load={{ state: 'ready', items: answer.items, batchMode: answer.batchMode, pendenzen: [] }} reload={() => {}} workspaceId={workspaceId} />}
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

const FIRST = 'Position 1: Preis 90.00 statt 100.00';
const SECOND = 'Position 3: Preis 0.00 statt 30.00';

describe('the words a person can read before approving an agent\'s invoice at another price', () => {
  for (const verb of ['issue_invoice', 'transition_document'] as const) {
    it(`${verb}, the Agent page: the detail that holds the approval names both lines`, async () => {
      world(verb).open('agent');
      await userEvent.click((await screen.findAllByText('Probe Halde AG'))[0] as HTMLElement);
      const detail = await waitFor(() => {
        const el = document.querySelector('.vdet');
        expect(el).not.toBeNull();
        return el as HTMLElement;
      });
      expect(within(detail).getAllByText('Anders als in der Offerte')).toHaveLength(2);
      expect(detail).toHaveTextContent(FIRST);
      expect(detail).toHaveTextContent(SECOND);
    }, 30000);

    for (const where of ['attention', 'card'] as const) {
      it(`${verb}, ${where}: both lines are on the row, closed and opened`, async () => {
        world(verb).open(where);
        const row = (await screen.findByText((_, el) => el?.matches('.pl-departs__words') === true && el.textContent?.trim() === `${FIRST} ${SECOND}`)).closest('article') as HTMLElement;
        await userEvent.click(within(row).getAllByText('Probe Halde AG')[0] as HTMLElement);
        await waitFor(() => expect(row).toHaveTextContent(SECOND));
      }, 30000);

      // Finding 1. The cell is cut to its width (jsdom has no layout): in a browser 304 px at 1440, 198 px at 1280, 252 px on a phone.
      it(`${verb}, ${where}: the row leads with the price that differs, so a cut cell still says it (finding 1)`, async () => {
        world(verb).open(where);
        const words = (await screen.findByText(new RegExp(FIRST))).textContent ?? '';
        expect(words.indexOf('statt 100.00') + 'statt 100.00'.length).toBeLessThanOrEqual(FIRST.length);
      }, 30000);
    }
  }

  // Finding 1: one click on the row issues it, no question, whatever of the words was cut.
  it('Pendenzen approves from the closed row with one click', async () => {
    const w = world();
    w.open('attention');
    const row = (await screen.findByText(new RegExp(FIRST))).closest('article') as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: /^Freigeben/ }));
    await waitFor(() => expect(w.status()).toBe('issued'));
  }, 30000);
});

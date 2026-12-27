/**
 * D00 US-D00.54: the «Stammdaten geändert» badge. It shows only when the engine lists a change, takes the
 * takeable ones through `document_item_changes_apply` with the version the read answered, and names a refusal.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { ItemChangesHint } from './ItemChangesHint';

type Canned = Record<string, RestResponse | ((input: Record<string, unknown>) => RestResponse)>;

function fakeTransport(canned: Canned): Transport {
  return async (action, input) => {
    const entry = canned[action];
    if (entry === undefined) return { status: 404, body: { ok: false, error: 'unknown_action' } };
    return typeof entry === 'function' ? entry(input) : entry;
  };
}

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });

function renderHint(canned: Canned, onApplied = vi.fn()) {
  const client = new TillClient(fakeTransport(canned));
  render(
    <TillClientProvider client={client}>
      <I18nProvider>
        <ItemChangesHint workspaceId="ws_test" documentId="doc_1" currency="CHF" revision={0} waiting={false} beginTake={() => true} endTake={() => undefined} onApplied={onApplied} />
      </I18nProvider>
    </TillClientProvider>,
  );
  return onApplied;
}

const PRICE_CHANGE = { lineId: 'l1', position: 1, field: 'unitPriceMinor', from: 12000, to: 13000, blocked: null };

describe('ItemChangesHint (US-D00.54)', () => {
  it('shows nothing when the engine lists no change', async () => {
    const read = vi.fn(() => ok({ version: 'v1', mode: 'hint', apply: 'manual', changes: [] }));
    renderHint({ document_item_changes: read });
    await waitFor(() => expect(read).toHaveBeenCalled());
    // The badge is found by its own element, not by role: a `status` role query reads as a loading check.
    expect(document.querySelector('.documents-item-changes')).toBeNull();
  });

  it('takes the change with the version it read and hands the applied values back', async () => {
    let sent: Record<string, unknown> | null = null;
    const onApplied = renderHint({
      document_item_changes: ok({ version: 'v1', mode: 'hint', apply: 'manual', changes: [PRICE_CHANGE] }),
      document_item_changes_apply: (input) => {
        sent = input;
        return ok({ applied: [{ lineId: 'l1', position: 1, field: 'unitPriceMinor', from: 12000, to: 13000 }], version: 'v2' });
      },
    });
    const take = await screen.findByRole('button');
    await userEvent.click(take);
    await waitFor(() => expect(onApplied).toHaveBeenCalledWith([{ lineId: 'l1', position: 1, field: 'unitPriceMinor', from: 12000, to: 13000 }], []));
    expect(sent).toMatchObject({ documentId: 'doc_1', version: 'v1', positions: [1] });
  });

  it('offers no take for a blocked change and names a refusal', async () => {
    renderHint({
      document_item_changes: ok({ version: 'v1', mode: 'hint', apply: 'manual', changes: [{ ...PRICE_CHANGE, to: null, blocked: 'currency_mismatch' }] }),
    });
    await waitFor(() => expect(document.querySelector('.documents-item-changes')).not.toBeNull());
    expect(screen.queryByRole('button')).toBeNull();
  });

  it.each(['manual', 'auto'])('a draft that moved is refused, the refusal is shown and the badge reads again once, apply %s', async (apply) => {
    const read = vi.fn(() => ok({ version: `v${read.mock.calls.length}`, mode: 'hint', apply, changes: [PRICE_CHANGE] }));
    const onApplied = renderHint({
      document_item_changes: read,
      document_item_changes_apply: { status: 409, body: { ok: false, error: 'draft_changed' } },
    });
    // auto takes by itself, and never again by itself once it was refused: the badge stays for the person.
    if (apply === 'manual') await userEvent.click(await screen.findByRole('button'));
    await waitFor(() => expect(screen.getAllByRole('alert').length).toBeGreaterThan(0));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole('button', { name: /übernehmen/i })).toBeEnabled();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(read).toHaveBeenCalledTimes(2);
    expect(onApplied).not.toHaveBeenCalled();
  });

  it('G1 re-cut: a line blocked unit_factor_changed gets one re-stamp icon button that re-stamps that line only', async () => {
    let sent: Record<string, unknown> | null = null;
    const onApplied = renderHint({
      document_item_changes: ok({
        version: 'v1',
        mode: 'hint',
        apply: 'manual',
        changes: [{ ...PRICE_CHANGE, to: null, blocked: 'unit_factor_changed', restamp: { unit: 'box', unitNum: 10, unitDen: 1, priceMinor: 1000 } }],
      }),
      document_item_changes_apply: (input) => {
        sent = input;
        return ok({ applied: [], restamped: [{ lineId: 'l1', position: 1, unit: 'box', unitNum: 10, unitDen: 1, from: 12000, to: 1000 }], version: 'v2' });
      },
    });
    // Found by its words (the accessible name), never by a status role.
    const restamp = await screen.findByRole('button', { name: 'Neuen Faktor übernehmen' });
    expect(screen.getAllByRole('button')).toHaveLength(1);
    await userEvent.click(restamp);
    await waitFor(() => expect(onApplied).toHaveBeenCalled());
    expect(sent).toMatchObject({ documentId: 'doc_1', version: 'v1', positions: [], restamp: [1] });
    // G1 code critic r4: the re-stamped line goes back to the editor, so its next save sends the new stamp.
    expect(onApplied).toHaveBeenCalledWith([], [{ lineId: 'l1', position: 1, unit: 'box', unitNum: 10, unitDen: 1, from: 12000, to: 1000 }]);
  });
});

/**
 * The journal list's currency context: what a row's total is denominated IN, and what the books hold.
 *
 * THE DEFECT THIS EXISTS FOR. `list_journal`'s `total` is `SUM(debit_minor)`, the TRANSACTION
 * amount, and the read model sent no currency beside it, so this column rendered every figure under
 * a hardcoded `CHF`: a EUR entry appeared as francs it was never worth. The surface carried a
 * written KNOWN GAP instead of a workaround, because the two workarounds available to a client
 * (guess the currency, or fire a `get_entry` per row and convert) are the client inventing money.
 * The page says the books' currency once, in the head, and a foreign booking its own beside the figure.
 * The engine now sends `currency`, and `baseTotal` / `fxRate` / `baseCurrency` where a conversion
 * really happened, so the gap closes at the read model and the comment is gone.
 *
 * Every entry body comes from `journal-list-fx.fixture.json`, pinned arm by arm to the live
 * `list_journal` by `test/ledger/journal-list-fx-fixture.test.mjs`. Nothing in this file types a
 * response shape by hand: four Studio defects in this repo shipped from a key the engine never sent.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { axe } from 'jest-axe';

import Journal from './index';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import { neverSettles, watchReads } from '../../test-transport';
import { summaryOf } from './journal-answer.fixture';
import { listedBaseTotal } from './money';
import type { JournalEntry } from './types';
import fx from './journal-list-fx.fixture.json';

type Canned = Record<string, RestResponse>;

const ok = (data: Record<string, unknown> = {}): RestResponse => ({ status: 200, body: { ok: true, ...data } });
const reject = (error: string, status = 422): RestResponse => ({ status, body: { ok: false, error } });

function fakeTransport(canned: Canned): Transport {
  return async (action) => canned[action] ?? { status: 404, body: { ok: false, error: 'unknown_action' } };
}

function tree(client: TillClient, locale: 'en' | 'de-CH' = 'en') {
  return (
    <TillClientProvider client={client}>
      <I18nProvider initialLocale={locale}>
        <WorkspaceProvider initialId="ws_test">
          <MemoryRouter>
            <Journal />
          </MemoryRouter>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
}

function renderList(canned: Canned, locale: 'en' | 'de-CH' = 'en') {
  return render(tree(new TillClient(fakeTransport(canned)), locale));
}

/** Every arm the engine can send, in one list, which is how a real mixed-currency ledger reads. */
const POSTED = [fx.postedForeign, fx.postedBase, fx.postedPegged, fx.postedRounding] as unknown as JournalEntry[];
const DRAFTS = [fx.draft, fx.emptyDraft, fx.foreignUnposted] as unknown as JournalEntry[];
const MIXED = (): Canned => ({ journal_summary: { status: 200, body: summaryOf(POSTED) }, list_journal: ok({ entries: DRAFTS }) });

async function amountOf(entry: { id: string }): Promise<string> {
  await waitFor(() => expect(document.querySelector(`[data-entry="${entry.id}"]`)).not.toBeNull());
  return document.querySelector(`[data-entry="${entry.id}"] .jl-c--amount`)?.textContent ?? '';
}

describe('Journal list, currency context', () => {
  it('LOADING: shows the skeleton only once the journal read is genuinely in flight', async () => {
    const transport = watchReads(neverSettles);
    render(tree(new TillClient(transport)));
    // `loading` is the INITIAL state, so the skeleton is on screen before any effect fires: without
    // waiting for the read this could not tell a load in flight from a load that never started.
    await transport.started('journal_summary');
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByText(/CHF|EUR|USD/)).not.toBeInTheDocument();
  });

  it('EMPTY: an empty period shows no figures and no stray currency labels', async () => {
    renderList({ journal_summary: { status: 200, body: summaryOf() }, list_journal: ok({ entries: [] }) });
    expect(await screen.findByRole('heading', { name: /^No entries in / })).toBeInTheDocument();
    expect(screen.queryByText(/CHF|EUR|USD/)).not.toBeInTheDocument();
  });

  it('ERROR: a failed read says so and shows no figures', async () => {
    renderList({ journal_summary: reject('invalid_input'), list_journal: ok({ entries: [] }) });
    expect(await screen.findByRole('alert')).toHaveTextContent('The journal could not be loaded.');
    expect(document.querySelector('.jl-c--amount')).toBeNull();
  });

  it('DENIED: a refused list shows the permission state, never a row and nothing to press', async () => {
    renderList({ journal_summary: { status: 403, body: { ok: false, error: 'permission_denied', capability: 'read_books' } }, list_journal: reject('permission_denied', 403) });
    expect(await screen.findByRole('note')).toHaveTextContent('No accessThis needs the “Read the books and reports” permission.');
    expect(document.querySelector('.jl-row')).toBeNull();
    expect(screen.queryByRole('button', { name: 'New entry' })).toBeNull();
  });

  it('says the books currency once, in the head, and a foreign amount before the figure the ledger holds', async () => {
    renderList(MIXED());
    // The defect, precisely: this row once read "CHF 1'621.50" for EUR 1'621.50.
    expect(await amountOf(fx.postedForeign)).toBe("EUR 1'621.501'526.16");
    expect(await amountOf(fx.postedBase)).toBe("1'500.00");
    expect(screen.getByRole('button', { name: 'Amount CHF' })).toBeInTheDocument();
  });

  it('NEVER multiplies the rate out: the printed francs are the ledger figure, not total x rate', async () => {
    renderList(MIXED());
    // GBP 1.00 at 1.005. The ledger converts in exact scaled integers, rounds half away from zero, and posts 1.01;
    // `100 * 1.005` in binary floating point is 100.49999999999999 and rounds DOWN to 1.00.
    expect(fx.postedRounding.baseTotal).toBe(101);
    expect(Math.round(fx.postedRounding.total * Number(fx.postedRounding.fxRate))).toBe(100);
    expect(await amountOf(fx.postedRounding)).toBe('GBP 1.001.01');
    expect(typeof listedBaseTotal(fx.postedRounding as unknown as JournalEntry)?.fxRate).toBe('string');
  });

  it('a FOREIGN booking with nothing posted says its own currency, never a bare figure under the head', async () => {
    renderList(MIXED());
    expect(fx.foreignUnposted.baseCurrency).toBe('EUR');
    expect(fx.foreignUnposted.baseTotal).toBeNull();
    expect(await amountOf(fx.foreignUnposted)).toBe('CHF 42.00');
  });

  it('still shows the foreign figure at parity, where the two coincide', async () => {
    renderList(MIXED());
    expect(fx.postedPegged.fxRate).toBe('1');
    expect(await amountOf(fx.postedPegged)).toBe('USD 70.0070.00');
  });

  it('renders NO money at all for an entry with no lines, rather than a zero', async () => {
    renderList(MIXED());
    expect(fx.emptyDraft.currency).toBeNull();
    expect(await amountOf(fx.emptyDraft)).toBe('');
  });

  it('has no accessibility finding, in de-CH', async () => {
    const { container } = renderList(MIXED(), 'de-CH');
    await amountOf(fx.postedForeign);
    expect(container.textContent).not.toContain('\u00df');
    expect(await axe(container, { rules: { region: { enabled: false }, 'page-has-heading-one': { enabled: false } } })).toHaveNoViolations();
  });
});

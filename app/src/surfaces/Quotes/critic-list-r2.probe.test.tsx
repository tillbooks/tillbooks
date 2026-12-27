/** Critic r2 on the lists of offers and documents: real engine, real components. Invented data only. */
import { readFileSync } from 'node:fs';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { CapabilitiesProvider } from '../../lib/CapabilitiesProvider';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider, PrefsStore } from '../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import { Documents } from '../Documents/Documents';
import { engineBook, type EngineBook, type Row } from '../Documents/page/draftHarness';
import { Quotes } from './Quotes';

const css = readFileSync('src/components/TableList/narrowList.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

function show(b: EngineBook, page: 'offers' | 'documents') {
  return render(
    <TillClientProvider client={new TillClient(b.transport)}>
      <I18nProvider>
        <MemoryRouter>
          <WorkspaceProvider initialId={b.workspaceId}>
            <PrefsProvider store={new PrefsStore(null, null, { useCache: false })}>
              <CapabilitiesProvider>{page === 'offers' ? <Quotes /> : <Documents />}</CapabilitiesProvider>
            </PrefsProvider>
          </WorkspaceProvider>
        </MemoryRouter>
      </I18nProvider>
    </TillClientProvider>,
  );
}

/** An offer in euro, sent. */
function euroOffer(b: EngineBook): string {
  const line = { description: 'Konzept', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' };
  const quoteId = (b.must('quotes_create', { contactId: b.contactId, currency: 'EUR', validUntil: '2099-12-31', lines: [line] }).document as Row).id as string;
  b.must('quotes_send', { quoteId });
  return (b.must('quotes_get', { quoteId }).document as Row).number as string;
}

/** A phone: the window is 390 px, the list 358 px. */
beforeEach(() => {
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: /max-width: 7\d\dpx/.test(query), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return { width: this.matches('.narrow-list') ? 358 : 0, height: 0, top: 0, bottom: 0, left: 0, right: 0, x: 0, y: 0 } as DOMRect;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const totalOf = async (number: string) => ((await screen.findByText(number)).closest('tr') as HTMLElement).querySelector('[data-col="total"]')?.textContent ?? '';

describe('round 2, repaired', () => {
  // jsdom scrolls nothing. Chrome 159, 840 documents, the bar dragged a quarter down: row 559 instead of row 218. The box that
  // holds the container query makes the browser's scroll anchoring follow the empty space of the rows that are not drawn.
  it('M1: the box of a long list does not pull the page along when it is scrolled fast', () => {
    const box = /\.narrow-list\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(/container-type/.test(box) && !/overflow-anchor:\s*none/.test(box)).toBe(false);
  });

  it('M2: on a phone, where no head stands over it, an offer in euro says its currency', async () => {
    const b = engineBook();
    const number = euroOffer(b);
    show(b, 'offers');
    const total = await totalOf(number);
    await waitFor(() => expect(document.querySelector('.narrow-list--lines.narrow-list--phone')).not.toBeNull());
    expect(css).toMatch(/\.narrow-list--phone\.narrow-list--lines [^{]*> thead\s*\{\s*display: none/);
    expect(total).toMatch(/EUR/);
  }, 20000);

  it('M2: the same in Belege', async () => {
    const b = engineBook();
    const number = euroOffer(b);
    show(b, 'documents');
    expect(await totalOf(number)).toMatch(/EUR/);
  }, 20000);

  it('M2: and says that it is net, as the same offer does in Belege', async () => {
    const b = engineBook();
    const number = euroOffer(b);
    show(b, 'offers');
    expect(await totalOf(number)).toMatch(/netto/i);
  }, 20000);

  it('L2: the way back after «clear all» is there on a phone too', async () => {
    localStorage.setItem('till.head.quotes', JSON.stringify({ filters: { customer: 'Muster' }, sort: null }));
    const b = engineBook();
    const number = euroOffer(b);
    show(b, 'offers');
    await screen.findByText(number);
    const strip = document.querySelector('.hf-strip') as HTMLElement;
    expect(strip).not.toBeNull();
    await userEvent.click(strip.querySelector('.hf-tools button') as HTMLElement);
    await waitFor(() => expect(localStorage.getItem('till.head.quotes')).toBeNull());
    expect(document.querySelector('.hf-strip .hf-tools button')).not.toBeNull();
  }, 20000);
});

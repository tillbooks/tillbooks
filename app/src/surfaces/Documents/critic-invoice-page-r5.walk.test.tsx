/**
 * Critic round 5: a walk over the popup of Ausstellen, with its own oracle. A person types into it, closes it, opens it
 * again, chooses another customer, presses; the answers come late, in any order, or are refused; an agent writes.
 * `R5_FROM`, `R5_COUNT`, `R5_ACTS`; `R5_KNOWN=1` counts the open findings as faults, too. Invented data only.
 */
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkspaceProvider } from '../../app/workspace';
import { I18nProvider } from '../../i18n';
import { TillClient } from '../../lib/client';
import { TillClientProvider } from '../../lib/client-context';
import { PrefsProvider } from '../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../lib/settings-index';
import { allowConsole } from '../../test-console';
import DocumentsSurface from './index';
import { engineBook } from './page/draftHarness';

const FROM = Number(process.env.R5_FROM ?? 1);
const COUNT = Number(process.env.R5_COUNT ?? 3);
const ACTS = Number(process.env.R5_ACTS ?? 14);
const KNOWN = process.env.R5_KNOWN !== undefined;

afterEach(() => {
  cleanup();
  resetSettingsCatalogForTests();
  localStorage.clear();
  sessionStorage.clear();
});

const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const sleep = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
const $ = (sel: string) => document.querySelector<HTMLElement>(sel);
const $$ = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)];
const F = (key: string) => $(`[data-field="${key}"]`) as HTMLInputElement | null;
const minor = (text: string) => Math.round(Number(text.replace(/[^\d.-]/g, '')) * 100);
const SAVES = ['update_company_profile', 'set_creditor_profile', 'update_contact', 'issue_invoice', 'document_edit', 'document_sheet'];

async function walk(seed: number): Promise<string[]> {
  const r = rng(seed * 6007);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const book = engineBook();
  book.must('create_contact', { partyRole: 'customer', name: 'Beispiel Gastro GmbH', ...(r() < 0.5 ? { address: { street: 'Beispielgasse', houseNo: '3', zip: '3000', city: 'Bern', country: 'CH' } } : {}) });
  if (r() < 0.5) book.must('set_creditor_profile', { iban: 'CH9300762011623852957', creditorName: 'Muster Haustechnik GmbH', address: { street: 'Musterweg', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' } });
  if (r() < 0.4) book.must('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow' });
  if (r() < 0.3) book.must('settings_set', { key: 'invoices.issue_without_vat_number', value: 'refuse' });
  const id = book.draft([{ description: 'Montage', quantityMilli: 3000, unitPriceMinor: 10000, taxCode: 'UST81' }, { description: 'Fahrt', quantityMilli: 1000, unitPriceMinor: 8000, taxCode: 'UST81' }]);
  const log: string[] = [];
  const said: string[] = [];
  const known: string[] = [];
  const bad = (what: string) => said.push(`seed ${seed}: ${what}\n   ${log.join(' | ')}`);
  let out = 0;
  let last = Date.now();
  let slow = false;
  const held: (() => void)[] = [];
  const failed: string[] = [];
  const transport: typeof book.transport = async (verb, input, ...rest) => {
    out++;
    last = Date.now();
    const res = await (book.transport as (...a: unknown[]) => ReturnType<typeof book.transport>)(verb, input, ...rest);
    if (['update_company_profile', 'set_creditor_profile', 'update_contact', 'issue_invoice'].includes(verb) && (res.body as { ok: boolean }).ok !== true) failed.push(`${verb}:${(res.body as { error?: string }).error}`);
    if (slow && SAVES.includes(verb)) await new Promise<void>((go) => held.push(go));
    else await new Promise((go) => setTimeout(go, r() < 0.3 ? 6 : 0));
    out--;
    last = Date.now();
    return res;
  };
  const router = createMemoryRouter([{ path: '/documents/*', element: <DocumentsSurface /> }, { path: '/away', element: <p data-away>away</p> }], { initialEntries: [`/documents/${id}`] });
  const view = render(
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={book.workspaceId}>
          <PrefsProvider>
            <RouterProvider router={router} />
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>,
  );
  const quiet = async (ms = 24) => {
    const t0 = Date.now();
    do await sleep(6);
    while ((out > held.length || Date.now() - last < ms) && Date.now() - t0 < 6000);
  };
  const settle = async () => {
    slow = false;
    for (let i = 0; i < 40; i++) {
      while (held.length > 0) held.shift()?.();
      await quiet(12);
      if (held.length === 0 && out === 0) break;
    }
  };
  for (let i = 0; i < 100 && $('.beleg-facts') === null; i++) await sleep(12);
  await quiet();

  /** What was typed for the press, by place; it leaves here when the person drops it or the owner has it. */
  const want = new Map<string, string>();
  /** The press of the popup that nobody took back: what stood on screen then. */
  let armed: { total: string; vat: string | null; quiet: boolean } | null = null;
  const status = () => book.read(id).document.status;
  const own = () => book.must('get_company_profile').profile as Record<string, unknown> & { creditorAddress?: Record<string, unknown> | null };
  const address = (cid: string) => ((book.must('get_contact', { contactId: cid }).contact as { address?: Record<string, unknown> | null }).address ?? {}) as Record<string, unknown>;
  const holds = (key: string, text: string): boolean => {
    const [, f, cid] = key.split(':') as [string, string, string | undefined];
    const same = (v: unknown) => String(v ?? '').trim() === text.trim();
    if (f === 'vatNumber') return String(own().mwstNo ?? '').replace(/\D/g, '') === text.replace(/\D/g, '');
    if (f === 'iban') return String(own().creditorIban ?? '').replace(/\s/g, '') === text.replace(/\s/g, '');
    if (cid !== undefined) return same(address(cid)[{ customerStreet: 'street', customerHouseNo: 'houseNo', customerZip: 'zip', customerCity: 'city', customerCountry: 'country' }[f] as string]);
    if (f === 'creditorName') return same(own().creditorName);
    return same((own().creditorAddress ?? {})[{ creditorStreet: 'street', creditorBuildingNo: 'buildingNo', creditorZip: 'zip', creditorTown: 'town', creditorCountry: 'country' }[f] as string]);
  };
  const popup = () => $('.beleg-issue');
  const main = () => $('.beleg-main') as HTMLButtonElement | null;
  const chip = () => $$('button').find((b) => /nicht gespeichert$/.test(b.textContent ?? '')) ?? null;
  const words = () => $$('[role="alert"]').map((x) => x.textContent ?? '').filter((x) => x.trim() !== '');
  /** Issued only by a press that still counts, with what stood there. */
  const judge = (when: string): boolean => {
    if (status() === 'draft') return false;
    const d = book.read(id).document as unknown as { totalMinor: number };
    if (armed === null) (KNOWN ? bad : (w: string) => known.push(w))(`K1 ${when}: issued, and the last press was taken back`);
    else if (minor(armed.total) !== d.totalMinor) bad(`${when}: issued ${d.totalMinor}, the screen said ${armed.total}`);
    return true;
  };
  const DATA: Record<string, readonly string[]> = {
    vatNumber: ['CHE-123.456.788', 'che123456788', '123', 'CHE-123.456.788 TVA'],
    iban: ['CH9300762011623852957', 'CH93 0076 2011 6238 5295 7', 'CH00'],
    creditorStreet: ['Musterweg'], creditorBuildingNo: ['1'], creditorZip: ['8000'], creditorTown: ['Zürich'],
    customerStreet: ['Bahnhofstrasse'], customerHouseNo: ['12'], customerZip: ['3000'], customerCity: ['Bern'], customerCountry: ['CH', 'Schweiz'],
  };
  const put = (el: HTMLInputElement, text: string) => {
    const began = el.dataset.field?.includes('Country') === true ? 'CH' : '';
    act(() => el.focus());
    fireEvent.change(el, { target: { value: text } });
    act(() => el.blur());
    // What stood there already is no entry (the country begins with CH).
    if (text !== began) want.set(el.dataset.field as string, text);
    else want.delete(el.dataset.field as string);
  };
  const fields = () => $$('.beleg-issue input[data-field^="press:"]') as HTMLInputElement[];
  const acts: Record<string, () => Promise<void>> = {
    open: async () => {
      if (popup() !== null || main() === null) return;
      fireEvent.click(main() as HTMLElement);
      await (slow ? sleep(8) : quiet());
      log.push(`open ${popup() !== null}`);
    },
    one: async () => {
      const el = pick(fields());
      if (el === undefined || el.disabled || el.readOnly) return;
      const f = (el.dataset.field as string).split(':')[1] as string;
      const text = pick(DATA[f] ?? ['x']);
      put(el, text);
      log.push(`${f}=${text}`);
    },
    all: async () => {
      const wrong = r() < 0.2;
      let k = 0;
      for (const el of fields()) {
        const f = (el.dataset.field as string).split(':')[1] as string;
        if (DATA[f] === undefined || el.disabled || el.readOnly) continue;
        k++;
        put(F(el.dataset.field as string) as HTMLInputElement, wrong ? pick(DATA[f] as string[]) : (DATA[f]?.[0] as string));
      }
      if (k > 0) log.push(`all ${k}${wrong ? ' at random' : ''}`);
    },
    escape: async () => {
      if (popup() === null) return;
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      await sleep(4);
      if (popup() === null) {
        // After the call of the issue went out nothing can be taken back.
        if (armed !== null && status() === 'draft' && !book.asked.some((a) => a.verb === 'issue_invoice' && out > 0)) armed = null;
        log.push('escape');
      }
    },
    press: async () => {
      const b = [...(popup()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((x) => x.textContent === 'Ausstellen');
      if (b === undefined || b.disabled) return;
      const total = $('.beleg-lt.is-total .t-money')?.textContent ?? '';
      const before = failed.length;
      armed = { total, vat: F('press:vatNumber')?.value ?? null, quiet: !slow };
      const askedNow = book.asked.length;
      act(() => b.focus());
      fireEvent.click(b);
      log.push(`press${slow ? ' slow' : ''}`);
      if (slow) return void (await sleep(8));
      await quiet(40);
      if (status() !== 'draft') return;
      // Nothing was issued: the page says why, in words, where the person looks.
      const verbs = book.asked.slice(askedNow).map((a) => a.verb).filter((v) => SAVES.includes(v));
      // The chip in the head that names what stands in the way counts, too (an agent added a line without a price).
      if (words().length === 0 && !$$('.beleg-page button').some((b) => /ohne Preis$|nicht gespeichert$/.test(b.textContent ?? ''))) (popup() === null && verbs.includes('set_creditor_profile') && !KNOWN ? (w: string) => known.push(w) : bad)(`K2 pressed, nothing issued and no word (popup ${popup() !== null}; ${verbs.join(',')}; ${failed.slice(before).join()})`);
      armed = null;
    },
    again: async () => {
      // Pressed over a slow line, taken back, opened again only to look.
      if (popup() === null) await acts.open?.();
      if (popup() === null || slow) return;
      await acts.all?.();
      slow = true;
      await acts.press?.();
      await acts.escape?.();
      if (popup() === null) await acts.open?.();
      await acts.settle?.();
    },
    slow: async () => {
      slow = true;
      log.push('slow');
    },
    settle: async () => {
      if (!slow && held.length === 0) return;
      await settle();
      log.push('answered');
      judge('answered');
      if (status() === 'draft') armed = null;
    },
    customer: async () => {
      const b = F('customer') as unknown as HTMLButtonElement | null;
      if (b === null || b.disabled || $('.beleg-doc')?.hasAttribute('inert') === true) return;
      if (popup() !== null) armed = null;
      fireEvent.pointerDown(b);
      fireEvent.click(b);
      await sleep(3);
      const name = pick(['Muster AG', 'Beispiel Gastro']);
      const o = $$('.beleg-pick [role="option"]').find((x) => x.textContent?.startsWith(name));
      if (o === undefined) return;
      fireEvent.pointerDown(o);
      fireEvent.click(o);
      log.push(`customer ${name}`);
      await (slow ? sleep(8) : quiet());
    },
    agent: async () => {
      if (status() !== 'draft') return;
      const l = pick(book.read(id).lines);
      const how = pick(['qty', 'open', 'novat', 'vat']);
      try {
        book.other(id, how === 'qty' ? [{ op: 'line_set', lineId: l?.id, fields: { quantityMilli: 1000 * (1 + Math.floor(r() * 9)) } }] : how === 'open' ? [{ op: 'line_add', ref: 'x', line: { description: 'Agent', taxCode: 'UST81' } }] : book.read(id).lines.map((x) => ({ op: 'line_set', lineId: x.id, fields: { taxCode: how === 'vat' ? 'UST81' : 'EXPORT0' } })));
      } catch {
        return;
      }
      log.push(`agent ${how}`);
      if (r() < 0.6) {
        act(() => void window.dispatchEvent(new Event('focus')));
        await (slow ? sleep(8) : quiet());
      }
    },
    price: async () => {
      const l = book.read(id).lines.find((x) => x.priceOpen === true);
      const el = l === undefined ? null : F(`line:${l.id}:price`);
      if (el === null) return;
      if (popup() !== null) armed = null;
      act(() => el.focus());
      fireEvent.change(el, { target: { value: '55' } });
      act(() => el.blur());
      log.push('price');
      await (slow ? sleep(8) : quiet());
    },
    drop: async () => {
      const c = chip();
      if (c === null) return;
      if ($('.beleg-open') === null) fireEvent.click(c);
      await sleep(4);
      const li = pick($$('.beleg-open li'));
      const b = li?.querySelector<HTMLButtonElement>('button[aria-label^="Verwerfen"]');
      if (b == null || li === undefined) return;
      fireEvent.click(b);
      want.delete(li.dataset.entry ?? '');
      log.push(`drop ${li.dataset.entry ?? ''}`);
      await sleep(4);
    },
  };
  const deck = ['open', 'open', 'one', 'one', 'all', 'all', 'escape', 'press', 'press', 'press', 'slow', 'settle', 'again', 'customer', 'agent', 'agent', 'price', 'drop'];
  for (let i = 0; i < ACTS && said.length === 0 && status() === 'draft'; i++) {
    await acts[i === 0 ? 'open' : pick(deck)]?.();
    if (status() !== 'draft') break;
    if (slow || r() < 0.5) continue;
    // Whatever was typed for the press is with its owner, or on screen.
    await quiet();
    // Since the popup stays open over what stands in the way, the list is looked at beside it, too.
    const beside = popup();
    if (chip() !== null && $('.beleg-open') === null) fireEvent.click(chip() as HTMLElement);
    if (beside !== null && popup() === null) bad('looking at the list closed the popup');
    await sleep(3);
    const list = new Set([...$$('.beleg-open li').map((x) => x.dataset.entry ?? ''), ...fields().map((x) => x.dataset.field ?? '')]);
    for (const [k, text] of want) if (!list.has(k) && !holds(k, text) && !holds(k, text.trim())) bad(`${k}=${text} is gone without a word (list ${[...list].join()})`);
    if ($('.beleg-open') !== null && chip() !== null) fireEvent.click(chip() as HTMLElement);
    await sleep(3);
  }
  await settle();
  judge('at the end');
  await quiet();
  if (known.length > 0) console.log(`known, seed ${seed}: ${known.join('\n')}`);
  view.unmount();
  return said;
}

describe('critic r5: the popup of Ausstellen at random', () => {
  for (let s = FROM; s < FROM + COUNT; s++)
    it(`walk ${s}`, async () => {
      allowConsole(/not wrapped in act/);
      const said = await walk(s);
      expect(said.join('\n')).toBe('');
    }, 60_000);
});

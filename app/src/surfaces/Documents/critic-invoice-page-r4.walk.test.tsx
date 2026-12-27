/** Critic round 4: a walk of its own over the invoice page, with its own oracle. Invented data only. */
import { StrictMode } from 'react';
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
import { QuotesSurface } from '../Quotes';
import { engineBook } from './page/draftHarness';

const STAY = new Set(['Weiter bearbeiten']);
const FROM = Number(process.env.R4_FROM ?? 1);
const COUNT = Number(process.env.R4_COUNT ?? 3);
const ACTS = Number(process.env.R4_ACTS ?? 14);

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
const F = (key: string) => $(`[data-field="${key}"]`);
const num = (text: string, dec: number): number | null => {
  const m = new RegExp(`^(-?\\d+)(?:[.,](\\d{1,${dec}}))?$`).exec(text.trim().replace(/['’\s]/g, ''));
  if (m === null) return null;
  const whole = Number(m[1]);
  const f = Number((m[2] ?? '').padEnd(dec, '0'));
  return whole * 10 ** dec + (text.trim().startsWith('-') ? -f : f);
};
const day = (text: string): string | null => {
  const a = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(text.trim());
  const b = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  const [y, m, d] = a !== null ? [a[3], a[2], a[1]] : b !== null ? [b[1], b[2], b[3]] : [null, null, null];
  if (y === null) return null;
  const iso = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const x = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(x.getTime()) && x.toISOString().slice(0, 10) === iso ? iso : null;
};

async function walk(seed: number): Promise<string[]> {
  const r = rng(seed * 7919);
  const net = rng(seed * 104729);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const book = engineBook();
  const c2 = ((book.must('create_contact', { partyRole: 'customer', name: 'Beispiel Gastro GmbH' }).contact as Record<string, unknown>).id as string);
  const names: Record<string, string> = { [book.contactId]: 'Muster AG', [c2]: 'Beispiel Gastro GmbH' };
  book.item('Pumpe klein', 41900, { unit: 'piece' });
  book.item('Rohr Kupfer', 2730, { unit: 'm' });
  const kinds = ['invoice', 'order', 'quote', 'credit_note'] as const;
  const kind = pick(['invoice', 'invoice', ...kinds]);
  const fresh = r() < 0.4;
  let id: string | null = fresh ? null : book.draft([{ description: 'Montage', quantityMilli: 3000, unitPriceMinor: 10000, taxCode: 'UST81' }, { description: 'Anfahrt', quantityMilli: 1000, unitPriceMinor: 8000, taxCode: 'UST81' }], { type: kind });
  // Answers: a small delay, and holds decided per call.
  let out = 0;
  let last = Date.now();
  let holds = 0;
  let lostVerb = '';
  const held: (() => void)[] = [];
  const said: string[] = [];
  const log: string[] = [];
  const transport: typeof book.transport = async (verb, input, ...rest) => {
    out++;
    last = Date.now();
    const res = await (book.transport as (...a: unknown[]) => ReturnType<typeof book.transport>)(verb, input, ...rest);
    lostVerb = (res.body as { error?: string }).error === 'transport_error' ? verb : lostVerb === verb ? '' : lostVerb;
    if (verb === 'document_edit' && holds > 0) {
      holds--;
      await new Promise<void>((go) => held.push(go));
    } else await new Promise((go) => setTimeout(go, net() < 0.3 ? 8 : 0));
    out--;
    last = Date.now();
    return res;
  };
  const release = () => {
    while (held.length > 0) held.shift()?.();
  };
  const router = createMemoryRouter([{ path: '/documents/*', element: <DocumentsSurface /> }, { path: '/quotes/*', element: <QuotesSurface /> }, { path: '/away', element: <p data-away>away</p> }], { initialEntries: [id === null ? `/documents/new?type=${kind}` : `/documents/${id}`] });
  const app = (
    <TillClientProvider client={new TillClient(transport)}>
      <I18nProvider>
        <WorkspaceProvider initialId={book.workspaceId}>
          <PrefsProvider>
            <RouterProvider router={router} />
          </PrefsProvider>
        </WorkspaceProvider>
      </I18nProvider>
    </TillClientProvider>
  );
  const view = render(seed % 2 === 0 ? <StrictMode>{app}</StrictMode> : app);
  const quiet = async (ms = 24) => {
    const t0 = Date.now();
    do await sleep(8);
    while ((out > held.length || lostVerb !== '' || Date.now() - last < ms) && Date.now() - t0 < 9000);
  };
  for (let i = 0; i < 100 && $('.beleg-facts') === null; i++) await sleep(15);
  if ($('.beleg-facts') === null) return [`seed ${seed}: page did not open`];

  const want = new Map<string, { text: string; at: number }>();
  const gone = new Set<string>();
  const words = new Map<string, number>();
  let n = 0;
  const bad = (what: string) => said.push(`seed ${seed} (${kind}${fresh ? ' new' : ''}): ${what}\n      ${log.join(' | ')}`);
  const doc = () => {
    if (id === null) {
      const m = /\/(?:documents|quotes)\/(doc_[^/?]+)/.exec(router.state.location.pathname);
      const born = book.asked.find((a) => a.input.documentId !== undefined)?.input.documentId as string | undefined;
      id = m?.[1] ?? born ?? null;
    }
    return id === null ? null : book.read(id);
  };
  const type = async (key: string, text: string, leave = true) => {
    const el = F(key) as HTMLInputElement | HTMLTextAreaElement | null;
    if (el === null || el.disabled || el.readOnly) return false;
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    act(() => el.focus());
    const steps = text.length > 3 && r() < 0.4 ? [text.slice(0, 2), text] : [text];
    for (const s of steps) {
      const now = F(key);
      if (now !== null) fireEvent.change(now, { target: { value: s } });
    }
    want.set(key, { text, at: ++n });
    if (leave) act(() => F(key)?.blur());
    return true;
  };
  const click = (el: Element | null | undefined) => {
    if (el == null) return false;
    fireEvent.pointerDown(el);
    fireEvent.mouseDown(el);
    const a = document.activeElement as HTMLElement | null;
    if (a !== null && a !== document.body && !el.contains(a)) act(() => a.blur());
    if (el instanceof HTMLElement && el.matches('button:not(:disabled)')) act(() => el.focus());
    fireEvent.pointerUp(el);
    fireEvent.mouseUp(el);
    fireEvent.click(el);
    return true;
  };
  const list = () => $$('.beleg-open li').map((li) => ({ key: li.dataset.entry ?? '', text: li.querySelector('.beleg-open-text')?.textContent ?? '', why: li.querySelector('.beleg-open-why')?.textContent ?? '', name: li.querySelector('.beleg-open-name')?.textContent ?? '', li }));
  const chip = () => $$('button').find((b) => /nicht gespeichert$/.test(b.textContent ?? '')) ?? null;
  const openList = async () => {
    if (chip() === null) return [];
    if ($('.beleg-open') === null) click(chip());
    await sleep(5);
    return list();
  };
  const closeList = async () => {
    if ($('.beleg-open') !== null) click(chip());
    await sleep(2);
  };
  const stored = (key: string, text: string, d: ReturnType<typeof book.read>): boolean | null => {
    const [what, row, field] = key.split(':') as [string, string, string | undefined];
    const same = (v: unknown) => String(v ?? '').trim() === text.trim();
    const iso = (v: unknown) => (text.trim() === '' ? (v ?? null) === null : day(text) !== null && String(v ?? '').slice(0, 10) === day(text));
    if (what === 'part') {
      const p = d.parts.find((x) => x.id === row) as Record<string, unknown> | undefined;
      return p === undefined ? null : same(p.kind === 'text' ? p.body : p.label);
    }
    if (what === 'line') {
      const l = d.lines.find((x) => x.id === row);
      if (l === undefined) return null;
      if (field === 'description') return same(l.description);
      if (field === 'quantity') return num(text, 3) === l.quantityMilli;
      if (field === 'price') return text.trim() === '' ? l.priceOpen === true : num(text, 2) === l.unitPriceMinor && l.priceOpen !== true;
      if (field === 'supplyDate' || field === 'supplyPeriodEnd') return iso(l[field]);
      if (field === 'taxCode') return (l.taxCode ?? '#other') === text;
      return true;
    }
    if (row === 'contactId') return d.document.contactId === text;
    if (row === 'currency') return d.document.currency === text;
    if (/Date|Until/.test(row)) return iso(d.document[row]);
    return same(d.document[row]);
  };
  /** The oracle. */
  const check = async (when: string) => {
    release();
    holds = 0;
    await quiet();
    // Still being typed: the words stand in the field, unmarked or not.
    const using = document.activeElement?.getAttribute('data-field') ?? '';
    const typing = want.get(using);
    if (typing !== undefined && (document.activeElement as HTMLInputElement).value !== typing.text && r() < 0.5) bad(`${when}: ${using} in use shows ${JSON.stringify((document.activeElement as HTMLInputElement).value)}, typed ${JSON.stringify(typing.text)}`);
    act(() => void window.dispatchEvent(new Event('focus')));
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    await quiet();
    const items = await openList();
    await quiet();
    const d = doc();
    for (const i of items) {
      if (i.why.trim() === '') bad(`${when}: ${i.key} in the list without a reason`);
      if (i.name.trim() === '') bad(`${when}: ${i.key} in the list without a name`);
      if (i.li.querySelectorAll('button').length === 0) bad(`${when}: ${i.key} no way out`);
    }
    const focused = document.activeElement?.getAttribute('data-field') ?? '';
    for (const [key, w] of want) {
      const base = key;
      const alias = key === 'set:dueDate' ? 'set:validUntil' : key === 'set:validUntil' ? 'set:dueDate' : key;
      const it = items.find((i) => i.key === base || i.key === alias);
      const ok = d === null ? w.text === '' || w.text === 'CHF' : stored(base, w.text, d) === true || (alias !== base && stored(alias, w.text, d) === true);
      if (ok && it !== undefined) bad(`${when}: ${key}=${JSON.stringify(w.text)} is stored and in the list (${it.why})`);
      if (!ok && it === undefined && focused !== key) {
        const el = F(key) as HTMLInputElement | null;
        bad(`${when}: ${key}=${JSON.stringify(w.text)} neither stored nor in the list; field shows ${JSON.stringify(el?.value)}; engine ${JSON.stringify(d?.lines.find((l) => key.includes(l.id)) ?? d?.document[key.split(':')[1] ?? ''])}`);
        want.delete(key);
      }
      if (!ok && it !== undefined && !/taxCode|contactId|currency|unit/.test(key) && it.text !== w.text) bad(`${when}: ${key} in the list as ${JSON.stringify(it.text)}, typed ${JSON.stringify(w.text)}`);
    }
    // The words of the last line: exactly once.
    if (d !== null) {
      for (const [text, times] of words) {
        const inBook = d.lines.filter((l) => l.description === text).length;
        const inList = items.filter((i) => i.text === text).length + ((F('last') as HTMLTextAreaElement | null)?.value === text && !items.some((i) => i.key === 'last') ? 1 : 0);
        if (inBook + inList !== times && !gone.has(text)) bad(`${when}: words ${text}: ${inBook} in the book, ${inList} in the list`);
        if (inBook + inList > 1) bad(`${when}: words ${text} twice`);
      }
      if ($('.beleg-facts') !== null) {
        // What the fields show without an entry is what the engine holds.
        for (const l of d.lines) {
          const key = `line:${l.id}:quantity`;
          const el = F(key) as HTMLInputElement | null;
          if (el !== null && focused !== key && !items.some((i) => i.key === key) && num(el.value, 3) !== l.quantityMilli) bad(`${when}: ${key} shows ${el.value}, engine ${l.quantityMilli}`);
          const pk = `line:${l.id}:price`;
          const pe = F(pk) as HTMLInputElement | null;
          if (pe !== null && focused !== pk && !items.some((i) => i.key === pk) && (l.priceOpen ? pe.value !== '' : num(pe.value, 2) !== l.unitPriceMinor)) bad(`${when}: ${pk} shows ${pe.value}, engine ${l.unitPriceMinor}`);
        }
        if (F(`line:${d.lines[0]?.id ?? ''}:quantity`) === null && d.lines.length > 0 && kind !== 'credit_note' && $('.beleg-lw.is-line') === null) bad(`${when}: rows missing`);
      }
    }
    // «Dorthin» and «Verwerfen» work.
    if (items.length > 0 && r() < 0.35) {
      const it = pick(items);
      const go = it.li.querySelector('button[aria-label^="Zu"], button[aria-label*="gehen"], button[aria-label*="Dorthin"]') ?? null;
      const buttons = [...it.li.querySelectorAll('button')];
      const drop = buttons[buttons.length - 1];
      const lead = go ?? (buttons.length >= 2 && !/Position/.test(buttons[buttons.length - 2]?.getAttribute('aria-label') ?? '~') ? buttons[buttons.length - 2] : buttons.length >= 2 ? buttons[buttons.length - 2] : undefined);
      if (r() < 0.6 && lead !== undefined && !/Als|neue/.test(lead.getAttribute('aria-label') ?? '')) {
        log.push(`goto ${it.key}`);
        click(lead);
        await sleep(60);
        const a = document.activeElement as HTMLElement | null;
        const there = a?.dataset.field === it.key || a?.closest('[data-at]')?.getAttribute('data-at') === it.key;
        if (!there) {
          await sleep(400);
          const b = document.activeElement as HTMLElement | null;
          if (!(b?.dataset.field === it.key || b?.closest('[data-at]')?.getAttribute('data-at') === it.key)) bad(`«Dorthin» of ${it.key} led to ${b?.outerHTML.slice(0, 120)}`);
        }
      } else if (drop !== undefined) {
        log.push(`drop ${it.key}`);
        click(drop);
        want.delete(it.key);
        if (it.key === 'set:validUntil') want.delete('set:dueDate');
        if (it.key === 'set:dueDate') want.delete('set:validUntil');
        if (it.key.startsWith('last')) gone.add(it.text);
        await quiet(10);
        if (list().some((i) => i.key === it.key)) bad(`«Verwerfen» of ${it.key} did not take it`);
        const el = F(it.key) as HTMLInputElement | null;
        const dd = doc();
        if (el !== null && 'value' in el && dd !== null && /quantity|price|title|description/.test(it.key) && el.value !== '' && stored(it.key, el.value, dd) === false) bad(`after «Verwerfen» ${it.key} shows ${el.value}`);
      }
    }
    await closeList();
  };
  const lineIds = () => doc()?.lines.map((l) => l.id) ?? [];
  const QTY = ['3', '2.5', '', 'abc', '-1', '0', "1'200", '1.2345', '7', '12'];
  const PRICE = ['120', '99.95', '', '12.345', 'abc', '-5', '0', '1200', '45.5'];
  const DAY = ['15.11.2026', '01.12.2026', '31.02.2026', '', '1.1.2020', '2026-11-24', 'bald', '15.12.2023', '28.02.2027', '24.11.2026'];
  const TEXT = () => pick([`Text ${n}`, '', `Zeile ${n}\nzweite`, `Für «Haus ${n}» & Co`, `  Rand ${n} `]);
  const press = async () => {
    const b = $$('.beleg-page button').find((x) => /^(Ausstellen|Senden)$/.test(x.textContent?.trim() ?? '')) ?? null;
    return click(b);
  };
  let done = false;
  const stays = () => $$('button').find((x) => STAY.has(x.textContent?.trim() ?? ''));
  const acts: Record<string, () => Promise<void>> = {
    last: async () => {
      const text = `Arbeit ${seed}-${++n}`;
      const el = F('last') as HTMLTextAreaElement | null;
      if (el === null || el.readOnly) return;
      if (el.value !== '') gone.add(el.value);
      act(() => el.focus());
      fireEvent.change(el, { target: { value: text } });
      const how = pick(['Tab', 'blur', 'leaveOpen']);
      log.push(`last ${text} ${how}`);
      if (how === 'Tab') fireEvent.keyDown(el, { key: 'Tab' });
      if (how === 'blur') act(() => el.blur());
      words.set(text, 1);
      if (how === 'leaveOpen' && r() < 0.5) return; // the next act takes the cursor away
    },
    article: async () => {
      const el = F('last') as HTMLTextAreaElement | null;
      if (el === null || el.readOnly || el.value !== '') return;
      act(() => el.focus());
      fireEvent.change(el, { target: { value: pick(['Pumpe', 'Rohr']) } });
      fireEvent.keyDown(el, { key: 'Enter' });
      log.push('article');
    },
    lineField: async () => {
      const l = pick(lineIds());
      if (l === undefined) return;
      const f = pick(['quantity', 'price', 'description', 'quantity', 'price']);
      const text = f === 'quantity' ? pick(QTY) : f === 'price' ? pick(PRICE) : TEXT();
      const was = doc()?.lines.find((x) => x.id === l)?.description ?? '';
      if (await type(`line:${l}:${f}`, text, r() < 0.75)) {
        log.push(`${f}@${l} ${JSON.stringify(text)}`);
        if (f === 'description') gone.add(was);
      }
    },
    lineDate: async () => {
      const l = pick(lineIds());
      if (l === undefined) return;
      if (F(`line:${l}:supplyDate`) === null) click($(`[data-slot="${l}"] .beleg-acts button[aria-expanded]`));
      const f = pick(['supplyDate', 'supplyDate', 'supplyPeriodEnd']);
      const text = pick(DAY);
      if (await type(`line:${l}:${f}`, text, r() < 0.75)) {
        log.push(`${f}@${l} ${text}`);
        if (f === 'supplyDate' && text === '') want.delete(`line:${l}:supplyPeriodEnd`);
      }
    },
    vat: async () => {
      const l = pick(lineIds());
      if (l === undefined) return;
      if (F(`line:${l}:supplyDate`) === null) click($(`[data-slot="${l}"] .beleg-acts button[aria-expanded]`));
      const codes = ['UST81', 'UST38', 'UST26'];
      const radios = $$(`[data-at="line:${l}:taxCode"] [role="radio"]`);
      if (radios.length !== 4) return;
      const at = Math.floor(r() * 3);
      const label = radios[at]?.textContent ?? '';
      const code = label.startsWith('8.1') || label.startsWith('7.7') ? 'UST81' : label.startsWith('3.') ? 'UST38' : 'UST26';
      if (!codes.includes(code)) return;
      if (process.env.R4_RAW === undefined && want.has(`line:${l}:taxCode`)) {
        release();
        holds = 0;
        await quiet();
      }
      log.push(`vat@${l} ${code}`);
      click(radios[at]);
      want.set(`line:${l}:taxCode`, { text: code, at: ++n });
    },
    vatTwice: async () => {
      await acts.vat?.();
      await acts.vat?.();
    },
    fact: async () => {
      const f = pick(['title', 'reference', 'intro', 'outro', 'notes']);
      const group = f === 'notes' ? 'Notiz' : 'Kopftext';
      const b = $$('.beleg-gb').find((x) => x.textContent?.startsWith(group) || (group === 'Kopftext' && x === $$('.beleg-gb')[0]));
      if (F(`set:${f}`) === null) click(b);
      const text = /title|reference/.test(f) ? TEXT().replace(/\n/g, ' ') : TEXT();
      if (await type(`set:${f}`, text, r() < 0.75)) log.push(`${f} ${JSON.stringify(text)}`);
    },
    date: async () => {
      const text = pick(DAY);
      if (await type('set:supplyDate', text, r() < 0.75)) log.push(`Datum ${text}`);
    },
    due: async () => {
      let picked = false;
      const key = F('set:validUntil:card') !== null ? 'set:validUntil' : 'set:dueDate';
      const b = F(`${key}:card`);
      if (b === null) return;
      if (F(key) === null) click(b);
      await sleep(5);
      if (process.env.R4_RAW === undefined) {
        release();
        holds = 0;
        await quiet();
      }
      if (r() < 0.6) {
        const text = pick(DAY);
        if (await type(key, text, r() < 0.7)) log.push(`${key} ${text}`);
      } else {
        const o = $$('.beleg-due .beleg-o').filter((x) => /Tage/.test(x.textContent ?? '') && x.querySelector('.t-num') !== null);
        const x = pick(o);
        if (x === undefined) return;
        const iso = day(x.querySelector('.t-num')?.textContent ?? '');
        const terms = o.indexOf(x) === 0 && o.length === 4;
        click(x);
        want.set(key, { text: terms ? '' : (iso ?? ''), at: ++n });
        picked = true;
        log.push(`${key} pick ${terms ? 'terms' : iso}`);
      }
      if (!picked && r() < 0.5 && F(key) !== null) {
        const e = F(key);
        if (e !== null) fireEvent.keyDown(e, { key: 'Escape' });
        log.push('Escape');
        // The first Escape lets a text go that is not stored, by the pick.
        want.delete(key);
      }
    },
    currency: async () => {
      if (process.env.R4_RAW === undefined && want.has('set:currency')) {
        release();
        holds = 0;
        await quiet();
      }
      const t0 = $('[data-at="set:currency"] button');
      if (t0 === null || (t0 as HTMLButtonElement).disabled) return;
      click(t0);
      await sleep(2);
      const o = pick($$('[role="option"]'));
      if (o === undefined) return;
      const v = o.dataset.value ?? '';
      click(o);
      if (/^[A-Z]{3}$/.test(v)) {
        log.push(`currency ${v}`);
        want.set('set:currency', { text: v, at: ++n });
      } else {
        await sleep(20);
        const text = pick(['USD', 'U', '', 'GBP', 'XX']);
        if (await type('set:currency', text)) log.push(`code ${text}`);
        if (text === '') want.delete('set:currency');
      }
    },
    customer: async () => {
      const b = F('customer') as HTMLButtonElement | null;
      if (b === null || b.disabled) return;
      if (process.env.R4_RAW === undefined && want.has('set:contactId')) {
        release();
        holds = 0;
        await quiet();
      }
      if ($('.beleg-pick') === null) click(b);
      await sleep(2);
      const [cid, name] = pick(Object.entries(names)) as [string, string];
      const o = $$('.beleg-pick [role="option"]').find((x) => x.textContent?.startsWith(name));
      if (o === undefined) return;
      click(o);
      log.push(`customer ${name}`);
      want.set('set:contactId', { text: cid, at: ++n });
    },
    customerTwice: async () => {
      await acts.customer?.();
      await acts.customer?.();
    },
    part: async () => {
      const b = $('.beleg-lw.is-last .beleg-acts button');
      click(b);
      await sleep(2);
      const m = pick($$('[role="menuitem"]').filter((x) => /Text|Zwischen|Gruppe/.test(x.textContent ?? '')));
      if (m === undefined) return;
      click(m);
      log.push(`part ${m.textContent}`);
    },
    partText: async () => {
      const p = pick(doc()?.parts.filter((x) => x.kind !== 'page_break') ?? []);
      if (p === undefined) return;
      const text = p.kind === 'text' ? TEXT() : TEXT().replace(/\n/g, ' ');
      if (await type(`part:${String(p.id)}`, p.kind === 'text' ? text : text.replace(/\n/g, ' '), r() < 0.75)) log.push(`part ${String(p.id)} ${JSON.stringify(text)}`);
    },
    remove: async () => {
      const l = pick(lineIds());
      const b = $(`[data-slot="${l ?? ''}"] .beleg-acts button:last-child`);
      if (b === null) return;
      const text = doc()?.lines.find((x) => x.id === l)?.description ?? '';
      click(b);
      log.push(`remove ${l}`);
      gone.add(text);
      await sleep(0);
      const open = new Set((await openList()).map((i) => i.key));
      await closeList();
      for (const k of [...want.keys()]) if (k.startsWith(`line:${l}:`) && !open.has(k)) want.delete(k);
    },
    undo: async () => {
      act(() => (document.activeElement as HTMLElement | null)?.blur());
      release();
      holds = 0;
      await quiet();
      const before = (await openList()).map((i) => `${i.key}=${i.text}`).sort().join();
      await closeList();
      const redo = r() < 0.3;
      fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true, shiftKey: redo });
      await quiet();
      const items = await openList();
      const after = items.map((i) => `${i.key}=${i.text}`).sort().join();
      await closeList();
      log.push(redo ? 'redo' : 'undo');
      if (before !== after) bad(`${redo ? 'redo' : 'undo'} changed the open entries: ${before} -> ${after}`);
      for (const k of [...want.keys()]) if (!items.some((i) => i.key === k)) want.delete(k);
      for (const w of words.keys()) gone.add(w);
    },
    agent: async () => {
      const d = doc();
      if (d === null || d.document.status !== 'draft') return;
      const l = pick(d.lines);
      const how = pick(['qty', 'title', 'remove', 'add', 'price']);
      try {
        if (how === 'title' || l === undefined) {
          book.other(id as string, [{ op: 'set', fields: { title: `Agent ${++n}` } }]);
          want.delete('set:title');
        } else if (how === 'add') book.other(id as string, [{ op: 'line_add', ref: 'a', line: { description: `Agentenzeile ${++n}`, quantityMilli: 1000, unitPriceMinor: 500, taxCode: 'UST81' } }]);
        else if (how === 'remove') {
          book.other(id as string, [{ op: 'line_remove', lineId: l.id }]);
          gone.add(l.description ?? '');
          for (const k of [...want.keys()]) if (k.startsWith(`line:${l.id}:`)) want.delete(k);
        } else {
          book.other(id as string, [{ op: 'line_set', lineId: l.id, fields: how === 'qty' ? { quantityMilli: 9000 } : { unitPriceMinor: 7700 } }]);
          want.delete(`line:${l.id}:${how === 'qty' ? 'quantity' : 'price'}`);
        }
        log.push(`agent ${how}`);
      } catch {
        return;
      }
      if (r() < 0.6) {
        act(() => void window.dispatchEvent(new Event('focus')));
        await sleep(10);
      }
    },
    slow: async () => {
      holds = 1 + Math.floor(r() * 2);
      log.push('slow');
    },
    lose: async () => {
      book.then('document_edit', pick(['lose', 'cut']));
      log.push('lose');
    },
    kind: async () => {
      const b = $$('.beleg-facts .beleg-fl button').find((x) => x.getAttribute('aria-label')?.startsWith('Typ') || /^(Rechnung|Offerte|Auftrag|Gutschrift)$/.test(x.textContent?.trim() ?? ''));
      if (b === undefined || (b as HTMLButtonElement).disabled) return;
      click(b);
      await sleep(2);
      const o = pick($$('[role="option"]'));
      if (o === undefined) return;
      click(o);
      log.push(`kind ${o.textContent}`);
    },
    leave: async () => {
      release();
      await quiet();
      const openBefore = (await openList()).length;
      await closeList();
      act(() => void router.navigate('/away'));
      for (let i = 0; i < 200 && $('[data-away]') === null && stays() === undefined; i++) await sleep(20);
      const away = $('[data-away]') !== null;
      log.push(`leave ${away ? 'went' : 'asked'}`);
      if (away) {
        const d = doc();
        for (const [k, w] of want) if (d === null ? w.text !== '' && w.text !== 'CHF' : stored(k, w.text, d) !== true) if (!(k === 'set:dueDate' && d !== null && stored('set:validUntil', w.text, d))) bad(`left the page without a question, ${k}=${JSON.stringify(w.text)} is lost (before: ${openBefore} in the list)`);
        for (const w of words.keys()) if (!gone.has(w) && d?.lines.filter((l) => l.description === w).length !== 1) bad(`left the page, words ${w} lost or twice`);
        done = true;
      } else {
        const keep = stays();
        if (keep === undefined) bad(`leaving neither went nor asked: ${$$('[role=alertdialog], dialog').map((x) => x.textContent).join()}`);
        else click(keep);
        await sleep(20);
      }
    },
    issue: async () => {
      const total = () => $('.beleg-lt.is-total .t-money')?.textContent ?? null;
      if ($('.beleg-issue') !== null) {
        fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
        await sleep(5);
      }
      await press();
      release();
      holds = 0;
      await quiet(40);
      const popup = $('.beleg-issue');
      log.push(`issue ${popup === null ? 'held' : 'popup'}`);
      const d = doc();
      if (popup !== null) {
        for (const [k, w] of want) if (d === null || stored(k, w.text, d) !== true) bad(`the popup opened although ${k}=${JSON.stringify(w.text)} is not stored`);
        if (r() < 0.5) {
          await sleep(30);
          const was = total();
          const b = [...popup.querySelectorAll<HTMLButtonElement>('button')].find((x) => /^(Ausstellen|Als versendet markieren)$/.test(x.textContent?.trim() ?? ''));
          if (b === undefined || b.disabled) return;
          click(b);
          await quiet(40);
          await sleep(30);
          const now = doc();
          if (now === null) return;
          if (now.document.status !== 'draft') {
            log.push('issued');
            done = true;
            if ((now.document.type === 'invoice' || now.document.type === 'credit_note') && num(was ?? '', 2) !== now.document.totalMinor) bad(`issued ${String(now.document.totalMinor)}, the page said ${was}`);
            for (const [k, w] of want) if (stored(k, w.text, now) !== true) bad(`issued without ${k}=${JSON.stringify(w.text)}`);
            for (const w of words.keys()) if (!gone.has(w) && now.lines.filter((l) => l.description === w).length !== 1) bad(`issued without the words ${w}`);
          } else log.push(`refused ${popup.querySelector('[role="alert"]')?.textContent ?? ''}`);
        } else {
          fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
          await sleep(5);
        }
      } else {
        // Held: the page must have led somewhere or shown the list.
        const a = document.activeElement as HTMLElement | null;
        if (d !== null && (a === null || a === document.body) && $('.beleg-open') === null && $('.beleg-pick') === null) bad(`Ausstellen led nowhere (${$('.beleg-main')?.textContent ?? ''}; chips ${$$('.beleg-chip').map((x) => x.textContent).join(', ')})`);
      }
    },
    classic: async () => {
      release();
      await quiet();
      const gear = $$('button').find((x) => /Ansicht anpassen/.test(x.getAttribute('aria-label') ?? ''));
      if (gear === undefined) return;
      click(gear);
      await sleep(20);
      const o = $$('[role="radio"]').find((x) => x.textContent === 'Bisherig');
      if (o === undefined) return;
      click(o);
      await quiet(40);
      await sleep(30);
      // An offer goes to the form over the list of offers.
      const there = ($('.documents-editor') ?? $('.quotes-editor')) !== null && $('.beleg-page') === null;
      log.push(`classic ${there ? 'open' : 'held'}`);
      const d = doc();
      if (there) {
        for (const [k, w] of want) if (d === null ? w.text !== '' && w.text !== 'CHF' : stored(k, w.text, d) !== true) if (!(k === 'set:dueDate' && d !== null && stored('set:validUntil', w.text, d))) bad(`the classic editor opened, ${k}=${JSON.stringify(w.text)} is lost`);
      }
      const gear2 = $$('button').find((x) => /Ansicht anpassen/.test(x.getAttribute('aria-label') ?? ''));
      if ($$('[role="radio"]').find((x) => x.textContent === 'Seite') === undefined) click(gear2);
      await sleep(20);
      click($$('[role="radio"]').find((x) => x.textContent === 'Seite'));
      await quiet(40);
      if (id !== null && !router.state.location.pathname.includes(id)) await router.navigate(`/documents/${id}`);
      for (let i = 0; i < 60 && $('.beleg-facts') === null; i++) await sleep(15);
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      if ($('.beleg-facts') === null) bad('the page did not come back from the classic editor');
    },
  };
  const deck = ['last', 'last', 'article', 'lineField', 'lineField', 'lineField', 'lineField', 'lineDate', 'lineDate', 'vat', 'vatTwice', 'fact', 'fact', 'date', 'due', 'due', 'currency', 'customer', 'customerTwice', 'part', 'partText', 'remove', 'undo', 'agent', 'agent', 'slow', 'slow', 'slow', 'lose', 'kind', 'kind', 'leave', 'issue', 'issue', 'classic'];
  for (let i = 0; i < ACTS && !done && said.length === 0; i++) {
    const a = fresh && i < 3 && r() < 0.4 ? 'kind' : pick(deck);
    await acts[a]?.();
    if (process.env.R4_TRACE !== undefined) {
      await quiet();
      console.info(log[log.length - 1], '=>', JSON.stringify(list().map((i) => `${i.key}=${i.text}: ${i.why}`)), chip()?.textContent, 'focus', document.activeElement?.getAttribute('data-field'), JSON.stringify(doc()?.lines.map((l) => [l.quantityMilli, l.unitPriceMinor, l.supplyDate])));
    }
    if (!done && r() < 0.55) await check(`after ${log[log.length - 1] ?? ''}`);
  }
  if (!done && said.length === 0) {
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    await check('at the end');
  }
  release();
  if (book.count('create_document') > 0 && book.documents() > (fresh ? 1 : 1)) bad(`${book.documents()} documents`);
  view.unmount();
  return said;
}

describe('critic r4: walks', () => {
  for (let s = FROM; s < FROM + COUNT; s++)
    it(`walk ${s}`, async () => {
      allowConsole(/not wrapped in act/);
      const said = await walk(s);
      expect(said.join('\n')).toBe('');
    }, 60_000);
});

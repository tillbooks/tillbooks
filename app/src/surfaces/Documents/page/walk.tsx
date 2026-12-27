/**
 * A person at random on the invoice page, against the real engine. Every step is one thing a person can do; after every
 * step the whole screen is held against the database: a text that differs is in the list of open entries with a word,
 * everything typed is stored or in that list, and every entry there has a way out that works. Same seed, same walk.
 * Over a slow line (`hurry`) the person does not wait: chooses and takes it back, types on, presses Ausstellen and goes on.
 * Then the last word counts at every place, and no answer moves the cursor or touches the text it stands in.
 * Invented data only.
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, Link, Outlet, RouterProvider } from 'react-router-dom';

import { WorkspaceProvider } from '../../../app/workspace';
import { formatDateAs, I18nProvider, parseDateAs } from '../../../i18n';
import { addDays, bookToday } from '../../../lib/bookDay';
import { TillClient } from '../../../lib/client';
import { TillClientProvider } from '../../../lib/client-context';
import { PrefsProvider } from '../../../lib/prefs';
import { resetSettingsCatalogForTests } from '../../../lib/settings-index';
import { QuotesSurface } from '../../Quotes';
import DocumentsSurface from '../index';
import { engineBook, type EngineBook, type Row } from './draftHarness';
import { amountText, quantityText, readAmount, readQuantity } from './figures';
import { readVatNumber } from './IssuePopup';

/** The main act: «Senden» on an offer. */
const MAIN = /^(Ausstellen|Senden)$/;
type Kind = 'quote' | 'order' | 'invoice' | 'credit_note';
export interface Start {
  kind: Kind;
  /** From `/documents/new`, or from a draft that has positions, texts and a group. */
  from: 'new' | 'draft';
}
type Control = HTMLInputElement | HTMLTextAreaElement;
/** The same numbers for the same seed. */
function dice(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SAMPLES: Record<string, readonly string[]> = {
  quantity: ['4', '2.5', "1'200", '-3', 'abc', ''],
  price: ['120.50', '0', '-50', '12.-', ''],
  day: ['05.11.2026', '15.12.2023', '31.01.2099', '01.01.2020', '31.02.2027', ''],
  // «U<»: typed and taken away again.
  currency: ['EUR', 'USD', 'us', 'U', 'U<'],
  words: ['Neu', 'Zwei Worte', ''],
  last: ['Anfahrt', 'Regie'],
};
const sampleOf = (key: string): string =>
  key === 'last' ? 'last' : key === 'set:currency' ? 'currency' : /:quantity$/.test(key) ? 'quantity' : /:price$/.test(key) ? 'price' : /(Date|End|Until)$/.test(key) ? 'day' : 'words';
const day = (iso: unknown): string => (typeof iso === 'string' ? formatDateAs(iso.slice(0, 10), 'ch') : '');
const readDay = (text: string) => parseDateAs(text, 'ch');

/** The places an act of the engine writes to. */
const keysOf = (ops: readonly Row[]): string[] =>
  ops.flatMap((op) => {
    if (op.op === 'part_set') return [`part:${String(op.partId)}`];
    if (op.op !== 'line_set') return [];
    const field: Row = { quantityMilli: 'quantity', unitPriceMinor: 'price' };
    return Object.keys(op.fields as Row).map((f) => `line:${String(op.lineId)}:${String(field[f] ?? f)}`);
  });

export class Walk {
  readonly log: string[] = [];
  readonly book: EngineBook;
  issued = false;
  /** The engine took a text here: gone with its line later, it was not lost. */
  private readonly taken = new Set<string>();
  /** What was typed, left and is not in the database: the person's own memory, never read from the page. */
  private readonly owed = new Map<string, string>();
  private readonly rnd: () => number;
  private readonly user = userEvent.setup({ delay: null });
  private router!: ReturnType<typeof createMemoryRouter>;
  private page!: ReturnType<typeof render>;
  private out = 0;
  /** The last answer did not come: the page asks again by itself. */
  private lost = false;
  /** Over a slow line the answers wait here, in their order. */
  private slow = false;
  private readonly waiting: (() => void)[] = [];
  private count = 0;
  /** The field that was typed in and still has the cursor. */
  private in: Control | null = null;

  constructor(
    readonly seed: number,
    readonly start: Start,
  ) {
    this.rnd = dice(seed);
    const book = engineBook();
    this.book = book;
    book.must('settings_set', { key: 'items.units', value: 'on' });
    book.must('set_creditor_profile', { iban: 'CH4431999123000889012', creditorName: 'Muster Haustechnik GmbH', address: { street: 'Musterweg', houseNo: '1', buildingNo: '1', zip: '8000', town: 'Zürich', city: 'Zürich', country: 'CH' } });
    const address = { street: 'Beispielgasse', houseNo: '2', zip: '3000', city: 'Bern', country: 'CH' };
    book.must('update_contact', { contactId: book.contactId, patch: { address } });
    const second = (book.must('create_contact', { partyRole: 'customer', name: 'Beispiel GmbH' }).contact as Row).id;
    // One customer in three has no address yet: Ausstellen asks for it.
    if (seed % 3 !== 0) book.must('update_contact', { contactId: second, patch: { address } });
    const itemId = book.item('Mineral', 100, { unit: 'piece' });
    book.must('item_unit_set', { itemId, unit: 'box', num: 12, den: 1 });
    let path = '/documents/new';
    if (start.from === 'draft') {
      const id = book.draft(
        [
          { description: 'Montage', quantityMilli: 3000, unitPriceMinor: 10000, taxCode: 'UST81', supplyDate: '2026-11-10', supplyPeriodEnd: '2026-11-20' },
          { description: 'Fahrt', quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' },
          { itemId, fillFromItem: true, quantityMilli: 24000 },
        ],
        { type: start.kind },
      );
      book.must('document_edit', { documentId: id, ops: [
        { op: 'part_add', part: { kind: 'group', label: 'Material' } },
        { op: 'part_add', part: { kind: 'text', body: 'Hinweis' } },
        { op: 'part_add', part: { kind: 'subtotal', label: 'Summe' } },
      ] });
      path = `/documents/${id}`;
    } else if (start.kind !== 'invoice') path = `/documents/new?type=${start.kind}`;
    this.show(path);
  }

  private show(path: string): void {
    const client = new TillClient((async (verb: string, input: Row) => {
      this.out++;
      try {
        const res = await this.book.transport(verb, input);
        if (verb === 'document_edit' && (res.body as Row).ok === true) for (const key of keysOf(input.ops as Row[])) this.taken.add(key);
        if (this.slow && /^(create_document|document_edit|document_undo|create_contact)$/.test(verb)) await new Promise<void>((go) => this.waiting.push(go));
        if (/^(create_document|document_edit)$/.test(verb)) this.lost = (res.body as Row).error === 'transport_error';
        return res;
      } finally {
        this.out--;
      }
    }) as EngineBook['transport']);
    this.router = createMemoryRouter(
      [
        {
          element: (
            <WorkspaceProvider initialId={this.book.workspaceId}>
              <PrefsProvider>
                <Link to="/anderswo">Anderswo</Link>
                <Outlet />
              </PrefsProvider>
            </WorkspaceProvider>
          ),
          children: [{ path: '/documents/*', element: <DocumentsSurface /> }, { path: '/quotes/*', element: <QuotesSurface /> }, { path: '*', element: <p>weg</p> }],
        },
      ],
      { initialEntries: [path] },
    );
    this.page = render(
      <TillClientProvider client={client}>
        <I18nProvider>
          <RouterProvider router={this.router} />
        </I18nProvider>
      </TillClientProvider>,
    );
  }

  // --- the database, as the page would write it ------------------------------------------------------

  private get id(): string | null {
    const at = /^\/(?:documents|quotes)\/([^/?]+)/.exec(this.router.state.location.pathname)?.[1];
    // Somewhere else it is still the document that was left.
    if (at !== undefined) this.at = at.startsWith('new') ? null : at;
    return this.at;
  }
  private at: string | null = null;
  private read() {
    return this.id === null ? null : this.book.read(this.id);
  }
  /** What a field shows when nothing is open in it; undefined: the database has no such place. */
  private stored(key: string): string | undefined {
    const now = this.read();
    const doc = (now?.document ?? {}) as Record<string, unknown>;
    if (key === 'last' || key === 'set:currency') return '';
    if (key === 'set:supplyDate') return day(doc.supplyDate ?? bookToday());
    if (key === 'set:dueDate' || key === 'set:validUntil') return day(doc[key.slice(4)]);
    if (key.startsWith('set:')) return (doc[key.slice(4)] as string | null | undefined) ?? '';
    const [what, id, field] = key.split(':');
    if (what === 'part') {
      const part = now?.parts.find((p) => p.id === id);
      return part === undefined ? undefined : (((part.kind === 'text' ? part.body : part.label) as string | null) ?? '');
    }
    const line = now?.lines.find((l) => l.id === id);
    if (what !== 'line' || line === undefined) return undefined;
    if (field === 'description') return line.description ?? '';
    if (field === 'quantity') return quantityText(line.quantityMilli);
    if (field === 'price') return line.priceOpen === true ? '' : amountText(line.unitPriceMinor);
    if (field === 'supplyDate') return day(line.supplyDate ?? doc.supplyDate ?? bookToday());
    if (field === 'supplyPeriodEnd') return day(line.supplyPeriodEnd);
    return undefined;
  }
  /** The database holds this text. */
  private holds(key: string, text: string): boolean {
    const now = this.read();
    if (key === 'press:vatNumber') return readVatNumber(text) !== null && readVatNumber(text) === this.vatNumber();
    if (key.startsWith('press:')) {
      const field = ({ customerStreet: 'street', customerHouseNo: 'houseNo', customerZip: 'zip', customerCity: 'city' } as Record<string, string>)[key.split(':')[1] as string] as string;
      return text === (this.addressOf(key.split(':')[2] as string)[field] ?? '');
    }
    if (/^last(#\d+)?$/.test(key)) return now?.lines.some((l) => l.description === text.trim()) ?? false;
    if (key === 'set:currency') return now?.document.currency === text;
    const has = this.stored(key);
    if (has === undefined) return this.taken.has(key);
    if (/:quantity$/.test(key)) return readQuantity(text) !== null && quantityText(readQuantity(text) as number) === has;
    if (/:price$/.test(key)) return text.trim() === '' ? has === '' : readAmount(text) !== null && amountText(readAmount(text) as number) === has;
    if (sampleOf(key) === 'day') {
      if (text.trim() !== '') return readDay(text) !== null && day(readDay(text)) === has;
      const doc = now?.document as Record<string, unknown> | undefined;
      const row = now?.lines.find((l) => key.includes(l.id)) as Record<string, unknown> | undefined;
      return ((key.startsWith('set:') ? doc : row)?.[key.split(':').pop() as string] ?? null) === null;
    }
    return text.trim() === '' ? has.trim() === '' : has === text;
  }

  private addressOf(contactId: string): Record<string, string | null> {
    const all = this.book.must('list_contacts').contacts as { id: string; address?: Record<string, string | null> | null }[];
    return all.find((c) => c.id === contactId)?.address ?? {};
  }
  private vatNumber(): string | null {
    return (this.book.must('get_company_profile').profile as { mwstNo?: string | null }).mwstNo ?? null;
  }
  /** Typed for the press of Ausstellen, and that press has a field for it. */
  private pressStores(key: string): boolean {
    const doc = this.read()?.document;
    if (key === 'press:vatNumber') return doc !== undefined && doc.type !== 'credit_note' && this.vatNumber() === null;
    return key.startsWith('press:') && doc?.type === 'invoice' && doc.contactId === key.split(':')[2];
  }

  // --- the screen ------------------------------------------------------------------------------------

  private fields(): Control[] {
    return [...document.querySelectorAll<Control>('input[data-field]:not([type="checkbox"]), textarea[data-field]')].filter((e) => !e.readOnly && !e.disabled && !(e.dataset.field ?? '').startsWith('press:'));
  }
  private places(): string[] {
    return this.fields().map((e) => e.dataset.field as string);
  }
  /** The fields the last step brought. */
  private fresh: string[] = [];
  private button(name: string | RegExp): HTMLElement | null {
    return screen.queryAllByRole('button', { name })[0] ?? null;
  }
  private chip(): HTMLElement | null {
    return document.querySelector<HTMLElement>('[data-chip="open"]');
  }
  private get cursor(): Control | null {
    return document.activeElement as Control | null;
  }
  private asksOnReload(): boolean {
    const e = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  }

  /** Every answer is here and everything is drawn. */
  private async settle(): Promise<void> {
    let quiet = 0;
    for (let i = 0; i < 400 && quiet < 3; i++) {
      await act(async () => {
        window.dispatchEvent(new Event('online'));
        await new Promise<void>((r) => setTimeout(r, 4));
      });
      quiet = this.out === 0 && !this.lost ? quiet + 1 : 0;
    }
  }

  private fail(why: string): never {
    throw new Error(`walk ${this.seed} (${this.start.from} ${this.start.kind}): ${why}\n  ${this.log.join('\n  ')}`);
  }

  /** The list of open entries, opened as a person opens it. */
  private async list(): Promise<HTMLElement[]> {
    const chip = this.chip();
    if (chip === null) return [];
    if (chip.getAttribute('aria-expanded') !== 'true') await this.user.click(chip);
    return within(await waitFor(() => screen.getByRole('list', { name: 'Nicht gespeichert' }))).getAllByRole('listitem');
  }
  private async refusedChoice(): Promise<boolean> {
    return (await this.list()).some((li) => li.dataset.when === 'choice');
  }
  private async atRefusedChoice(): Promise<boolean> {
    const at = this.cursor;
    return (await this.list()).some((li) => li.dataset.when === 'choice' && at?.closest(`[data-at="${li.dataset.entry ?? ''}"], [data-field="${li.dataset.entry ?? ''}"]`) != null);
  }
  /** Everything owed that the database does not hold. */
  private open(): [string, string][] {
    return [...this.owed].filter(([key, text]) => !this.holds(key, text));
  }

  /** The screen held against the database, after every step. */
  private async check(): Promise<void> {
    for (const [key, text] of [...this.owed]) if (this.holds(key, text)) this.owed.delete(key);
    const open = [...this.owed];
    const stays = this.in !== null && this.in === this.cursor;
    if (!stays) this.in = null;
    // A text just being typed may say the same as the database in other words.
    // A choice that was refused is an entry, too: the list has it.
    const more = open.length > 0 || stays || (await this.refusedChoice());
    if (this.asksOnReload() ? !more : open.length > 0) this.fail(`a reload ${open.length > 0 ? 'does not ask' : 'asks for nothing'}: ${JSON.stringify(open)}`);

    // What stands in a field is the database's, or owed.
    const typing = this.cursor?.dataset?.field ?? '';
    for (const el of this.fields()) {
      const key = el.dataset.field as string;
      const has = this.stored(key);
      if (key === typing || has === undefined || el.value === has || [...this.owed.keys()].some((k) => this.same(k, key))) continue;
      this.fail(`${key} shows «${el.value}», the database has «${has}»`);
    }
    const doc = this.read()?.document as Record<string, unknown> | undefined;
    const money = screen.queryByRole('combobox', { name: 'Währung' })?.textContent ?? '';
    if (doc !== undefined && /^[A-Z]{3}$/.test(money) && money !== doc.currency) this.fail(`the currency says ${money}, the database ${String(doc.currency)}`);
    // The one that is being typed needs no word yet.
    if (stays) return;

    const listed: { key: string; text: string; choice: boolean }[] = [];
    for (const li of await this.list()) {
      const [name, text, why] = ['name', 'text', 'why'].map((c) => li.querySelector(`.beleg-open-${c}`)?.textContent ?? '');
      if (name === '' || why === '' || within(li).queryByRole('button', { name: /^Verwerfen/ }) === null) this.fail(`an entry without its word or its way out: ${li.outerHTML}`);
      listed.push({ key: li.dataset.entry ?? '', text: text as string, choice: li.dataset.when === 'choice' });
    }
    // In the open popup an entry of its own stands in its field.
    const inPopup = (key: string, text: string) => key.startsWith('press:') && document.querySelector<Control>(`[role=dialog] [data-field="${key}"]`)?.value === text;
    for (const [key, text] of open) if (!inPopup(key, text) && !listed.some((l) => this.same(l.key, key) && l.text === text)) this.fail(`«${text}» (${key}) is neither stored nor in the list ${JSON.stringify(listed)}`);
    for (const l of listed) if (!l.choice && !open.some(([key, text]) => this.same(l.key, key) && l.text === text)) this.fail(`the list holds what nobody typed: ${JSON.stringify(l)}`);
    if (listed.length === 0) return;
    // One of them, at random: its way there leads there.
    const l = this.any(listed);
    const li = (await this.list()).find((x) => x.dataset.entry === l.key) as HTMLElement;
    const go = within(li).queryByRole('button', { name: /^Dorthin/ });
    if (go === null) {
      if (this.fields().some((e) => e.dataset.field === l.key)) this.fail(`no way to ${JSON.stringify(l)}, and its field is there`);
      return this.user.click(this.chip() as HTMLElement);
    }
    if (l.key.startsWith('press:') && !this.pressStores(l.key)) this.fail(`a way to ${JSON.stringify(l)}, which no press stores`);
    await this.user.click(go);
    await this.settle();
    await waitFor(() => {
      if (l.choice ? this.cursor?.closest(`[data-at="${l.key}"], [data-field="${l.key}"]`) == null : this.cursor?.dataset?.field !== l.key || this.cursor.value !== l.text) throw new Error('not there');
    }).catch(() => this.fail(`«Dorthin» does not lead to ${JSON.stringify(l)}; the cursor is on ${this.cursor?.outerHTML.slice(0, 160)}`));
    if (l.key.startsWith('press:')) await this.user.keyboard('{Escape}');
    else if (this.rnd() < 0.5) await this.user.tab();
  }
  /** Fällig and Gültig bis are one entry, carried from one kind to the other; words typed over keep a number. */
  private same(a: string, b: string): boolean {
    const due = /^set:(dueDate|validUntil)$/;
    return a === b || a.startsWith(`${b}#`) || (due.test(a) && due.test(b));
  }

  // --- what a person does ----------------------------------------------------------------------------

  private any<T>(of: readonly T[]): T {
    return of[Math.floor(this.rnd() * of.length)] as T;
  }
  private free(key: string): void {
    for (const k of [...this.owed.keys()]) if (this.same(k, key)) this.owed.delete(k);
  }
  private async type(at?: string): Promise<string> {
    const el = this.fields().find((e) => e.dataset.field === at) ?? this.any(this.fields());
    const key = el.dataset.field as string;
    let text = this.any(SAMPLES[sampleOf(key)] as readonly string[]);
    if (text !== '' && ['words', 'last'].includes(sampleOf(key))) text = `${text} ${++this.count}`;
    const back = text.endsWith('<');
    text = text.replace('<', '');
    const has = this.stored(key);
    await this.user.clear(el);
    if (text !== '') await this.user.type(el, text);
    if (back) await this.user.clear(el);
    const stands = el.value;
    this.free(key);
    this.taken.delete(key);
    // Typed back to what is stored nothing is owed; a day that is only derived is none that is stored.
    if (stands !== has || /supplyDate$/.test(key)) this.owed.set(key, stands);
    this.in = this.rnd() < 0.25 ? el : null;
    if (this.in === null) {
      if (this.rnd() < 0.3 && sampleOf(key) === 'day') await this.user.keyboard('{Enter}');
      await this.user.tab();
    }
    return `type ${key} «${stands}»${this.in === null ? '' : ' and stay'}`;
  }

  private acts(): (() => Promise<string>)[] {
    const out: (() => Promise<string>)[] = [];
    const add = (weight: number, when: unknown, run: () => Promise<string>) => {
      if (when !== null && when !== false && when !== undefined) for (let i = 0; i < weight; i++) out.push(run);
    };
    const by = (name: string | RegExp) => this.button(name);
    const press = (el: HTMLElement) => async () => {
      const word = el.getAttribute('aria-label') ?? el.textContent ?? '';
      await this.user.click(el);
      return `press ${word}`;
    };
    const click = (name: string | RegExp) => press(by(name) as HTMLElement);
    add(12, this.fields().length > 0, () => this.type());
    add(8, true, () => this.hurry());
    const kind = screen.queryByRole('combobox', { name: 'Typ' });
    add(5, kind, async () => {
      await this.user.click(kind as HTMLElement);
      // Leaving a field for it can have made the document, and its kind is settled then.
      const words = screen.queryAllByRole('option');
      if (words.length === 0) return 'kind: too late';
      const at = this.any(words);
      const word = at.textContent;
      await this.user.click(at);
      return `kind ${word}`;
    });
    const money = screen.queryByRole('combobox', { name: 'Währung' });
    add(3, money, async () => {
      await this.user.click(money as HTMLElement);
      const word = this.any(['Andere Währung', 'Andere Währung', 'EUR', 'CHF']);
      const at = screen.queryByRole('option', { name: word }) ?? screen.getByRole('option', { name: 'Andere Währung' });
      const chosen = at.textContent;
      await this.user.click(at);
      if (chosen !== 'Andere Währung') this.free('set:currency');
      return `currency ${chosen}`;
    });
    add(2, by(/^Kunde: /), async () => {
      // Ausstellen may have led there already; a second press would close the list again.
      if (screen.queryAllByRole('option', { name: /Muster AG|Beispiel GmbH/ }).length === 0) await this.user.click(by(/^Kunde: /) as HTMLElement);
      const at = this.any(screen.queryAllByRole('option', { name: /Muster AG|Beispiel GmbH/ }));
      const name = at.textContent;
      await this.user.click(at);
      return `customer ${name}`;
    });
    add(4, by(/^(Fällig|Gültig bis): /), () => click(/^(Fällig|Gültig bis): /)());
    add(2, by(/^10 Tage/), async () => {
      await this.user.click(by(/^10 Tage/) as HTMLElement);
      this.free('set:dueDate');
      return 'due in 10 days';
    });
    add(1, by(/^Kopftext/), () => click(/^Kopftext/)());
    add(1, by(/^Notiz/), () => click(/^Notiz/)());
    const rows = screen.queryAllByRole('button', { name: /^Position \d+ (öffnen|schliessen)$/ });
    add(4, rows.length > 0, () => press(this.any(rows))());
    const rates = screen.queryAllByRole('radio', { name: /%$/ });
    add(2, rates.length > 0, () => press(this.any(rates))());
    add(1, screen.queryByRole('checkbox', { name: 'Option' }), async () => {
      await this.user.click(screen.getByRole('checkbox', { name: 'Option' }));
      return 'option';
    });
    const gone = screen.queryAllByRole('button', { name: /^(Position \d+|Text|Zwischensumme) entfernen$|^Gruppe auflösen$/ });
    add(2, gone.length > 0, () => press(this.any(gone))());
    const grips = screen.queryAllByRole('button', { name: /verschieben$/ });
    add(1, grips.length > 0, async () => {
      const el = this.any(grips);
      const word = el.getAttribute('aria-label');
      act(() => el.focus());
      const way = this.any(['{ArrowDown}', '{ArrowUp}']);
      await this.user.keyboard(way);
      return `${word} ${way}`;
    });
    const more = by('Text, Zwischensumme, Gruppe, Seitenumbruch');
    add(2, more, async () => {
      await this.user.click(more as HTMLElement);
      const word = this.any(['Text', 'Zwischensumme', 'Gruppe']);
      await this.user.click(await screen.findByRole('menuitem', { name: word }));
      return `add ${word}`;
    });
    add(2, this.id !== null, async () => {
      act(() => this.cursor?.blur());
      await this.settle();
      for (const [key, text] of [...this.owed]) if (this.holds(key, text)) this.owed.delete(key);
      await this.user.keyboard('{Control>}z{/Control}');
      return 'undo';
    });
    add(2, true, async () => {
      const how = this.any(['lose', 'cut'] as const);
      this.book.then(this.id === null ? 'create_document' : 'document_edit', how);
      return `the next answer is ${how === 'lose' ? 'lost' : 'never asked for'}`;
    });
    const lines = this.read()?.lines ?? [];
    add(1, lines.length > 1, async () => {
      const at = this.any(lines);
      this.book.other(this.id as string, [{ op: 'line_remove', lineId: at.id }]);
      await act(async () => void window.dispatchEvent(new Event('focus')));
      return `an agent removes «${at.description}»`;
    });
    add(1, this.id, async () => {
      const id = this.id as string;
      this.page.unmount();
      await this.settle();
      this.owed.clear();
      this.show(`/documents/${id}`);
      return 'reload';
    });
    add(2, this.id, async () => {
      const id = this.id as string;
      const choice = await this.refusedChoice();
      await this.user.click(screen.getByRole('link', { name: 'Anderswo' }));
      await this.settle();
      const ask = screen.queryByRole('alertdialog');
      const left = this.open();
      if (ask === null ? left.length > 0 : left.length === 0 && !choice) this.fail(`leaving ${ask === null ? 'without a question' : 'asks about nothing'}: ${JSON.stringify(left)}`);
      if (ask !== null && this.rnd() < 0.5) {
        await this.user.click(within(ask).getByRole('button', { name: 'Weiter bearbeiten' }));
        return 'leave, and stay';
      }
      if (ask !== null) await this.user.click(within(ask).getByRole('button', { name: 'Verwerfen' }));
      await this.settle();
      this.owed.clear();
      await act(async () => void (await this.router.navigate(`/documents/${id}`)));
      return 'leave and come back';
    });
    add(1, this.id, async () => {
      const to = async (word: string) => {
        // It may be open from the time before.
        if (screen.queryByRole('radiogroup', { name: 'Beleg-Editor' }) === null) await this.user.click(by(/Ansicht anpassen/) as HTMLElement);
        await this.user.click(within(await screen.findByRole('radiogroup', { name: 'Beleg-Editor' })).getByRole('radio', { name: word }));
        await this.settle();
      };
      const choice = await this.refusedChoice();
      const id = this.id as string;
      await to('Bisherig');
      const over = screen.queryByRole('button', { name: /^(Entwurf speichern|Speichern)$/ }) !== null;
      const left = this.open();
      if (over ? left.length > 0 : left.length === 0 && !choice) this.fail(`the other editor ${over ? 'opens over' : 'does not open for'} ${JSON.stringify(left)}`);
      await this.escape();
      await to('Seite');
      await this.escape();
      // The old form of an offer lies over the list of offers, and the gear there leads back to the page.
      if (!this.router.state.location.pathname.includes(id)) await act(async () => void (await this.router.navigate(`/documents/${id}`)));
      await this.settle();
      return `the other editor${over ? ' and back' : ' waits'}`;
    });
    add(3, this.chip(), async () => {
      const li = this.any(await this.list());
      const key = li.dataset.entry as string;
      const text = li.querySelector('.beleg-open-text')?.textContent ?? '';
      await this.user.click(within(li).getByRole('button', { name: /^Verwerfen/ }));
      const mine = [...this.owed].find(([k, was]) => this.same(key, k) && was === text);
      if (mine !== undefined) this.owed.delete(mine[0]);
      return `let go of ${key} «${text}»`;
    });
    add(1, true, async () => {
      await this.escape();
      return 'Escape';
    });
    add(2, by(MAIN), () => this.issue());
    return out;
  }

  /** Escape in a day or in the last line takes back what was typed there. */
  private async escape(): Promise<void> {
    const el = this.cursor;
    await this.user.keyboard('{Escape}');
    const key = el?.dataset?.field;
    // Taken back, a page that waited for it goes on at once and the field is gone.
    if (key !== undefined && el !== null && (!el.isConnected || el.value === this.stored(key))) this.free(key);
  }

  private async issue(): Promise<string> {
    await this.user.click(this.button(MAIN) as HTMLElement);
    await this.settle();
    // What this press stores itself is no reason to hold it.
    const left = this.open().filter(([key]) => !this.pressStores(key));
    const card = screen.queryByRole('dialog', { name: /ausstellen|senden/i });
    if (left.length > 0 || (await this.refusedChoice())) {
      if (card !== null) this.fail(`Ausstellen opens over ${JSON.stringify(left)}`);
      // A refused choice is an entry, too: its place is as good as that of a text.
      const there = left.length === 0 || (await this.atRefusedChoice()) || left.some(([key, text]) => this.same(this.cursor?.dataset?.field ?? '', key) && this.cursor?.value === text);
      if (!there && left.some(([key]) => !key.startsWith('press:')) && screen.queryByRole('list', { name: 'Nicht gespeichert' }) === null) this.fail(`Ausstellen leads nowhere with ${JSON.stringify(left)} open; the cursor is on ${this.cursor?.outerHTML.slice(0, 160)}`);
      return 'issue: held';
    }
    if (card === null) return 'issue: something is missing';
    const go = within(card).getByRole<HTMLButtonElement>('button', { name: /^(Ausstellen|Als versendet markieren)$/ });
    if (go.disabled) this.fail('Ausstellen stays off');
    const asks = [...card.querySelectorAll<Control>('input[data-field^="press:customer"]')].filter((e) => !(e.dataset.field as string).includes('Country'));
    if (asks.length > 0 && this.rnd() < 0.8) {
      // All of the address, or half of it.
      const all = this.rnd() < 0.5;
      for (const el of asks) {
        if (!all && this.rnd() < 0.5) continue;
        const key = el.dataset.field as string;
        const text = /Zip/.test(key) ? '8001' : /HouseNo/.test(key) ? '7' : `Bahnhof ${++this.count}`;
        await this.user.clear(el);
        await this.user.type(el, text);
        this.owed.set(key, text);
      }
      if (this.rnd() < 0.5) {
        await this.user.keyboard('{Escape}');
        return `issue: typed ${all ? 'an address' : 'half an address'} and closed it`;
      }
    }
    const vat = card.querySelector<Control>('input[data-field="press:vatNumber"]');
    if (vat !== null && this.rnd() < 0.5) {
      // The company's own number, whole or half; closed over it, it stays an entry.
      const text = this.rnd() < 0.7 ? 'CHE-123.456.788' : 'CHE-12';
      await this.user.clear(vat);
      await this.user.type(vat, text);
      this.owed.set('press:vatNumber', text);
      if (this.rnd() < 0.3) {
        await this.user.keyboard('{Escape}');
        return 'issue: typed a VAT number and closed it';
      }
    }
    const seen = this.fields().map((e) => [e.dataset.field as string, e.value] as const);
    const id = this.id as string;
    await this.user.click(go);
    await this.settle();
    if (this.book.read(id).document.status === 'draft') {
      await this.user.keyboard('{Escape}');
      return 'issue: refused';
    }
    const gone = this.open();
    if (gone.length > 0) this.fail(`issued, and nowhere is ${JSON.stringify(gone)}`);
    // An emptied own date follows the terms, and the date they give stands on the button of its card.
    const differs = seen.filter(([key, value]) => !(key === 'set:dueDate' && value === '') && (this.stored(key) ?? value) !== value);
    if (differs.length > 0) this.fail(`issued with other values than the screen: ${JSON.stringify(differs.map(([key, value]) => [key, value, this.stored(key)]))}`);
    this.issued = true;
    return 'issued';
  }

  // --- over a slow line ------------------------------------------------------------------------------

  /** The last word at each place, as the database would say it, and what it was called. */
  private readonly said = new Map<string, { want: string; is: () => string; word: string }>();
  private say(place: string, word: string, want: unknown, is: () => unknown): string {
    this.said.set(place, { want: String(want ?? null), is: () => String(is() ?? null), word });
    return word;
  }

  /** One answer after the other comes back. Whatever the person is in keeps the cursor, and what they typed stands. */
  private async answers(typed: string | null): Promise<void> {
    const at = this.cursor;
    for (let i = 0; i < 40 && (this.waiting.length > 0 || this.out > 0); i++) {
      this.waiting.shift()?.();
      await act(async () => void (await new Promise<void>((r) => setTimeout(r, 4))));
      const now = this.cursor;
      const own = at !== null && /^(INPUT|TEXTAREA)$/.test(at.tagName);
      // A line that was refused takes its row with it, and the cursor goes back to its words.
      if (own && now !== at && !(!at.isConnected && now?.dataset.field === 'last')) this.fail(`an answer moved the cursor from ${at.dataset.field} to ${now?.outerHTML.slice(0, 120)}`);
      if (own && at.isConnected && typed !== null && at.value !== typed) this.fail(`an answer changed «${typed}» to «${at.value}» in ${at.dataset.field}`);
    }
  }

  /** Several things one after the other, faster than the answers. */
  private async hurry(): Promise<string> {
    await this.settle();
    const did: string[] = [];
    let typed: string | null = null;
    this.said.clear();
    this.slow = true;
    for (let i = 0, n = 1 + Math.floor(this.rnd() * 3); i < n; i++) {
      const [word, stands] = await this.any(this.quick())();
      did.push(word);
      typed = stands;
    }
    await act(async () => void (await new Promise<void>((r) => setTimeout(r, 4))));
    await this.answers(typed);
    this.slow = false;
    for (const go of this.waiting.splice(0)) go();
    await this.settle();
    const what = `over a slow line: ${did.join(', then ')}`;
    if (this.issued) return what;
    if (typed !== null) {
      const at = this.cursor as Control;
      // A row that was refused under the cursor left its figure to the list, under the row's own name.
      const gone = at.value === typed ? undefined : (await this.list()).find((li) => (li.dataset.entry ?? '').startsWith('line:new-') && li.querySelector('.beleg-open-text')?.textContent === typed)?.dataset.entry;
      const key = gone ?? (at.dataset.field as string);
      if (gone !== undefined && at.dataset.field === 'last') this.owed.set('last', at.value);
      if (key === 'last' && this.read()?.lines.some((l) => l.description === typed)) this.fail(`${what}: «${typed}» became a line while it was typed`);
      this.owed.set(key, typed);
      this.taken.delete(key);
    }
    const listed = this.said.size === 0 ? [] : (await this.list()).flatMap((li) => [li.dataset.entry ?? '', `new:${li.querySelector('.beleg-open-text')?.textContent ?? ''}`]);
    for (const [place, { want, is, word }] of this.said) if (is() !== want && !listed.includes(place.replace(/^price:/, 'new:'))) this.fail(`${what}: the last word at ${place} was «${word}» (${want}), the database has ${is()}`);
    // An article that was refused (no price in this currency) is an entry under a name of its own.
    if (listed.length > 0) for (const li of await this.list()) {
      const text = li.querySelector('.beleg-open-text')?.textContent ?? '';
      const key = li.dataset.entry as string;
      // So are the figures typed into its row, which never came.
      if (li.dataset.when !== 'choice' && (this.said.has(`new:${text}`) || (key.startsWith('line:new-') && ['12', '50'].includes(text)))) this.owed.set(key, text);
    }
    // The list was opened over the field.
    if (typed !== null) this.in = this.cursor?.value === typed ? this.cursor : null;
    return what;
  }

  /** What one does without waiting: the words for the log, and the text the cursor is left in. */
  private quick(): (() => Promise<[string, string | null]>)[] {
    const out: (() => Promise<[string, string | null]>)[] = [];
    const click = async (el: HTMLElement | null | undefined) => void (el != null && (await this.user.click(el)));
    const line = (id: string) => this.read()?.lines.find((l) => l.id === id);
    const times = 2 + Math.floor(this.rnd() * 2);

    const rates = screen.queryAllByRole('radio', { name: /^(8\.1|2\.6|3\.8) %$/ });
    const row = rates[0]?.closest<HTMLElement>('[data-row]')?.dataset.row;
    if (rates.length > 0 && row !== undefined && line(row) !== undefined) {
      out.push(async () => {
        const words: string[] = [];
        for (let i = 0; i < times; i++) {
          const at = this.any(screen.queryAllByRole('radio', { name: /^(8\.1|2\.6|3\.8) %$/ }));
          const word = at.textContent as string;
          await click(at);
          words.push(this.say(`line:${row}:taxCode`, word, { '8.1 %': 'UST81', '2.6 %': 'UST26', '3.8 %': 'UST38' }[word], () => line(row)?.taxCode));
        }
        return [`MWST ${words.join(', ')}`, null];
      });
    }
    if (this.button(/^Kunde: /) !== null) {
      out.push(async () => {
        const words: string[] = [];
        for (let i = 0; i < times; i++) {
          await click(this.button(/^Kunde: /));
          const at = this.any(screen.queryAllByRole('option', { name: /Muster AG|Beispiel GmbH/ }));
          if (at === undefined) break;
          const word = /Muster AG|Beispiel GmbH/.exec(at.textContent ?? '')?.[0] as string;
          await click(at);
          const id = (this.book.must('list_contacts').contacts as { id: string; name: string }[]).find((c) => c.name === word)?.id;
          words.push(this.say('set:contactId', word, id, () => this.read()?.document.contactId));
        }
        return [`Kunde ${words.join(', ')}`, null];
      });
    }
    const due = () => this.button(/^(Fällig|Gültig bis): /);
    if (due() !== null) {
      out.push(async () => {
        const quote = /^Gültig/.test(due()?.getAttribute('aria-label') ?? '');
        const key = quote ? 'set:validUntil' : 'set:dueDate';
        const words: string[] = [];
        this.free(key);
        for (let i = 0; i < times; i++) {
          if (due()?.getAttribute('aria-expanded') !== 'true') await click(due());
          const own = this.fields().find((e) => e.dataset.field === key);
          const is = () => this.read()?.document[key.slice(4)] as string | null;
          if (own !== undefined && this.rnd() < 0.4) {
            // Escape goes back to what stood there: a day that only follows the terms is none that is stored.
            const was = own.value;
            const before = this.said.get(key)?.want ?? is();
            await this.user.clear(own);
            await this.user.type(own, '01.02.2027');
            await this.user.keyboard('{Enter}');
            words.push(this.say(key, '01.02.2027', '2027-02-01', is));
            if (this.rnd() < 0.5) {
              await this.user.keyboard('{Escape}');
              words.push(this.say(key, `Escape to «${was}»`, before, is));
            }
            continue;
          }
          const at = this.any([...document.querySelectorAll<HTMLElement>('.beleg-due .beleg-o')]);
          const days = /^(10|30|60) Tage\d/.exec(at.textContent ?? '')?.[1];
          const word = at.textContent as string;
          await click(at);
          words.push(this.say(key, word, days === undefined ? null : addDays(bookToday(), Number(days)), is));
        }
        return [`Fällig ${words.join(', ')}`, null];
      });
    }
    const prints = document.querySelector<HTMLElement>('[data-field^="part:"][data-field$=":hidden"]');
    if (prints !== null) {
      out.push(async () => {
        const key = prints.dataset.field as string;
        const part = () => this.read()?.parts.find((p) => p.id === key.split(':')[1]);
        let hidden = (this.said.get(key)?.want ?? String(part()?.hidden)) === 'true';
        for (let i = 0; i < times; i++) {
          await click(document.querySelector<HTMLElement>(`[data-field="${key}"]`));
          hidden = !hidden;
        }
        this.say(key, hidden ? 'prints not' : 'prints', hidden, () => part()?.hidden);
        return [`Druckt ${times} times`, null];
      });
    }
    const texts = this.fields().filter((e) => /:(description|quantity)$/.test(e.dataset.field as string) && line((e.dataset.field as string).split(':')[1] as string) !== undefined && !this.owed.has(e.dataset.field as string));
    if (texts.length > 0) {
      out.push(async () => {
        const el = this.any(texts);
        const key = el.dataset.field as string;
        const was = el.value;
        const other = key.endsWith('quantity') ? '7' : `Anders ${++this.count}`;
        const is = () => this.stored(key);
        for (const text of [other, was]) {
          const now = document.querySelector<Control>(`[data-field="${key}"]`) as Control;
          await this.user.clear(now);
          if (text !== '') await this.user.type(now, text);
          await this.user.tab();
          this.say(key, text, text, is);
        }
        return [`${key} «${other}», «${was}»`, null];
      });
    }
    const last = () => this.fields().find((e) => e.dataset.field === 'last');
    if (last() !== undefined && !this.owed.has('last')) {
      for (let k = 0; k < 3; k++) {
        out.push(async () => {
          const word = `Regie ${++this.count}`;
          const item = this.rnd() < 0.3;
          await this.user.clear(last() as Control);
          await this.user.type(last() as Control, item ? 'Mineral' : word);
          await this.user.keyboard(item ? '{Enter}' : '{Tab}');
          // The hands go on where the cursor is.
          await this.user.keyboard('12');
          const name = item ? 'Mineral' : word;
          const mine = (this.read()?.lines ?? []).map((l) => l.id);
          const made = () => this.read()?.lines.filter((l) => l.description === name && (!item || !mine.includes(l.id) || l.quantityMilli === 12000)).pop();
          this.say(`new:${name}`, `${name} 12`, 12000, () => made()?.quantityMilli);
          if (this.rnd() < 0.4) {
            // Still being typed: it is owed like every text in the field in use, not said yet.
            this.said.delete(`new:${name}`);
            return [`${name}, 12 and stay`, '12'];
          }
          await this.user.keyboard('{Enter}');
          if (!item) {
            await this.user.keyboard('50{Enter}');
            this.say(`price:${name}`, `${name} at 50`, 5000, () => made()?.unitPriceMinor);
          }
          const next = `Halb ${++this.count}`;
          await this.user.keyboard(next);
          return [`${name}, 12, on to «${next}» and stay`, next];
        });
      }
      const go = this.button(MAIN);
      if (go !== null) {
        out.push(async () => {
          await click(go);
          const next = `Halb ${++this.count}`;
          if (last() === undefined) return ['Ausstellen', null];
          await click(last());
          await this.user.keyboard(next);
          return [`Ausstellen, on to «${next}» and stay`, next];
        });
      }
    }
    if (out.length === 0) out.push(async () => ['nothing', null]);
    return out;
  }

  async run(steps: number): Promise<void> {
    try {
      await this.settle();
      await screen.findByRole('button', { name: MAIN });
      for (let i = 0; i < steps && !this.issued; i++) {
        const before = this.places();
        const act = this.any(this.acts());
        // What just opened under the finger is what one mostly fills in next.
        const fresh = this.fresh.filter((k) => before.includes(k));
        this.log.push(await (fresh.length > 0 && this.rnd() < 0.5 ? this.type(this.any(fresh)) : act()));
        await this.settle();
        if (!this.issued) await this.check();
        this.fresh = this.places().filter((k) => !before.includes(k));
        await this.settle();
      }
    } catch (e) {
      const why = (e as Error).message;
      if (why.startsWith('walk ')) throw e;
      this.fail(why.slice(0, 500));
    } finally {
      cleanup();
      resetSettingsCatalogForTests();
      localStorage.clear();
      sessionStorage.clear();
    }
  }
}

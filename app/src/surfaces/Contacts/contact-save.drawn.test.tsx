/**
 * The save of a changed contact, drawn (`contact-save.md`): one person at the form, another in the books, answers lost, late
 * and out of order, saves that arrive long after a later one. Whatever is drawn:
 *  - no value of somebody else is written over that this form had not shown before the click;
 *  - a save never undoes a later one;
 *  - nothing typed is gone, except stored or let go;
 *  - a click that neither sends nor closes says so;
 *  - when the form closes itself, the books hold what every field of it showed, typed or not, or what somebody else has
 *    written since. One thing nobody can tell: a save let go of that arrives after the form has read the books, while
 *    nothing was sent since.
 * Reads fail too, or are answered late and out of order; the page may open the form with what it had read before; what was
 * let go of is taken back; a double click comes as one, and a held Enter as the browser sends it.
 * The seeds are fixed. Invented names.
 */
import { afterEach, beforeEach, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse } from '../../lib/client';
import { kept as thisWindow } from '../../lib/keptEntry';
import { personIs } from '../../lib/person';
import { I18nProvider } from '../../i18n';
import { ContactEditor } from './ContactEditor';
import type { Contact } from './model';

type Field = 'name' | 'email' | 'city';
const FIELDS: Field[] = ['name', 'email', 'city'];
const LABEL = { name: 'Name', email: 'E-Mail', city: 'Ort' } as const;
type Texts = Record<Field, string>;
const START: Texts = { name: 'Probst', email: '', city: '' };

type Values = Readonly<Record<string, unknown>>;
/** The city is a part of the address, one value for the engine. */
const STORED = { name: 'name', email: 'email', city: 'address' } as const;
const has = (values: Values, f: Field): boolean => STORED[f] in values;
const textOf = (values: Values, f: Field): string => {
  const value = f === 'city' ? (values.address as { city?: string } | null | undefined)?.city : values[f];
  return (value ?? '') as string;
};
const storedAs = (f: Field, text: string): unknown => (text === '' ? null : f === 'city' ? { city: text } : text);

interface Save {
  readonly n: number;
  readonly patch: Values;
  readonly expected: Values;
  readonly key: string;
  readonly attempt: number;
  /** What the form had shown when it was sent. */
  readonly seen: ReadonlySet<string>;
  answer: RestResponse | null;
  readonly say: (response: RestResponse) => void;
  said: boolean;
  /** Let go of, or refused: it left nothing open in the form. */
  over: boolean;
  /** Let go of, and the form has read the books since its answer was given up. */
  forgotten: boolean;
}

function drawn(seed: number) {
  let state = seed * 2654435761;
  return (below: number) => {
    state = (Math.imul(state ^ (state >>> 15), 2246822507) + 0x6d2b79f5) | 0;
    return ((state ^ (state >>> 13)) >>> 0) % below;
  };
}

/** More of them by hand: `DRAWN_FROM=100 DRAWN_BLOCKS=200 npx vitest run ...`. */
const FROM = Number(process.env.DRAWN_FROM ?? 0);
const BLOCKS = Number(process.env.DRAWN_BLOCKS ?? 24);
const LOST: RestResponse = { status: 0, body: { ok: false, error: 'transport_error' } };
const settle = () => act(() => new Promise((go) => setTimeout(go, 0)));

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  thisWindow.anew();
  personIs('user_1');
});
afterEach(cleanup);

async function run(seed: number, steps: number): Promise<void> {
  const draw = drawn(seed);
  const log: string[] = [];
  const books: Texts = { name: 'Probst', email: '', city: '' };
  const byOther: Record<Field, boolean> = { name: false, email: false, city: false };
  const saves: Save[] = [];
  const used = new Map<string, string>();
  /** Of each field the newest save the books took. */
  const written: Record<Field, number> = { name: 0, email: 0, city: 0 };
  let count = 0;
  let open = false;
  let readFails = false;
  /** Readings still on their way, each with what the books held when it was asked. */
  const slow: (() => void)[] = [];
  let ending = false;
  /** What the page has read of the contact at any time, what the form was opened with, and the saves the last «Eingaben verwerfen» let go of. */
  const page: Contact[] = [];
  let opening: Contact | null = null;
  let dropped: Save[] = [];
  /** Written by a forgotten save, and how many saves had gone out by then. */
  const untold: Partial<Record<Field, number>> = {};
  /** What was typed and is neither stored nor let go. */
  let typed: Partial<Texts> = {};
  const seen = new Set<string>();
  const fail = (what: string) => {
    throw new Error(`seed ${seed}: ${what}\n${log.join('\n')}`);
  };

  /** `update_contact` as the engine does it. */
  const arrive = (save: Save) => {
    const args = JSON.stringify([save.patch, save.expected, save.attempt]);
    if (used.has(save.key) && used.get(save.key) !== args) save.answer = { status: 409, body: { ok: false, error: 'idempotency_key_conflict' } };
    else {
      const changed = FIELDS.filter((f) => has(save.expected, f) && books[f] !== textOf(save.expected, f) && books[f] !== textOf(save.patch, f));
      if (changed.length > 0) save.answer = { status: 422, body: { ok: false, error: 'value_changed', changed: changed.map((f) => ({ field: STORED[f], now: storedAs(f, books[f]) })) } };
      else {
        used.set(save.key, args);
        for (const f of FIELDS.filter((one) => has(save.patch, one))) {
          const now = textOf(save.patch, f);
          const newest = written[f];
          written[f] = Math.max(newest, save.n);
          if (books[f] === now) continue;
          if (byOther[f] && !save.seen.has(`${f}:${books[f]}`)) fail(`${f} «${books[f]}» of somebody else written over unseen by «${now}»`);
          if (save.n < newest) fail(`a save undid a later one: ${f} «${now}» over «${books[f]}»`);
          books[f] = now;
          byOther[f] = false;
          if (save.forgotten) untold[f] = count;
        }
        save.answer = { status: 200, body: { ok: true } };
      }
    }
    log.push(`  save ${save.n} arrives: ${JSON.stringify(save.answer?.body)}`);
  };

  /** The form reads the books: a typed value it finds there is stored, whatever becomes of it afterwards. */
  const reads = () => {
    for (const f of FIELDS) {
      if (typed[f] === books[f]) delete typed[f];
      delete untold[f];
    }
    for (const one of saves) one.forgotten ||= one.over && one.said;
    return contact();
  };
  const readsSlowly = async () => {
    const now = contact();
    const held = { ...books };
    for (const f of FIELDS) delete untold[f];
    for (const one of saves) one.forgotten ||= one.over && one.said;
    log.push(`  a slow read goes out: ${JSON.stringify(held)}`);
    await new Promise<void>((go) => slow.push(go));
    log.push(`  a slow read is answered: ${JSON.stringify(held)}`);
    for (const f of FIELDS) if (typed[f] === held[f]) delete typed[f];
    return now;
  };
  const contact = (): Contact => ({ id: 'k1', partyRole: 'customer', kind: 'company', name: books.name, email: books.email === '' ? null : books.email, vatNumber: null, defaultCurrency: 'CHF', paymentTermsDays: 30, address: storedAs('city', books.city) }) as unknown as Contact;
  const client = new TillClient(async (action, input) => {
    if (action === 'get_contact' && readFails) return (log.push('  a read fails'), LOST);
    if (action === 'get_contact') return { status: 200, body: { ok: true, contact: !ending && draw(3) === 0 ? await readsSlowly() : reads() } } as RestResponse;
    const { patch, expected, idempotencyKey, attempt } = input as { patch: Save['patch']; expected: Save['expected']; idempotencyKey: string; attempt: number };
    return new Promise<RestResponse>((say) => {
      saves.push({ n: (count += 1), patch, expected, key: idempotencyKey, attempt, seen: new Set(seen), answer: null, say, said: false, over: false, forgotten: false });
      log.push(`  save ${count} goes out: ${JSON.stringify([patch, expected, idempotencyKey.slice(0, 4)])}`);
    });
  });

  const input = (f: Field) => screen.getByLabelText<HTMLInputElement>(LABEL[f]);
  const look = () => {
    if (!open) return;
    const said = document.body.textContent ?? '';
    for (const f of FIELDS) {
      seen.add(`${f}:${input(f).value}`);
      if (said.includes(`Inzwischen geändert: ${books[f]}`)) seen.add(`${f}:${books[f]}`);
      const mine = typed[f];
      if (mine === undefined || input(f).value === mine) continue;
      // Typed back to what the form began with, and no save of it is open: nothing is typed.
      if ((mine === 'Probst' || mine === '') && !saves.some((s) => !s.over && has(s.patch, f))) {
        delete typed[f];
        continue;
      }
      // Stored in the meantime: a save that carried it was answered so.
      if (!saves.some((s) => s.answer?.status === 200 && s.said && textOf(s.patch, f) === mine && has(s.patch, f))) fail(`${f}: typed «${mine}», shown «${input(f).value}»`);
      delete typed[f];
    }
    if (/Inzwischen geleert/.test(said)) for (const f of FIELDS) if (books[f] === '') seen.add(`${f}:`);
  };
  const show = (again: Contact | null = null) => {
    open = true;
    page.push(contact());
    const isStale = draw(3) === 0;
    if (isStale) log.push('opens with what the page had read before');
    const at = again ?? (isStale ? page[draw(page.length)]! : contact());
    opening = at;
    render(
      <TillClientProvider client={client}>
        <I18nProvider>
          <ContactEditor mode="edit" workspaceId="ws_test" contact={at} baseCurrency="CHF" onSaved={() => undefined} onClose={() => (open = false)} />
        </I18nProvider>
      </TillClientProvider>,
    );
  };
  /** Did the form close itself? Then the books hold what was typed, or what somebody else has written since. */
  const closed = (shown: Texts) => {
    if (open) return;
    log.push('  the form closes itself');
    for (const f of FIELDS) if (!byOther[f] && books[f] !== shown[f] && untold[f] !== count) fail(`closed showing ${f} «${shown[f]}», the books hold «${books[f]}»`);
    typed = {};
    cleanup();
  };
  const saveButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Speichern' });

  const shownNow = (): Texts => ({ name: input('name').value, email: input('email').value, city: input('city').value });
  /** One click, a double one, or Enter held down: a browser turns each repeated keydown nobody stops into a click. */
  const press = () => {
    const how = draw(4);
    if (how < 2) fireEvent.click(saveButton(), { detail: 1 });
    if (how === 2) {
      fireEvent.click(saveButton(), { detail: 1 });
      again = () => fireEvent.click(saveButton(), { detail: 2 });
    }
    if (how === 3) {
      fireEvent.click(saveButton(), { detail: 0 });
      again = () => fireEvent.keyDown(saveButton(), { key: 'Enter', repeat: true }) && fireEvent.click(saveButton(), { detail: 0 });
    }
  };
  let again: (() => unknown) | null = null;

  const step = async (): Promise<void> => {
    const f = FIELDS[draw(3)]!;
    const waiting = saves.filter((s) => s.answer === null);
    const unsaid = saves.filter((s) => !s.said);
    switch (draw(16)) {
      case 0:
      case 1:
      case 2: {
        if (!open) return show();
        const back = draw(3) === 0;
        const value = back ? (f === 'name' ? 'Probst' : '') : `m${count}${draw(1000)}${f === 'email' ? '@probst.example' : ''}`;
        if (input(f).value === value) return;
        log.push(`types ${f} «${value}»`);
        fireEvent.change(input(f), { target: { value } });
        typed[f] = value;
        return;
      }
      case 3:
      case 4: {
        if (!open) return show();
        if (saveButton().disabled) return;
        log.push('saves');
        const shown = shownNow();
        const sent = count;
        press();
        await settle();
        if (open && count === sent && !saveButton().disabled && screen.queryAllByRole('alert').length === 0) fail('a click that neither sends nor closes says nothing');
        return closed(shown);
      }
      case 5: {
        // Something new, what stood there at the start, or what this person had typed once.
        const other = draw(3);
        const mine = saves.map((one) => (has(one.patch, f) ? textOf(one.patch, f) : null)).filter((text) => text !== null);
        books[f] = other === 1 ? START[f] : other === 2 && mine.length > 0 ? mine[draw(mine.length)]! : `f${draw(100000)}${f === 'email' ? '@fremd.example' : ''}`;
        byOther[f] = true;
        log.push(`somebody else writes ${f} «${books[f]}»`);
        return;
      }
      case 6: {
        const one = waiting[draw(waiting.length || 1)];
        if (one !== undefined) arrive(one);
        return;
      }
      case 7: {
        const one = unsaid[draw(unsaid.length || 1)];
        if (one === undefined) return;
        const lost = draw(2) === 0;
        if (!lost && one.answer === null) arrive(one);
        one.said = true;
        one.over ||= !lost && one.answer?.status !== 200;
        log.push(`  save ${one.n} ${lost ? 'has no answer' : 'is answered'}`);
        const shown = open ? shownNow() : null;
        if (lost) one.answer = one.answer === null ? null : { status: 599, body: { ok: false, error: 'transport_error' } };
        one.say(lost ? LOST : one.answer!);
        await settle();
        // The second click, or the Enter still held: it comes before anybody has read what the form says by now.
        const more = again;
        again = null;
        if (more !== null && open && !saveButton().disabled) {
          log.push('  the click repeats');
          more();
          await settle();
        }
        return shown === null ? undefined : closed(shown);
      }
      case 8: {
        if (!open) return show();
        log.push('leaves');
        open = false;
        again = null;
        cleanup();
        return;
      }
      case 9: {
        readFails = !readFails;
        return;
      }
      case 10: {
        const one = slow.splice(draw(slow.length || 1), 1)[0];
        const shown = open ? shownNow() : null;
        one?.();
        await settle();
        return shown === null ? undefined : closed(shown);
      }
      case 11: {
        const undo = open ? screen.queryByRole('button', { name: 'Rückgängig' }) : null;
        if (undo === null) return;
        log.push('takes it back');
        for (const one of dropped) one.over = one.forgotten = false;
        dropped = [];
        fireEvent.click(undo);
        return;
      }
      case 12: {
        if (!open) return;
        log.push('the page mounts the form again, with what it had opened it with');
        again = null;
        cleanup();
        return show(opening);
      }
      default: {
        const letGo = open ? screen.queryByRole('button', { name: 'Eingaben verwerfen' }) : null;
        if (letGo === null) return;
        log.push('lets go');
        typed = {};
        dropped = saves.filter((one) => !one.over);
        for (const one of dropped) one.over = true;
        fireEvent.click(letGo);
      }
    }
  };
  for (let i = 0; i < steps; i += 1) {
    await step();
    await settle();
    look();
  }
  // Everything still on its way ends. Then nobody else writes and everything is answered: the form closes after a few clicks,
  // the first of which may only show something, and nothing is left behind.
  const answerAll = async () => {
    for (const one of saves) {
      if (one.answer === null) arrive(one);
      if (!one.said) one.said = (one.say(one.answer!), true);
    }
    await settle();
  };
  readFails = false;
  ending = true;
  while (slow.length > 0) {
    slow.shift()!();
    await settle();
  }
  await answerAll();
  look();
  if (!open) return;
  for (let click = 1; click <= 4; click += 1) {
    log.push('saves, at the end');
    const shown = shownNow();
    fireEvent.click(saveButton(), { detail: 1 });
    await settle();
    await answerAll();
    // Sent again within the same click.
    await answerAll();
    await answerAll();
    closed(shown);
    if (!open) break;
    look();
  }
  if (open) fail('four clicks do not store it');
  const left = Object.keys(sessionStorage).filter((name) => name.includes('contacts.edit/'));
  if (left.length > 0) fail('stored, and still held');
}

it.each(Array.from({ length: BLOCKS }, (_, block) => FROM + block))('block %i of the drawn saves', async (block) => {
  for (let i = 0; i < 5; i += 1) {
    await run(block * 5 + i + 1, 45);
    cleanup();
    sessionStorage.clear();
    thisWindow.anew();
  }
}, 60_000);

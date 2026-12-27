/**
 * The question field of the page Zugriff (US-A24.89, the owner's pick C of 23.12.2026): a line of text read as a question
 * («Wer darf Zahlungen erfassen?») or a need («Anna Keller soll Belege versenden, aber nicht Zahlungen erfassen»), and the
 * lines it offers while it is typed.
 *
 * NOTHING IS GUESSED. A right is found by its own words, a person by their name; what is not found is no question and stays
 * what it was, a search of the people list. Which rights a need moves is the engine's (`plan_access_need`).
 */

export interface AskItem {
  id: string;
  label: string;
}

export interface AskPerson {
  memberId: string;
  name: string;
}

/** The words of the page's language that make a sentence of it. */
export interface AskWords {
  locale: string;
  /** «Wer darf» */
  who: string;
  /** «soll» */
  should: string;
  /** «nicht» */
  not: string;
  /** «aber nicht» */
  butNot: string;
  /** «und» */
  and: string;
}

export interface AskSources {
  words: AskWords;
  rights: readonly AskItem[];
  /** Single activities, found by typing in a question only: a need is made of rights. */
  actions: readonly AskItem[];
  /** The people a need may be asked for; empty for somebody who may only look. */
  people: readonly AskPerson[];
}

export type Ask = { kind: 'who'; item: AskItem; action: boolean } | { kind: 'need'; person: AskPerson; may: readonly AskItem[]; mayNot: readonly AskItem[] };

/** A line as far as it is understood. `rest` is what is still being typed. */
export type Read =
  | { stage: 'open'; rest: string }
  | { stage: 'who'; rest: string; ask: Ask | null }
  | { stage: 'need'; rest: string; person: AskPerson; may: readonly AskItem[]; mayNot: readonly AskItem[]; not: boolean; stem: string; ask: Ask | null };

const lower = (s: string): string => s.toLocaleLowerCase('de-CH');
const squeeze = (s: string): string => s.replace(/\s+/g, ' ').trimStart();

/** The first word of these labels is no noun, so it is small inside a German sentence. */
const SMALL_FIRST = new Set(['Buchen', 'Den', 'Die', 'Das', 'Der', 'Ein', 'Eine', 'Einen', 'Einzelne', 'Echte', 'Eigene', 'Geteilte', 'Geschlossene', 'Lokale', 'Lokalen', 'Abgelaufene', 'Aufgezeichnete', 'Unverrechnete']);

/** A right's name as it stands inside a sentence: «Wer darf buchen?», «Who may post entries?». */
export function inSentence(label: string, locale: string): string {
  const first = /^\S+/.exec(label)?.[0] ?? '';
  const small = locale === 'en' ? !/^.[A-Z]/.test(first) : SMALL_FIRST.has(first);
  return small ? label.charAt(0).toLowerCase() + label.slice(1) : label;
}

/** The longest name the text starts with, at the end of a word. */
function itemAt(text: string, items: readonly AskItem[]): AskItem | null {
  const l = lower(text);
  let best: AskItem | null = null;
  for (const item of items) {
    const name = lower(item.label);
    if (l.startsWith(name) && !/^[\p{L}\p{N}]/u.test(l.slice(name.length)) && (best === null || name.length > best.label.length)) best = item;
  }
  return best;
}

function starts(text: string, word: string): boolean {
  const l = lower(text);
  return l === lower(word) || l.startsWith(`${lower(word)} `);
}

function personOf(name: string, people: readonly AskPerson[]): AskPerson | null {
  const wanted = lower(name.trim());
  if (wanted === '') return null;
  const same = people.filter((p) => lower(p.name) === wanted);
  if (same.length > 0) return same.length === 1 ? (same[0] as AskPerson) : null;
  const begins = people.filter((p) => lower(p.name).startsWith(`${wanted} `));
  return begins.length === 1 ? (begins[0] as AskPerson) : null;
}

export function readAsk(typed: string, { words, rights, actions, people }: AskSources): Read {
  const text = squeeze(typed);
  if (starts(text, words.who)) {
    const rest = text.slice(words.who.length).trimStart().replace(/\s*\?\s*$/, '');
    const wanted = lower(rest.trim());
    const right = rights.find((r) => lower(r.label) === wanted);
    const item = right ?? actions.find((a) => lower(a.label) === wanted);
    return { stage: 'who', rest: item === undefined ? rest : '', ask: item === undefined ? null : { kind: 'who', item, action: right === undefined } };
  }
  // A name can hold the word itself, so every place it stands at is tried.
  const should = ` ${lower(words.should)}`;
  for (let at = lower(text).indexOf(should); at > 0; at = lower(text).indexOf(should, at + 1)) {
    const after = text.slice(at + should.length);
    if (after !== '' && !after.startsWith(' ')) continue;
    const person = personOf(text.slice(0, at), people);
    if (person === null) continue;
    const may: AskItem[] = [];
    const mayNot: AskItem[] = [];
    let not = false;
    let rest = after;
    /** The line ends in «,», «und» or «nicht»: it waits for one more right. */
    let waits = false;
    for (;;) {
      const between = /^[\s,]*/.exec(rest)?.[0] ?? '';
      if (between.includes(',')) waits = true;
      rest = rest.slice(between.length);
      if (starts(rest, words.butNot)) {
        not = waits = true;
        rest = rest.slice(words.butNot.length);
        continue;
      }
      if (starts(rest, words.not)) {
        not = waits = true;
        rest = rest.slice(words.not.length);
        continue;
      }
      if (may.length + mayNot.length > 0 && starts(rest, words.and)) {
        waits = true;
        rest = rest.slice(words.and.length);
        continue;
      }
      const item = itemAt(rest, rights);
      if (item === null) break;
      const list = not ? mayNot : may;
      if (!list.includes(item)) list.push(item);
      rest = rest.slice(item.label.length);
      waits = false;
    }
    const stem = sentence(person, may, mayNot, words);
    const whole = rest === '' && !waits && may.length + mayNot.length > 0;
    return { stage: 'need', rest: rest.trim(), person, may, mayNot, not, stem, ask: whole ? { kind: 'need', person, may, mayNot } : null };
  }
  return { stage: 'open', rest: text.trim() };
}

/** The line in full words, as the answer's title says it. */
export function sentence(person: AskPerson, may: readonly AskItem[], mayNot: readonly AskItem[], words: AskWords): string {
  const names = (items: readonly AskItem[]) => items.map((i) => inSentence(i.label, words.locale)).join(', ');
  const head = `${person.name} ${words.should}`;
  if (may.length === 0) return mayNot.length === 0 ? head : `${head} ${words.not} ${names(mayNot)}`;
  return mayNot.length === 0 ? `${head} ${names(may)}` : `${head} ${names(may)}, ${words.butNot} ${names(mayNot)}`;
}

export const question = (item: AskItem, words: AskWords): string => `${words.who} ${inSentence(item.label, words.locale)}?`;

export interface AskLine {
  key: string;
  group: 'who' | 'someone';
  /** What the list says. */
  label: string;
  /** What the field holds once it is chosen. */
  text: string;
  /** The right or activity the line is about, for the count or the «darf» beside it. */
  item?: AskItem;
  action?: boolean;
  person?: AskPerson;
}

/** The rights a doubt is most often about, offered before anything is typed. */
export const FIRST_RIGHTS: readonly string[] = ['pay', 'post', 'hr.payroll', 'manage_master_data', 'unlock_period', 'vat_file'];

function matches(items: readonly AskItem[], typed: string): AskItem[] {
  const parts = lower(typed).split(/[\s,?]+/).filter((p) => p !== '');
  const hits = items.filter((i) => parts.every((p) => lower(i.label).includes(p)));
  const place = (i: AskItem) => (lower(i.label).startsWith(parts[0] ?? '') ? 0 : 1);
  return hits.sort((a, b) => place(a) - place(b));
}

const first = (rights: readonly AskItem[]): AskItem[] => FIRST_RIGHTS.flatMap((id) => rights.filter((r) => r.id === id));

/** What the list under the field offers for the line so far. */
export function askLines(read: Read, { words, rights, actions, people }: AskSources): AskLine[] {
  const who = (item: AskItem, action = false): AskLine => ({ key: `who:${item.id}`, group: 'who', label: item.label, text: question(item, words), item, action });
  const someone = (person: AskPerson): AskLine => ({ key: `someone:${person.memberId}`, group: 'someone', label: `${person.name} ${words.should} …`, text: `${person.name} ${words.should} `, person });
  if (read.stage === 'who') {
    if (read.ask !== null) return [];
    if (read.rest === '') return first(rights).map((r) => who(r));
    return [...matches(rights, read.rest).slice(0, 8).map((r) => who(r)), ...matches(actions, read.rest).slice(0, 6).map((a) => who(a, true))];
  }
  if (read.stage === 'need') {
    const { person, may, mayNot, not, stem } = read;
    const used = new Set([...may, ...mayNot].map((i) => i.id));
    const left = rights.filter((r) => !used.has(r.id));
    const line = (item: AskItem): AskLine => {
      const next = not ? sentence(person, may, [...mayNot, item], words) : sentence(person, [...may, item], mayNot, words);
      return { key: `need:${item.id}`, group: 'someone', label: item.label, text: next, item, person };
    };
    if (read.rest !== '') return matches(left, read.rest).slice(0, 8).map(line);
    if (used.size === 0) return first(left).map(line);
    const more: AskLine[] = not || may.length === 0 ? [] : [{ key: 'but', group: 'someone', label: `${words.butNot} …`, text: `${stem}, ${words.butNot} `, person }];
    return read.ask === null ? first(left).map(line) : more;
  }
  if (read.rest === '') return [...first(rights).map((r) => who(r)), ...people.slice(0, 3).map(someone)];
  const wanted = lower(read.rest);
  return [...matches(rights, read.rest).slice(0, 6).map((r) => who(r)), ...people.filter((p) => lower(p.name).includes(wanted)).slice(0, 4).map(someone)];
}

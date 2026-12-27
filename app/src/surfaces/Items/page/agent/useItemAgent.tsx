/**
 * WHAT TILL ANSWERS ITSELF ABOUT AN ITEM (D324, P7, slice 1; US-D00.80, .81), handed to the agent of the frame (round 2412-3: the
 * item page's own panel became the one of every page, its questions stay). A closed list: the engine says which questions this
 * person may ask of this item (`item_questions`) and answers each with rows of figures (`item_answer`), which stand under the
 * page's own words (`./words.ts`). What is not in the list is not answered here, and a question the person has no right to is
 * not offered (the engine closes it too).
 *
 * UNITS (owner's pick «Table», 24.12.2026): a sentence about the units of the item that is read to the last word (`./unitQuestion.ts`)
 * is one of these questions with what it names; an order («Karton ab 1. März 10», `./sizeOrder.ts`) becomes a proposal the person
 * takes or leaves. Everything else is the person's agent's. While somebody types, the page's reading of the units is enough to know a
 * sentence; what is asked and answered is worked out after Enter from one fresh reading (docs/planning/design/unit-questions.md).
 */
import { useCallback, useEffect, useMemo, useRef } from 'react';

import type { ItemStatement } from '../../../../../../src/core/agent/itemStatements.js';
import { useAgentSource, useAgentStore, type AgentAnswer, type AgentSource } from '../../../../app/agent/store';
import { useI18n } from '../../../../i18n';
import { isErr, type Err } from '../../../../lib/client';
import { useClient } from '../../../../lib/client-context';
import { usePref } from '../../../../lib/prefs';
import { formatDate } from '../../../../i18n';
import { formatPrefsNow } from '../../../../i18n/formatPrefs';
import { bookToday } from '../../../../lib/bookDay';
import type { Item } from '../../model';
import type { TabId } from '../catalogue';
import { useUnitActs } from '../einheiten/acts';
import { bySize, daysAhead, nameOf, nextFreeDay, type Unit } from '../einheiten/model';
import { unitsOf, useUnits } from '../einheiten/useUnits';
import { sizeIn } from '../einheiten/words';
import { useItemRoom } from '../parts/ItemRoom';
import { unitWord } from '../parts/qty';
import { rows, useRead } from '../useRead';
import { SizeProposal } from './SizeProposal';
import { readOrder, type Known, type SizeOrder } from './sizeOrder';
import { isIn, unitAsk, type Only } from './unitAsk';
import { readQuestion } from './unitQuestion';
import { ASKABLE, inRows, isAskable, SUGGESTED, type Askable } from './words';

const LIST = Object.keys(ASKABLE) as Askable[];

/** What the engine offers for this item, without what is closed for this person. */
const open = (body: Record<string, unknown>): string[] => {
  const free = rows<{ question: string; closedBy: string[] }>(body.questions).filter((q) => q.closedBy.length === 0);
  return free.map((q) => q.question);
};

const supplierOf = (s: ItemStatement): unknown => (s.values as Record<string, unknown> | undefined)?.supplier;
const NOBODY: readonly string[] = [];
const suppliersOf = (body: Record<string, unknown>): readonly string[] => [...new Set(rows<ItemStatement>(body.statements).map(supplierOf).filter((x): x is string => typeof x === 'string' && x !== ''))];

/** The tab an answer about units leads to. */
const UNIT_TAB: Readonly<Record<string, TabId>> = { unit_convert: 'einheiten', unit_codes: 'einheiten', unit_moves: 'einheiten', unit_kept: 'einheiten', unit_packs: 'einkauf', unit_price: 'preise', unit_stock: 'lager' };
/** What the page says itself, beside the questions of the engine: an order with its proposal, or a plain line. */
const ORDER = 'page:order';
const LINE = 'page:line';
/** A sentence as it was typed: read on fresh units once it is asked. */
const TYPED = 'page:typed';
type Asked = { id: string; input?: Readonly<Record<string, unknown>>; only?: Only };
/** The examples on the tab of the units, as on the picked page: for an item with at least two units beside the main one. */
const EXAMPLES = ['pieces', 'month', 'price', 'moves', 'order'] as const;

export interface ItemAgentProps {
  workspaceId: string;
  /** null: a new item, which has nothing to ask about yet. */
  item: Item | null;
  tab: TabId;
  /** The company counts this item in further units. */
  units: boolean;
  canEdit: boolean;
  /** The way to a tab, or null where it is open already or not on this page. */
  door: (id: TabId) => (() => void) | null;
}

export function useItemAgent({ workspaceId, item, tab, units: several, canEdit, door }: ItemAgentProps): void {
  const { t, locale } = useI18n();
  const client = useClient();
  const [period] = usePref<string>('items.stats_period');
  // Nothing is asked of the engine before the panel stands open.
  const on = useAgentStore()?.open === true && item !== null;
  const itemId = item?.id ?? null;
  const { read, again } = useRead('item_questions', on && itemId !== null ? { workspaceId, itemId } : null, open);
  // Another tab, or the item changed on the page: what can be asked may have changed with it.
  const first = useRef(true);
  useEffect(() => {
    if (first.current) first.current = false;
    else if (on) again();
  }, [item, tab, on, again]);
  // A second reading of the list never empties it meanwhile.
  const held = useRef<{ of: string | null; list: string[] } | null>(null);
  if (read.at === 'ok') held.current = { of: itemId, list: read.value };
  const offered = read.at === 'ok' ? read.value : held.current?.of === itemId ? held.current.list : null;
  const ways = useRef(door);
  ways.current = door;

  const { desk } = useItemRoom();
  const { value: sizes } = useUnits(desk, on && several ? itemId : null, false);
  const stock = sizes?.stock ?? null;
  const acts = useUnitActs(desk, itemId ?? '', stock ?? '');
  // A proposal stands in the talk while the page goes on: it is taken only on the item it was made on. What moved of its unit since is the
  // engine's to refuse: the act goes with the version the proposal was made from.
  const now = useRef({ itemId, acts });
  now.current = { itemId, acts };
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  const elsewhere = useCallback((of: unknown): string | null => (here.current && now.current.itemId === of ? null : t('itemAsk.size.elsewhere')), [t]);
  const knownOf = useCallback((units: readonly Unit[], main: string): Known => ({ units, word: (u) => unitWord(t, u), stock: main, today: bookToday(), format: formatPrefsNow().dateFormat }), [t]);
  const known = useMemo(() => (sizes === null || stock === null ? null : knownOf(sizes.units, stock)), [sizes, stock, knownOf]);

  // Whom a sentence can name («Wie packt Muster Licht AG?»): the suppliers the engine answers this person with.
  const packs = useRead('item_answer', on && sizes !== null && offered?.includes('unit_packs') === true ? { workspaceId, itemId, question: 'unit_packs' } : null, suppliersOf).read;
  const suppliers = packs.at === 'ok' ? packs.value : NOBODY;

  /** What a sentence asks on these units: one question of the engine, a proposal, or a plain line; null where it is not read to its last word. */
  const understand = useCallback(
    (typed: string, on: Known, names: readonly string[]): Asked | null => {
      const line = (text: string) => ({ id: LINE, input: { text } });
      const order = readOrder(typed, on);
      if (order !== null) {
        if (!canEdit) return line(t('itemAsk.size.look'));
        const named = (u: { unit: string }, day: string | null, size: { num: number; den: number } | null) => ({ unit: unitWord(t, u.unit), main: unitWord(t, on.stock), day: day === null ? '' : formatDate(day), size: size === null ? '' : sizeIn(t, size, on.stock) });
        switch (order.at) {
          case 'order':
            return { id: ORDER, input: { order: order.order, stock: on.stock } };
          case 'what_size':
            return line(t('itemAsk.size.whatSize', named(order.unit, order.day, null)));
          case 'what_day':
            return line(t('itemAsk.size.whatDay', named(order.unit, null, order.size)));
          case 'already':
            return line(t('itemAsk.size.already', named(order.unit, order.day, order.size)));
          case 'no_day':
            return line(t('itemAsk.size.noDay'));
          case 'slip':
            return line(t(`itemEinheiten.slip.${order.slip}`));
          default:
            return line(t('itemAsk.size.past'));
        }
      }
      const asked = unitAsk(readQuestion(typed, on, names));
      if (asked === null) return null;
      return 'say' in asked ? line(t('itemAsk.size.noDay')) : asked;
    },
    [canEdit, t],
  );
  /** Whether TILL answers the sentence itself. Nothing of the page's reading goes on with it but the sentence. */
  const reads = useCallback(
    (typed: string): { id: string; input: Readonly<Record<string, unknown>> } | null => {
      if (known === null || offered === null) return null;
      const asked = understand(typed, known, suppliers);
      // Closed for this person: the engine would refuse it, and the sentence is the agent's.
      if (asked === null || (asked.id !== LINE && asked.id !== ORDER && !offered.includes(asked.id))) return null;
      return { id: TYPED, input: { of: itemId, typed, packs: asked.id === 'unit_packs' } };
    },
    [known, offered, suppliers, understand, itemId],
  );
  /** The same sentence on the units as the book holds them now. */
  const fresh = useCallback(
    async (typed: string, packs: boolean): Promise<Asked | Err> => {
      const [list, buys] = await Promise.all([
        client.call('item_unit_list', { workspaceId, itemId }),
        packs ? client.call('item_answer', { workspaceId, itemId, question: 'unit_packs' }) : null,
      ]);
      if (isErr(list.body)) return list.body;
      if (buys !== null && isErr(buys.body)) return buys.body;
      const { stock: main, units: its } = unitsOf(list.body);
      const asked = main === null ? null : understand(typed, knownOf(its, main), buys === null ? NOBODY : suppliersOf(buys.body));
      return asked ?? { id: LINE, input: { text: t('itemAsk.changed') } };
    },
    [client, workspaceId, itemId, understand, knownOf, t],
  );

  /** Example sentences about this item's own units. Only one the page reads itself is offered. */
  const examples = useMemo(() => {
    if (tab !== 'einheiten' || known === null || known.units.length < 2) return [];
    const bySizes = bySize(known.units, known.today);
    const [small, big] = [bySizes[0]!, bySizes.at(-1)!];
    const day = daysAhead(known.units, known.today)[0] ?? nextFreeDay(known.units, known.today);
    // «15 February», the order a typed day is read in (`./sizeOrder.ts`).
    const at = (of: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : locale, { ...options, timeZone: 'UTC' }).format(new Date(`${of}T00:00:00Z`));
    const say = { main: unitWord(t, known.stock), small: unitWord(t, small.unit), big: nameOf(unitWord(t, big.unit), 5), month: at(day, { month: 'long' }), day: at(day, { day: 'numeric', month: 'long' }), free: at(nextFreeDay(known.units, known.today), { day: 'numeric', month: 'long', year: 'numeric' }) };
    // The order is begun, not finished: no size is made up for somebody's own item, TILL asks for it.
    return EXAMPLES.filter((id) => id !== 'order' || canEdit).map((id) => ({ id: `example:${id}`, label: t(`itemAsk.example.${id}`, say) })).filter((q) => reads(q.label) !== null);
  }, [tab, known, reads, canEdit, locale, t]);

  const answer = useCallback(
    async (id: string, given?: Readonly<Record<string, unknown>>): Promise<AgentAnswer> => {
      const example = examples.find((x) => x.id === id);
      // `of`: the item it was asked about.
      const { of = itemId, ...rest } = given ?? {};
      if (of !== itemId) return { ok: true, rows: [{ label: t('itemAsk.elsewhere') }] };
      const typed = example === undefined ? (id === TYPED ? { words: String(rest.typed), packs: rest.packs === true } : null) : { words: example.label, packs: false };
      const asked: Asked | Err = typed === null ? { id, input: rest } : await fresh(typed.words, typed.packs);
      if ('error' in asked) return { ok: false, error: asked };
      const { id: question, input = {}, only } = asked;
      if (question === LINE) return { ok: true, rows: [{ label: String(input.text) }] };
      if (question === ORDER) {
        const mine: Parameters<typeof SizeProposal>[0]['acts'] = {
          plan: async (...a) => elsewhere(of) ?? now.current.acts.plan(...a),
          start: async (...a) => elsewhere(of) ?? now.current.acts.start(...a),
        };
        return { ok: true, rows: [], node: <SizeProposal order={input.order as SizeOrder} stock={String(input.stock)} acts={mine} /> };
      }
      const { body } = await client.call('item_answer', { workspaceId, itemId, question, ...(question === 'sales_margin' ? { period } : {}), ...input });
      if (isErr(body)) return { ok: false, error: body };
      const { unit, statements: all } = body as unknown as { unit: string | null; statements: ItemStatement[] };
      const statements = only === undefined ? all : all.filter((s) => isIn(only, s));
      const none = only === undefined || statements.length > 0 ? null : t(only.none === null ? 'itemAsk.s.nothing_found.label' : `itemAsk.none.${only.none}`, { supplier: only.supplier ?? '', day: only.on === undefined ? '' : formatDate(only.on), with: only.of === undefined ? '' : t('itemAsk.none.with', { unit: unitWord(t, only.of) }) });
      const to = isAskable(question) ? ASKABLE[question] : (UNIT_TAB[question] ?? null);
      const door = () => {
        const way = to === null ? null : ways.current(to);
        return way === null || to === null ? null : { label: t('itemAsk.door', { tab: t(`itemPage.tab.${to}`) }), go: way };
      };
      const said = none === null ? inRows(t, unit, statements) : [{ label: none }];
      // Asked for a day: a size without one has held from the start.
      return { ok: true, rows: only?.none === 'day' && none === null ? said.map((r) => ({ note: t('itemAsk.begun'), ...r })) : said, door };
    },
    [client, workspaceId, itemId, period, examples, fresh, elsewhere, t],
  );

  const source = useMemo<AgentSource | null>(
    () =>
      !on || offered === null
        ? null
        : {
            questions: [...examples, ...LIST.filter((id) => offered.includes(id)).map((id) => ({ id, label: t(`itemAsk.q.${id}`), heard: t(`itemAsk.k.${id}`) }))],
            suggested: [...examples.map((x) => x.id), ...SUGGESTED[tab].filter((id) => offered.includes(id))],
            answer,
            read: reads,
          },
    [on, offered, tab, t, answer, reads, examples],
  );
  useAgentSource(source);
}

/** The same, mounted where the page draws: it shows nothing. */
export function ItemAgent(props: ItemAgentProps): null {
  useItemAgent(props);
  return null;
}

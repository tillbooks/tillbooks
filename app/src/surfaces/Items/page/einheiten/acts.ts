/**
 * What the tab «Einheiten» writes. One rule carries every act: it goes with the version of the unit its writer saw, and the way back
 * with the version the act left, so whatever anybody else moved of that unit stops it. Nothing is merged and nothing overwritten; what
 * stood like that already was somebody else's and has no way back from here. The acts go over the item's desk one after the other
 * (`units`). Each answers why it was refused, in words for its field, or null.
 */
import { useEffect, useMemo, useRef } from 'react';

import { useWorkspaceId } from '../../../../app/workspace';
import { refusalText } from '../../../../components/states';
import { formatDate, useT } from '../../../../i18n';
import { bookToday } from '../../../../lib/bookDay';
import type { Err } from '../../../../lib/client';
import { RECORD, type Act, type Desk, type Undo, type Write } from '../../../../lib/desk';
import { useSetting } from '../../../../lib/useSetting';
import { unitWord } from '../parts/qty';
import { refused } from '../parts/useCall';
import { unitsOf, type Units } from './useUnits';
import { changeOn, dayBefore, sizeOn, sizeText, type Size, type SizeFrom, type Unit } from './model';

const ORDER = 'units';
type Answer = string | null;

/** `saw`: the unit as it stood on the page when its writer began. `stands`: its field can still say why not; else the line at the foot does. */
export interface UnitActs {
  /** Typed over the size in force: it was wrong, or it holds from today, as the company set it. */
  resize: (saw: Unit, to: Size, stands?: () => boolean) => Promise<Answer>;
  /** The size of a planned day. */
  plan: (saw: Unit, day: string, to: Size, stands?: () => boolean) => Promise<Answer>;
  start: (saw: Unit, day: string, to: Size) => Promise<Answer>;
  move: (saw: Unit, day: string, to: string, stands?: () => boolean) => Promise<Answer>;
  unplan: (saw: Unit, day: string) => Promise<Answer>;
  code: (saw: Unit, to: string | null, stands?: () => boolean) => Promise<Answer>;
  add: (name: string, size: Size) => Promise<Answer>;
  /** `uses`: what still needs the unit, as the engine names it; then nothing was removed. */
  remove: (saw: Unit) => Promise<{ uses: string[]; counts: Readonly<Record<string, number>> } | { why: string } | null>;
  sellIn: (saw: Units, to: string | null) => Promise<Answer>;
}
type More = Record<string, unknown>;
/** The unit as one version, with the size the act is about for the words of a refusal; null: the item had no such unit. */
type Seen = (Partial<Size> & { version: string }) | null;

/** What an act on a reading left: the version, and where a planned day went. */
interface Left {
  version: string;
  day: (was: string) => string;
}

/** The lines at the foot that an act of this tab left, known by the words they carry: the desk is the item's, and other tabs write to it too. */
export const OWN_LINES = new WeakSet<(e: Err) => string>();

export function useUnitActs(desk: Desk, itemId: string, stock: string): UnitActs {
  const t = useT();
  const fromToday = useSetting(useWorkspaceId(), 'items.unit_change_from') === 'today';
  // Somebody who left the tab hears of a refusal at the foot of the page.
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  // By reading of a unit (docs/planning/design/unit-acts.md): what this page's own acts on it left, and what was asked to go.
  const left = useRef(new WeakMap<Unit, Left>());
  // By reading of the item: the unit of new lines this page chose last.
  const chose = useRef(new WeakMap<Units, { to: string | null }>());
  const asked = useRef(new WeakMap<Unit, Map<string, Promise<unknown>>>());
  return useMemo(() => {
    const main = unitWord(t, stock);
    const word = (unit: string) => unitWord(t, unit);
    const changed = (e: Err): { field?: string; now?: unknown }[] => (e.error === 'value_changed' ? ((e as unknown as { changed?: { field?: string; now?: unknown }[] }).changed ?? []) : []);
    /** The row of the page this was typed in is gone: the item has not the unit, or the unit no change on that day. */
    const goneRow = (e: Err, day?: string): boolean =>
      changed(e).some((c) => c.now === null || (c.field === 'unit' && day !== undefined && (c.now as Unit).changes?.some((x) => x.validFrom === day) !== true));
    const why = (e: Err, day?: string): string => {
      if (e.error === 'value_changed') {
        const now = changed(e)[0]?.now;
        return changed(e)[0]?.field === 'size' && isSize(now) && !goneRow(e, day) ? t('itemEinheiten.slip.nowSize', { size: sizeText(now) }) : t('itemEinheiten.slip.now');
      }
      if (e.error === 'invalid_input' && e.field === 'validFrom') return t('itemEinheiten.slip.day_taken');
      return refusalText(t, e, { own: 'itemEinheiten.errors' });
    };
    const said = (u: Unit, from: Size, to: Size, day?: string) =>
      t(day === undefined ? 'itemEinheiten.said.corrected' : 'itemEinheiten.said.from', { unit: word(u.unit), from: sizeText(from), to: sizeText(to), main, day: day === undefined ? '' : formatDate(day) });
    const list = async (send: Write): Promise<Units | Err> => {
      const body = await send('item_unit_list', { itemId });
      return refused(body) ? body : unitsOf(body);
    };
    type Wrote = { version: string | null; stored: boolean; keeps: boolean };
    /** What an act goes on from: the reading it was typed over, or what this page's own acts on that reading left, when the book holds just that. */
    const goesOn = async (send: Write, saw: Unit): Promise<{ u: Unit; day: Left['day'] } | Err> => {
      const mine = left.current.get(saw);
      if (mine !== undefined) {
        const now = await list(send);
        if ('error' in now) return now;
        const u = now.units.find((x) => x.unit === saw.unit);
        if (u?.version === mine.version) return { u, day: mine.day };
      }
      return { u: saw, day: (was) => was };
    };
    /** One write of a unit, judged against what was seen: the version it left (null: none), or why not. */
    const put = async (send: Write, unit: string, expected: Seen, more: More): Promise<Wrote | Err> => {
      const body = await send('item_unit_set', { itemId, unit, idempotencyKey: crypto.randomUUID(), reason: t('itemEinheiten.reason'), ...more, expected });
      if (refused(body)) return body;
      const version = ((body.unit as Unit | null)?.version ?? body.version ?? null) as string | null;
      return { version, stored: body.stored !== false, keeps: Array.isArray(body.keeps) && body.keeps.length > 0 };
    };
    /** The way back stands on exactly what the act left: neither somebody else nor this page went on since. */
    const back =
      (unit: string, version: string | null, more: More): Undo =>
      async ({ send }) => {
        const end = await put(send, unit, version === null ? null : { version }, more);
        return 'error' in end ? end : null;
      };
    /** Taking away is asked once per reading: a second click gets the answer of the first. */
    const once = <T>(saw: Unit, what: string, ask: () => Promise<T | null>): Promise<T | null> => {
      const all = asked.current.get(saw) ?? new Map<string, Promise<unknown>>();
      asked.current.set(saw, all);
      const running = all.get(what) as Promise<T | null> | undefined;
      if (running !== undefined) return running;
      const mine = ask().then((no) => {
        if (no !== null) all.delete(what);
        return no;
      });
      all.set(what, mine);
      return mine;
    };
    /** The row an act was typed in is not there, or a new day is taken: as the engine says it, before anything is sent. */
    const moved = (u: Unit): Err => ({ ok: false, error: 'value_changed', changed: [{ field: 'unit', now: u }] }) as unknown as Err;
    const at = (u: Unit, size: Size): Seen => ({ num: size.num, den: size.den, version: u.version });
    /** The reason a change has goes on with it: another size or day of the same change is still that change. */
    const because = (c: SizeFrom | null | undefined): More => (typeof c?.reason === 'string' && c.reason !== '' ? { reason: c.reason } : {});
    /** The change planned for a day, as a way back writes it: with the reason it had. */
    const stood = (u: Unit, day: string): More => {
      const c = u.changes?.find((x) => x.validFrom === day);
      return c === undefined ? {} : { num: c.num, den: c.den, ...because(c) };
    };
    /** What was typed may stand in a row somebody else took away: then the line at the foot says why, and what it was. */
    const does = async (name: string, act: Act['act'], { day = () => undefined, stands = () => true, order = ORDER }: { day?: () => string | undefined; stands?: () => boolean; order?: string } = {}): Promise<Err | null> => {
      let gone = false;
      const mine = (e: Err): string => why(e, day());
      OWN_LINES.add(mine);
      const end = await desk.beside({
        name,
        why: mine,
        order,
        stands: () => here.current && !gone && stands(),
        act: async (with_) => {
          const its = await act(with_);
          gone = 'refused' in its && goneRow(its.refused, day());
          return its;
        },
      });
      return 'refused' in end ? end.refused : null;
    };
    interface One {
      seen: Seen;
      more: More;
      text: string;
      /** What takes it back. */
      undo: More;
      other?: (version: string | null) => { word: string; act: Act };
      /** How it stands when somebody else had stored just that. */
      stands?: string;
      leaves?: (version: string | null) => void;
      /** The size in force was typed over: what is written already keeps this one. */
      kept?: Size;
    }
    /** `tried`: what was asked, for the line at the foot; `day`: the planned day it was typed in, when it was. */
    const one = async (unit: string, tried: string, make: (send: Write) => Promise<One | Err> | One, where: { day?: () => string | undefined; stands?: () => boolean } = {}): Promise<Answer> => {
      const no = await does(
        `${word(unit)}${tried}`,
        async ({ send }) => {
          const a = await make(send);
          if ('error' in a) return { refused: a };
          const end = await put(send, unit, a.seen, a.more);
          if ('error' in end) return { refused: end };
          if (!end.stored) return { done: { text: a.stands ?? '' } };
          a.leaves?.(end.version);
          // What was written in this unit before holds a size of its own.
          const text = end.keeps && a.kept !== undefined ? `${a.text}. ${t('itemEinheiten.said.keeps', { size: sizeText(a.kept) })}` : a.text;
          return { done: { text, undo: back(unit, end.version, a.undo), ...(a.other === undefined ? {} : { other: a.other(end.version) }) } };
        },
        where,
      );
      return no === null ? null : why(no, where.day?.());
    };
    /** An act on a unit that stands on the page; with `day`, in the row of that planned day, wherever this page moved it meanwhile. */
    const on = (saw: Unit, tried: string, make: (u: Unit, day: string) => One | Err, stands?: () => boolean, day?: string): Promise<Answer> => {
      let row = day;
      return one(
        saw.unit,
        tried,
        async (send) => {
          const base = await goesOn(send, saw);
          if ('error' in base) return base;
          const { u } = base;
          if (day !== undefined) {
            row = base.day(day);
            if (u.changes?.some((c) => c.validFrom === row) !== true) return moved(u);
          }
          const a = make(u, row ?? '');
          if ('error' in a) return a;
          const went = a.more.movedFrom === undefined ? undefined : { was: a.more.movedFrom, to: a.more.validFrom as string };
          const leaves = (version: string | null) =>
            version === null ? undefined : left.current.set(saw, { version, day: (was) => (base.day(was) === went?.was ? went.to : base.day(was)) });
          return { ...a, leaves };
        },
        { day: () => row, ...(stands === undefined ? {} : { stands }) },
      );
    };
    const holds = (u: string, size: Size, day?: string) =>
      t(day === undefined ? 'itemEinheiten.said.already' : 'itemEinheiten.said.alreadyFrom', { unit: word(u), size: sizeText(size), main, day: day === undefined ? '' : formatDate(day) });
    const sized = (size: Size) => `, ${sizeText(size)} ${main}`;
    const from = (day: string) => ` ${t('itemEinheiten.from', { day: formatDate(day) })}`;
    /** From a day on another size; the way back takes that day away again. */
    const begin = (u: Unit, day: string, to: Size): One => {
      const was = sizeOn(u, day);
      return { seen: at(u, was), more: { validFrom: day, ...to }, text: said(u, was, to, day), undo: { remove: true, validFrom: day }, stands: holds(u.unit, to, day) };
    };
    return {
      resize: (saw, to, stands) =>
        on(saw, sized(to), (u) => {
          const today = bookToday();
          const [had, now] = [sizeOn(u, today), changeOn(u, today)];
          const sinceToday = now?.validFrom === today;
          const fresh = begin(u, today, to);
          if (fromToday && !sinceToday) return { ...fresh, stands: holds(u.unit, to) };
          const was = { correct: true, ...had, ...because(now) };
          const other = (version: string | null) => ({
            word: t('itemEinheiten.fromToday'),
            act: {
              name: word(u.unit),
              why: (e: Err) => why(e),
              order: ORDER,
              stands: () => false,
              act: async ({ send }) => {
                const before = await put(send, u.unit, version === null ? null : { version }, was);
                if ('error' in before) return { refused: before };
                const end = await put(send, u.unit, before.version === null ? null : { version: before.version }, fresh.more);
                return 'error' in end ? { refused: end } : { done: { text: fresh.text, undo: back(u.unit, end.version, fresh.undo) } };
              },
            } satisfies Act,
          });
          return { seen: at(u, had), more: { correct: true, ...to, ...because(now) }, text: said(u, had, to), undo: was, stands: holds(u.unit, to), kept: had, ...(sinceToday ? {} : { other }) };
        }, stands),
      plan: (saw, day, to, stands) =>
        on(
          saw,
          `${from(day)}${sized(to)}`,
          (u, day) => {
            const was = { validFrom: day, ...stood(u, day) };
            // A planned size typed over: «Karton: 10 → 9 Stück, ab 01.02.2027».
            const text = t('itemEinheiten.said.planned', { unit: word(u.unit), from: sizeText(sizeOn(u, day)), to: sizeText(to), main, day: formatDate(day) });
            return { seen: at(u, sizeOn(u, day)), more: { ...was, ...to }, text, undo: was, stands: holds(u.unit, to, day) };
          },
          stands,
          day,
        ),
      start: (saw, day, to) => on(saw, `${from(day)}${sized(to)}`, (u) => (u.changes?.some((c) => c.validFrom === day) === true ? moved(u) : begin(u, day, to))),
      move: (saw, day, to, stands) =>
        on(
          saw,
          from(to),
          (u, day) => {
            const its = stood(u, day);
            return { seen: at(u, sizeOn(u, day)), more: { movedFrom: day, validFrom: to, ...its }, text: t('itemEinheiten.said.moved', { unit: word(u.unit), day: formatDate(to) }), undo: { movedFrom: to, validFrom: day, ...its } };
          },
          stands,
          day,
        ),
      unplan: (saw, day) =>
        once(saw, day, () =>
          on(
            saw,
            from(day),
            (u, day) => ({
              seen: at(u, sizeOn(u, day)),
              more: { remove: true, validFrom: day },
              text: t('itemEinheiten.said.unplanned', { unit: word(u.unit), day: formatDate(day), size: sizeText(sizeOn(u, dayBefore(day))), main }),
              undo: { validFrom: day, ...stood(u, day) },
            }),
            undefined,
            day,
          ),
        ),
      code: (saw, to, stands) =>
        on(saw, '', (u) => {
          // The code goes with the size in force, which stays.
          const size = { correct: true, ...sizeOn(u, bookToday()) };
          const text = to === null ? t('itemEinheiten.said.noCode', { unit: word(u.unit) }) : t('itemEinheiten.said.code', { unit: word(u.unit), code: to });
          return { seen: { version: u.version }, more: { ...size, gtin: to }, text, undo: { ...size, gtin: u.gtin }, stands: text };
        }, stands),
      add: (name, size) => one(name, sized(size), () => ({ seen: null, more: { ...size }, text: t('itemEinheiten.said.added', { unit: name, size: sizeText(size), main }), undo: { remove: true }, stands: holds(name, size) })),
      remove: (saw) =>
        once(saw, '', async () => {
          const no = await does(word(saw.unit), async ({ send }) => {
            const base = await goesOn(send, saw);
            if ('error' in base) return { refused: base };
            const { u } = base;
            const first = u.first ?? u;
            const e = await put(send, u.unit, at(u, sizeOn(u, bookToday())), { remove: true });
            if ('error' in e) return { refused: e };
            const undo: Undo = async ({ send: again }) => {
              let end = await put(again, u.unit, null, { num: first.num, den: first.den, ...(u.gtin === null ? {} : { gtin: u.gtin }) });
              // Entered again by somebody else meanwhile: theirs stays as it is.
              if (!('error' in end) && !end.stored) return { ok: false, error: 'value_changed' };
              // Nothing uses the unit yet, so a change that had no reason comes back without one.
              for (const c of u.changes ?? []) {
                if ('error' in end || end.version === null) break;
                end = await put(again, u.unit, { version: end.version }, { reason: undefined, validFrom: c.validFrom, ...stood(u, c.validFrom) });
              }
              return 'error' in end ? end : null;
            };
            return { done: { text: t('itemEinheiten.said.removed', { unit: word(u.unit) }), undo } };
          });
          if (no === null) return null;
          return no.error === 'unit_in_use' && Array.isArray(no.uses) ? { uses: no.uses as string[], counts: (typeof no.counts === 'object' && no.counts !== null ? no.counts : {}) as Record<string, number> } : { why: why(no) };
        }),
      sellIn: async (saw, to) => {
        if (!chose.current.has(saw)) {
          if (to === saw.sells) return null;
          chose.current.set(saw, { to: saw.sells });
        }
        const set = async (send: Write, was: string | null, unitSales: string | null): Promise<Err | null> => {
          const body = await send('update_item', { itemId, patch: { unitSales }, expected: { unitSales: was }, idempotencyKey: crypto.randomUUID() });
          return refused(body) ? body : null;
        };
        const no = await does(
          t('itemEinheiten.sells'),
          async ({ send }) => {
            const now = await list(send);
            if ('error' in now) return { refused: now };
            // Somebody else had chosen it: theirs, with no way back from here.
            if (now.sells === to) return { done: { text: t('itemEinheiten.said.sells', { unit: word(to ?? stock) }) } };
            const was = chose.current.get(saw)?.to === now.sells ? now.sells : saw.sells;
            const e = await set(send, was, to);
            if (e === null) chose.current.set(saw, { to });
            return e !== null ? { refused: e } : { done: { text: t('itemEinheiten.said.sells', { unit: word(to ?? stock) }), undo: ({ send: again }) => set(again, to, was) } };
          },
          { order: RECORD },
        );
        return no === null ? null : why(no);
      },
    };
  }, [desk, itemId, stock, t, fromToday]);
}

const isSize = (x: unknown): x is Size => typeof x === 'object' && x !== null && typeof (x as Size).num === 'number' && typeof (x as Size).den === 'number';

/**
 * WHEN A LIST LACKS ROOM, THE MENU GIVES IT (`nav.narrow_page = fold`, the owner's pick of 24.12.2026, D360). A list says how
 * much room it asks for so that nothing in it is cut; the frame folds the menu to its icons while that is enough, and opens it
 * again once there is room for both.
 *
 * Everything is reckoned for the menu OPEN and the menu FOLDED, from the width the menu has on screen at that moment. So the
 * answer is the same before, while and after the menu slides, and it cannot swing to and fro.
 *
 * A LIST THAT CAN LET COLUMNS LEAVE (`least` below `asks`, «The size decides») gets the menu's room also where not every column
 * fits then, as long as its pinned ones do: the menu stays folded while columns are out, or it would spring open one pixel later
 * and take several columns with it (`docs/planning/design/size-decides.md`, R4).
 */
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';

export interface ListRoom {
  /** What the list asks for, in px. */
  asks: number;
  /** What it needs at least, without the columns that may leave. Without it: all that it asks for. */
  least?: number;
  /** What it has right now, read when it is needed: while the menu slides, a width from a moment ago is wrong. */
  has: () => number;
}

/** The menu's widths: open, folded, and on screen now. */
export interface MenuWidths {
  open: number;
  folded: number;
  now: number;
}

/** What a list has with the menu open, and with the menu folded. */
export function roomBeside(has: number, menu: MenuWidths): { open: number; folded: number } {
  return { open: has + menu.now - menu.open, folded: has + menu.now - menu.folded };
}

const leastOf = (room: Pick<ListRoom, 'asks' | 'least'>): number => Math.min(room.asks, room.least ?? room.asks);

/** The menu folds for a list that is cut beside the open menu and whole beside the folded one, or whole but for the columns that may leave. */
export function foldsFor(asks: number, has: number, menu: MenuWidths, least: number = asks): boolean {
  if (has <= 0) return false;
  const room = roomBeside(has, menu);
  return asks > room.open && least <= room.folded;
}

export interface PageRoom {
  /** What the list has once the menu stands as it will for it: a list asks this, never its own width while the menu slides. */
  settled: (id: string, room: ListRoom) => number;
  /** Null: the list has left the page. */
  report: (id: string, room: ListRoom | null) => void;
  /** Changes when the lists have to look again. */
  turn: string;
}

const PageRoomContext = createContext<PageRoom | null>(null);
export const PageRoomProvider = PageRoomContext.Provider;

export interface MenuFoldInput {
  /** The setting is on and the menu stands open: not on a phone, not folded by the person. */
  enabled: boolean;
  /** The menu's width as the person has it. */
  open: number;
  folded: number;
  /** Its width on screen. */
  now: () => number;
  /** Where the person is: their own word on the menu ends with the page. */
  page: string;
}

/** The frame's side: whether the menu stands folded for a list, and the person's way to open it all the same. */
export function useMenuFold(input: MenuFoldInput): { folded: boolean; keepOpen: () => void; room: PageRoom } {
  const { enabled, open, folded: narrow, page } = input;
  const lists = useRef(new Map<string, ListRoom>());
  /** What a list asked for that a folded menu did not give: the page is no wider for it. */
  const inVain = useRef(new Map<string, string>());
  /** What each list had beside the open menu, and in which window. */
  const beside = useRef(new Map<string, { window: number; has: number }>());
  /** The lists that can let columns leave and got no wider by a fold: what they have beside the open menu. It holds until that changes. */
  const noWider = useRef(new Map<string, number>());
  const [asked, setAsked] = useState(false);
  /** The slides that are over: a list whose width does not change with the menu hears nothing else. */
  const [arrived, setArrived] = useState(0);
  const [kept, setKept] = useState<string | null>(null);
  const may = enabled && kept !== page;
  const folded = may && asked;
  const latest = useRef({ ...input, may, isFolded: folded });
  latest.current = { ...input, may, isFolded: folded };

  const { settle, settled, report } = useMemo(() => {
    const menu = (): MenuWidths => ({ open: latest.current.open, folded: latest.current.folded, now: latest.current.now() });
    const sign = (room: ListRoom) => `${room.asks}/${leastOf(room)}/${window.innerWidth}/${latest.current.open}/${latest.current.folded}`;
    const wants = (id: string, room: ListRoom, widths: MenuWidths) => latest.current.may && foldsFor(room.asks, room.has(), widths, leastOf(room)) && inVain.current.get(id) !== sign(room) && !noWider.current.has(id);
    const settleNow = () => {
      const widths = menu();
      const all = [...lists.current];
      if (latest.current.isFolded && Math.abs(widths.now - widths.folded) < 1) {
        for (const [id, room] of all) {
          const before = beside.current.get(id);
          if (leastOf(room) > room.has()) inVain.current.set(id, sign(room));
          // Only in the window it folded in: in a narrower one the list has less for another reason.
          else if (room.asks > room.has() && before?.window === window.innerWidth && room.has() < before.has + 1) noWider.current.set(id, before.has);
        }
      }
      if (Math.abs(widths.now - widths.open) < 1) {
        for (const [id, room] of all) {
          const has = room.has();
          if (Math.abs((noWider.current.get(id) ?? has) - has) >= 1) noWider.current.delete(id);
          beside.current.set(id, { window: window.innerWidth, has });
        }
      }
      // What the person opened stays open until there is room for both.
      if (all.length > 0 && all.every(([, room]) => room.has() > 0 && room.asks <= roomBeside(room.has(), widths).open)) setKept(null);
      setAsked(all.some(([id, room]) => wants(id, room, widths)));
    };
    return {
      settle: settleNow,
      settled: (id: string, room: ListRoom) => {
        const widths = menu();
        const has = roomBeside(room.has(), widths);
        return latest.current.isFolded || wants(id, room, widths) ? has.folded : has.open;
      },
      report: (id: string, room: ListRoom | null) => {
        if (room === null) for (const map of [lists, inVain, beside, noWider]) map.current.delete(id);
        else lists.current.set(id, room);
        settleNow();
      },
    };
  }, []);

  useLayoutEffect(settle, [settle, may, open, narrow]);

  // The menu has slid to its width: every list looks once more.
  const was = useRef(folded);
  useEffect(() => {
    if (was.current === folded) return undefined;
    was.current = folded;
    let left = 90;
    let frame = 0;
    const look = () => {
      left -= 1;
      if (Math.abs(latest.current.now() - (folded ? narrow : open)) < 1) {
        settle();
        setArrived((n) => n + 1);
      } else if (left > 0) frame = requestAnimationFrame(look);
    };
    frame = requestAnimationFrame(look);
    return () => cancelAnimationFrame(frame);
  }, [folded, open, narrow, settle]);

  const turn = `${folded}/${may}/${open}/${narrow}/${arrived}`;
  const room = useMemo(() => ({ settled, report, turn }), [settled, report, turn]);
  const keepOpen = useCallback(() => setKept(page), [page]);
  return { folded, keepOpen, room };
}

/** A list's side. Null outside the frame (a test, a page without a menu): the list then goes by its own width. */
export function useListRoom(): { settled: (room: ListRoom) => number; report: (room: ListRoom | null) => void; turn: string } {
  const page = useContext(PageRoomContext);
  const id = useId();
  const report = page?.report;
  const settled = page?.settled;
  useLayoutEffect(() => () => report?.(id, null), [report, id]);
  return useMemo(
    () => ({ settled: (room) => settled?.(id, room) ?? room.has(), report: (room) => report?.(id, room), turn: page?.turn ?? '' }),
    [settled, report, id, page?.turn],
  );
}

/**
 * The room of one item's page: its desk (`lib/desk.ts`), over which everything on the page writes and reads, and the places that
 * take the focus when what held it is gone. The desk outlives the room.
 */
import { createContext, useCallback, useContext, useMemo, useRef, type ReactNode, type RefObject } from 'react';

import type { Desk } from '../../../../lib/desk';
import { useAct, useDesk, useDeskNow, type Doing } from '../../../../lib/useDesk';
import { Done } from './Done';
import { refocus } from './refocus';

export interface ItemRoomValue {
  desk: Desk;
  /** The card of the open tab, and the page around it for a tab without one. */
  card: RefObject<HTMLElement | null>;
  page: RefObject<HTMLDivElement | null>;
}
const Room = createContext<ItemRoomValue | null>(null);

export function ItemRoom({ id, children }: { id: string; children: ReactNode }) {
  const desk = useDesk('item', id);
  const card = useRef<HTMLElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const value = useMemo(() => ({ desk, card, page }), [desk]);
  return <Room.Provider value={value}>{children}</Room.Provider>;
}
/** A tab of the item: in the item's page it is in its room already; drawn alone it brings its own, with the line at its foot. */
export function InRoom({ id, children }: { id: string; children: ReactNode }) {
  return useContext(Room) !== null ? <>{children}</> : (
    <ItemRoom id={id}>
      {children}
      <Done />
    </ItemRoom>
  );
}

export function useItemRoom(): ItemRoomValue {
  const value = useContext(Room);
  if (value === null) throw new Error('useItemRoom outside ItemRoom');
  return value;
}
/** The desk a part of the page reads by. Another page that takes such a part has a desk of its own, which nothing writes over. */
export function useReadingDesk(): Desk {
  const own = useDesk('page', '');
  return useContext(Room)?.desk ?? own;
}
/** Puts the focus back where the person was, when what held it is gone: `from`, or the card when that is gone too. */
export function useHome(): (from?: RefObject<HTMLElement | null>) => void {
  const { card, page } = useItemRoom();
  return useCallback((from) => (from === undefined ? refocus(card, page) : refocus(from, card, page)), [card, page]);
}
export const useVersion = (): number => useDeskNow(useItemRoom().desk).version;
/** Whether something is being written. */
export const useRests = (): boolean => useDeskNow(useItemRoom().desk).busy;
export const useWrite = (): Doing => useAct(useItemRoom().desk);

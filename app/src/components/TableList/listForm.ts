import { createContext, useContext } from 'react';

/** How a list stands in the room it has (`NarrowList`): a table, one with closer cells, every row on two lines, or the same on a phone, where no heads stand. */
export type ListFormName = 'wide' | 'close' | 'lines' | 'phone';

/** Null: a list with no `NarrowList` around it. Its cells give their air bit by bit (`useListWidths`); in a `NarrowList` the form alone says how close they stand. */
export const ListForm = createContext<ListFormName | null>(null);

/** The room a list will have once the menu has settled, and whether its rows then stand on two lines. */
export interface RoomAnswer {
  room: number;
  lines: boolean;
}
/** `least`: what it asks for without the columns that may leave; the same as `asks` where none may. */
export type AskRoom = (asks: number, least: number, frame: HTMLElement) => RoomAnswer;

/** A `NarrowList` that goes by what its columns measure (`measured`): the table in it says what it asks for. */
export const ListAsks = createContext<AskRoom | null>(null);

/** On a phone no head stands over the rows: each says what the head would. */
export const useNoHeads = (): boolean => useContext(ListForm) === 'phone';

/** True where a row stands on two lines, without its column's head over a value: the value then says what it is. */
export function useOnLines(): boolean {
  const form = useContext(ListForm);
  return form === 'lines' || form === 'phone';
}

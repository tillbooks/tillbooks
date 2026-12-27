import { createContext } from 'react';

/** One row more of a box, in px: a key figure and the gap. */
export const ROW_PX = 152;

/** The room a box pulled to `rows` asks for over its own height, in px: the one thing that number is read for. */
export const askOf = (rows: number): number => (rows - 1) * ROW_PX;

/**
 * How many rows the box around has: `own`, the ones a person pulled it to, and `room`, the ones its line gives it (a low box
 * beside a high one). `fills`: the box is as high as its line, so a chart in it draws itself as high as the box is. What stands in a box draws itself `ROW_PX` taller for every row more, so a taller box is never empty.
 */
export const BoxRows = createContext<{ own: number; room: number; fills: boolean }>({ own: 1, room: 1, fills: false });

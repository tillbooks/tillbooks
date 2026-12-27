/**
 * The drawing of a staircase (`PriceStairs`): one stepped line, a column per step, and what it costs as a line under it with the area
 * between them. Every figure arrives as text; `place` alone decides a height.
 */
import type { PriceStairsProps, StairStep } from '../PriceStairs';

export type DrawnStep = StairStep & { place: number };

/** Where a text or a line stands in the drawing. */
interface Room {
  x1: number;
  x2: number;
  top: number;
  foot: number;
}
/** What a text covers at most, from its baseline: a sign is counted wider than it is, so the room is never too small. */
const roomOf = (x: number, y: number, words: string, end: boolean, large = false): Room => {
  const w = words.length * (large ? 10 : SIGN);
  return { x1: end ? x - w : x, x2: end ? x : x + w, top: y - (large ? 13 : 10), foot: y + 3 };
};
const meet = (a: Room, b: Room) => a.x1 < b.x2 && b.x1 < a.x2 && a.top < b.foot && b.top < a.foot;

/** A step lower than this has no room beside it: its words stand under the line. */
const LINE = 18;
/** The widest a sign of a step's words is, so they never run over the dotted line into the next column. */
const SIGN = 7;

export function StairsChart({ label, steps, cost, compact, width: W }: Pick<PriceStairsProps, 'label' | 'cost'> & { steps: readonly DrawnStep[]; compact: boolean; width: number }) {
  const n = steps.length;
  const first = steps[0];
  const last = steps[n - 1];
  if (first === undefined || last === undefined) return null;
  const places = [...steps.map((s) => s.place), ...(cost === undefined ? [] : [cost.place])];
  const top = Math.max(...places);
  // One price and nothing beside it to compare: a line needs no room.
  const H = Math.min(...places) === top ? 64 : compact ? 150 : 216;
  const span = Math.max(top - Math.min(...places), Math.abs(top) * 0.35, 1);
  const hi = top + span * 0.24;
  const lo = Math.min(...places) - span * 0.16;
  const y = (v: number) => Math.round((8 + ((hi - v) / (hi - lo)) * (H - 16)) * 10) / 10;
  const col = W / n;
  const mid = (i: number) => Math.round(col * (i + 0.5));
  const line = `M4 ${y(first.place)}${steps.slice(1).map((s, i) => ` H${mid(i + 1)} V${y(s.place)}`).join('')} H${W - 4}`;
  const below = cost !== undefined && last.place < cost.place;
  const end = n < 2 ? [] : [roomOf(W - 10, y(last.place) - 10, last.after, true, true)];
  // The words of the steps first; what it costs and what is left then take the nearest room that is free, above or under their line.
  const words = steps.slice(1).map((s, i) => {
    const from = y(steps[i]!.place);
    const to = y(s.place);
    const x = mid(i + 1);
    // The last step says its price at the end of the line; a step on the way says it beside its own dot.
    const said = (s === last ? s.effect : [s.effect, s.after].filter((w) => w !== undefined).join(' → ')) ?? '';
    const wide = said.length * SIGN;
    const under = Math.max(from, to) + LINE;
    // Without the room beside its dot it stands under it, in the middle of its column.
    const beside = { x: x + 10, y: Math.abs(to - from) < LINE ? under : (from + to) / 2 + 4 };
    const fits = wide + 16 <= col / 2 && !end.some((o) => meet(o, roomOf(beside.x, beside.y, said, false)));
    const at = fits ? beside : { x, y: under, textAnchor: 'middle' as const };
    return { id: s.id, x, to, said, at, room: roomOf(fits ? at.x : x - wide / 2, at.y, said, false) };
  });
  const taken: Room[] = [
    ...steps.map((s, i) => ({ x1: i === 0 ? 4 : mid(i), x2: i === n - 1 ? W - 4 : mid(i + 1), top: y(s.place) - 1, foot: y(s.place) + 1 })),
    ...words.filter((w) => w.said !== '').map((w) => w.room),
    roomOf(14, y(first.place) - 10, first.after, false, true),
    ...end,
  ];
  const settle = (x: number, said: string, right: boolean, wished: readonly number[]): number => {
    const line = cost === undefined ? 0 : y(cost.place);
    let at = wished.map((d) => line + d).find((b) => !taken.some((o) => meet(o, roomOf(x, b, said, right))));
    for (let b = line + 16; at === undefined; b += 2) if (!taken.some((o) => meet(o, roomOf(x, b, said, right)))) at = b;
    taken.push(roomOf(x, at, said, right));
    return at;
  };
  const marginAt = cost === undefined ? 0 : settle(12, cost.margin, false, below ? [16, -9] : [-9, 16]);
  const costAt = cost === undefined ? 0 : settle(W - 10, cost.label, true, below ? [-7, 16] : [16, -7]);
  // A text that had to go under everything makes the drawing as much higher.
  const height = Math.ceil(Math.max(H, marginAt + 6, costAt + 6));
  return (
    <svg className="stairs-svg" viewBox={`0 0 ${W} ${height}`} height={height} role="img" aria-label={label}>
      {cost === undefined ? null : <path className={below ? 'stairs-area is-below' : 'stairs-area'} d={`${line} V${y(cost.place)} H4 Z`} />}
      {steps.slice(1).map((s, i) => (
        <path key={s.id} className="stairs-guide" d={`M${Math.round(col * (i + 1))} 0V${height}`} />
      ))}
      {cost === undefined ? null : (
        <>
          <path className="stairs-base" d={`M4 ${y(cost.place)}H${W - 4}`} />
          <text className="stairs-text" x={W - 10} y={costAt} textAnchor="end">
            {cost.label}
          </text>
          <text className={below ? 'stairs-text is-below' : 'stairs-text'} x={12} y={marginAt}>
            {cost.margin}
          </text>
        </>
      )}
      <path className="stairs-line" d={line} />
      <circle className="stairs-dot" cx={4} cy={y(first.place)} r={4} />
      <text className="stairs-text is-price" x={14} y={y(first.place) - 10}>
        {first.after}
      </text>
      {words.map((w) => (
        <g key={w.id}>
          <circle className="stairs-dot" cx={w.x} cy={w.to} r={4} />
          {w.said === '' ? null : (
            <text className="stairs-text is-step" {...w.at}>
              {w.said}
            </text>
          )}
        </g>
      ))}
      <circle className="stairs-dot" cx={W - 4} cy={y(last.place)} r={4} />
      {n < 2 ? null : (
        <text className="stairs-text is-price" x={W - 10} y={y(last.place) - 10} textAnchor="end">
          {last.after}
        </text>
      )}
    </svg>
  );
}

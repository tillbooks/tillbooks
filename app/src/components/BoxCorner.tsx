/** THE CORNER OF A BOX ON A PAGE'S GRID (`BoxGrid`), whether the box can be moved (`EditItem`) or only sized (`SizedBoxes`). */
import type { SyntheticEvent } from 'react';

import { useT } from '../i18n';
import type { Box } from './BoxGrid';
import { PullOutline } from './workspace/Board';
import { ROW_PX } from './workspace/boxRows';
import { CornerGrip } from './workspace/CornerGrip';
import { BOX_ROWS, BOX_WIDTHS, useCornerPull, type CornerPull, type Landing } from './workspace/useCornerPull';

/** `words` names the new size, for the live region. */
export type SizeTo = (size: { w: number | null; h: number }, words: string) => void;

const SIZES = ['s', 'm', 'l', 'full'] as const;

/** A press on the corner sizes the item, it never starts a drag of it. */
const keepHere = (event: SyntheticEvent): void => event.stopPropagation();

/** What a box says when its corner is pulled: the outline, the size in words, and what is stored. */
export function BoxCorner({ box, name, size, most = BOX_ROWS, rowPx = ROW_PX, lands, widths, onSize }: { box: CornerPull['box']; name: string; size: Omit<Box, 'id'>; most?: number; rowPx?: number; lands?: Landing | undefined; widths: readonly number[]; onSize: SizeTo }) {
  const t = useT();
  const tall = most > 1;
  const wide = (w: number): string => t(`insights.size.${SIZES[BOX_WIDTHS.findIndex((x) => x >= w)] ?? 'full'}`);
  const { pulled, onPull, onStep } = useCornerPull({
    box,
    size: { w: size.c ?? null, h: size.r ?? 1 },
    tall,
    most,
    widths,
    row: () => rowPx,
    ...(lands === undefined ? {} : { lands }),
    words: ({ w, h }) => `${wide(w)}${tall ? ` · ${h}` : ''}`,
    onSize: (next) => onSize(next, [...(next.w === null || next.w === size.c ? [] : [wide(next.w)]), ...(tall ? [t('dashboard.edit.announce.rows', { count: next.h })] : [])].join(', ')),
  });
  return (
    <div className="uebersicht-corner" onPointerDown={keepHere} onMouseDown={keepHere} onTouchStart={keepHere}>
      <CornerGrip name={t('insights.card.resize')} context={name} onPull={onPull} onStep={onStep} />
      {pulled === null ? null : <PullOutline {...pulled} />}
    </div>
  );
}

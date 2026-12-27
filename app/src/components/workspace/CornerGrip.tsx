/** THE corner that sizes a box, on every page (owner, 24.12.2026); `useCornerPull` does the pulling. It is pulled with the pointer, or by the arrow keys. No bubble (owner, 24.12.2026: "it's self-explanatory"). */
import type { KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';

import { IconButton } from '../IconButton';

export function CornerGrip({ name, context, className, onPull, onStep }: { name: string; context: string; className?: string; onPull: (event: ReactPointerEvent<HTMLButtonElement>) => void; onStep: (dx: -1 | 0 | 1, dy: -1 | 0 | 1) => void }) {
  const onKey = (e: KeyboardEvent) => {
    const step = ({ ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] } as const)[e.key as 'ArrowRight'];
    if (step === undefined || e.altKey || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    e.stopPropagation();
    onStep(step[0], step[1]);
  };
  return (
    <span className={`wsp-corner${className === undefined ? '' : ` ${className}`}`}>
      <IconButton icon="resize" small quiet className="wsp-corner__grip" name={name} context={context} onPointerDown={onPull} onKeyDown={onKey} />
    </span>
  );
}

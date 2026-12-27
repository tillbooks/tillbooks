/** One box alone in its grid (the chart of Zahlungen planen): every width it can be read at is offered, and it gets what was pulled. */
import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StillGrid, useBoxPlace } from './BoxGrid';

let shown = 1096;
vi.mock('./workspace/useWidth', () => ({ useWidth: () => [() => undefined, shown] }));

function Probe({ c }: { c?: number }) {
  const { style, widths } = useBoxPlace('chart', {});
  return <p data-widths={widths.join()} data-c={c} style={style} />;
}

const at = (width: number, c?: number) => {
  shown = width;
  const { container } = render(
    <StillGrid boxes={[{ id: 'chart', own: 'row', ...(c === undefined ? {} : { c }) }]} min={400} alone={2}>
      <Probe {...(c === undefined ? {} : { c })} />
    </StillGrid>,
  );
  const p = container.querySelector('p')!;
  return [p.dataset.widths, p.style.gridColumn];
};

describe('a box alone in its grid', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('takes a half, three quarters or the whole line where they are wide enough', () => {
    expect(at(1096)).toEqual(['6,9,12', '']);
    expect(at(1096, 9)).toEqual(['6,9,12', '1 / span 9']);
    expect(at(1096, 6)).toEqual(['6,9,12', '1 / span 6']);
    // A half is too narrow here: the stored one is drawn as the next wider, and only that is offered.
    expect(at(656, 6)).toEqual(['9,12', '1 / span 9']);
    expect(at(480, 6)).toEqual(['12', '1 / span 12']);
    // A quarter only from a grid it is 400 px wide in.
    expect(at(1700)).toEqual(['3,6,9,12', '']);
  });
});

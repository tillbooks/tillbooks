/** The lines of an opened row (`RowLines`): where they stand on the columns of a list, and when they keep their own grid. */
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';

import { RowLine, RowLines, tracksOn } from './RowLines';

const edge = (left: number, right: number) => ({ left, right });
/** A list as Offene Posten draws it: number, customer, due, days, open, then the last column. */
const LIST = { what: edge(48, 150), detail: edge(158, 310), date: edge(318, 420), amount: edge(500, 588), act: edge(604, 760) };

describe('tracksOn', () => {
  it('puts every part under its column: the amount ends where the amounts of the list end, the acts start in the last column', () => {
    const tracks = tracksOn(LIST, 1080)!;
    // Before the first part, what, detail, date, amount, the gap, the act.
    expect(tracks).toEqual([48, 110, 160, 150, 120, 16, 476]);
    expect(tracks.slice(0, 5).reduce((a, b) => a + b, 0)).toBe(LIST.amount.right);
    expect(tracks.reduce((a, b) => a + b, 0)).toBe(1080);
  });

  it('gives an amount field its room to the left when the column of the amounts is narrow, never to the right', () => {
    const narrow = tracksOn({ ...LIST, amount: edge(540, 588) }, 1080)!;
    expect(narrow[4]).toBe(120);
    const wide = tracksOn({ ...LIST, amount: edge(460, 588) }, 1080)!;
    expect(wide[4]).toBe(128);
  });

  it('keeps its own grid where a column is missing, the order is another one, or a part has no room', () => {
    expect(tracksOn(null, 1080)).toBeNull();
    // A person moved the amounts before the dates.
    expect(tracksOn({ ...LIST, date: edge(500, 588), amount: edge(318, 420) }, 1080)).toBeNull();
    // The name column is too narrow for a field.
    expect(tracksOn({ ...LIST, detail: edge(158, 200), date: edge(208, 300) }, 1080)).toBeNull();
    // The last column runs out of the frame: no room for a button.
    expect(tracksOn(LIST, 680)).toBeNull();
  });
});

describe('RowLine', () => {
  it('keeps every part in its place, also when a line has only some of them', () => {
    const { container } = render(
      <RowLines>
        <RowLine tone="main" what="Zahlung" detail="Konto" date="26.12.2026" amount="120.00" act={<button type="button">Buchen</button>} />
        <RowLine tone="sum" detail="Danach" amount="0.00" />
        <RowLine what="Mahnung" act={<button type="button">Brief</button>} />
      </RowLines>,
    );
    const lines = [...container.querySelectorAll('.row-line')];
    expect(lines).toHaveLength(3);
    for (const line of lines) expect([...line.children].map((c) => c.className.split(' ')[0])).toEqual(['row-line-what', 'row-line-detail', 'row-line-date', 'row-line-amount', 'row-line-act']);
    expect(container.querySelector('.row-lines')).toHaveAttribute('data-on', 'own');
    expect(lines[1]!.querySelector('.row-line-amount')).toHaveTextContent('0.00');
  });

  it('on a phone a line is two lines, and the main one keeps its fields under each other', () => {
    const { container } = render(
      <RowLines phone>
        <RowLine tone="main" what="Zahlung" amount={<input aria-label="Betrag" />} act={<button type="button">Buchen</button>} />
        <RowLine what="Guthaben" detail="nicht zugewiesen" date="03.11.2026" amount="300.00" act={<button type="button">Zuweisen</button>} />
      </RowLines>,
    );
    expect(container.querySelector('.row-lines')).toHaveAttribute('data-phone');
    expect(screen.getByText('Guthaben, nicht zugewiesen')).toBeInTheDocument();
    const second = container.querySelectorAll('.row-line')[1]!;
    expect(second.querySelector('.row-line-end')).toHaveTextContent('300.00Zuweisen');
    expect(container.querySelector('.row-line--main .row-line-amount input')).not.toBeNull();
  });
});

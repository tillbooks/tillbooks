// A document number, and a range of two, keep to one line in running text.
import { render } from '@testing-library/react';
import { expect, it } from 'vitest';

import { WholeNumbers } from './WholeNumbers';

it('keeps a number and a range whole, and leaves the words between them free to wrap', () => {
  const { container } = render(<WholeNumbers text="Nochmals: R-2026-0047 bis R-2026-0049, A-2026-0007 und weitere." />);
  expect([...container.querySelectorAll('.whole-number')].map((el) => el.textContent)).toEqual(['R-2026-0047 bis R-2026-0049', 'A-2026-0007']);
  expect(container.textContent).toBe('Nochmals: R-2026-0047 bis R-2026-0049, A-2026-0007 und weitere.');
});

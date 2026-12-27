import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { StrictMode, useEffect, useState } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';

import { useAddressState } from './addressState';

function Where() {
  const { search, state } = useLocation();
  return <p data-testid="where">{`${search} ${JSON.stringify(state)}`}</p>;
}
/** The page writes its period; a part of it answers the new period by closing what it held open, from its own hook. */
function Part({ period }: { period: string }) {
  const [, change] = useAddressState();
  useEffect(() => {
    if (period !== 'a') change({ figure: null });
  }, [period, change]);
  return null;
}
function Page() {
  const [, change] = useAddressState();
  const [period, setPeriod] = useState('a');
  return (
    <>
      <button type="button" onClick={() => { change({ period: 'b' }); setPeriod('b'); }}>pick</button>
      <button type="button" onClick={() => { change({ x: '1' }); change({ y: '2' }); }}>two</button>
      <Part period={period} />
      <Where />
    </>
  );
}
const open = () =>
  render(
    <StrictMode>
      <MemoryRouter initialEntries={[{ pathname: '/p', search: '?period=a&figure=f', state: { from: 1 } }]}>
        <Page />
      </MemoryRouter>
    </StrictMode>,
  );

describe('useAddressState', () => {
  it('two parts of a page that write in the same moment add up, and the way back stays', () => {
    open();
    fireEvent.click(screen.getByText('pick'));
    expect(screen.getByTestId('where').textContent).toBe('?period=b {"from":1}');
    fireEvent.click(screen.getByText('two'));
    expect(screen.getByTestId('where').textContent).toBe('?period=b&x=1&y=2 {"from":1}');
  });

  it('a page opened anew on the same step starts from its own address', () => {
    open().unmount();
    open();
    fireEvent.click(screen.getByText('two'));
    expect(screen.getByTestId('where').textContent).toBe('?period=a&figure=f&x=1&y=2 {"from":1}');
  });
});

const sources = import.meta.glob<string>('../surfaces/**/*.tsx', { query: '?raw', import: 'default', eager: true });
/** Closed to other work, or with a way back of their own in the head. */
const OWN_WAY = /surfaces\/(Bank|BankAccounts|Items|Prices)\//;

describe('a page that changes its own address', () => {
  it('keeps the way back: it takes `usePageParams`, never the bare setter', () => {
    const bare = Object.entries(sources)
      .filter(([file, code]) => !file.includes('.test.') && !OWN_WAY.test(file) && /\[\w+, *\w+\] = useSearchParams\(\)/.test(code))
      .map(([file]) => file);
    expect(bare).toEqual([]);
  });
});

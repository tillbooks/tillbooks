/**
 * Small parts the Personal lists share. At phone width a row reads as two lines and no head stands over it (Hr.css
 * `hr-ph`): the heads then open from one icon beside the search, and an amount names its own currency.
 */
import { useCallback, useRef } from 'react';

import { HeaderFilterButton, HeaderStrip, type HeaderFilterView, type MoreFilter } from '../../components/HeaderFilter';
import { HeadCurrency, SignedAmount } from '../../components/SignedAmount';
import { useMedia } from '../../lib/useMedia';

/** The width below which `hr-ph` hides the heads (Hr.css). */
const HR_PHONE = '(max-width: 600px)';

/** The heads' icon and the strip of the set filters, only where `hr-ph` hides the heads: no filter may work unseen. */
export function PhoneHeads<R>({ view, more = [] }: { view: HeaderFilterView<R>; more?: readonly MoreFilter[] }) {
  const phone = useMedia(HR_PHONE);
  if (!phone || !view.enabled) return null;
  return (
    <>
      <HeaderFilterButton view={view} more={more} />
      <HeaderStrip view={view} more={more} />
    </>
  );
}

/** An amount of a list: the head names the currency, except on a phone, where no head stands. */
export function Money({ minor, currency }: { minor: number; currency: string }) {
  const phone = useMedia(HR_PHONE);
  const amount = <SignedAmount minor={minor} currency={currency} plus={false} spaced />;
  return phone ? <HeadCurrency.Provider value={null}>{amount}</HeadCurrency.Provider> : amount;
}

/**
 * A list whose rows open below themselves and are worked on there. What the heads sort and filter the opened row by stands
 * still as it was when it was opened: an act inside it (a claim settled, a line added) never filters the row away from
 * under the person, with the form and its key. Closed, it counts as it is now. The cells draw the row as it is.
 */
export function useHeldOpen<Row>(rows: readonly Row[], openKey: string | null, rowKey: (row: Row) => string): (row: Row) => Row {
  const held = useRef<Row | null>(null);
  if (openKey === null) held.current = null;
  else if (held.current === null || rowKey(held.current) !== openKey) held.current = rows.find((row) => rowKey(row) === openKey) ?? null;
  const snapshot = held.current;
  return useCallback((row) => (snapshot !== null && rowKey(snapshot) === rowKey(row) ? snapshot : row), [snapshot, rowKey]);
}

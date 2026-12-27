/**
 * At phone width the Kasse lists show no heads (phone.css): a figure there says its own currency, also where the list
 * names it once in the column's head.
 */
import { useContext, type ReactNode } from 'react';

import { HeadCurrency } from '../../components/SignedAmount';
import { useMedia } from '../../lib/useMedia';

/** The width of phone.css. */
export const KASSE_PHONE = '(max-width: 600px)';

export function OwnCurrency({ children }: { children: ReactNode }) {
  const head = useContext(HeadCurrency);
  const phone = useMedia(KASSE_PHONE);
  return <HeadCurrency.Provider value={phone ? null : head}>{children}</HeadCurrency.Provider>;
}

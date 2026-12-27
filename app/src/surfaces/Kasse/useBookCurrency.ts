/**
 * The currency the book is kept in, for the figures of the Kasse the engine answers in it: the takings of a day and the
 * counter sale, whatever currency the Kasse itself holds. Empty until it is known, and when it cannot be read: a figure
 * without its currency is better than one with a wrong one. Asked of the Kassen first, which every cashier may read, and of
 * the company for who sells without that right.
 */
import { useEffect, useState } from 'react';

import { useWorkspaceId } from '../../app/workspace';
import { isErr } from '../../lib/client';
import { useClient } from '../../lib/client-context';

export function useBookCurrency(): string {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [known, setKnown] = useState<{ workspaceId: string; currency: string } | null>(null);
  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    void (async () => {
      const kassen = await client.call('list_cash_registers', { workspaceId });
      let currency = isErr(kassen.body) ? undefined : (kassen.body as { baseCurrency?: unknown }).baseCurrency;
      if (typeof currency !== 'string') {
        const company = await client.call('get_company_profile', { workspaceId });
        currency = isErr(company.body) ? undefined : (company.body as { profile?: { baseCurrency?: unknown } }).profile?.baseCurrency;
      }
      if (live && typeof currency === 'string') setKnown({ workspaceId, currency });
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  return known !== null && known.workspaceId === workspaceId ? known.currency : '';
}

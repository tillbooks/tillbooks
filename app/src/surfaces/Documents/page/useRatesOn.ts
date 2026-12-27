/** The rates of VAT codes on a day of supply, as the engine charges them: a code says today's, which need not be that one. */
import { useEffect, useState } from 'react';

import { useWorkspaceId } from '../../../app/workspace';
import { isErr } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import type { VatCode } from '../../Vat/types';
import { percent } from './rows';

export function useRatesOn(codes: readonly VatCode[], day: string): Readonly<Record<string, string>> {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [seen, setSeen] = useState<{ of: string; rates: Record<string, string> } | null>(null);
  const wanted = codes.map((c) => c.code).join();
  const of = `${day}:${wanted}`;
  useEffect(() => {
    let live = true;
    void Promise.all(
      wanted.split(',').filter((c) => c !== '').map(async (taxCode): Promise<[string, string][]> => {
        const { body } = await client.call('vat_preview', { workspaceId, amountMinor: 10000, taxCode, supplyDate: day });
        return isErr(body) || typeof body.rateBp !== 'number' ? [] : [[taxCode, percent(body.rateBp)]];
      }),
    ).then((rates) => live && setSeen({ of: `${day}:${wanted}`, rates: Object.fromEntries(rates.flat()) }));
    return () => {
      live = false;
    };
  }, [client, workspaceId, day, wanted]);
  return seen?.of === of ? seen.rates : {};
}

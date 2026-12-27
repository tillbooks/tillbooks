/**
 * A46 K2 (US-A46.85): the partner companies a Buchung may name on a Konzernkonto line. The field exists only for a
 * group seat at `intercompany` or deeper (US-A46.1: below a surface's level the surface does not exist), which the
 * seat answer says to every reader as `partnerOnLine` (a boolean, never the depth, §4.1d; critic R2). The names come from `list_workspaces` (the companies
 * this person may open); a member this person cannot open reads as its id. A book outside a group calls nothing more
 * than `ic_vat_map_list`.
 */
import { useEffect, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useKonzernSeat } from './useKonzernSeat';

export interface PartnerChoices {
  /** True while the open company is a group seat at intercompany depth with at least one other member. */
  offered: boolean;
  options: { value: string; label: string }[];
  nameOf: (companyId: string) => string;
}

export function usePartnerChoices(workspaceId: string | null): PartnerChoices {
  const client = useClient();
  const { seat } = useKonzernSeat(workspaceId);
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const offered = seat !== null && seat.partnerOnLine === true && seat.members.length > 0;

  useEffect(() => {
    if (!offered) return;
    let live = true;
    void client
      .call('list_workspaces', {})
      .then((res) => {
        if (!live || isErr(res.body)) return;
        const list = (res.body as { workspaces?: { workspaceId: string; name: string }[] }).workspaces ?? [];
        setNames(new Map(list.map((w) => [w.workspaceId, w.name])));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [client, offered]);

  return useMemo(() => {
    const nameOf = (id: string) => names.get(id) ?? id;
    const options = offered
      ? (seat?.members ?? []).map((m) => ({ value: m.companyWorkspaceId, label: nameOf(m.companyWorkspaceId) })).sort((a, b) => a.label.localeCompare(b.label, 'de-CH'))
      : [];
    return { offered, options, nameOf };
  }, [names, offered, seat]);
}

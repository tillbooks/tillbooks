/**
 * A46 K2: the seat's own group facts, the one read the Konzern pages open with. `ic_vat_map_list` carries `seat` (the
 * group id, its depth, the other members with their relation, the seat's partner rows) only while the open company is
 * a member of a group at `view` or deeper (§4.1d), the group id and depth only for a holder of `group.view`; outside a group there is no key, and the pages show their empty
 * state (D278). While the group is switched off a holder of `group.view` gets `groupOff` instead: the group id and
 * whether this person may switch it on. The answer's `rows` are the seat's own MWST map (US-A46.91).
 */
import { useCallback, useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';

export type GroupRelation = 'holds' | 'held' | 'neither';

export interface SeatFacts {
  /** Only for a holder of `group.view` in the group (§4.1d): any other reader learns members and relations only. */
  groupId?: string;
  depth?: string;
  /** US-A46.85: a Buchung may name a partner on a Konzernkonto line (the group is at intercompany or deeper). */
  partnerOnLine?: boolean;
  members: { companyWorkspaceId: string; relation: GroupRelation }[];
  partners: { partnerCompanyId: string; contactId: string | null; defaultExpenseAccount: string | null }[];
}

/** The seat's group while it is switched off, for a holder of `group.view`. */
export interface GroupOff {
  groupId: string;
  /** This person may set `group.depth` (holds `group.managers`). */
  canSwitchOn: boolean;
}

export interface VatMapRow {
  partnerCompanyId: string;
  senderCode: string;
  senderRateBp: number;
  receiverCode: string | null;
}

export interface SeatRead {
  loading: boolean;
  error: Err | null;
  seat: SeatFacts | null;
  groupOff: GroupOff | null;
  vatMap: VatMapRow[];
  reload: () => void;
}

export function useKonzernSeat(workspaceId: string | null): SeatRead {
  const client = useClient();
  const [state, setState] = useState<Omit<SeatRead, 'reload'>>({ loading: true, error: null, seat: null, groupOff: null, vatMap: [] });
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => {
    if (workspaceId === null) {
      setState({ loading: false, error: null, seat: null, groupOff: null, vatMap: [] });
      return;
    }
    let live = true;
    setState((s) => ({ ...s, loading: true }));
    void client
      .call('ic_vat_map_list', { workspaceId })
      .then((res) => {
        if (!live) return;
        const body = res.body;
        if (isErr(body)) {
          setState({ loading: false, error: body, seat: null, groupOff: null, vatMap: [] });
          return;
        }
        const raw = body as { rows?: VatMapRow[]; seat?: SeatFacts; groupOff?: GroupOff };
        setState({ loading: false, error: null, seat: raw.seat ?? null, groupOff: raw.groupOff ?? null, vatMap: raw.rows ?? [] });
      })
      .catch(() => {
        if (live) setState({ loading: false, error: { ok: false, error: 'transport_error' } as Err, seat: null, groupOff: null, vatMap: [] });
      });
    return () => {
      live = false;
    };
  }, [client, workspaceId, tick]);

  return { ...state, reload };
}

/** The depth levels in order; a feature shows from its level up (US-A46.1). */
export const DEPTHS = ['off', 'view', 'intercompany', 'consolidation'] as const;

export function depthAtLeast(depth: string, need: (typeof DEPTHS)[number]): boolean {
  return DEPTHS.indexOf(depth as (typeof DEPTHS)[number]) >= DEPTHS.indexOf(need);
}

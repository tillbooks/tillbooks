/** The planned purchases as a screen draws them: the desk of the company (`planDeskStore.ts`) and the words of the page. */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import type { UndoToast } from '../../components/UndoToast';
import { useT } from '../../i18n';
import { settingOn } from './AssetRegister';
import type { Plan, PlanPatch } from './assetPlans';
import { NEW, planDeskOf, type DeskState, type PlanDeskStore } from './planDeskStore';

export { NEW };
const SETTING = 'assets.planned_purchases';

export interface PlanDesk extends DeskState, Pick<PlanDeskStore, 'start' | 'discard' | 'change' | 'retry'> {
  reload: () => void;
  /** Whether this plan is still a planned one, or the new one, at this moment. */
  stands: (id: string) => boolean;
}

/** Whether the company plans its purchases; false until it is known. */
export function usePlannedPurchases(workspaceId: string | null): boolean {
  const client = useClient();
  const [on, setOn] = useState(false);
  useEffect(() => {
    setOn(false);
    if (workspaceId === null) return undefined;
    let live = true;
    void client.call('settings_get', { workspaceId, key: SETTING }).then(({ body }) => {
      if (live && !isErr(body)) setOn(settingOn(body));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  return on;
}

/** The page that holds the toast lends it to the desk as long as it shows this company, whatever view is open. */
export function usePlanVoice(workspaceId: string | null, toast: UndoToast): void {
  const t = useT();
  const client = useClient();
  const store = useMemo(() => (workspaceId === null ? null : planDeskOf(client, workspaceId)), [client, workspaceId]);
  useEffect(() => store?.speakThrough({ t, toast }));
  useEffect(() => store?.hush, [store]);
}

export function usePlanDesk(workspaceId: string, onCreated: (id: string) => void): PlanDesk {
  const client = useClient();
  const store = useMemo(() => planDeskOf(client, workspaceId), [client, workspaceId]);
  const state = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const created = useRef(onCreated);
  created.current = onCreated;
  useEffect(() => {
    const leave = store.shown((id) => created.current(id));
    void store.reload();
    return leave;
  }, [store]);
  return useMemo(() => ({ ...state, start: store.start, discard: store.discard, change: store.change, retry: store.retry, reload: () => void store.reload(), stands: (id) => id === NEW || store.snapshot().plans?.some((p) => p.id === id && p.status === 'planned') === true }), [state, store]);
}

/** A plan with the days it is meant to have; no figure changes with them. */
export function asMeant(p: Plan, meant: PlanPatch | undefined, today: string): Plan {
  if (meant === undefined) return p;
  const plannedOn = meant.plannedOn ?? p.plannedOn;
  const own = meant.payOn === undefined ? p.ownPayOn : meant.payOn;
  return { ...p, plannedOn, ownPayOn: own, payOn: own ?? plannedOn, late: plannedOn < today };
}

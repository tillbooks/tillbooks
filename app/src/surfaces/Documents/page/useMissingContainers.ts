/**
 * J02 US-J02.10 on the page: the containers the goods of an invoice draft travel in and that do not stand on it. The
 * engine counts and prices them (`container_missing`), asked again for every version of the draft; until the answer is
 * there the one before stays, so the count changes and never blinks.
 */
import { useCallback, useEffect, useState } from 'react';

import { isErr } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import { useSetting, useSettingsEpoch } from '../../../lib/useSetting';
import type { Outcome } from './draftStore';
import type { OpenDraft } from './useDraft';

export interface MissingContainer {
  itemId: string;
  itemName: string | null;
  qty: number;
  /** Both null when its price cannot be worked out. */
  unitMinor: number | null;
  amountMinor: number | null;
}
export interface MissingContainers {
  containers: MissingContainer[];
  count: number;
  amountMinor: number | null;
  currency: string;
  /** The company does not issue without them. */
  stops: boolean;
}
export type AddedContainers = { itemId: string; itemName: string | null; qty: number }[];

export function useMissingContainers(workspaceId: string, draft: OpenDraft): { on: boolean; missing: MissingContainers | null; add: (itemIds?: string[]) => Promise<{ done: Outcome; added: AddedContainers; version: number | null }> } {
  const client = useClient();
  const { store, state } = draft;
  const on = useSetting(workspaceId, 'containers.deposits') === 'on';
  const epoch = useSettingsEpoch('settings', workspaceId);
  const [seen, setSeen] = useState<{ documentId: string; missing: MissingContainers | null } | null>(null);
  const doc = state.view?.document ?? null;
  const documentId = doc !== null && doc.type === 'invoice' && doc.status === 'draft' ? doc.id : null;
  const at = doc?.draftVersion ?? null;
  const goods = state.view?.lines.some((l) => l.itemId !== null) ?? false;
  const ready = on && documentId !== null && !state.busy;

  useEffect(() => {
    if (!ready || documentId === null) return undefined;
    if (!goods) return setSeen(null);
    let live = true;
    void client.call('container_missing', { workspaceId, documentId }).then(({ body }) => {
      if (!live) return;
      const { containers, count, amountMinor, currency, missing } = body as unknown as Omit<MissingContainers, 'stops'> & { missing: string };
      setSeen({ documentId, missing: isErr(body) || count === 0 ? null : { containers, count, amountMinor, currency, stops: missing === 'refuse' } });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, documentId, at, ready, goods, epoch]);

  const add = useCallback(async (itemIds?: string[]) => {
    const done = await store.verb('container_fill', itemIds === undefined ? {} : { itemIds });
    if (done.ok && itemIds === undefined) setSeen(null);
    const said = done.ok ? (done.told.refs as unknown as { added?: AddedContainers; document?: { draftVersion?: number } }) : {};
    // The version this act itself wrote; null when it found nothing to add.
    return { done, added: said.added ?? [], version: said.document?.draftVersion ?? null };
  }, [store]);
  return { on, missing: on && seen !== null && seen.documentId === documentId ? seen.missing : null, add };
}

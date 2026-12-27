/**
 * D00 US-D00.54 on the page: what moved in an article since its line was filled, asked again for every version of the
 * draft, and taken line by line through the versioned write. A company that takes them by itself does so once per
 * version: a refused take is never repeated by the page.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { isErr } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import type { ItemChange } from '../ItemChangesHint';
import type { Outcome } from './draftStore';
import type { OpenDraft } from './useDraft';

export function useItemChanges(workspaceId: string, draft: OpenDraft, enabled: boolean): { changes: ItemChange[]; take: (positions: number[]) => Promise<Outcome | null> } {
  const client = useClient();
  const { store, state } = draft;
  const [seen, setSeen] = useState<{ of: number | null; version: string; changes: ItemChange[]; auto: boolean } | null>(null);
  const [again, setAgain] = useState(0);
  const taken = useRef(new Set<string>());
  const documentId = state.view?.document.id ?? null;
  const at = state.view?.document.draftVersion ?? null;
  const ready = enabled && documentId !== null && !state.busy && (state.view?.lines.some((l) => l.itemId !== null) ?? false);

  useEffect(() => {
    if (!ready) return undefined;
    let live = true;
    void client.call('document_item_changes', { workspaceId, documentId }).then(({ body }) => {
      if (live && !isErr(body)) setSeen({ of: at, version: String(body.version), changes: (body.changes as ItemChange[] | undefined) ?? [], auto: body.apply === 'auto' });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, documentId, at, ready, again]);

  const current = seen !== null && seen.of === at ? seen : null;
  const take = useCallback(
    async (positions: number[]): Promise<Outcome | null> => {
      if (current === null || positions.length === 0) return null;
      const restamp = current.changes.filter((c) => positions.includes(c.position) && c.blocked === 'unit_factor_changed' && c.restamp !== undefined).map((c) => c.position);
      const done = await store.verb('document_item_changes_apply', { version: current.version, positions: positions.filter((p) => !restamp.includes(p)), ...(restamp.length > 0 ? { restamp } : {}) });
      if (!done.ok) setAgain((n) => n + 1);
      return done;
    },
    [current, store],
  );

  useEffect(() => {
    if (current === null || !current.auto || taken.current.has(current.version)) return;
    const open = [...new Set(current.changes.filter((c) => c.blocked === null).map((c) => c.position))];
    if (open.length === 0) return;
    taken.current.add(current.version);
    void take(open);
  }, [current, take]);

  return { changes: current?.changes ?? [], take };
}

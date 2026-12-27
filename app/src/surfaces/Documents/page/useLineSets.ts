/** The saved sets of lines («Vorlagen», US-A10.33) for this draft: read when the last line first asks for them, and again after one was kept or the draft got another customer, day or currency. */
import { useEffect, useRef, useState } from 'react';

import { isErr } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import type { DraftView } from './draftTypes';

export interface LineSet {
  id: string;
  name: string;
  /** The customer it belongs to; null: everybody's. */
  contactName: string | null;
  forCustomer: boolean;
  lineCount: number;
  /** Unknown before there is a draft; null when it does not fit there or a price is not known yet. */
  totalMinor?: number | null;
}

/** `wanted`: the list is asked for. `kept`: how many sets were kept from this page. */
export function useLineSets(workspaceId: string, view: DraftView | null, wanted: boolean, kept: number): LineSet[] {
  const client = useClient();
  const [sets, setSets] = useState<LineSet[]>([]);
  const read = useRef('');
  const doc = view?.document;
  const documentId = doc?.id ?? null;
  const key = JSON.stringify([documentId, doc?.contactId, doc?.currency, doc?.supplyDate, kept]);
  useEffect(() => {
    if (!wanted || read.current === key) return;
    read.current = key;
    void client.call('line_sets_list', { workspaceId, ...(documentId === null ? {} : { documentId }) }).then(({ body }) => {
      if (read.current !== key) return;
      if (isErr(body)) read.current = '';
      setSets(isErr(body) ? [] : ((body.lineSets as LineSet[] | undefined) ?? []));
    });
  }, [client, workspaceId, documentId, wanted, key]);
  return sets;
}

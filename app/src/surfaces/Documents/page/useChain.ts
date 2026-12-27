/** Where a document comes from (P2): the quote or invoice before it, the version an offer replaced, and the order it bills, each with its address. */
import { useEffect, useState } from 'react';

import { documentHref, quoteHref, salesOrderHref } from '../../../lib/addresses';
import { useT } from '../../../i18n';
import { isErr } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import { typeKey, type DocumentDto } from '../model';
import type { DraftView } from './draftTypes';
import type { ChainStep } from './PageHead';

const LONGEST = 3;

export function useChain(workspaceId: string | null, doc: Pick<DocumentDto, 'id' | 'type' | 'sourceDocumentId' | 'creditedDocumentId'> | null, origin: DraftView['originOrder'], replaces: DraftView['replaces'] = null): ChainStep[] {
  const t = useT();
  const client = useClient();
  const [before, setBefore] = useState<ChainStep[]>([]);
  const self = doc?.id ?? null;
  const sourceId = doc?.sourceDocumentId ?? doc?.creditedDocumentId ?? null;
  const orderId = origin?.id ?? null;
  const orderNumber = origin?.number ?? null;
  useEffect(() => {
    let live = true;
    const walk = async () => {
      const out: ChainStep[] = [];
      const seen = new Set([self]);
      let next = sourceId;
      while (workspaceId !== null && next !== null && !seen.has(next) && out.length < LONGEST) {
        seen.add(next);
        const { body } = await client.call('get_document', { workspaceId, documentId: next });
        if (isErr(body)) break;
        const d = body.document as DocumentDto;
        out.unshift({ label: t(typeKey(d.type)), number: d.number, href: documentHref(next) });
        next = d.sourceDocumentId ?? d.creditedDocumentId ?? null;
      }
      if (orderId !== null) out.push({ label: t('document.type.order'), number: orderNumber, href: salesOrderHref(orderId) });
      if (live) setBefore(out);
    };
    if (sourceId === null && orderId === null) setBefore([]);
    else void walk();
    return () => {
      live = false;
    };
  }, [client, workspaceId, self, sourceId, orderId, orderNumber, t]);
  // An offer comes from the version before it, and says which one it is itself.
  if (doc !== null && replaces !== null)
    return [
      { label: t('beleg.offer.version', { n: replaces.version }), number: replaces.number, href: quoteHref(replaces.id) },
      { label: t('beleg.offer.version', { n: replaces.version + 1 }), number: null, href: null },
    ];
  return doc === null || before.length === 0 ? [] : [...before, { label: t(typeKey(doc.type)), number: null, href: null }];
}

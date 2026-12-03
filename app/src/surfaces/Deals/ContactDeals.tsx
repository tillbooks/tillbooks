/**
 * D235 W3 (C01 US-C01.14, rows deal-on-contact, id-lifecycle): a small READ panel for the contact page's Finanzen
 * tab: the contact's sales state ("Interessent" or "Kunde seit MM.YYYY", derived by the engine, never stored) and
 * the contact's deals with their stage and value. A contact without deals and without a state shows nothing.
 * Writes nothing; a refused read (no `deals.read`) shows nothing either.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useT, formatMoney } from '../../i18n';
import { Status } from '../../components/Status';

interface Row {
  id: string;
  title: string;
  status: string;
  stageId: string;
  valueMinor: number;
  currency: string;
}

type Lifecycle = { state: 'customer'; since: string } | { state: 'prospect' } | null;

export function ContactDeals({ workspaceId, contactId }: { workspaceId: string; contactId: string }) {
  const t = useT();
  const client = useClient();
  const [deals, setDeals] = useState<Row[]>([]);
  const [stages, setStages] = useState<Map<string, string>>(new Map());
  const [lifecycle, setLifecycle] = useState<Lifecycle>(null);

  useEffect(() => {
    let live = true;
    void client.call('deals_list', { workspaceId, contactId, includeClosed: true }).then((res) => {
      if (!live || isErr(res.body)) return;
      const b = res.body as { deals?: unknown; stages?: unknown; contactLifecycle?: unknown };
      setDeals(Array.isArray(b.deals) ? (b.deals as Row[]).filter((d) => typeof d?.id === 'string') : []);
      setStages(new Map((Array.isArray(b.stages) ? (b.stages as { id: string; name: string }[]) : []).map((s) => [s.id, s.name])));
      setLifecycle((b.contactLifecycle as Lifecycle | undefined) ?? null);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, contactId]);

  if (deals.length === 0 && lifecycle === null) return null;
  const since = lifecycle?.state === 'customer' ? `${lifecycle.since.slice(5, 7)}.${lifecycle.since.slice(0, 4)}` : '';
  return (
    <section className="ct-deals" aria-label={t('deals.contact.title')}>
      {lifecycle !== null && (
        <p className="ct-deals-state">
          <Status kind={lifecycle.state === 'customer' ? 'success' : 'pending'} label={lifecycle.state === 'customer' ? t('deals.contact.customerSince', { since }) : t('deals.contact.prospect')} />
        </p>
      )}
      {deals.length > 0 && (
        <ul className="ct-deals-list">
          {deals.map((d) => (
            <li key={d.id}>
              <Link className="link-inline" to="/deals">
                {d.title}
              </Link>{' '}
              <span>{stages.get(d.stageId) ?? t(`deals.status.${d.status}`)}</span>{' '}
              <span className="t-money">{formatMoney(d.valueMinor, d.currency)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

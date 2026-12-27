/**
 * D342 (buy-proof): the papers a supplier owes before it is paid, on its contact page. Mounted with one line. It shows
 * nothing while the company does not ask for papers (`creditor_payments.vendor_papers` = off), which the engine answers.
 */
import { useCallback, useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useCan, CAP } from '../../lib/capabilities';
import { useT, formatDate } from '../../i18n';
import { DateField } from '../../components/DateField';
import { IconButton } from '../../components/IconButton';
import { Status, type StatusKind } from '../../components/Status';
import { ErrorBanner } from '../../components/states';
import './SupplierPapers.css';

interface Paper {
  paperId: string;
  name: string;
  state: 'ok' | 'missing' | 'expired';
  validUntil: string | null;
}

const KIND: Record<Paper['state'], StatusKind> = { ok: 'success', missing: 'warn', expired: 'warn' };

export function SupplierPapers({ workspaceId, contactId }: { workspaceId: string; contactId: string }) {
  const t = useT();
  const client = useClient();
  const canPay = useCan(CAP.pay);
  const [papers, setPapers] = useState<Paper[] | null>(null);
  const [asking, setAsking] = useState(false);
  const [name, setName] = useState('');
  const [arrived, setArrived] = useState<string | null>(null);
  const [until, setUntil] = useState('');
  const [failure, setFailure] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const response = await client.call('list_vendor_papers', { workspaceId, vendorId: contactId });
    if (isErr(response.body)) {
      setPapers(null);
      return;
    }
    const body = response.body as { rule?: unknown; papers?: unknown };
    setPapers(body.rule === 'off' || !Array.isArray(body.papers) ? null : (body.papers as Paper[]));
  }, [client, workspaceId, contactId]);
  useEffect(() => {
    void load();
  }, [load]);

  if (papers === null) return null;

  const write = async (action: 'set_vendor_paper' | 'drop_vendor_paper', input: Record<string, unknown>) => {
    setBusy(true);
    setFailure(null);
    const response = await client.call(action, { workspaceId, ...input, idempotencyKey: crypto.randomUUID() });
    setBusy(false);
    if (isErr(response.body)) {
      setFailure(response.body);
      return;
    }
    setAsking(false);
    setName('');
    setArrived(null);
    setUntil('');
    void load();
  };
  const open = (p: Paper) => {
    setArrived(p.paperId);
    setUntil(p.state === 'ok' ? (p.validUntil ?? '') : '');
  };
  const word = (p: Paper): string =>
    p.state === 'missing'
      ? t('pay.papers.missing')
      : p.validUntil === null
        ? t('pay.papers.there')
        : t(p.state === 'expired' ? 'pay.papers.expired' : 'pay.papers.until', { date: formatDate(p.validUntil) });

  return (
    <section className="supplier-papers" aria-labelledby={`papers-${contactId}`}>
      <div className="supplier-papers-head">
        <h3 id={`papers-${contactId}`} className="ct-subsection-title">
          {t('pay.papers.title')}
        </h3>
        {canPay && !asking && <IconButton icon="add" small name={t('pay.papers.ask')} context={t('pay.papers.title')} onClick={() => setAsking(true)} />}
      </div>
      {failure !== null && <ErrorBanner error={failure} />}
      {asking && (
        <form
          className="supplier-papers-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim() !== '') void write('set_vendor_paper', { vendorId: contactId, name: name.trim() });
          }}
        >
          <input className="field" aria-label={t('pay.papers.name')} placeholder={t('pay.papers.name')} value={name} maxLength={120} autoFocus onChange={(event) => setName(event.target.value)} />
          <button type="submit" className="btn btn--secondary" disabled={busy || name.trim() === ''}>
            {t('pay.papers.askDo')}
          </button>
          <IconButton icon="close" small name={t('pay.papers.cancel')} context={t('pay.papers.ask')} onClick={() => setAsking(false)} />
        </form>
      )}
      {papers.length > 0 && (
        <ul className="supplier-papers-list">
          {papers.map((p) => (
            <li key={p.paperId}>
              <span className="supplier-papers-name">{p.name}</span>
              <Status kind={KIND[p.state]} label={word(p)} />
              <span className="supplier-papers-acts">
                {canPay && arrived !== p.paperId && (
                  <>
                    {p.state === 'ok' ? (
                      <IconButton icon="edit" small name={t('pay.papers.changeUntil')} context={p.name} onClick={() => open(p)} />
                    ) : (
                      <button type="button" className="btn btn--secondary btn--sm" aria-label={`${t('pay.papers.arrived')}: ${p.name}`} onClick={() => open(p)}>
                        {t('pay.papers.arrived')}
                      </button>
                    )}
                    <IconButton icon="remove" small name={t('pay.papers.drop')} context={p.name} disabled={busy} onClick={() => void write('drop_vendor_paper', { paperId: p.paperId })} />
                  </>
                )}
              </span>
              {arrived === p.paperId && (
                <form
                  className="supplier-papers-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    // Without a last day the paper counts for good.
                    void write('set_vendor_paper', { vendorId: contactId, name: p.name, ...(until === '' ? { received: true } : { validUntil: until }) });
                  }}
                >
                  <label className="label" htmlFor={`paper-until-${p.paperId}`}>
                    {t('pay.papers.validUntil')}
                  </label>
                  <DateField id={`paper-until-${p.paperId}`} draft value={until || null} onChange={(iso) => setUntil(iso ?? '')} />
                  <button type="submit" className="btn btn--secondary" disabled={busy}>
                    {t('pay.papers.arrivedDo')}
                  </button>
                  <IconButton icon="close" small name={t('pay.papers.cancel')} context={p.name} onClick={() => setArrived(null)} />
                </form>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

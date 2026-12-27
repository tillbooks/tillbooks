/**
 * D236 Einkauf (REQ), the "Anfragen" tab of Anforderungen (ek-rfq-alternatives, ek-rfq-compare,
 * ek-rfq-close-others). Shown only while `purchasing.alternatives` is on. Decision e10: a request for quotation
 * is a D02 draft; asking another supplier copies a draft's lines (`po_alternative_create`), the comparison is
 * the engine's (`po_rfq_list`, CHF base, the cheapest offer per line named), and closing it orders one request
 * whole or each line where it is cheapest (`po_alternative_choose`); the others follow
 * `purchasing.alternatives_on_order`. Nothing is sent here: the chosen drafts are sent in Bestellungen.
 *
 * DESIGN.md: one table per group, the cheapest offer marked by a word beside the figure (never colour alone),
 * no helper sentence. The engine is the gate (`manage_master_data`).
 */
import { useCallback, useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { formatMoney, useT } from '../../i18n';
import { EmptyState, ErrorBanner } from '../../components/states';
import { refusalText } from '../../components/states/refusalText';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';

interface Member {
  poId: string;
  number: string;
  status: string;
  role: string;
  supplierName: string | null;
  totalBaseRappen: number;
  /** Lines without a price: the total is not known then. */
  unpricedLines: number;
}
interface Offer {
  poId: string;
  unitPriceBaseRappen: number | null;
}
interface CompareLine {
  key: string;
  description: string | null;
  qty: number;
  offers: Offer[];
  cheapestPoId: string | null;
}
interface Group {
  groupId: string;
  members: Member[];
  lines: CompareLine[];
}
interface Named {
  id: string;
  label: string;
}

const newKey = () => crypto.randomUUID();
const s = (v: unknown): string => (typeof v === 'string' ? v : '');
const n = (v: unknown): number => (typeof v === 'number' ? v : 0);
const rec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object';

function parseGroups(body: unknown): Group[] {
  const raw = (body as { groups?: unknown })?.groups;
  if (!Array.isArray(raw)) return [];
  return raw.filter(rec).map((g) => ({
    groupId: s(g.groupId),
    members: (Array.isArray(g.members) ? g.members : []).filter(rec).map((m) => ({
      poId: s(m.poId),
      number: s(m.number),
      status: s(m.status),
      role: s(m.role),
      supplierName: typeof m.supplierName === 'string' ? m.supplierName : null,
      totalBaseRappen: n(m.totalBaseRappen),
      unpricedLines: n(m.unpricedLines),
    })),
    lines: (Array.isArray(g.lines) ? g.lines : []).filter(rec).map((l) => ({
      key: s(l.key),
      description: typeof l.description === 'string' && l.description !== '' ? l.description : typeof l.itemName === 'string' ? l.itemName : null,
      qty: n(l.qty),
      offers: (Array.isArray(l.offers) ? l.offers : []).filter(rec).map((o) => ({ poId: s(o.poId), unitPriceBaseRappen: typeof o.unitPriceBaseRappen === 'number' ? o.unitPriceBaseRappen : null })),
      cheapestPoId: typeof l.cheapestPoId === 'string' ? l.cheapestPoId : null,
    })),
  }));
}

export function Rfq({ workspaceId, canWrite, vendors }: { workspaceId: string; canWrite: boolean; vendors: readonly Named[] }) {
  const t = useT();
  const client = useClient();
  const [groups, setGroups] = useState<Group[]>([]);
  const [drafts, setDrafts] = useState<Named[]>([]);
  const [draftId, setDraftId] = useState('');
  const [supplierId, setSupplierId] = useState('');
  const [failed, setFailed] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);

  const load = useCallback(async () => {
    setFailed(false);
    const [listed, pos] = await Promise.all([
      client.call('po_rfq_list', { workspaceId }),
      client.call('po_list', { workspaceId, status: 'draft' }),
    ]);
    if (isErr(listed.body)) {
      setFailed(true);
      return;
    }
    setGroups(parseGroups(listed.body));
    if (!isErr(pos.body)) {
      const list = (pos.body as { pos?: unknown }).pos;
      setDrafts(Array.isArray(list) ? list.filter(rec).map((p) => ({ id: s(p.id), label: s(p.number) })).filter((p) => p.id !== '') : []);
    }
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const write = useCallback(
    async (action: string, input: Record<string, unknown>) => {
      setWriteError(null);
      const res = await client.call(action, { workspaceId, ...input, idempotencyKey: newKey() });
      if (isErr(res.body)) {
        setWriteError(res.body);
        return false;
      }
      await load();
      return true;
    },
    [client, workspaceId, load],
  );

  const ask = async () => {
    if (draftId === '' || supplierId === '') return;
    if (await write('po_alternative_create', { poId: draftId, supplierContactId: supplierId })) setSupplierId('');
  };

  return (
    <div className="req-rfq">
      {failed && <ErrorBanner message={t('requisitions.rfq.failed')} onRetry={() => void load()} context="read" />}
      {writeError !== null && <ErrorBanner error={writeError} message={refusalText(t, writeError, { own: 'requisitions.errors' })} />}

      <div className="req-rfq-ask form-stack" role="group" aria-label={t('requisitions.rfq.ask')}>
        <Field label={t('requisitions.rfq.draft')}>
          <Select
            id="req-rfq-draft"
            value={draftId}
            onChange={setDraftId}
            options={[{ value: '', label: t('requisitions.field.choose') }, ...drafts.map((d) => ({ value: d.id, label: d.label }))]}
            ariaLabel={t('requisitions.rfq.draft')}
          />
        </Field>
        <Field label={t('requisitions.rfq.supplier')}>
          <Select
            id="req-rfq-supplier"
            value={supplierId}
            onChange={setSupplierId}
            options={[{ value: '', label: t('requisitions.field.choose') }, ...vendors.map((v) => ({ value: v.id, label: v.label }))]}
            ariaLabel={t('requisitions.rfq.supplier')}
          />
        </Field>
        <div className="form-actions">
          <button type="button" className="btn btn--secondary" disabled={!canWrite || draftId === '' || supplierId === ''} onClick={() => void ask()}>
            {t('requisitions.rfq.ask')}
          </button>
        </div>
      </div>

      {groups.length === 0 && (
        <EmptyState
          title={t('requisitions.rfq.empty')}
          action={canWrite ? { label: t('requisitions.rfq.emptyCta'), onClick: () => document.getElementById('req-rfq-draft')?.focus() } : undefined}
        />
      )}
      {groups.map((g) => (
        <section key={g.groupId} className="req-reorder-group" aria-label={g.members.map((m) => m.number).join(', ')}>
          <table className="req-detail-table">
            <caption className="req-lines-title">{t('requisitions.rfq.caption')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('requisitions.rfq.line')}</th>
                {g.members.map((m) => (
                  <th key={m.poId} scope="col" className="req-num">
                    {m.supplierName ?? m.number}
                    <span className="req-muted"> {m.number}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {g.lines.map((l) => (
                <tr key={l.key}>
                  <td>
                    {l.description ?? t('states.nameMissing')} <span className="req-muted t-num">{l.qty}</span>
                  </td>
                  {g.members.map((m) => {
                    const o = l.offers.find((x) => x.poId === m.poId);
                    return (
                      <td key={m.poId} className="req-num t-money">
                        {o === undefined ? '' : o.unitPriceBaseRappen === null ? t('states.priceMissing') : formatMoney(o.unitPriceBaseRappen, 'CHF')}
                        {o !== undefined && l.cheapestPoId === m.poId && <span className="req-muted"> {t('requisitions.rfq.cheapest')}</span>}
                      </td>
                    );
                  })}
                </tr>
              ))}
              <tr>
                <th scope="row">{t('requisitions.rfq.total')}</th>
                {g.members.map((m) => (
                  <td key={m.poId} className="req-num t-money">
                    {m.unpricedLines > 0 ? t('states.priceMissing') : formatMoney(m.totalBaseRappen, 'CHF')}
                  </td>
                ))}
              </tr>
              <tr>
                <td />
                {g.members.map((m) => (
                  <td key={m.poId} className="req-num">
                    {m.status === 'draft' && (
                      <button type="button" className="btn btn--ghost" disabled={!canWrite} onClick={() => void write('po_alternative_choose', { poId: m.poId })}>
                        {t('requisitions.rfq.orderHere')}
                      </button>
                    )}
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
          <div className="form-actions">
            <button
              type="button"
              className="btn btn--secondary"
              disabled={!canWrite || g.members.length === 0}
              onClick={() => void write('po_alternative_choose', { poId: g.members[0]?.poId, mode: 'cheapest_per_line' })}
            >
              {t('requisitions.rfq.cheapestPerLine')}
            </button>
          </div>
        </section>
      ))}
    </div>
  );
}

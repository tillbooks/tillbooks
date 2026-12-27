/**
 * D354 (A55, US-A55.9): how far this year's purchases are towards the supplier's yearly bonus, on its contact page, and
 * the agreement itself. The engine says the figures (`supplier_bonus_progress`); nothing is worked out here. Off
 * (`purchasing.bonus_progress`, the default) it is not shown.
 */
import { useCallback, useEffect, useState } from 'react';

import { useClient } from '../../../lib/client-context';
import { isErr, type Err } from '../../../lib/client';
import { useT, formatMoney } from '../../../i18n';
import { CAP, useCapabilities } from '../../../lib/capabilities';
import { bookToday } from '../../../lib/bookDay';
import { formatUnitPriceMicro, parseAmountMinor } from '../../../lib/decimalInput';
import { ErrorBanner } from '../../../components/states';
import { Field } from '../../../components/Field';
import { IconButton } from '../../../components/IconButton';
import { Select } from '../../../components/Select';
import { newKey, useSetting, useSupRefusal } from './shared';

interface Step {
  fromRappen: number;
  rateBp: number;
}
interface Progress {
  agreementId: string;
  supplierContactId: string;
  year: number;
  stepBasis: string;
  steps: Step[];
  billedRappen: number;
  orderedRappen: number;
  reached: Step | null;
  next: (Step & { missingRappen: number; missingWithOrdersRappen: number }) | null;
  bonusNetRappen: number;
  returnId?: string | null;
}
interface Row {
  from: string;
  rate: string;
}

/** Hundredths as a person types them: 250.00 francs, 2.50 percent. */
const plain = (hundredths: number): string => formatUnitPriceMicro(hundredths * 10_000);
const percent = (bp: number): string => `${bp / 100} %`;

function Figure({ label, rappen }: { label: string; rappen: number }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd className="t-num">{formatMoney(rappen, 'CHF')}</dd>
    </div>
  );
}

export function SupplierBonus({ workspaceId, contactId }: { workspaceId: string; contactId: string }) {
  const t = useT();
  const client = useClient();
  const { can } = useCapabilities();
  const shown = useSetting('purchasing.bonus_progress') === true;
  const refusal = useSupRefusal();
  const [progress, setProgress] = useState<Progress[] | null>(null);
  /** Two agreements of merged contacts and none of this one: setting the terms here says which count. */
  const [unsettled, setUnsettled] = useState(false);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [basis, setBasis] = useState('whole');
  const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Err | null>(null);

  const read = useCallback(async () => {
    const { body } = await client.call('supplier_bonus_progress', { workspaceId, supplierContactId: contactId });
    const list = isErr(body) ? undefined : (body as { progress?: unknown } | null)?.progress;
    setProgress(Array.isArray(list) ? (list as Progress[]) : null);
    const open = isErr(body) ? undefined : (body as { unsettled?: unknown } | null)?.unsettled;
    setUnsettled(Array.isArray(open) && open.length > 0);
  }, [client, workspaceId, contactId]);

  useEffect(() => {
    if (shown) void read();
  }, [shown, read]);

  if (!shown || progress === null) return null;
  // One agreement counts per supplier and year, also when it was made with a contact merged into this one.
  const own = progress[0];
  const mayEdit = can(CAP.manageMasterData);
  if (progress.length === 0 && !mayEdit) return null;

  const open = () => {
    setRows(own === undefined ? [{ from: '', rate: '' }] : own.steps.map((s) => ({ from: s.fromRappen === 0 ? '' : plain(s.fromRappen), rate: plain(s.rateBp) })));
    setBasis(own?.stepBasis ?? 'whole');
    setInvalid(false);
    setError(null);
  };
  const change = (index: number, patch: Partial<Row>) => setRows((list) => (list ?? []).map((r, i) => (i === index ? { ...r, ...patch } : r)));
  const save = async () => {
    const steps = (rows ?? []).map((r, i) => ({ fromRappen: r.from.trim() === '' && i === 0 ? 0 : parseAmountMinor(r.from), rateBp: parseAmountMinor(r.rate) }));
    const [first, ...further] = steps;
    if (first === undefined || steps.some((s) => s.fromRappen === null || s.rateBp === null || s.rateBp === 0)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setError(null);
    setBusy(true);
    const { body } = await client.call('supplier_bonus_agreement_set', {
      workspaceId,
      supplierContactId: contactId,
      year: own?.year ?? Number(bookToday().slice(0, 4)),
      rateBp: first.rateBp,
      thresholdRappen: first.fromRappen,
      steps: further,
      ...(further.length > 0 ? { stepBasis: basis } : {}),
      idempotencyKey: newKey(),
    });
    setBusy(false);
    if (isErr(body)) {
      setError(body);
      return;
    }
    setRows(null);
    await read();
  };

  return (
    <div className="sup-bonus">
      <div className="sup-bonus__head">
        <h4>{own === undefined ? t('sup.bonus.edit') : t('sup.bonus.title', { year: String(own.year) })}</h4>
        {mayEdit && rows === null && <IconButton icon={own === undefined ? 'add' : 'edit'} name={t('sup.bonus.edit')} context={null} small onClick={open} />}
      </div>
      {progress.map((p) => (
        <div key={p.agreementId}>
          <dl className="po-facts">
            <Figure label={t('sup.bonus.billed')} rappen={p.billedRappen} />
            {p.reached !== null && <Figure label={t('sup.bonus.reached', { rate: percent(p.reached.rateBp) })} rappen={p.bonusNetRappen} />}
            {p.next !== null && <Figure label={t('sup.bonus.missing', { rate: percent(p.next.rateBp) })} rappen={p.next.missingRappen} />}
            {p.next !== null && p.orderedRappen > 0 && <Figure label={t('sup.bonus.withOrders')} rappen={p.next.missingWithOrdersRappen} />}
          </dl>
          {typeof p.returnId === 'string' && <p>{t('sup.bonus.requested')}</p>}
        </div>
      ))}
      {unsettled && <p>{t('sup.bonus.unsettled')}</p>}
      {rows !== null && (
        <form
          aria-label={t('sup.bonus.edit')}
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {error !== null && <ErrorBanner message={refusal(error)} />}
          {rows.map((r, i) => (
            <div key={i} className="sup-minimum" role="group" aria-label={t('sup.bonus.step', { n: String(i + 1) })}>
              <Field label={t('sup.bonus.from')} size="amount" {...(i === 0 ? { info: t('sup.bonus.info') } : {})} {...(invalid && ((i > 0 && r.from.trim() === '') || (r.from.trim() !== '' && parseAmountMinor(r.from) === null)) ? { error: t('sup.minimum.invalid') } : {})}>
                <input className="field t-num" inputMode="decimal" value={r.from} onChange={(e) => change(i, { from: e.target.value })} />
              </Field>
              <Field label={t('sup.bonus.rate')} size="code" {...(invalid && !parseAmountMinor(r.rate) ? { error: t('sup.bonus.invalidRate') } : {})}>
                <input className="field t-num" inputMode="decimal" value={r.rate} onChange={(e) => change(i, { rate: e.target.value })} />
              </Field>
              {i > 0 && <IconButton icon="remove" name={t('sup.bonus.removeStep')} context={String(i + 1)} small onClick={() => setRows(rows.filter((_, j) => j !== i))} />}
            </div>
          ))}
          <IconButton icon="add" name={t('sup.bonus.addStep')} context={null} small onClick={() => setRows([...rows, { from: '', rate: '' }])} />
          {rows.length > 1 && (
            <Field label={t('sup.bonus.basis')} size="name">
              <Select ariaLabel={t('sup.bonus.basis')} value={basis} onChange={setBasis} options={['whole', 'above'].map((v) => ({ value: v, label: t(`sup.bonus.${v}`) }))} />
            </Field>
          )}
          <div className="sup-minimum">
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => setRows(null)}>
              {t('sup.perf.close')}
            </button>
            <button type="submit" className="btn btn--secondary btn--sm" disabled={busy}>
              {t('sup.bonus.save')}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

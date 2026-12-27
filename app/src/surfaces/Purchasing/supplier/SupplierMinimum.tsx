/**
 * D352 (D02 §7f, buy-min): the supplier's minimum order value on its contact page, one amount in one currency. Empty
 * takes it away. Off (`purchasing.minimum_order = off`), or refused to this reader, it is not shown.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { useClient } from '../../../lib/client-context';
import { isErr, type Err } from '../../../lib/client';
import { useT, formatMoney } from '../../../i18n';
import { CAP, useCapabilities } from '../../../lib/capabilities';
import { formatUnitPriceMicro, parseAmountMinor } from '../../../lib/decimalInput';
import { ErrorBanner } from '../../../components/states';
import { Field } from '../../../components/Field';
import { Select } from '../../../components/Select';
import { newKey, useSetting, useSupRefusal } from './shared';

const CURRENCIES = ['CHF', 'EUR', 'USD', 'GBP'];

/** An amount as a person types it: 250.00. */
const plain = (minor: number): string => formatUnitPriceMicro(minor * 10_000);

interface Minimum {
  amountRappen: number | null;
  currency: string;
}

export function SupplierMinimum({ workspaceId, contactId }: { workspaceId: string; contactId: string }) {
  const t = useT();
  const client = useClient();
  const { can } = useCapabilities();
  const mode = useSetting('purchasing.minimum_order');
  const refusal = useSupRefusal();
  const [stored, setStored] = useState<Minimum | null | undefined>(undefined);
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('CHF');
  const [invalid, setInvalid] = useState(false);
  const asked = useRef(0);
  const [error, setError] = useState<Err | null>(null);

  const take = useCallback((m: Minimum | null) => {
    setStored(m);
    setAmount(m === null || m.amountRappen === null ? '' : plain(m.amountRappen));
    setCurrency(m?.currency ?? 'CHF');
  }, []);

  useEffect(() => {
    let live = true;
    void client.call('supplier_minimum_list', { workspaceId, supplierContactId: contactId }).then(({ body }) => {
      if (!live || isErr(body)) return;
      const list = (body as { minimums?: unknown } | null)?.minimums;
      if (Array.isArray(list)) take((list[0] as Minimum | undefined) ?? null);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, contactId, take]);

  // A withheld amount (null) is no empty field: saving it would take the minimum away.
  if (mode === null || mode === 'off' || stored === undefined || (stored !== null && stored.amountRappen === null)) return null;
  if (!can(CAP.manageMasterData)) {
    return stored === null || stored.amountRappen === null ? null : (
      <p className="t-num">
        {t('sup.minimum.label')}: {formatMoney(stored.amountRappen, stored.currency)}
      </p>
    );
  }
  // Stored on leaving the field; the currency with the choice, once there is an amount.
  const save = async (inCurrency: string) => {
    if (amount === (stored === null || stored.amountRappen === null ? '' : plain(stored.amountRappen)) && (amount === '' || inCurrency === stored?.currency)) {
      setInvalid(false);
      return;
    }
    const amountRappen = amount.trim() === '' ? null : parseAmountMinor(amount);
    if (amount.trim() !== '' && (amountRappen === null || amountRappen === 0)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setError(null);
    const mine = ++asked.current;
    const { body } = await client.call('supplier_minimum_set', { workspaceId, supplierContactId: contactId, amountRappen, currency: inCurrency, actor: 'Studio', idempotencyKey: newKey() });
    // A later change is on its way: its answer is the one to show.
    if (mine !== asked.current) return;
    if (isErr(body)) setError(body);
    else {
      const m = (body as { minimum?: Minimum | null }).minimum ?? null;
      setStored(m);
      // What is being typed again meanwhile stays.
      setAmount((now) => (now !== amount ? now : m === null || m.amountRappen === null ? '' : plain(m.amountRappen)));
    }
  };
  return (
    <form
      className="sup-minimum"
      aria-label={t('sup.minimum.label')}
      onSubmit={(e) => {
        e.preventDefault();
        void save(currency);
      }}
    >
      {error !== null && <ErrorBanner message={refusal(error)} />}
      <Field label={t('sup.minimum.label')} explain="supplierMinimum" size="amount" {...(invalid ? { error: t('sup.minimum.invalid') } : {})}>
        <input className="field t-num" type="text" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} onBlur={() => void save(currency)} />
      </Field>
      <Field label={t('sup.field.currency')} size="code">
        <Select ariaLabel={t('sup.field.currency')} value={currency} onChange={(c) => { setCurrency(c); void save(c); }} options={[...new Set([currency, ...CURRENCIES])].map((c) => ({ value: c, label: c }))} />
      </Field>
    </form>
  );
}

/**
 * D340 (bills-typo, US-A17.29): the dates and the rate that look mistyped, named beside their field while a person types.
 *
 * THE RULE IS THE ENGINE'S (`billTypoRules`, imported as `rateMath` is), so the form and `get_vendor_bill` never
 * disagree. `bills.typo_check` is off by default: then nothing is asked beyond that one setting and nothing shows.
 */
import { useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useT, formatDate } from '../../i18n';
import { WarnTriangleGlyph } from '../../components/icons';
import { unusualValuesOf, type UnusualValue } from '../../../../src/core/purchase/billTypoRules.js';

export type { UnusualValue };

const FIELD_LABEL: Record<UnusualValue['field'], string> = {
  billDate: 'bills.billDate',
  dueDate: 'bills.dueDate',
  supplyDate: 'bills.more.supplyDate',
  receivedDate: 'bills.typo.receivedDate',
  fxRate: 'bills.typo.rate',
};

export function useTypoText(): (u: UnusualValue) => string {
  const t = useT();
  return (u) =>
    t(`bills.typo.${u.reason}`, { compared: u.field === 'fxRate' ? u.comparedWith : formatDate(u.comparedWith) });
}

/** The mark under one field, or nothing. */
export function TypoMark({ unusual, id }: { unusual: UnusualValue | undefined; id?: string }) {
  const text = useTypoText();
  if (unusual === undefined) return null;
  return (
    <span className="bill-typo" role="status" {...(id === undefined ? {} : { id })}>
      <WarnTriangleGlyph size={16} />
      <span>{text(unusual)}</span>
    </span>
  );
}

/** One line for the opened bill: the field's name and what is odd about it. */
export function useTypoLine(): (u: UnusualValue) => string {
  const t = useT();
  const text = useTypoText();
  // The panel shows the days but no rate before the booking, so the odd rate is named beside the one on file.
  return (u) => {
    if (u.field === 'fxRate') return t('bills.typo.rateLine', { value: u.value, compared: u.comparedWith });
    const said = text(u);
    return `${t(FIELD_LABEL[u.field])}: ${said.charAt(0).toLowerCase()}${said.slice(1)}`;
  };
}

interface TypoFields {
  billDate: string;
  dueDate: string;
  supplyDate: string;
  /** The rate the person typed for a foreign bill, else ''. */
  typedRate: string;
  currency: string;
  today: string;
}

/** The odd values of the form as it stands, by field. Empty while the check is off. */
export function useBillTypos(workspaceId: string | null, enabled: boolean, form: TypoFields): Partial<Record<UnusualValue['field'], UnusualValue>> {
  const client = useClient();
  const [limits, setLimits] = useState<{ days: number; ratePercent: number } | null>(null);
  const [onFile, setOnFile] = useState<{ currency: string; date: string; rate: string } | null>(null);
  const { billDate, currency, typedRate } = form;

  useEffect(() => {
    if (workspaceId === null || !enabled) return undefined;
    let live = true;
    const read = async (key: string): Promise<unknown> => {
      const response = await client.call('settings_get', { workspaceId, key });
      const setting = isErr(response.body) ? undefined : (response.body as { setting?: { key?: unknown; value?: unknown } }).setting;
      return setting?.key === key ? setting.value : undefined;
    };
    void (async () => {
      if ((await read('bills.typo_check')) !== 'warn' || !live) return;
      const [days, ratePercent] = await Promise.all([read('bills.typo_days'), read('bills.typo_rate_percent')]);
      if (live && typeof days === 'number' && typeof ratePercent === 'number') setLimits({ days, ratePercent });
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId, enabled]);

  const askRate = limits !== null && typedRate !== '' && billDate !== '';
  useEffect(() => {
    if (!askRate || workspaceId === null) return undefined;
    let live = true;
    void client.call('get_exchange_rate', { workspaceId, currency, date: billDate }).then((response) => {
      if (!live) return;
      const rate = isErr(response.body) ? undefined : (response.body as { rate?: unknown }).rate;
      setOnFile(typeof rate === 'string' ? { currency, date: billDate, rate } : null);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, askRate, currency, billDate]);

  if (limits === null || billDate === '') return {};
  const tableRate = askRate && onFile !== null && onFile.currency === currency && onFile.date === billDate ? onFile.rate : null;
  const found = unusualValuesOf({
    billDate,
    dueDate: form.dueDate,
    supplyDate: form.supplyDate,
    receivedDate: null,
    fxRate: tableRate === null ? null : typedRate,
    tableRate,
    today: form.today,
    ...limits,
  });
  return Object.fromEntries(found.map((u) => [u.field, u]));
}

/**
 * The closing rates a year is sealed without (G22 §11.6, `closing.year_missing_rates`), said where the seal is asked for:
 * which currencies, and that confirming is the answer. Under «refuse» the seal is an exception for this one year, and
 * the reason field stands only where the company asks for reasons (D287, `audit.ask_reason`).
 */
import { useEffect, useState } from 'react';

import { Field } from '../../components/Field';
import { formatDate, useT } from '../../i18n';
import { isErr } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { optionalReason, useAskReason } from '../../lib/useAskReason';
import { parsePayoutSales, type PayoutSales } from './PayoutSales';

export interface MissingRates {
  mode: 'warn' | 'refuse';
  periodEnd: string;
  currencies: string[];
}

export function parseMissingRates(raw: unknown): MissingRates | null {
  const r = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : null;
  if (r === null || (r.mode !== 'warn' && r.mode !== 'refuse') || typeof r.periodEnd !== 'string' || !Array.isArray(r.currencies)) return null;
  return { mode: r.mode, periodEnd: r.periodEnd, currencies: r.currencies.filter((c): c is string => typeof c === 'string') };
}

/** What `close_year` hears when the person confirmed what the note says: the currencies it named, so one that went missing since is asked again. */
export function missingRatesAnswer(rates: MissingRates | null, reason: string): Record<string, unknown> {
  if (rates === null) return {};
  if (rates.mode === 'warn') return { missingRatesSeen: rates.currencies };
  const given = optionalReason(reason);
  return { overrideMissingRates: rates.currencies, ...(given === undefined ? {} : { overrideReason: given }) };
}

/** The missing rates of a year and its sales that wait for their payout, read when its seal is asked for (`null` while no year is); `loading` until they are known. */
export function useSealNotes(workspaceId: string, year: string | null): { rates: MissingRates | null; sales: PayoutSales | null; loading: boolean } {
  const client = useClient();
  const [read, setRead] = useState<{ year: string; rates: MissingRates | null; sales: PayoutSales | null } | null>(null);
  useEffect(() => {
    if (year === null) return setRead(null);
    let live = true;
    void client.call('closing_get', { workspaceId, period: year }).then(({ body }) => {
      // An unreadable answer asks nothing here: the engine names both at the seal itself.
      const b = isErr(body) ? {} : (body as Record<string, unknown>);
      if (live) setRead({ year, rates: parseMissingRates(b.missingRates), sales: parsePayoutSales(b.payoutSales) });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, year]);
  const now = read?.year === year ? read : null;
  return { rates: now?.rates ?? null, sales: now?.sales ?? null, loading: year !== null && read?.year !== year };
}

export function MissingRatesNote({ rates, reason, onReason }: { rates: MissingRates; reason: string; onReason: (text: string) => void }) {
  const t = useT();
  const asks = useAskReason();
  return (
    <>
      <p className="chk-missing-rates" data-testid="missing-rates">
        {t('checklists.seal.rates', { date: formatDate(rates.periodEnd), currencies: rates.currencies.join(', ') })}
        {rates.mode === 'refuse' && ` ${t('checklists.seal.refused')}`}
      </p>
      {rates.mode === 'refuse' && asks && (
        <Field label={t('checklists.seal.reason')}>
          <input className="field" value={reason} onChange={(e) => onReason(e.target.value)} />
        </Field>
      )}
    </>
  );
}

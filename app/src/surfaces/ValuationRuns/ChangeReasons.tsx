/**
 * J06 §12, why a valuation run changes the inventory account beside the goods: one line per part, its amount and its
 * reason, as the engine says them (never worked out here). And the one question a run asks: whether an
 * entry someone made by hand on the account belongs to the stock value. Shared by the runs surface and the Lager steps.
 */
import { useEffect, useState } from 'react';

import type { ChangePart } from '../../lib/changeParts';
import { isErr, type Err } from '../../lib/client';
import { Segmented } from '../../components/Segmented';
import { formatMoney, useI18n } from '../../i18n';
import { formatDate } from '../../lib/format';
import { laterRunText, type LaterRun } from '../../lib/laterRuns';
import './ValuationRuns.css';

export interface StockEntryAnswer {
  entryId: string;
  counts: boolean;
}

interface OpenEntry {
  entryId: string;
  date: string;
  amountRappen: number;
  description: string | null;
}

export function ChangeReasons({ parts, laterRunAsOf, runsToReverse = [] }: { parts: readonly ChangePart[]; laterRunAsOf?: string | null; runsToReverse?: LaterRun[] }) {
  const { t, locale } = useI18n();
  const first = laterRunText({ runsToReverse });
  if (parts.length === 0 && runsToReverse.length === 0 && (laterRunAsOf ?? null) === null) return null;
  return (
    <ul className="valrun-reasons" data-testid="change-reasons">
      {parts.map((p, i) => (
        <li key={i}>
          {p.booked ? t('invRun.change.ofWhich') : t('invRun.change.onlyNamed')} <strong className="t-money">{formatMoney(p.amountRappen, 'CHF')}</strong>: {p.text[locale]}
        </li>
      ))}
      {runsToReverse.length > 0 ? (
        <li>{t(first.key === 'open' ? 'invRun.change.openFirst' : 'invRun.change.reverseFirst', { runs: first.runs })}</li>
      ) : laterRunAsOf != null ? (
        <li>{t('invRun.change.laterRun', { date: formatDate(laterRunAsOf) })}</li>
      ) : null}
    </ul>
  );
}

type NamedStockAccount = { accountNumber: string; accountName: string; because: string[] };
const stockAccountsIn = (error: Err): NamedStockAccount[] => {
  const { accounts } = error as unknown as { accounts?: NamedStockAccount[] };
  return error.error === 'several_stock_accounts' && Array.isArray(accounts) ? accounts : [];
};

/** The accounts a refusal `several_stock_accounts` names, for its sentence: with the name, because two numbers can look alike. */
export function accountsNamedIn(error: Err): { accounts: string; account: string } {
  const say = (a: NamedStockAccount) => `${a.accountNumber} ${a.accountName}`;
  const named = shouldName(error);
  return { accounts: stockAccountsIn(error).map(say).join(', '), account: named === undefined ? '' : say(named) };
}

/** The account the setting should name instead, when the engine says that this alone is the way out. */
const shouldName = (error: Err): NamedStockAccount | undefined => (error as unknown as { settingShouldName?: NamedStockAccount }).settingShouldName;

/** The refusal with the code its sentence stands under: three cases have a shorter way out of their own. */
export function stockRefusal(error: Err): Err {
  if ((error as unknown as { reason?: string }).reason === 'nothing_in_stock') return { ...error, error: 'stock_answer_not_needed' };
  if (stockAccountsIn(error).some((a) => a.because.includes('looks_alike'))) return { ...error, error: 'stock_accounts_look_alike' };
  return shouldName(error) === undefined ? error : { ...error, error: 'stock_account_not_named' };
}

/** The entries a refusal `stock_entries_open` asks about, or null when it is another refusal. */
export function openEntriesOf(error: Err | null): { entries: OpenEntry[]; ifCounted: number; ifBeside: number } | null {
  if (error === null || !isErr(error) || error.error !== 'stock_entries_open') return null;
  const e = error as unknown as { entries?: unknown; deltaIfCountedRappen?: unknown; deltaIfBesideRappen?: unknown };
  if (!Array.isArray(e.entries)) return null;
  return { entries: e.entries as OpenEntry[], ifCounted: Number(e.deltaIfCountedRappen), ifBeside: Number(e.deltaIfBesideRappen) };
}

export function StockEntriesQuestion({ error, busy, onAnswer }: { error: Err | null; busy: boolean; onAnswer: (answers: StockEntryAnswer[]) => void }) {
  const { t } = useI18n();
  // Answers stay while the engine asks again: a mixed answer can bring up an entry of a later day.
  const [said, setSaid] = useState<Record<string, boolean>>({});
  const open = openEntriesOf(error);
  const asking = open !== null;
  useEffect(() => { if (!asking && !busy) setSaid({}); }, [asking, busy]);
  if (open === null) return null;
  const done = open.entries.every((e) => e.entryId in said);
  const values = new Set(open.entries.map((e) => said[e.entryId]));
  // The engine says what the change is when all are answered alike; a mixed answer shows its own in the draft.
  const change = done && values.size === 1 ? (values.has(true) ? open.ifCounted : open.ifBeside) : null;
  return (
    <div className="valrun-ask" data-testid="stock-entries-question">
      {open.entries.map((e) => (
        <div key={e.entryId} className="valrun-ask__row">
          <span>
            {formatDate(e.date)} <strong className="t-money">{formatMoney(e.amountRappen, 'CHF')}</strong> {e.description}
          </span>
          <Segmented
            label={t('invRun.change.ask.label', { date: formatDate(e.date), amount: formatMoney(e.amountRappen, 'CHF') })}
            value={e.entryId in said ? (said[e.entryId] ? 'counts' : 'beside') : ''}
            onChange={(v) => setSaid({ ...said, [e.entryId]: v === 'counts' })}
            options={[
              { value: 'counts', label: t('invRun.change.ask.counts') },
              { value: 'beside', label: t('invRun.change.ask.beside') },
            ]}
          />
        </div>
      ))}
      {change !== null ? (
        <p className="valrun-total">
          {t('invRun.change.ask.result')} <strong className="t-money">{formatMoney(change, 'CHF')}</strong>
        </p>
      ) : null}
      <button
        type="button"
        className="btn btn--secondary"
        disabled={busy || !done}
        onClick={() => onAnswer(Object.entries(said).map(([entryId, counts]) => ({ entryId, counts })))}
      >
        {t('invRun.change.ask.calculate')}
      </button>
    </div>
  );
}

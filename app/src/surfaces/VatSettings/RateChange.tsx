/**
 * US-A05.7 (`vat-change`): what a new rate touches. A day and the rates from it go in, the open offers, invoices, orders,
 * Serien and Mandate that reach the day come out (`vat_rate_change`). It reads and changes nothing, so it has no button:
 * leaving a field compares.
 */
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { documentHref } from '../../lib/addresses';
import { isErr, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { formatDate, useT } from '../../i18n';
import { DataTable } from '../../components/DataTable';
import { DateField } from '../../components/DateField';
import { Field } from '../../components/Field';
import { Modal } from '../../components/Modal';
import { cut, useTableList, type TableColumn } from '../../components/TableList';
import { SignedAmount } from '../../components/SignedAmount';
import { EmptyState, ErrorBanner } from '../../components/states';
import { formatRatePct, ratePctToBp } from './model';
import { usePhone } from './usePhone';

const RATES = ['normalBp', 'reducedBp', 'accommodationBp'] as const;
type RateKey = (typeof RATES)[number];
const NO_RATES: Record<RateKey, string> = { normalBp: '', reducedBp: '', accommodationBp: '' };
/** The most `vat_rate_change` answers; a longer list says what is missing. */
const LIMIT = 1000;

interface RateChangeRow {
  kind: 'quote' | 'invoice' | 'order' | 'sales_order' | 'series' | 'mandate';
  id: string;
  label: string | null;
  contactName: string | null;
  reason: 'from_change' | 'spans' | 'no_date';
  from: string | null;
  to: string | null;
  taxCode: string;
  oldRateBp: number;
  newRateBp: number;
  currency: string;
  netMinor: number;
  taxDifferenceMinor: number | null;
}

interface RateChangeAnswer {
  change: { effectiveFrom: string; newRates: Record<RateKey, number> } | null;
  currentRates: Record<RateKey, number> | null;
  rows: RateChangeRow[];
  total: number;
}

const NO_ROWS: RateChangeRow[] = [];
const rowKey = (r: RateChangeRow) => `${r.kind}-${r.id}-${r.reason}-${r.taxCode}`;

/** Where the record opens. An offer and an A10 order are documents; a D03 order, a Serie and a Mandat open their list. */
function hrefOf(row: RateChangeRow): string {
  if (row.kind === 'sales_order') return '/sales-orders';
  if (row.kind === 'series') return '/recurring';
  if (row.kind === 'mandate') return '/time?tab=ret';
  return documentHref(row.id);
}

/** A rate as its field shows it: «8.1», the percent sign stands in the label. */
function pct(bp: number): string {
  return String(bp / 100);
}

export function RateChangeDialog({ workspaceId, onClose }: { workspaceId: string; onClose: () => void }) {
  const t = useT();
  const client = useClient();
  const formId = useId();
  const phone = usePhone();
  const [day, setDay] = useState<string | null>(null);
  // What the fields say, and what was left behind in them: leaving a field compares, so there is no button to press.
  const [typed, setTyped] = useState<Record<RateKey, string>>(NO_RATES);
  const [rates, setRates] = useState<Record<RateKey, string>>(NO_RATES);
  const [today, setToday] = useState<Record<RateKey, number> | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [answer, setAnswer] = useState<RateChangeAnswer | null>(null);

  // The next change on the rate table fills the fields; without one they wait for a day and a rate.
  useEffect(() => {
    let live = true;
    void client.call('vat_rate_change', { workspaceId }).then((resp) => {
      if (!live || isErr(resp.body)) return;
      const body = resp.body as unknown as RateChangeAnswer;
      setToday(body.currentRates);
      if (body.change === null) return;
      const next = { normalBp: pct(body.change.newRates.normalBp), reducedBp: pct(body.change.newRates.reducedBp), accommodationBp: pct(body.change.newRates.accommodationBp) };
      setDay(body.change.effectiveFrom);
      setTyped(next);
      setRates(next);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);

  const bad = (key: RateKey) => rates[key].trim() !== '' && ratePctToBp(rates[key]) === null;
  const given = RATES.filter((key) => rates[key].trim() !== '');
  const asks = day !== null && given.length > 0 && !given.some(bad);

  useEffect(() => {
    // The list always belongs to the fields above it: a change takes the old one away before the new one is asked for.
    setAnswer(null);
    setError(null);
    if (!asks) return undefined;
    let live = true;
    const named = Object.fromEntries(given.map((key) => [key, ratePctToBp(rates[key])]));
    void client.call('vat_rate_change', { workspaceId, effectiveFrom: day, ...named, limit: LIMIT }).then((resp) => {
      if (!live) return;
      if (isErr(resp.body)) setError(resp.body);
      else setAnswer(resp.body as unknown as RateChangeAnswer);
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `given` follows `rates`
  }, [client, workspaceId, day, rates, asks]);

  const past = error !== null && (error as unknown as { reason?: string }).reason === 'not_in_the_future';

  const { columns, when, record, difference } = useMemo(() => {
    const when = (r: RateChangeRow): string => {
      if (r.from === null) return t('vat.rateChange.noDate');
      if (r.to === null || r.to === r.from) return formatDate(r.from);
      const [from, to, year] = [formatDate(r.from), formatDate(r.to), r.to.slice(0, 4)];
      // Within one year the year stands once.
      return t('vat.rateChange.period', { from: r.from.startsWith(year) && from.endsWith(`.${year}`) ? from.slice(0, -year.length) : from, to });
    };
    const record = (r: RateChangeRow): string => (r.label === null ? t(`vat.rateChange.kind.${r.kind}`) : `${t(`vat.rateChange.kind.${r.kind}`)} ${r.label}`);
    const difference = (r: RateChangeRow): ReactNode =>
      r.taxDifferenceMinor === null ? t('vat.rateChange.spans') : <SignedAmount minor={r.taxDifferenceMinor} currency={r.currency} plus={false} spaced />;
    const columns: TableColumn<RateChangeRow>[] = [
      {
        key: 'record',
        header: t('vat.rateChange.record'),
        name: true,
        fill: true,
        value: record,
        render: (r) => (
          <>
            {record(r)}
            {r.contactName !== null && <span className="vat-rate-change-who">{r.contactName}</span>}
          </>
        ),
      },
      { key: 'when', header: t('vat.rateChange.when'), kind: 'date', value: (r) => r.from, render: when },
      {
        key: 'rate',
        header: t('vat.code.rate'),
        kind: 'category',
        value: (r) => t('vat.rateChange.rates', { before: formatRatePct(r.oldRateBp), after: formatRatePct(r.newRateBp) }),
      },
      { key: 'net', header: t('vat.rateChange.net'), kind: 'amount', value: (r) => ({ minor: r.netMinor, currency: r.currency }) },
      {
        key: 'difference',
        header: t('vat.rateChange.difference'),
        kind: 'amount',
        value: (r) => (r.taxDifferenceMinor === null ? null : { minor: r.taxDifferenceMinor, currency: r.currency }),
        render: difference,
      },
    ];
    return { columns, when, record, difference };
  }, [t]);
  const rows = answer?.rows ?? NO_ROWS;
  const list = useTableList<RateChangeRow>({ id: 'vat-rate-change', columns, rows, rowKey, loads: cut({ truncated: (answer?.total ?? 0) > rows.length, total: answer?.total ?? 0 }) });

  return (
    <Modal open title={t('vat.rateChange.title')} onClose={onClose} closeLabel={t('vat.rateChange.close')}>
      <div className="vat-rate-change">
        <div className="form-line">
          <Field size="date" label={t('vat.rateChange.day')} id={`${formId}-day`} {...(past ? { error: t('vat.rateChange.notInTheFuture') } : {})}>
            <DateField id={`${formId}-day`} value={day} onChange={setDay} invalid={past} />
          </Field>
          {RATES.map((key) => (
            <Field key={key} size="code" label={t(`vat.rateChange.${key}`)} id={`${formId}-${key}`} {...(bad(key) ? { error: t('vat.error.rateUnit') } : {})}>
              <input
                className="field"
                id={`${formId}-${key}`}
                inputMode="decimal"
                value={typed[key]}
                placeholder={today === null ? undefined : pct(today[key])}
                onChange={(event) => setTyped((now) => ({ ...now, [key]: event.target.value }))}
                onBlur={() => setRates((now) => (now[key] === typed[key] ? now : { ...now, [key]: typed[key] }))}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') event.currentTarget.blur();
                }}
              />
            </Field>
          ))}
        </div>
      </div>
      {error !== null && !past && <ErrorBanner error={error} />}
      {asks && error === null && (
        <div className="vat-rate-change-result" aria-live="polite">
          {phone && list.rows.length > 0 ? (
            // A phone keeps the record and what the tax moves by; customer and day stand under the record.
            <ul className="vat-rate-change-cards" aria-label={t('vat.rateChange.caption', { date: formatDate(day) })}>
              {list.rows.map((r) => (
                <li key={rowKey(r)}>
                  <Link to={hrefOf(r)}>
                    <span>
                      {record(r)}
                      {r.contactName !== null && <span className="vat-rate-change-who">{r.contactName}</span>}
                      <span className="vat-rate-change-who">{when(r)}</span>
                    </span>
                    <span className="t-num">
                      <span className="vat-rate-change-who">{t('vat.rateChange.difference')}</span>
                      {difference(r)}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <DataTable
              list={list}
              loading={answer === null}
              caption={t('vat.rateChange.caption', { date: formatDate(day) })}
              rowHref={hrefOf}
              emptyState={<EmptyState title={t('vat.rateChange.none')} hint="" />}
            />
          )}
        </div>
      )}
    </Modal>
  );
}

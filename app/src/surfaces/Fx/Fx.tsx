/**
 * «Wechselkurse» at `/wechselkurse` (A22): the exchange-rate register. `record_exchange_rate` adds a dated row (never an
 * edit), `list_exchange_rates` shows them. The period-end revaluation that used to stand below it is the step
 * «Fremdwährungen» of the page «Abschluss» (G22 §11), where its rates can be entered too.
 *
 * Recording needs `post` at the engine; without it the form is replaced by the padlock that names the right (D204).
 * `?currency=EUR` opens the form on that currency (the VAT hint's link).
 */
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatDate } from '../../i18n';
import { DateField } from '../../components/DateField';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Field } from '../../components/Field';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { KeptMark, KeptScope } from '../../components/KeptMark';
import { useKept, useKeptForm } from '../../lib/useKeptForm';
import { usePhone } from '../Closing/usePhone';
import { DataTable } from '../../components/DataTable';
import { TableGear, useTableList, type TableColumn } from '../../components/TableList';
import { EmptyState, ErrorBanner, NoWorkspaceState } from '../../components/states';
import { LockGlyph } from '../../components/states/glyphs';
import { useCan, CAP } from '../../lib/capabilities';
import {
  farRateOf,
  parseRates,
  todayIso,
  type FarRate,
  type RateRow,
} from './model';
import './Fx.css';

const rateKey = (r: RateRow): string => r.id;

export function Fx() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  /**
   * THE PADLOCK (A24). Both writes on this surface require `post`, so the add-rate form and the
   * Post-revaluation button are disabled without it. Reading rates and computing the revaluation
   * stay open: they are reads.
   */
  const canPost = useCan(CAP.post);

  const [currency, setCurrency] = useState('CHF');

  // --- the rate history ------------------------------------------------------------------------
  const [rates, setRates] = useState<RateRow[]>([]);
  const [ratesLoading, setRatesLoading] = useState(true);
  const [ratesError, setRatesError] = useState<Err | null>(null);

  const loadRates = useCallback(async () => {
    if (workspaceId === null) {
      setRatesLoading(false);
      return;
    }
    setRatesLoading(true);
    setRatesError(null);
    const { body } = await client.call('list_exchange_rates', { workspaceId });
    if (isErr(body)) {
      setRatesError(body);
      setRatesLoading(false);
      return;
    }
    const parsed = parseRates(body);
    setRates(parsed ?? []);
    setRatesLoading(false);
  }, [client, workspaceId]);

  useEffect(() => {
    void loadRates();
  }, [loadRates]);

  useEffect(() => {
    if (workspaceId === null) return;
    void client.call('get_company_profile', { workspaceId }).then(({ body }) => {
      if (isErr(body)) return;
      const base = (body as { profile?: { baseCurrency?: unknown } }).profile?.baseCurrency;
      if (typeof base === 'string' && base.length > 0) setCurrency(base);
    });
  }, [client, workspaceId]);

  // --- add a rate ------------------------------------------------------------------------------
  const [params] = useSearchParams();
  const kept = useKeptForm(workspaceId, 'fx.rate.new', { onAct: () => setAddError(null) });
  const [addCurrency, setAddCurrency, seedCurrency] = useKept(kept, 'currency', '');
  const [addRate, setAddRate] = useKept(kept, 'rate', '');
  // The day stays on the line after a save: the next rate is mostly of the same one.
  const [addAsOf, setAddAsOf] = useKept(kept, 'asOf', todayIso, { beside: 'stays' });
  // The hint's link names a currency; a rate already begun for another one stays with its own.
  useEffect(() => {
    const linked = params.get('currency') ?? '';
    if (/^[A-Z]{3}$/.test(linked) && !kept.held) seedCurrency(linked);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [addPending, setAddPending] = useState(false);
  const [addError, setAddError] = useState<Err | null>(null);
  const [farFrom, setFarFrom] = useState<FarRate | null>(null);

  // `baseCurrency` here is the FOREIGN currency; the ledger base is the quote side the engine fills in.
  const quoteNoteId = useId();

  const submitRate = useCallback(async () => {
    if (workspaceId === null) return;
    setAddPending(true);
    setAddError(null);
    setFarFrom(null);
    const { body } = await client.call('record_exchange_rate', {
      idempotencyKey: kept.key(),
      workspaceId,
      baseCurrency: addCurrency.toUpperCase(),
      rate: addRate.trim(),
      asOf: addAsOf,
      source: 'manual',
    });
    setAddPending(false);
    if (isErr(body)) {
      setAddError(body);
      // An answer that never came may still have been written: the list says what stands.
      if (body.error === 'transport_error') await loadRates();
      return;
    }
    setFarFrom(farRateOf(body));
    // The currency of the link was for this rate only.
    seedCurrency('');
    await loadRates();
  }, [client, workspaceId, addCurrency, addRate, addAsOf, loadRates, kept, seedCurrency]);

  /** A typed rate belongs to the currency it was typed for: another currency starts with an empty rate. */
  const changeCurrency = (next: string) => {
    setAddError(null);
    if (addCurrency.length === 3 && next !== addCurrency) setAddRate('');
    setAddCurrency(next);
  };

  // The rate register. The rate is a number column (right-aligned, tabular figures) in the engine's own digits; the
  // currency pair carries its quote side in a faint span, the source is resolved to its localized label.
  const rateColumns = useMemo<TableColumn<RateRow>[]>(
    () => [
      {
        key: 'pair',
        header: t('fx.currency'),
        name: true,
        value: (r) => `${r.baseCurrency} / ${r.quoteCurrency}`,
        render: (r) => (
          <>
            {r.baseCurrency}
            <span className="fx-pair-quote"> / {r.quoteCurrency}</span>
          </>
        ),
      },
      { key: 'rate', header: t('fx.rate'), kind: 'number', value: (r) => Number(r.rate), render: (r) => r.rate },
      { key: 'date', header: t('fx.date'), kind: 'date', value: (r) => r.asOf, render: (r) => formatDate(r.asOf) },
      { key: 'source', header: t('fx.source'), kind: 'category', value: (r) => t(`fx.sourceKind.${r.source}`) },
    ],
    [t],
  );
  // The four columns fit a phone without their filters, and not with them.
  const narrow = usePhone();
  const list = useTableList<RateRow>({ id: 'fx-rates', columns: rateColumns, rows: rates, rowKey: rateKey, loads: 'all', filterable: !narrow, defaultSort: { key: 'date', dir: 'desc' } });

  const addReady = addCurrency.trim().length >= 3 && addRate.trim().length > 0 && addAsOf.length === 10;

  if (workspaceId === null) return <NoWorkspaceState />;

  return (
    <section className="fx">
      <SurfaceHeader
        title={t('fx.rates')}
        {...(ratesLoading || ratesError !== null ? {} : list.count)}
        actions={<TableGear />}
        help={<SurfaceHelp surface="Fx" />}
      />

      <div className="fx-block">
        {canPost ? (
          <KeptScope form={kept}>
          <form
            {...kept.mark}
            className="fx-addrate"
            onSubmit={(e) => {
              e.preventDefault();
              if (addReady && !addPending) void submitRate();
            }}
          >
            <div className="fx-addrate-fields">
              <Field label={t('fx.currency')} size="code">
                <input
                  className="field fx-currency"
                  value={addCurrency}
                  onChange={(e) => changeCurrency(e.target.value.toUpperCase().slice(0, 3))}
                  readOnly={addPending}
                  placeholder="EUR"
                  maxLength={3}
                  autoCapitalize="characters"
                />
              </Field>
              <Field label={t('fx.rate')} size="amount">
                <input
                  className="field fx-num fx-rate-input"
                  value={addRate}
                  onChange={(e) => {
                    setAddRate(e.target.value);
                    setAddError(null);
                  }}
                  readOnly={addPending}
                  inputMode="decimal"
                  placeholder="0.9520"
                  aria-describedby={quoteNoteId}
                />
              </Field>
              <Field label={t('fx.date')} size="date">
                <DateField
                  draft
                  value={addAsOf || null}
                  onChange={(iso) => {
                    setAddAsOf(iso ?? '');
                    setAddError(null);
                  }}
                  readOnly={addPending}
                />
              </Field>
              <button
                type="submit"
                className="btn btn--secondary"
                disabled={!addReady || addPending}
                aria-describedby={quoteNoteId}
              >
                {addPending ? t('fx.adding') : t('fx.addRate')}
              </button>
              <KeptMark form={kept} />
            </div>
            <p id={quoteNoteId} className="fx-addrate-hint">
              {t('fx.rateQuoteNote', { base: currency })}
            </p>
            {addError !== null && (
              <div className="fx-inline-error">
                <ErrorBanner error={addError} />
              </div>
            )}
            {farFrom !== null && (
              <p className="fx-inline-error fx-far" role="status">
                {t('fx.farFromLast', { currency: farFrom.baseCurrency, rate: farFrom.rate, last: farFrom.lastRate, date: formatDate(farFrom.lastAsOf) })}
              </p>
            )}
          </form>
          </KeptScope>
        ) : (
          <p className="fx-locked" role="note">
            <LockGlyph className="fx-lock-glyph" size={16} />
            {t('fx.needBookkeeperRates')}
          </p>
        )}

        <DataTable
          list={list}
          caption={t('fx.rates')}
          loading={ratesLoading}
          error={ratesError ?? undefined}
          onRetry={() => void loadRates()}
          skeletonRows={4}
          emptyState={<EmptyState title={t('fx.ratesEmpty')} hint={canPost ? t('fx.ratesEmptyHint') : t('fx.ratesEmptyReadonly')} />}
        />
      </div>

    </section>
  );
}

export default Fx;

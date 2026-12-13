/**
 * The Lager page's Bewertung tab (J06, MONEY-PATH UI over cleared verbs): the valuation run in steps,
 * 1 Berechnen, 2 Prüfen, 3 Buchen, and the Abstimmung of the sub-ledger with the inventory account.
 *
 *  - «Methode des Artikels» (the default) values every item under its own J03 method: Berechnen drafts a J06 run
 *    (`inventory_valuation_create` with no method), Prüfen shows the run, Buchen posts it after the statutory
 *    confirm (`inventory_valuation_post`). The figure on top is J06's last POSTED run: what the books carry.
 *  - FIFO and Gewichteter Durchschnitt are what-ifs (`inventory_valuation_report` with the method): they show a
 *    figure and post nothing, so the Buchen step is absent for them (Stetigkeit, OR 958c).
 *  - Abstimmung is `inventory_reconciliation_report` for the cut-off's month: the sub-ledger, the account, the gap.
 *
 * Brass only on the posting act: «Buchen» is the one `.btn--accent` here; every other button is quiet. The page
 * computes nothing: every figure is the engine's integer Rappen, formatted.
 */
import { useCallback, useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useI18n, formatMoney, formatDate } from '../../i18n';
import { useCan, CAP } from '../../lib/capabilities';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { DateField } from '../../components/DateField';
import { Modal } from '../../components/Modal';
import { Status } from '../../components/Status';
import { ErrorBanner, refusalText } from '../../components/states';
import { bookToday } from '../../lib/bookDay';

const ALERT_DIALOG = 'alertdialog' as const;
const today = (): string => bookToday();
const newKey = (): string => crypto.randomUUID();

export type ValuationChoice = 'item' | 'fifo' | 'weighted_avg';
type Step = 'calc' | 'rev' | 'post' | 'rec';

interface Run {
  id: string;
  asOf: string;
  status: string;
  totalValueRappen: number;
  deltaRappen: number;
  lineCount: number;
}
interface Figure {
  kind: 'run' | 'whatIf';
  run: Run | null;
  totalValueRappen: number;
  deltaRappen: number | null;
  writeDownRappen: number | null;
  writeDownLines: number;
}
interface ReconAccount {
  accountId: string;
  subLedgerRappen: number;
  glBalanceRappen: number;
  deltaRappen: number;
  status: string;
}

function asRun(v: unknown): Run | null {
  if (v === null || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (typeof r.id !== 'string') return null;
  return {
    id: r.id,
    asOf: String(r.asOf ?? ''),
    status: String(r.status ?? 'draft'),
    totalValueRappen: typeof r.totalValueRappen === 'number' ? r.totalValueRappen : 0,
    deltaRappen: typeof r.deltaRappen === 'number' ? r.deltaRappen : 0,
    lineCount: typeof r.lineCount === 'number' ? r.lineCount : 0,
  };
}
function writeDowns(lines: unknown): number {
  return Array.isArray(lines) ? lines.filter((l) => (l as { isMarketWriteDown?: unknown })?.isMarketWriteDown === true).length : 0;
}

export function ValuationSteps({ currency }: { currency: string }) {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const canPost = useCan(CAP.post);
  const [step, setStep] = useState<Step>('calc');
  const [method, setMethod] = useState<ValuationChoice>('item');
  const [asOf, setAsOf] = useState(today());
  const [posted, setPosted] = useState<Run | null>(null);
  const [figure, setFigure] = useState<Figure | null>(null);
  const [recon, setRecon] = useState<ReconAccount[] | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);

  const loadPosted = useCallback(async () => {
    if (workspaceId === null) return;
    const res = await client.call('inventory_valuation_list', { workspaceId, status: ['posted'], limit: 1 });
    if (isErr(res.body)) return;
    const items = Array.isArray(res.body.items) ? res.body.items : [];
    setPosted(asRun(items[0] ?? null));
  }, [client, workspaceId]);

  useEffect(() => {
    void loadPosted();
  }, [loadPosted]);

  const calculate = async () => {
    if (workspaceId === null) return;
    setBusy(true);
    setError(null);
    setDone(null);
    if (method === 'item') {
      const res = await client.call('inventory_valuation_create', { workspaceId, asOf, idempotencyKey: newKey() });
      setBusy(false);
      if (isErr(res.body)) return setError(res.body);
      const run = asRun(res.body.run);
      setFigure({
        kind: 'run',
        run,
        totalValueRappen: run?.totalValueRappen ?? 0,
        deltaRappen: run?.deltaRappen ?? 0,
        writeDownRappen: null,
        writeDownLines: writeDowns(res.body.lines),
      });
    } else {
      const res = await client.call('inventory_valuation_report', { workspaceId, asOf, method });
      setBusy(false);
      if (isErr(res.body)) return setError(res.body);
      setFigure({
        kind: 'whatIf',
        run: null,
        totalValueRappen: typeof res.body.totalValueRappen === 'number' ? res.body.totalValueRappen : 0,
        deltaRappen: null,
        writeDownRappen: typeof res.body.totalWriteDownRappen === 'number' ? res.body.totalWriteDownRappen : null,
        writeDownLines: writeDowns(res.body.lines),
      });
    }
    setStep('rev');
  };

  const post = async () => {
    if (workspaceId === null || figure?.run === null || figure?.run === undefined) return;
    setConfirm(false);
    setBusy(true);
    setError(null);
    const res = await client.call('inventory_valuation_post', { workspaceId, runId: figure.run.id, idempotencyKey: newKey() });
    setBusy(false);
    if (isErr(res.body)) return setError(res.body);
    setDone(t('lager.val.posted'));
    setFigure(null);
    setStep('rec');
    await loadPosted();
  };

  const reconcile = useCallback(async () => {
    if (workspaceId === null) return;
    setRecon(null);
    const res = await client.call('inventory_reconciliation_report', { workspaceId, period: asOf.slice(0, 7) });
    if (isErr(res.body)) {
      setError(res.body);
      setRecon([]);
      return;
    }
    setRecon(Array.isArray(res.body.accounts) ? (res.body.accounts as ReconAccount[]) : []);
  }, [client, workspaceId, asOf]);

  useEffect(() => {
    if (step === 'rec') void reconcile();
  }, [step, reconcile]);

  const canBook = figure?.kind === 'run' && figure.run?.status === 'draft' && canPost;
  const steps: { id: Step; label: string; disabled: boolean }[] = [
    { id: 'calc', label: t('lager.val.step.calc'), disabled: false },
    { id: 'rev', label: t('lager.val.step.rev'), disabled: figure === null },
    ...(method === 'item' ? [{ id: 'post' as Step, label: t('lager.val.step.post'), disabled: !canBook }] : []),
    { id: 'rec', label: t('lager.val.step.rec'), disabled: false },
  ];
  const money = (n: number) => formatMoney(n, currency);
  const methodLabel = t(`stock.method.${method}`);

  return (
    <section className="lager__card" aria-label={t('lager.tab.bewertung')}>
      <div className="lager__steps" role="group" aria-label={t('lager.val.steps')}>
        {steps.map((s) => (
          <button key={s.id} type="button" aria-pressed={step === s.id} disabled={s.disabled} onClick={() => setStep(s.id)}>
            {s.label}
          </button>
        ))}
      </div>

      {error !== null ? <ErrorBanner error={error} message={refusalText(t, error, { own: 'stock.error' })} /> : null}
      {done !== null ? (
        <p role="status" className="lager__done">
          <Status kind="success" label={done} />
        </p>
      ) : null}

      {method === 'item' && posted !== null ? (
        <div className="lager__figs">
          <div>
            <span className="lager__k">{t('lager.val.lastPosted')}</span>
            <span className="lager__v">{formatDate(posted.asOf)}</span>
          </div>
          <div>
            <span className="lager__k">{t('stock.valuation.total')}</span>
            <span className="lager__v t-money">{money(posted.totalValueRappen)}</span>
          </div>
        </div>
      ) : null}

      {step === 'calc' ? (
        <div className="form-line">
          <Field label={t('stock.method.label')} size="name">
            <Select
              value={method}
              onChange={(v) => {
                setMethod(v as ValuationChoice);
                setFigure(null);
              }}
              options={(['item', 'fifo', 'weighted_avg'] as const).map((m) => ({ value: m, label: t(`stock.method.${m}`) }))}
              ariaLabel={t('stock.method.label')}
            />
          </Field>
          <Field label={t('stock.valuation.as_of')} size="date">
            <DateField value={asOf} onChange={(iso) => setAsOf(iso ?? '')} ariaLabel={t('stock.valuation.as_of')} />
          </Field>
          <button type="button" className="btn btn--secondary" onClick={() => void calculate()} disabled={busy || asOf === ''}>
            {t('lager.val.calculate')}
          </button>
        </div>
      ) : null}

      {(step === 'rev' || step === 'post') && figure !== null ? (
        <>
          <div className="lager__figs">
            <div>
              <span className="lager__k">{t('stock.method.label')}</span>
              <span className="lager__v">{methodLabel}</span>
            </div>
            <div>
              <span className="lager__k">{t('stock.valuation.as_of')}</span>
              <span className="lager__v">{formatDate(asOf)}</span>
            </div>
            <div>
              <span className="lager__k">{t('stock.valuation.total')}</span>
              <span className="lager__v t-money">{money(figure.totalValueRappen)}</span>
            </div>
            {figure.deltaRappen !== null ? (
              <div>
                <span className="lager__k">{t('lager.val.change')}</span>
                <span className="lager__v t-money">{money(figure.deltaRappen)}</span>
              </div>
            ) : null}
            {figure.writeDownRappen !== null ? (
              <div>
                <span className="lager__k">{t('lager.val.writeDown')}</span>
                <span className="lager__v t-money">{money(figure.writeDownRappen)}</span>
              </div>
            ) : figure.writeDownLines > 0 ? (
              <div>
                <span className="lager__k">{t('lager.val.writeDown')}</span>
                <span className="lager__v">{t('lager.val.writeDownLines', { n: String(figure.writeDownLines) })}</span>
              </div>
            ) : null}
          </div>
          <div className="lager__acts">
            {step === 'rev' && canBook ? (
              <button type="button" className="btn btn--secondary" onClick={() => setStep('post')}>
                {t('lager.val.next')}
              </button>
            ) : null}
            {step === 'post' && canBook ? (
              <button type="button" className="btn btn--accent" data-money-commit="inventory_valuation_post" onClick={() => setConfirm(true)} disabled={busy}>
                {t('lager.val.book')}
              </button>
            ) : null}
          </div>
        </>
      ) : null}

      {step === 'rec' ? (
        recon === null ? null : recon.length === 0 ? (
          <p className="lager__muted">{t('lager.val.noAccounts')}</p>
        ) : (
          recon.map((a) => (
            <div className="lager__figs" key={a.accountId}>
              <div>
                <span className="lager__k">{t('lager.val.subLedger')}</span>
                <span className="lager__v t-money">{money(a.subLedgerRappen)}</span>
              </div>
              <div>
                <span className="lager__k">{t('lager.val.account')}</span>
                <span className="lager__v t-money">{money(a.glBalanceRappen)}</span>
              </div>
              <div>
                <span className="lager__k">{t('lager.val.gap')}</span>
                <span className="lager__v t-money">{money(a.deltaRappen)}</span>
              </div>
              <div>
                <span className="lager__k">{t('lager.val.state')}</span>
                <span className="lager__v">
                  <Status kind={a.status === 'balanced' ? 'success' : a.status === 'drift' ? 'danger' : 'neutral'} label={t(`lager.val.recon.${a.status}`)} />
                </span>
              </div>
            </div>
          ))
        )
      ) : null}

      <Modal
        open={confirm}
        onClose={() => setConfirm(false)}
        role={ALERT_DIALOG}
        title={t('lager.val.confirmTitle')}
        closeLabel={t('stock.dialog.cancel')}
        describedById="lager-val-confirm"
        footer={
          <>
            <button type="button" className="btn btn--secondary" onClick={() => setConfirm(false)}>
              {t('stock.dialog.cancel')}
            </button>
            <button type="button" className="btn btn--accent" data-money-commit="inventory_valuation_post" onClick={() => void post()}>
              {t('lager.val.book')}
            </button>
          </>
        }
      >
        <p id="lager-val-confirm">
          {t('lager.val.confirmBody', { value: money(figure?.totalValueRappen ?? 0), change: money(figure?.deltaRappen ?? 0), date: formatDate(asOf) })}
        </p>
      </Modal>
    </section>
  );
}

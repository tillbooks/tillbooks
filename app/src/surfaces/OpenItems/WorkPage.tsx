/**
 * The page around the three views: one read for all of them (`list_open_items { worklist, expectedPay, standing }`), the head with
 * what is open, the filters in force as chips, and what is said after money moved. The view decides which invoices show;
 * the figure in the head is their sum.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { usePageParams } from '../../lib/addressState';
import { useT } from '../../i18n';
import { isErr } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { ActionFeedback } from '../../components/ActionFeedback';
import { PageExplain } from '../../components/PageExplain';
import { CloseGlyph } from '../../components/icons';
import { ErrorBanner, PermissionDenied, Skeleton } from '../../components/states';
import { Tooltip } from '../../components/Tooltip';
import { DecisionToast } from '../Agent/DecisionToast';
import { Account } from './Account';
import { readAhead, withAhead, type Ahead } from './closed';
import { OpenItemsHead } from './OpenItemsHead';
import { ReconciliationBand } from './ReconciliationBand';
import { Timeline, useWeeks, weekName } from './Timeline';
import { ViewGear, type Layout } from './ViewGear';
import { WorkList } from './WorkList';
import { useLetter } from './useLetter';
import { useMoneyToast } from './useMoneyToast';
import { ChangesProvider } from './change/Changes';
import { parseOpenItems, todayIso, type OpenItemsView } from './model';
import { amountText } from './paySelection';
import { invoicesText, usePhone, type ViewProps } from './shared';
import { openedAt, useOpenedRow } from './agent/openedRow';
import type { OpenedRow } from './agent/answers';
import { customerInScope, customerRows, invoiceRows, sumBase, type InvoiceRow, type Scope } from './views';

export function WorkPage({ workspaceId, layout, onOpened }: { workspaceId: string; layout: Layout; onOpened?: (row: OpenedRow | null) => void }) {
  const t = useT();
  const client = useClient();
  const phone = usePhone();
  const [params, setParams] = usePageParams();
  const [list, setList] = useState<OpenItemsView | null>(null);
  const [ahead, setAhead] = useState<Ahead | null>(null);
  const view = useMemo(() => withAhead(list, ahead), [list, ahead]);
  const [failed, setFailed] = useState<'read' | 'denied' | null>(null);
  const [search, setSearch] = useState('');
  const [age, setAge] = useState<number | null>(null);
  const [shown, setShown] = useState<readonly InvoiceRow[]>([]);

  const asked = useRef(0);
  const load = useCallback(async () => {
    const mine = (asked.current += 1);
    void readAhead(client, workspaceId).then((found) => {
      if (mine === asked.current && found !== null) setAhead(found);
    });
    const response = await client.call('list_open_items', { workspaceId, worklist: true, expectedPay: true, standing: true });
    // A later read is on its way: its figures are the newer ones.
    if (mine !== asked.current) return;
    if (isErr(response.body)) {
      setFailed(response.body.error === 'permission_denied' || response.status === 403 ? 'denied' : 'read');
      return;
    }
    const parsed = parseOpenItems(response.body);
    setFailed(parsed === null || parsed.worklist === null ? 'read' : null);
    if (parsed !== null) setList(parsed);
  }, [client, workspaceId]);
  useEffect(() => {
    void load();
  }, [load]);

  const set = useCallback(
    (changes: Record<string, string | null>) =>
      setParams(
        (was) => {
          const next = new URLSearchParams(was);
          for (const [key, value] of Object.entries(changes)) {
            if (value === null) next.delete(key);
            else next.set(key, value);
          }
          return next;
        },
        { replace: false },
      ),
    [setParams],
  );
  const onOpen = useCallback((key: string | null) => set({ expand: key }), [set]);

  const customers = useMemo(() => (view === null ? [] : customerRows(view)), [view]);
  const every = useMemo(() => invoiceRows(customers), [customers]);
  useOpenedRow(onOpened, openedAt(params.get('expand'), every, customers));
  const customerId = params.get('customer');
  const currency = params.get('currency');
  const scope = useMemo<Scope>(() => ({ search, customerId, currency }), [search, customerId, currency]);
  const weeks = useWeeks(customers, view?.asOf ?? todayIso());
  const week = layout === 'timeline' ? params.get('week') : null;
  const weekShown = week !== null && (week === 'none' || week === 'later' || weeks.weeks.includes(week)) ? week : null;

  const reread = useCallback(() => void load(), [load]);
  const money = useMoneyToast(workspaceId, reread);
  const { booked, assigned, say } = money;
  const landed = useCallback(() => {
    if (params.has('expand')) onOpen(null);
    reread();
  }, [params, onOpen, reread]);
  const letter = useLetter(workspaceId);
  const letterOf = useCallback(
    (id: string | null) => {
      const c = id === null ? undefined : customers.find((x) => x.customerId === id);
      const runId = c?.letterRunId ?? null;
      return c === undefined || runId === null ? null : () => void letter.open(runId, id as string, c.customerName ?? '');
    },
    [customers, letter],
  );

  if (failed === 'denied') return <PermissionDenied body={t('openItems.error.permissionDenied.read')} />;

  const base = view?.baseCurrency ?? '';
  // One foreign currency on its own reads in that currency; everything else in the book's.
  const foreign = currency !== null && currency !== base && shown.length > 0 && shown.every((r) => r.currency === currency) ? currency : null;
  const part = shown.length !== every.length;
  // A waiting credit is not in the figure, and the figure says so.
  const waiting = weekShown !== null || age !== null ? 0 : customers.filter((c) => customerInScope(c, scope)).reduce((n, c) => n + c.creditBaseMinor, 0);
  const total =
    view === null
      ? null
      : {
          minor: foreign === null ? sumBase(shown) : shown.reduce((n, r) => n + r.dueMinor, 0),
          currency: foreign ?? base,
          of: part ? sumBase(every) : null,
          hint: `${part ? t('openItems.head.of', { shown: shown.length, all: invoicesText(t, every.length) }) : invoicesText(t, every.length)}${foreign === null && every.some((r) => r.currency !== base) ? `, ${t('openItems.head.rate')}` : ''}${waiting > 0 ? `, ${t('openItems.head.credits', { amount: amountText(waiting) })}` : ''}`,
        };
  const drop = (label: string, value: string, off: () => void) => (
    <Tooltip key={label} content={t('openItems.head.drop')} quiet>
      <button type="button" className="oi-chip-button" onClick={off}>
        <span className="oi-dim">{label}</span> {value}
        <CloseGlyph size={14} />
      </button>
    </Tooltip>
  );
  const named = customers.find((c) => c.customerId === customerId)?.customerName;
  const chips = [
    ...(weekShown === null ? [] : [drop(t('openItems.expected.column'), weekName(t, weeks, weekShown), () => set({ week: null }))]),
    ...(customerId === null ? [] : [drop(t('openItems.column.customer'), named ?? customerId, () => set({ customer: null }))]),
    ...(currency === null ? [] : [drop(t('openItems.column.currency'), currency, () => set({ currency: null }))]),
  ];
  const inRun = customers.filter((c) => c.step === 'run');
  const run = inRun.length === 0 || (layout === 'worklist' && !phone) ? null : { runId: inRun[0]!.runId as string, customers: inRun.length };

  const shared: ViewProps | null =
    view === null
      ? null
      : {
          workspaceId,
          view,
          customers,
          scope,
          phone,
          open: params.get('expand'),
          onOpen,
          onShown: setShown,
          letterOf,
          onBooked: (payment) => { booked(payment); landed(); },
          onAssigned: (credit) => { assigned(credit); landed(); },
          onStale: (why) => { reread(); if (why !== undefined) say({ tone: 'warn', message: why }); },
        };

  return (
    <section className="oi" aria-labelledby="oi-title">
      <PageExplain of="expectedMeans" quiet first />
      <OpenItemsHead
        total={total}
        run={run}
        chips={chips}
        phone={phone}
        search={search}
        onSearch={setSearch}
        gear={<ViewGear workspaceId={workspaceId} layout={layout} onLayout={() => { setAge(null); set({ expand: null, week: null, file: null }); }} />}
      />
      {letter.failed && <ActionFeedback tone="error" message={t('openItems.work.letterFailed')} />}
      {failed === 'read' && <ErrorBanner message={t('openItems.error.transport')} onRetry={reread} />}
      {view !== null && !view.reconciled && (
        <ReconciliationBand differenceMinor={view.reconciliationDifferenceMinor} listMinor={view.workspaceBaseTotalOpenMinor} ledgerMinor={view.receivablesBalanceMinor} baseCurrency={base} currencies={view.currencies} />
      )}
      {shared === null ? (
        failed === null && (
          <>
            <span className="oi-sr" role="status" aria-busy="true">{t('openItems.loading')}</span>
            <Skeleton rows={6} />
          </>
        )
      ) : customers.length === 0 ? (
        <p className="oi-card oi-done">{t('openItems.view.done')}</p>
      ) : (
        <ChangesProvider workspaceId={workspaceId} say={say} done={money.done} reread={reread}>
          {layout === 'timeline' ? (
            <Timeline {...shared} weeks={weeks} week={weekShown} onWeek={(next) => set({ week: next, expand: null })} />
          ) : layout === 'worklist' ? (
            <WorkList {...shared} age={age} onAge={setAge} />
          ) : (
            <Account {...shared} file={params.get('file')} onFile={(key) => set({ file: key })} onRunLetter={(c, runId) => void letter.open(runId, c.customerId as string, c.customerName ?? '')} onSay={say} />
          )}
        </ChangesProvider>
      )}
      <DecisionToast toast={money.toast} onDone={money.done} />
    </section>
  );
}

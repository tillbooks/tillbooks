/**
 * «Nach Arbeit» (US-A17.39, the owner's pick of 23.12.2026): the bills in groups by what to do next, the engine's groups in
 * its order (`list_vendor_bills { worklist: true }`). The unpaid groups add up to what is owed.
 *
 * Tick drafts to book them, open bills to put them into a payment run; the acts stand in place of the heads. A bill opens
 * below its row. What is done (paid, cancelled) starts folded.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { formatDate, formatMoney, useT } from '../../i18n';
import { billHref, paymentHref, paymentRunHref } from '../../lib/addresses';
import { COMMIT_TARGET_CLASS } from '../../lib/motion';
import { ActionFeedback } from '../../components/ActionFeedback';
import { DataTable, type DataTableGroup } from '../../components/DataTable';
import { IconButton } from '../../components/IconButton';
import { SignedAmount } from '../../components/SignedAmount';
import { foldingGroup, useFolded, useTableList, useTablePick, type TableColumn } from '../../components/TableList';
import { Tooltip } from '../../components/Tooltip';
import { CalendarGlyph, CashOutGlyph, ClockGlyph, DoneCheckGlyph, FileGlyph, NotNeededGlyph, SparkGlyph, VOCABULARY, WarnTriangleGlyph } from '../../components/icons';
import { CashGlyph, DiffersGlyph, HalfGlyph, HeldGlyph, HourglassGlyph, NoPaperGlyph } from '../../components/icons/marks';
import { useWidth } from '../../components/workspace/useWidth';
import { DecisionToast } from '../Agent/DecisionToast';
import { amountText } from '../OpenItems/paySelection';
import { BillPanel, type BillPanelProps } from './BillPanel';
import { amountsText, openByCurrency, leftText, useBillActs } from './useBillActs';
import { groupFigures, workRows, type BillStep, type BillsWorklist, type WorkRow } from './workModel';
import type { VendorBill } from './model';
import './BillsWork.css';

const EditGlyph = VOCABULARY.edit.glyph;
const AddGlyph = VOCABULARY.add.glyph;
const OpenGlyph = VOCABULARY.open.glyph;

type T = ReturnType<typeof useT>;

const STEP_GLYPHS: Record<BillStep, ReactNode> = {
  post: <EditGlyph size={16} />,
  // Something waits for a person: amber, never red (nothing is wrong).
  approve: <HourglassGlyph size={16} className="bills-wait" />,
  pay: <CashGlyph size={16} className="bills-wait" />,
  run: <CashOutGlyph size={16} />,
  held: <HeldGlyph size={16} className="bills-wait" />,
  later: <CalendarGlyph size={16} />,
  credit: <AddGlyph size={16} />,
  paid: <DoneCheckGlyph size={16} />,
  void: <NotNeededGlyph size={16} />,
};
const DONE: readonly BillStep[] = ['paid', 'void'];
/** A list narrower than this (the page beside a chat) keeps the amount in sight: the number goes under the name, the hints beside the state. */
const TIGHT = 1000;
/** Below it a bill is the phone's two columns, whatever the device (a tablet with the menu open). */
const SLIM = 600;

interface Mark {
  key: string;
  words: string;
  glyph: ReactNode;
  /** Drawn in place of the words where a glyph and a figure say it; a reader and the head filter have the words. */
  short?: string;
  /** Said on hover: a reason, a number. */
  hint?: string;
  /** The glyph alone says it on the page (a thing that only waits). */
  bare?: boolean;
}

/** What the bill is. */
function stateOf(t: T, row: WorkRow): Mark {
  if (row.bill === null && row.credit.paymentId !== null) return { key: 'credit', words: t(row.credit.baseMinor > 0 ? 'bills.work.state.sentBack' : 'bills.work.state.noBill'), glyph: <CashGlyph size={16} /> };
  if (row.bill === null) return { key: 'credit', words: t('bills.work.state.creditNote'), glyph: <AddGlyph size={16} /> };
  const { bill, work } = row;
  if (bill.status === 'draft') return work.byAgent ? { key: 'agent', words: t('bills.work.state.draftAgent'), glyph: <SparkGlyph size={16} /> } : { key: 'draft', words: t('bills.status.draft'), glyph: <EditGlyph size={16} /> };
  if (bill.status === 'void') return { key: 'void', words: t('bills.status.void'), glyph: <NotNeededGlyph size={16} /> };
  if (bill.openMinor < 0) return { key: 'over', words: t('bills.work.state.overpaid'), glyph: <AddGlyph size={16} /> };
  if (bill.openMinor === 0) return { key: 'paid', words: t('bills.status.paid'), glyph: <DoneCheckGlyph size={16} /> };
  if (bill.overdue) return { key: 'late', words: t('bills.tabs.overdue'), short: t(bill.daysOverdue === 1 ? 'bills.work.state.day' : 'bills.work.state.days', { n: bill.daysOverdue }), glyph: <ClockGlyph size={16} className="bills-wait" /> };
  if (bill.paidMinor !== 0) return { key: 'part', words: t('bills.work.state.partly'), glyph: <HalfGlyph size={16} /> };
  return { key: 'open', words: t('bills.work.state.open'), glyph: <FileGlyph size={16} /> };
}

/** What a person should know before they act on it. */
function hintsOf(t: T, row: WorkRow, base: string, left?: Mark): Mark[] {
  if (row.bill === null) return [];
  const { bill, work } = row;
  const out: Mark[] = left === undefined ? [] : [left];
  const warn = (key: string, words: string, glyph: ReactNode, hint?: string) => out.push({ key, words, glyph, ...(hint === undefined ? {} : { hint }) });
  if (work.step === 'approve') out.push({ key: 'approve', words: t(work.ownDraft ? 'bills.work.hint.approveOther' : 'bills.work.hint.approve'), glyph: <HourglassGlyph size={16} className="bills-wait" />, bare: true });
  if (bill.status === 'draft' && bill.rejectedReason != null && bill.rejectedReason !== '') warn('rejected', t('bills.work.hint.rejected'), <WarnTriangleGlyph size={16} className="bills-wait" />, bill.rejectedReason);
  if (work.sameNumber !== null) warn('twin', t('bills.work.hint.twin'), <WarnTriangleGlyph size={16} className="bills-wait" />, t('bills.work.hint.twinOf', { number: work.sameNumber.vendorReference ?? '' }));
  if (work.differsFromOrder) warn('order', t('bills.work.hint.order'), <DiffersGlyph size={16} className="bills-wait" />);
  if (bill.holdReason != null && bill.holdReason !== '') warn('held', t('bills.tabs.held'), <HeldGlyph size={16} className="bills-wait" />, bill.holdReasonGiven === false ? undefined : bill.holdReason);
  if (bill.status === 'posted' && bill.openMinor > 0 && bill.paidMinor !== 0) warn('rest', t('bills.work.hint.rest', { amount: bill.currency === base ? amountText(bill.payableMinor) : formatMoney(bill.payableMinor, bill.currency) }), <HalfGlyph size={16} />);
  if (bill.corrected === true) warn('corrected', t('bills.fix.corrected'), <EditGlyph size={16} />);
  if (work.noOriginal) out.push({ key: 'paper', words: t('bills.work.hint.noOriginal'), glyph: <NoPaperGlyph size={16} /> });
  return out;
}

/** In a column of its own one hint is said in words, the others by their glyph: a row stays one line. */
const oneLine = (marks: Mark[]): Mark[] => {
  const first = marks.findIndex((m) => m.bare !== true);
  return marks.map((m, i) => (i === first ? m : { ...m, bare: true }));
};

function MarkView({ mark }: { mark: Mark }) {
  const bare = mark.bare === true;
  const said = bare && mark.hint !== undefined ? `${mark.words}: ${mark.hint}` : bare || mark.short !== undefined ? mark.words : mark.hint;
  const body = (
    <span className={bare ? 'bills-bare' : 'status-word'} {...(bare ? { role: 'img', 'aria-label': mark.words } : {})} {...(said === undefined ? {} : { tabIndex: 0 })}>
      {mark.glyph}
      {!bare && <span className="status-word-label">{mark.short ?? mark.words}</span>}
    </span>
  );
  return said === undefined ? body : <Tooltip content={said}>{body}</Tooltip>;
}

export interface BillsWorkProps {
  workspaceId: string;
  bills: readonly VendorBill[];
  /** Null while it is read. */
  worklist: BillsWorklist | null;
  baseCurrency: string;
  /** The rows a deep link leaves (`?tab=overdue`). */
  keep: (bill: VendorBill) => boolean;
  narrowed: boolean;
  loading: boolean;
  phone: boolean;
  /** On a phone the ticks show once the menu asks for them. */
  selecting: boolean;
  onSelected: () => void;
  canPost: boolean;
  canPay: boolean;
  openId: string | null;
  onOpen: (id: string | null) => void;
  justSavedId: string | null;
  panel: Omit<BillPanelProps, 'bill' | 'showOriginalToggle'>;
  /** What an opened bill holds (`payables.row_open`); without it the overview. */
  detail?: (bill: VendorBill, onOpenOther: (billId: string) => void) => ReactNode;
  empty: ReactNode;
  onChanged: () => void;
}

/** A number or a day with a dash in it («2026-12-23») goes to the next line whole. A longer word may still break. */
const whole = (text: string | null) =>
  text?.split(/( +)/).map((word, i) => (word.includes('-') && word.length <= 16 ? <span key={i} className="bills-nowrap">{word}</span> : word)) ?? null;

export function BillsWork({ workspaceId, bills, worklist, baseCurrency, keep, narrowed, loading, phone, selecting, onSelected, canPost, canPay, openId, onOpen, justSavedId, panel, detail, empty, onChanged }: BillsWorkProps) {
  const t = useT();
  const [folded, turn] = useFolded(DONE);
  const [ticked, setTicked] = useState<readonly string[]>([]);
  const acts = useBillActs(workspaceId, onChanged, phone);
  const navigate = useNavigate();
  const base = baseCurrency;

  const rows = useMemo(() => workRows(bills.filter(keep), narrowed ? [] : (worklist?.credits ?? [])), [bills, keep, narrowed, worklist]);
  // Every row of the answer, also those a chip hides: only then is a group's figure the engine's.
  const loaded = useMemo(() => {
    const n = new Map<BillStep, number>();
    for (const r of workRows(bills, worklist?.credits ?? [])) n.set(r.step, (n.get(r.step) ?? 0) + 1);
    return n;
  }, [bills, worklist]);

  /** A tick means what was seen: a draft that is booked by now is not ticked for a payment. */
  const seen = useRef(new Map<string, string>());
  useEffect(() => {
    const was = seen.current;
    seen.current = new Map(bills.map((b) => [b.id, b.status]));
    const same = (id: string) => (was.get(id) ?? seen.current.get(id)) === seen.current.get(id);
    setTicked((now) => (now.every(same) ? now : now.filter(same)));
  }, [bills]);

  /** A bill an act takes: a draft to book, or an open bill to pay. */
  const takes = useCallback((row: WorkRow) => row.bill !== null && (row.step === 'post' ? canPost : (row.step === 'pay' || row.step === 'later') && canPay), [canPost, canPay]);

  const nameOf = useCallback((row: WorkRow) => row.bill?.vendorName ?? row.credit?.vendorName ?? t('bills.unknownVendor'), [t]);
  // What an act left out is said only while it is so: a bill booked or put into a run since then, wherever, no longer is.
  const left = useMemo(() => {
    if (acts.left === null) return null;
    const { act, bills: out } = acts.left;
    const now = new Map(bills.map((b) => [b.id, b]));
    const still = out.filter(({ bill }) => {
      const b = now.get(bill.id);
      return b === undefined || (act === 'post' ? b.status === 'draft' : b.status === 'posted' && b.openMinor > 0 && b.work?.step !== 'run');
    });
    return still.length === 0 ? null : { act, bills: still };
  }, [acts.left, bills]);
  const leftOf = useMemo(
    () => new Map((left?.bills ?? []).map(({ bill, why, unknown }): [string, Mark] => [bill.id, { key: 'left', words: t(unknown === true ? 'bills.work.hint.leftUnknown' : left?.act === 'pay' ? 'bills.work.hint.leftPay' : 'bills.work.hint.leftPost'), hint: why, glyph: <WarnTriangleGlyph size={16} className="bills-wait" /> }])),
    [left, t],
  );
  const [box, width] = useWidth();
  const slim = phone || width < SLIM;
  const tight = !slim && width < TIGHT;
  const columns = useMemo<TableColumn<WorkRow>[]>(() => {
    const foreign = (row: WorkRow) => (row.bill === null || row.bill.currency === base ? null : formatMoney(row.bill.status === 'posted' && !DONE.includes(row.step) ? row.bill.openMinor : row.bill.payableMinor, row.bill.currency));
    const day = (row: WorkRow) => row.bill?.dueDate ?? row.credit?.creditDate ?? null;
    // What is done owes nothing: the amount it was for, dim, and in no sum.
    const minorOf = (row: WorkRow) => (row.bill !== null && DONE.includes(row.step) ? row.bill.basePayableMinor : row.baseMinor);
    const numberOf = (row: WorkRow) => row.bill?.vendorReference ?? row.credit?.vendorReference ?? null;
    const named = (row: WorkRow) => (row.credit !== null ? <Link className="bills-credit-link" to={row.credit.paymentId === null ? '/bills?tab=credits' : paymentHref(row.credit.paymentId)}>{nameOf(row)}</Link> : <span>{nameOf(row)}</span>);
    const hints = (row: WorkRow) => {
      return oneLine(hintsOf(t, row, base, leftOf.get(row.key))).map((m) => <MarkView key={m.key} mark={m} />);
    };
    const all: TableColumn<WorkRow>[] = [
      {
        key: 'vendor',
        header: t('bills.vendor'),
        name: true,
        // Wide, the invoice's own text gives way first: a supplier's name stays on one line.
        ...(slim ? { fill: '7rem' } : tight ? { fill: '10rem' } : {}),
        value: nameOf,
        render: (row) =>
          slim ? (
            <span className="bills-two">
              <span>{nameOf(row)}</span>
              <span className="bills-two-under">
                {day(row) !== null && <span className="t-num">{formatDate(day(row) ?? '')}</span>}
                <MarkView mark={stateOf(t, row)} />
              </span>
              <span className="bills-two-under">{hints(row)}</span>
            </span>
          ) : tight ? (
            <span className="bills-two">
              {named(row)}
              {numberOf(row) !== null && <span className="bills-two-under">{whole(numberOf(row))}</span>}
            </span>
          ) : (
            <span className="bills-name">{named(row)}</span>
          ),
      },
      { key: 'number', header: t('bills.work.column.number'), fill: true, value: numberOf, render: (row) => whole(numberOf(row)) },
      { key: 'billDate', header: t('bills.column.billDate'), kind: 'date', hidden: true, value: (row) => row.bill?.billDate ?? row.credit?.creditDate ?? null },
      { key: 'dueDate', header: t('bills.dueDate'), kind: 'date', value: (row) => row.bill?.dueDate ?? null },
      { key: 'entryNumber', header: t('bills.panel.number'), hidden: true, value: (row) => row.bill?.entryNumber ?? null },
      {
        key: 'account',
        header: t('bills.column.account'),
        kind: 'account',
        hidden: true,
        value: (row) => (row.bill?.expenseAccountNumber == null ? null : { number: row.bill.expenseAccountNumber, name: row.bill.expenseAccountName ?? '' }),
      },
      { key: 'state', header: t('bills.work.column.state'), kind: 'status', value: (row) => stateOf(t, row).words, render: (row) => (tight ? <span className="bills-two"><MarkView mark={stateOf(t, row)} /><span className="bills-two-under">{hints(row)}</span></span> : <MarkView mark={stateOf(t, row)} />) },
      {
        key: 'hint',
        header: t('bills.work.column.hint'),
        value: (row) => hintsOf(t, row, base, leftOf.get(row.key)).map((m) => m.words),
        render: (row) => <span className="bills-marks">{hints(row)}</span>,
      },
      {
        key: 'amount',
        header: t('bills.amount'),
        kind: 'amount',
        value: (row) => {
          const minor = minorOf(row);
          return minor === null ? null : { minor, currency: base };
        },
        render: (row) => {
          const minor = minorOf(row);
          return (
            <span className={DONE.includes(row.step) ? 'bills-sum bills-dim' : 'bills-sum'}>
              {foreign(row) !== null && <span className="bills-dim">{foreign(row)}</span>}
              {minor !== null && <SignedAmount minor={minor} currency={base} plus={false} spaced />}
            </span>
          );
        },
      },
    ];
    if (slim) return all.filter((c) => c.key === 'vendor' || c.key === 'amount');
    return tight ? all.filter((c) => c.key !== 'number' && c.key !== 'hint') : all;
  }, [t, base, slim, tight, nameOf, leftOf]);

  const tickMore = useRef<(keys: readonly string[]) => void>(() => undefined);
  const on = useMemo(() => new Set(ticked), [ticked]);
  const group = useCallback(
    (shown: readonly WorkRow[]): DataTableGroup<WorkRow>[] =>
      worklist === null
        ? []
        : worklist.groups.flatMap(({ step }) => {
            const mine = shown.filter((r) => r.step === step);
            if (mine.length === 0) return [];
            const { count, baseMinor, unpriced } = groupFigures(step, mine, loaded.get(step) ?? 0, worklist);
            const free = step === 'pay' ? mine.filter((r) => takes(r) && !on.has(r.key)).map((r) => r.key) : [];
            const runIds = new Set(mine.map((r) => r.bill?.liveBatchId ?? ''));
            const run = [...runIds][0] ?? '';
            return [
              foldingGroup<WorkRow>({
                key: step,
                name: step === 'pay' ? t(slim ? 'bills.work.step.payShort' : 'bills.work.step.pay', { n: worklist.payWithinDays }) : t(`bills.work.step.${step}`),
                glyph: STEP_GLYPHS[step],
                rows: mine,
                count,
                open: !folded.has(step),
                onToggle: () => turn(step),
                act:
                  free.length > 0 && !phone ? (
                    <button type="button" className="btn btn--secondary btn--sm" onClick={() => tickMore.current(free)}>
                      {t('bills.work.pickAll')}
                    </button>
                  ) : step === 'run' ? (
                    <Link className={phone ? 'btn btn--ghost btn--icon btn--sm' : 'btn btn--secondary btn--sm'} {...(phone ? { 'aria-label': t('bills.work.toRuns') } : {})} to={runIds.size === 1 && run !== '' ? paymentRunHref(run) : '/creditor-payments'}>
                      {!phone && t('bills.work.toRuns')}
                      <OpenGlyph size={16} />
                    </Link>
                  ) : undefined,
                ...(DONE.includes(step)
                  ? {}
                  : {
                      sum: {
                        key: 'amount',
                        content: (
                          <span className="bills-sum">
                            {unpriced > 0 && <span className="bills-dim">{t('bills.work.unpriced', { n: unpriced })}</span>}
                            <SignedAmount minor={baseMinor} currency={base} plus={false} showCurrency={false} />
                          </span>
                        ),
                      },
                    }),
              }),
            ];
          }),
    [worklist, loaded, takes, on, folded, turn, phone, slim, base, t],
  );

  const list = useTableList<WorkRow>({ id: 'bills-by-work', columns, rows, rowKey: (r) => r.key, loads: 'all', group, defaultSort: { key: 'dueDate', dir: 'asc' } });
  const pick = useTablePick(list, {
    label: (row) => t('bills.work.pick', { name: `${nameOf(row)} ${row.bill?.vendorReference ?? ''}`.trim() }),
    allLabel: t('bills.work.pickAll'),
    isDisabled: (row) => !takes(row),
    ticked,
    onTicked: setTicked,
  });
  tickMore.current = (keys) => pick.set([...new Set([...ticked, ...keys])]);

  const chosen = pick.rows.flatMap((r) => (r.bill === null ? [] : [{ step: r.step, bill: r.bill }]));
  const drafts = chosen.filter((c) => c.step === 'post').map((c) => c.bill);
  const payables = chosen.filter((c) => c.step !== 'post').map((c) => c.bill);
  const sums = openByCurrency(payables);
  const after = (done: Promise<string[]>, others: readonly VendorBill[]) => void done.then((kept) => {
    const still = [...kept, ...others.map((b) => b.id)];
    pick.set(still);
    if (still.length === 0) onSelected();
  });

  /** Opens a bill named elsewhere on the page: its group unfolds, and one that is not in the list opens on its own. */
  const [sought, setSought] = useState<string | null>(null);
  const openBill = (id: string) => {
    const row = rows.find((r) => r.key === id);
    if (row === undefined) {
      navigate(billHref(id));
      return;
    }
    if (folded.has(row.step)) turn(row.step);
    onOpen(id);
    setSought(id);
  };
  useEffect(() => {
    if (sought === null) return;
    setSought(null);
    const panelOf = [...document.querySelectorAll<HTMLElement>('.bills-work [data-bill]')].find((el) => el.dataset.bill === sought);
    panelOf?.closest('tr')?.previousElementSibling?.scrollIntoView?.({ block: 'center' });
  }, [sought]);

  const ticking = !phone || selecting;
  const bar =
    chosen.length === 0 && !(phone && selecting) ? undefined : (
      <div className="bills-bar" role="group" aria-label={t('bills.work.bar')}>
        <IconButton
          icon="close"
          small
          name={t('bills.work.unpick')}
          context=""
          onClick={() => {
            pick.clear();
            onSelected();
          }}
        />
        {/* The buttons count too: a phone keeps the room for their amount. */}
        <span className={phone ? 'visually-hidden' : 't-num'} aria-live="polite">{t('bills.work.picked', { n: chosen.length })}</span>
        {payables.length > 0 && (
          <button type="button" className="btn btn--primary btn--sm t-num" disabled={acts.busy} onClick={() => after(acts.prepare(payables), drafts)}>
            {t(phone ? 'bills.work.prepareShort' : payables.length === 1 ? 'bills.work.prepareOne' : 'bills.work.prepare', { n: payables.length })}
            {/* A phone has room for one amount; the message after it names them all. */}
            {(!phone || (drafts.length === 0 && sums.length === 1)) && `, ${amountsText(sums)}`}
          </button>
        )}
        {drafts.length > 0 && (
          <button type="button" className={`btn ${payables.length > 0 ? 'btn--secondary' : 'btn--primary'} btn--sm t-num`} disabled={acts.busy} onClick={() => after(acts.post(drafts), payables)}>
            {t('bills.work.post', { n: drafts.length })}
          </button>
        )}
      </div>
    );

  return (
    <>
      {left !== null && (
        <ActionFeedback
          tone="warn"
          message={leftText(t, left)}
          onDismiss={acts.forget}
          dismissLabel={t('bills.close')}
        >
          <ul className="bills-left">
            {left.bills.map(({ bill, why }) => (
              <li key={bill.id}>
                <button type="button" className="bills-left-open" onClick={() => openBill(bill.id)}>
                  {bill.vendorName ?? t('bills.unknownVendor')} {bill.vendorReference ?? ''}
                </button>{' '}
                {why}
              </li>
            ))}
          </ul>
        </ActionFeedback>
      )}
      <div ref={box} className={`bills-work${slim || tight ? ' bills-work--narrow' : ''}${slim ? ' bills-work--slim' : ''}`}>
        <DataTable<WorkRow>
          list={list}
          caption={t('bills.list.caption')}
          loading={loading && worklist === null}
          skeletonRows={6}
          emptyState={empty}
          {...(ticking && (canPost || canPay) ? { pick } : {})}
          headBar={bar}
          rowLabel={(row) => t('bills.rowOpen', { row: row.bill?.vendorReference ?? nameOf(row) })}
          {...(phone && selecting ? {} : { expand: {
            canExpand: (row) => row.bill !== null,
            render: (row) => (row.bill === null ? null : detail !== undefined ? detail(row.bill, openBill) : <BillPanel bill={row.bill} {...panel} onOpenOther={openBill} />),
            label: (row) => t('bills.rowName', { row: row.bill?.vendorReference ?? nameOf(row) }),
            openKey: openId,
            onOpenChange: onOpen,
          } })}
          rowClassName={(row) => [row.step === 'void' ? 'bills-row--void' : '', row.key === justSavedId ? COMMIT_TARGET_CLASS : ''].filter(Boolean).join(' ') || undefined}
        />
      </div>
      <DecisionToast toast={acts.toast} onDone={acts.quiet} />
    </>
  );
}

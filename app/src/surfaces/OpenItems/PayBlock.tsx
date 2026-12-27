/**
 * What an opened row holds, the same in every view of Offene Posten: the customer's invoices with a tick each, one payment
 * line under them, and the customer's credits (`open-items-2`, the owner's pick of 22.12.2026).
 *
 * The ticks belong to both: a payment and a credit go to the ticked invoices. An opened invoice (`invoiceId`) is ticked
 * already and needs no table. Without the right to book there are no ticks and no fields, only the letter and the padlock.
 *
 * NEW FIGURES UNDER AN OPEN ROW keep what the person entered and say what changed («inzwischen 400.00 beglichen, offen
 * 600.00»); after a booking of their own the next payment starts afresh. What is sent is always what is shown (`seenOf`).
 */
import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { useBackHere } from '../../components/SurfaceHeader';
import { allocateHref, documentHref, paymentHref } from '../../lib/addresses';
import { formatDate, formatMoney, useT } from '../../i18n';
import { CAP, useCan } from '../../lib/capabilities';
import { isErr, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { DataTable } from '../../components/DataTable';
import { Tooltip } from '../../components/Tooltip';
import { usePhoneRows, useTableList, type TableColumn } from '../../components/TableList';
import { RowLine, RowLines, type LineColumns } from '../../components/RowLines';
import { usePref } from '../../lib/prefs';
import { allocatePaymentRequest, type AllocationRequest, type SeenOpen } from '../Payments/intent';
import { PaymentError } from '../Payments/PaymentError';
import { aheadText, closedOf, closedText, closedWords, movedOf, movedWords, type Closed, type Moved } from './closed';
import { CustomerLine } from './change/CustomerLine';
import { DueCell, HeldCell, InvoiceMenu, PaidCell } from './change/cells';
import { useChanges } from './change/Changes';
import { PhoneInvoices } from './change/PhoneInvoices';
import { OffButton } from './OffButton';
import { PayLine, type BookedPayment } from './PayLine';
import type { OpenItem, ReminderState } from './model';
import { reminderText, useShortHead, useSingle } from './shared';
import type { Credits, InvoiceRow } from './views';
import { amountText, carriedOver, openInvoices, partsOf, payablesOf, freeNotesOf, seenOf, startSelection, suggestion, tickedMinor, toggle, typeAmount, typePart, without, type Payable, type PaySelection, type CreditNote } from './paySelection';

export interface AssignedCredit {
  amountMinor: number;
  currency: string;
  /** Absent when the answer did not say. */
  owedAfterMinor?: number;
}

export interface PayBlockProps {
  workspaceId: string;
  customerId: string | null;
  /** Every open item of this customer, from the engine's list. */
  items: readonly OpenItem[];
  /** What is received from this customer and not assigned, per currency, from the same list. */
  unassigned: Credits;
  /** The book's own currency. */
  base: string;
  /** One invoice of them, when the row is an invoice. */
  invoiceId?: string;
  /** A past cut-off shows what was open and books nothing. */
  readOnly?: boolean;
  /** What each invoice's reminder says (`reminderText`); without it the level alone. */
  reminders?: readonly InvoiceRow[];
  /** As lines (`open_items.pay_in_row = lines`): the column of the list each part of a line stands under. */
  lineColumns?: LineColumns;
  /** The Kundenakte has half the width: number, due, reminder, open. */
  narrow?: boolean;
  phone?: boolean;
  /** Nothing is chosen, also not a single invoice: the Kundenakte moves on by itself, so a press may not book here yet. */
  startEmpty?: boolean;
  onLetter?: () => void;
  onBooked: (payment: BookedPayment) => void;
  onAssigned: (credit: AssignedCredit) => void;
  onStale: (why?: string) => void;
}

/** The figures a block stands on. */
const figuresOf = (items: readonly OpenItem[], unassigned: Credits): string => [...items.map((i) => `${i.documentId ?? i.paymentId ?? ''}:${i.openMinor}:${i.creditedOpenMinor}:${i.payableMinor ?? i.paidAhead?.minor ?? 0}`), ...unassigned.map((c) => `${c.currency}:${c.amountMinor}`)].join(' ');

/** An amount beside one invoice: what is typed stays as typed until the field is left. */
function PartField({ label, minor, onType, onEditing }: { label: string; minor: number; onType: (text: string) => void; onEditing: (editing: boolean) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      className="field t-num oi-part"
      inputMode="decimal"
      autoComplete="off"
      aria-label={label}
      value={draft ?? (minor > 0 ? amountText(minor) : '')}
      onChange={(event) => {
        setDraft(event.target.value);
        onType(event.target.value);
      }}
      onFocus={() => onEditing(true)}
      onBlur={() => {
        setDraft(null);
        onEditing(false);
      }}
    />
  );
}

export function PayBlock({ workspaceId, customerId, items, unassigned, base, invoiceId, readOnly = false, reminders, lineColumns, narrow = false, phone = false, startEmpty = false, onLetter, onBooked, onAssigned, onStale }: PayBlockProps) {
  const t = useT();
  const holdsPay = useCan(CAP.pay);
  const holdsPost = useCan(CAP.post);
  const allowed = holdsPay && holdsPost;
  const [shape] = usePref<string>('open_items.pay_in_row');
  /** Everything under the invoices is a line on the list's columns (the owner's pick of 24.12.2026). */
  const lines = shape === 'lines';

  /** What the engine named as closed since this list was read. */
  const [gone, setGone] = useState<readonly Closed[]>([]);
  const everything = useMemo(() => payablesOf(items).filter((p) => !gone.some((g) => g.documentId === p.id)), [items, gone]);
  const payables = useMemo(() => (invoiceId === undefined ? everything : everything.filter((p) => p.id === invoiceId)), [everything, invoiceId]);
  const [selection, setSelection] = useState<PaySelection | null>(() => startSelection(payables, null, startEmpty));
  /** What changed under the ticked invoices, and whether a press was refused for it. */
  const [moved, setMoved] = useState<{ words: Moved[]; refused: boolean } | null>(null);
  /** One payment after the other: a booking of this row ends the round, and the new figures begin the next. */
  const [round, setRound] = useState(0);
  const [booked, setBooked] = useState(false);
  const figures = figuresOf(items, unassigned);
  const [stood, setStood] = useState<{ figures: string; payables: readonly Payable[] }>({ figures, payables });
  if (stood.figures !== figures) {
    const all = payablesOf(items).filter((p) => invoiceId === undefined || p.id === invoiceId);
    setStood({ figures, payables: all });
    setGone([]);
    setBooked(false);
    if (booked || selection === null) {
      setSelection(startSelection(all, null, startEmpty));
      setMoved(null);
      if (booked) setRound(round + 1);
    } else {
      setSelection(carriedOver(all, selection, moved?.refused));
      const mine = selection.typed === true || selection.split !== null;
      const words = stood.payables.flatMap((p): Moved[] => {
        const openMinor = all.find((n) => n.id === p.id)?.dueMinor ?? 0;
        if (!selection.ticked.includes(p.id) || openMinor === p.dueMinor || (openMinor > p.dueMinor && !mine)) return [];
        return [{ documentId: p.id, number: items.find((i) => i.documentId === p.id)?.number ?? null, seenOpenMinor: p.dueMinor, openMinor }];
      });
      if (words.length > 0) setMoved({ words, refused: moved?.refused ?? false });
    }
  }
  const onMoved = useCallback((words: Moved[], refused: boolean) => setMoved({ words, refused }), []);
  const said = useCallback(() => setMoved(null), []);
  const landed = useCallback((payment: BookedPayment) => { if (payment.earlier !== true) setBooked(true); setMoved(null); onBooked(payment); }, [onBooked]);
  const given = useCallback((credit: AssignedCredit) => { setBooked(true); setMoved(null); onAssigned(credit); }, [onAssigned]);
  const invoices = useMemo(() => openInvoices(items).filter((i) => invoiceId === undefined || i.documentId === invoiceId), [items, invoiceId]);
  const choices = useMemo(() => new Set(payables.map((p) => p.id)), [payables]);
  /** Why an invoice is not offered, or what of it is paid ahead. */
  const notes = useMemo(() => {
    const out = new Map<string, string>();
    for (const i of invoices) if (i.paidAhead !== undefined) out.set(i.documentId as string, aheadText(t, i.paidAhead, i.openMinor - i.creditedOpenMinor));
    for (const g of gone) out.set(g.documentId, closedText(t, g));
    return out;
  }, [invoices, gone, t]);
  const onClosed = useCallback(
    (closed: Closed[], refused: boolean) => {
      setGone((was) => [...was, ...closed]);
      setSelection((s) => (s === null ? s : without(payables, s, closed.map((c) => c.documentId), refused)));
    },
    [payables],
  );
  const onToggle = useCallback((id: string) => { setMoved(null); setSelection((s) => (s === null ? s : toggle(payables, s, id))); }, [payables]);
  const onPart = useCallback((id: string, text: string) => { setMoved(null); setSelection((s) => (s === null ? s : typePart(payables, s, id, text))); }, [payables]);
  const parts = useMemo(() => (selection === null ? {} : partsOf(payables, selection)), [payables, selection]);
  const offered = selection === null ? null : suggestion(payables, selection, startEmpty ? 1 : 2);
  const parked = items.filter((i) => i.kind === 'on_account' && i.paymentId !== null);
  const unassignedMinor = selection === null ? 0 : (unassigned.find((c) => c.currency === selection.currency)?.amountMinor ?? 0);
  /**
   * Two facts, never netted: money that waits, which is exactly what goes out as seen, and money paid back. Both have a
   * line of their own below; they are said beside the amount where such a line is missing (a receipt dated ahead, a
   * currency the list leaves out), and on a phone, where it may stand below the button, out of sight.
   */
  const standing = useMemo(() => {
    if (selection === null) return [];
    const lines = items.filter((i) => i.kind === 'on_account' && i.paymentId !== null);
    const sum = (direction: OpenItem['direction'], currency: string) => lines.reduce((n, i) => (i.direction === direction && i.currency === currency ? n + Math.abs(i.openMinor) : n), 0);
    const here = selection.currency;
    const text = (currency: string, minor: number) => (currency === here ? amountText(minor) : formatMoney(minor, currency));
    return [...unassigned].sort((a, b) => Number(b.currency === here) - Number(a.currency === here)).flatMap(({ currency, amountMinor }) => {
      if (amountMinor <= 0 || (amountMinor === sum('incoming', currency) && !(phone && currency === here))) return [];
      const back = sum('outgoing', currency);
      return [t('openItems.pay.unassigned', { amount: text(currency, amountMinor) }), ...(back === 0 ? [] : [t('openItems.pay.paidBack', { amount: text(currency, back) })])];
    });
  }, [items, phone, selection, t, unassigned]);
  const seen = selection === null ? [] : seenOf(payables, selection.ticked, unassignedMinor);
  const stacked = usePhoneRows() && phone;
  const editingPart = useState(false);
  const paying = allowed && !readOnly && selection !== null ? selection : null;
  const notesFree = invoiceId === undefined ? freeNotesOf(items) : [];

  /** The payment, then what lies with us from them: the same parts in every form of the opened row. */
  const work = (
    <>
      {!readOnly && selection !== null && (
        <PayLine
          key={round}
          workspaceId={workspaceId}
          documentIds={selection.ticked}
          watchIds={payables.map((p) => p.id)}
          customerId={customerId}
          currency={selection.currency}
          amount={selection.amount}
          onAmountChange={(text) => setSelection((s) => (s === null ? s : typeAmount(payables, s, text)))}
          split={selection.split}
          seen={seen}
          standing={standing}
          phone={phone || narrow}
          suggested={offered === null ? null : { text: t(offered.overdue ? 'openItems.pay.suggestOverdue' : 'openItems.pay.suggestAll', { n: offered.count, amount: amountText(offered.amountMinor) }), onTake: () => setSelection(offered.selection) }}
          onLetter={lines ? undefined : onLetter}
          onBooked={landed}
          onClosed={onClosed}
          onMoved={onMoved}
          onEdit={said}
          onStale={onStale}
        />
      )}
      {!readOnly && notesFree.map((of) => <FreeNote key={of.item.documentId} customerId={customerId} of={of} base={base} allowed={allowed} lines={lines} />)}
      {!readOnly && parked.map((item) => (
        <Credit
          key={`${item.paymentId} ${round}`}
          workspaceId={workspaceId}
          customerId={customerId}
          item={item}
          base={base}
          allowed={allowed}
          lines={lines}
          ticked={selection === null || selection.currency !== item.currency ? [] : selection.ticked}
          dueMinor={selection === null ? 0 : tickedMinor(payables, selection)}
          seen={seen}
          choice={payables.some((p) => p.currency === item.currency)}
          onAssigned={given}
          onClosed={onClosed}
          onMoved={onMoved}
          onStale={onStale}
        />
      ))}
    </>
  );

  return (
    <div className="oi-pay">
      {!readOnly && (customerId !== null || invoiceId !== undefined) && (
        <div className="oi-change-lines">
          {invoiceId !== undefined && invoices.map((i) => <InvoiceFacts key={i.documentId} item={i} />)}
          {customerId !== null && <CustomerLine customerId={customerId} base={base} credits={unassigned} />}
        </div>
      )}
      {invoiceId === undefined && invoices.length > 0 && stacked && (
        <PhoneInvoices
          invoices={invoices}
          changes={!readOnly}
          reminder={(i) => reminderText(t, reminderOf(i, reminders))}
          tick={(i) => {
            const id = i.documentId as string;
            return paying === null || !choices.has(id) ? null : <input type="checkbox" className="oi-tick" aria-label={t('openItems.pay.tick', { number: i.number ?? '' })} checked={paying.ticked.includes(id)} onChange={() => onToggle(id)} />;
          }}
          part={(i) => {
            const id = i.documentId as string;
            if (paying === null || (paying.ticked.length === 0 && !editingPart[0]) || i.currency !== paying.currency || !choices.has(id)) return null;
            return <PartField label={t('openItems.pay.part', { number: i.number ?? '' })} minor={parts[id] ?? 0} onType={(text) => onPart(id, text)} onEditing={editingPart[1]} />;
          }}
        />
      )}
      {invoiceId === undefined && invoices.length > 0 && !stacked && (
        <Invoices
          invoices={invoices}
          selection={allowed && !readOnly ? selection : null}
          parts={parts}
          choices={choices}
          notes={notes}
          reminders={reminders}
          narrow={narrow}
          phone={phone}
          changes={!readOnly}
          suggested={offered?.selection.ticked}
          onToggle={onToggle}
          onPart={onPart}
        />
      )}
      {/* Without its column (one invoice, or a phone) the note is a line of its own. */}
      {(invoiceId !== undefined || phone) && invoices.filter((i) => notes.has(i.documentId as string)).map((i) => (
        <p key={i.documentId} className="oi-credit t-num">
          {invoiceId === undefined && <span>{i.number}</span>}
          {i.paidAhead === undefined ? <span>{notes.get(i.documentId as string)}</span> : <Link className="link-inline" to={paymentHref(i.paidAhead.paymentId)}>{notes.get(i.documentId as string)}</Link>}
        </p>
      ))}
      {moved !== null && <MovedNote {...moved} />}
      {lines ? (
        <RowLines columns={lineColumns} phone={phone || narrow} className="oi-pay-lines">
          {work}
          {!readOnly && <ReminderLine invoices={invoices} reminders={reminders} onLetter={selection === null ? undefined : onLetter} />}
        </RowLines>
      ) : (
        work
      )}
    </div>
  );
}

/** «Nichts gebucht. R-2026-0001: inzwischen 400.00 beglichen, offen 600.00», in the row it is about. */
function MovedNote({ words, refused }: { words: readonly Moved[]; refused: boolean }): ReactNode {
  const t = useT();
  const text = movedWords(t, words);
  return <p className="pay-line-note" role="alert">{refused ? t('openItems.pay.nothingBooked', { what: text }) : text}</p>;
}

const reminderOf = (i: OpenItem, reminders: readonly InvoiceRow[] | undefined): ReminderState | null =>
  reminders?.find((r) => r.documentId === i.documentId)?.reminder ?? (i.dunningLevel > 0 ? { level: i.dunningLevel, on: null, drafted: null, next: null } : null);
/** «Mahnung» shows the last level that went out, or nothing (the owner's pick of 25.12.2026). */
const sentLevel = (t: ReturnType<typeof useT>, r: ReminderState | null): string | null => (r !== null && r.level > 0 ? t('openItems.pay.level', { level: r.level }) : null);

/** The day, «bereit» and «möglich ab» are read on hover and focus, also over an empty cell. */
function LevelCell({ reminder }: { reminder: ReminderState | null }) {
  const t = useT();
  const shown = sentLevel(t, reminder);
  const words = reminderText(t, reminder);
  if (words === null || words === shown) return shown;
  return (
    <Tooltip content={words}>
      <span className={shown === null ? 'oi-level oi-level--empty' : 'oi-level'} tabIndex={0} {...(shown === null ? { role: 'note', 'aria-label': words } : {})}>{shown}</span>
    </Tooltip>
  );
}

const NARROW_LEAVES = new Set(['issueDate', 'days', 'gross', 'paid', 'held']);
/** What the opened row of a small window leaves out, so that the amount beside each invoice stands in it. */
const SINGLE_LEAVES = new Set(['issueDate', 'gross']);
const NONE = new Set<string>();
const PHONE_KEEPS = new Set(['tick', 'number', 'open', 'part']);

function Invoices({ invoices, selection, parts, choices, notes, reminders, narrow, phone, changes, suggested, onToggle, onPart }: { invoices: readonly OpenItem[]; changes: boolean; selection: PaySelection | null; parts: Record<string, number>; choices: ReadonlySet<string>; notes: ReadonlyMap<string, string>; reminders: readonly InvoiceRow[] | undefined; narrow: boolean; phone: boolean; suggested: readonly string[] | undefined; onToggle: (id: string) => void; onPart: (id: string, text: string) => void }) {
  const t = useT();
  const back = useBackHere(t('openItems.title'));
  const navigate = useNavigate();
  /** The values are changed where they stand (the owner's pick of 25.12.2026), on a page that takes changes. */
  const inPlace = useChanges() !== null && changes;
  const anyHeld = invoices.some((i) => (i.heldBackMinor ?? 0) > 0);
  const single = useSingle();
  const short = useShortHead();
  /** An emptied amount takes its tick away; the column stays while someone types in it. */
  const [editing, setEditing] = useState(false);
  const paying = selection !== null && (selection.ticked.length > 0 || editing);
  const one = new Set(invoices.map((i) => i.currency)).size === 1 ? invoices[0]!.currency : null;
  const columns = useMemo<TableColumn<OpenItem>[]>(() => ([
    ...(selection === null
      ? []
      : [
          {
            key: 'tick',
            header: '',
            control: true,
            render: (i: OpenItem) => !choices.has(i.documentId as string) ? null : (
              <input type="checkbox" className="oi-tick" aria-label={t('openItems.pay.tick', { number: i.number ?? '' })} checked={selection.ticked.includes(i.documentId as string)} onChange={() => onToggle(i.documentId as string)} />
            ),
          },
        ]),
    { key: 'number', sortOnly: true, header: t('openItems.pay.column.invoice'), name: true, value: (i) => i.number, render: (i) => <Link className="oi-number" to={documentHref(i.documentId ?? '')} state={back}>{i.number}</Link> },
    { key: 'issueDate', sortOnly: true, header: t('openItems.pay.column.date'), kind: 'date', value: (i) => i.issueDate },
    { key: 'dueDate', sortOnly: true, header: t('openItems.column.dueDate'), kind: 'date', value: (i) => i.dueDate, ...(inPlace ? { render: (i: OpenItem) => <DueCell item={i} /> } : {}) },
    { key: 'days', sortOnly: true, header: t('openItems.pay.column.days'), kind: 'number', value: (i) => (i.daysOverdue > 0 ? i.daysOverdue : null) },
    // The one funnel (the picked page): by what the cell shows, the level that went out or the note in its place.
    { key: 'level', header: t('openItems.pay.column.reminder'), value: (i) => notes.get(i.documentId ?? '') ?? sentLevel(t, reminderOf(i, reminders)), render: (i) => notes.get(i.documentId ?? '') ?? <LevelCell reminder={reminderOf(i, reminders)} /> },
    { key: 'gross', sortOnly: true, header: t('openItems.file.amount').trim(), kind: 'amount', value: (i) => ({ minor: i.grossMinor, currency: i.currency }) },
    { key: 'paid', sortOnly: true, header: t('openItems.pay.column.paid'), kind: 'amount', value: (i) => (i.paidMinor === 0 ? null : { minor: i.paidMinor, currency: i.currency }), ...(inPlace ? { render: (i: OpenItem) => <PaidCell item={i} /> } : {}) },
    // Only while something is held back: a column of blanks says nothing (S32).
    ...(anyHeld ? [{ key: 'held', sortOnly: true, header: t('openItems.change.held.column'), kind: 'amount' as const, value: (i: OpenItem) => ((i.heldBackMinor ?? 0) === 0 ? null : { minor: i.heldBackMinor as number, currency: i.currency }), ...(inPlace ? { render: (i: OpenItem) => <HeldCell item={i} /> } : {}) }] : []),
    { key: 'open', sortOnly: true, header: t('openItems.column.open'), kind: 'amount', value: (i) => ({ minor: i.openMinor - i.creditedOpenMinor, currency: i.currency }) },
    ...(!paying
      ? []
      : [
          {
            key: 'part',
            header: t('openItems.pay.column.payment'),
            control: true,
            align: 'end' as const,
            render: (i: OpenItem) =>
              i.currency !== selection.currency || !choices.has(i.documentId as string) ? null : (
                <PartField label={t('openItems.pay.part', { number: i.number ?? '' })} minor={parts[i.documentId as string] ?? 0} onType={(text) => onPart(i.documentId as string, text)} onEditing={setEditing} />
              ),
          },
        ]),
    ...(inPlace && !phone ? [{ key: 'more', header: '', control: true, align: 'end' as const, render: (i: OpenItem) => <InvoiceMenu item={i} onOpenInvoice={() => navigate(documentHref(i.documentId ?? ''), { state: back })} /> }] : []),
  ] as TableColumn<OpenItem>[]).filter((c) => (phone ? PHONE_KEEPS.has(c.key) : !(narrow || short ? NARROW_LEAVES : single ? SINGLE_LEAVES : NONE).has(c.key))), [t, selection, parts, choices, notes, paying, one, reminders, narrow, short, single, phone, onToggle, onPart, inPlace, anyHeld, navigate, back]);
  const list = useTableList<OpenItem>({ id: narrow ? 'open-items-file' : 'open-items-invoices', name: t('openItems.pay.invoices'), columns, rows: invoices, rowKey: (i) => i.documentId ?? '', loads: 'all', remember: false });
  // A tick stays on a row the filter hides, and the booking takes it: said here, under the table with the funnel.
  const listed = new Set(list.rows.map((i) => i.documentId));
  const hiddenOf = (ids: readonly string[] | undefined) => (ids ?? []).filter((id) => !listed.has(id)).length;
  const ticked = hiddenOf(selection?.ticked);
  const offered = hiddenOf(suggested);
  return (
    <>
      <DataTable list={list} caption={t('openItems.pay.invoices')} tools={false} />
      {ticked > 0 && <p className="oi-credit t-num">{t('openItems.pay.hiddenTicked', { count: ticked })}</p>}
      {offered > 0 && <p className="oi-credit t-num">{t('openItems.pay.hiddenSuggested', { count: offered })}</p>}
    </>
  );
}

/** One invoice opened by itself has no table: what can be changed on it stands in one line, each value under its name. */
function InvoiceFacts({ item }: { item: OpenItem }) {
  const t = useT();
  const back = useBackHere(t('openItems.title'));
  const navigate = useNavigate();
  if (useChanges() === null) return null;
  const held = (item.heldBackMinor ?? 0) > 0;
  return (
    <dl className="oi-change-customer oi-change-invoice">
      <div><dt>{t('openItems.column.dueDate')}</dt><dd><DueCell item={item} /></dd></div>
      {item.paidMinor !== 0 && <div><dt>{t('openItems.pay.column.paid')}</dt><dd><PaidCell item={item} /></dd></div>}
      {held && <div><dt>{t('openItems.change.held.column')}</dt><dd><HeldCell item={item} /></dd></div>}
      <div><dd><InvoiceMenu item={item} onOpenInvoice={() => navigate(documentHref(item.documentId ?? ''), { state: back })} /></dd></div>
    </dl>
  );
}

/** A credit note no open invoice uses up. It is paid out where payments out are recorded, never here: this page only fills in who and how much. */
function FreeNote({ customerId, of: { item, minor }, base, allowed, lines }: { customerId: string | null; of: CreditNote; base: string; allowed: boolean; lines: boolean }) {
  const t = useT();
  const back = useBackHere(t('openItems.title'));
  const query = new URLSearchParams({ direction: 'outgoing', ...(customerId === null ? {} : { counterparty: customerId }), ...(item.currency === base ? { amount: amountText(minor) } : {}) });
  const label = t('openItems.pay.payOut');
  if (lines) {
    return (
      <RowLine
        what={t('openItems.pay.line.creditNote')}
        detail={<Link className="link-inline" to={documentHref(item.documentId ?? '')} state={back}>{item.number}</Link>}
        date={item.issueDate === null ? null : formatDate(item.issueDate)}
        amount={`${item.currency === base ? '' : `${item.currency} `}${amountText(minor)}`}
        act={allowed ? <Link className="btn btn--secondary" to={`/payments/new?${query.toString()}`}>{label}</Link> : <OffButton label={label} reason={t('openItems.pay.noRight')} lock tall />}
      />
    );
  }
  return (
    <p className="oi-credit">
      <Link className="link-inline" to={documentHref(item.documentId ?? '')} state={back}>{item.number}</Link>
      <span className="t-num">{t('openItems.pay.credit', { amount: `${item.currency === base ? '' : `${item.currency} `}${amountText(minor)}` })}</span>
      {allowed ? <Link className="btn btn--secondary btn--sm" to={`/payments/new?${query.toString()}`}>{label}</Link> : <OffButton label={label} reason={t('openItems.pay.noRight')} lock />}
    </p>
  );
}

/**
 * Money of theirs that lies with us, given to the ticked invoices. It moves no money and posts nothing: the engine says
 * which invoice gets how much (`suggest_payment_matches`), `allocate_payment` writes it under one key per press.
 */
function Credit({ workspaceId, customerId, item, base, allowed, lines, ticked, dueMinor, seen, choice, onAssigned, onClosed, onMoved, onStale }: { workspaceId: string; customerId: string | null; item: OpenItem; base: string; allowed: boolean; lines: boolean; ticked: readonly string[]; dueMinor: number; seen: readonly SeenOpen[]; choice: boolean; onAssigned: (credit: AssignedCredit) => void; onClosed: (closed: Closed[], refused: boolean) => void; onMoved: (moved: Moved[], refused: boolean) => void; onStale: (why?: string) => void }) {
  const t = useT();
  const client = useClient();
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<Err | null>(null);
  const sending = useRef(false);
  /** One key per question; a press after a lost answer asks the same question again and cannot give twice. */
  const held = useRef<{ question: string; key: string } | null>(null);
  const paymentId = item.paymentId as string;
  /** What the press gives, said on it. */
  const givesMinor = Math.min(-item.openMinor, dueMinor);
  const label = ticked.length === 0 ? t('openItems.pay.assign') : t('openItems.pay.assignAmount', { amount: amountText(Math.max(0, givesMinor)) });

  const day = item.issueDate === null ? null : formatDate(item.issueDate);
  const sum = (minor: number) => `${item.currency === base ? '' : `${item.currency} `}${amountText(minor)}`;
  if (item.direction === 'outgoing') {
    if (lines) return <RowLine what={t('openItems.pay.line.refund')} detail={t('openItems.pay.line.unassigned')} date={day} amount={sum(Math.abs(item.openMinor))} act={<Link className="btn btn--secondary" to={allocateHref(paymentId)}>{t('openItems.assignCredit')}</Link>} />;
    return (
      <p className="oi-credit">
        <span className="t-num">{t('openItems.kind.onAccount.refund')} {item.currency === base ? '' : `${item.currency} `}{amountText(Math.abs(item.openMinor))}</span>
        <Link className="btn btn--secondary btn--sm" to={allocateHref(paymentId)}>{t('openItems.assignCredit')}</Link>
      </p>
    );
  }

  const available = -item.openMinor;
  const assign = async () => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setRefused(null);
    const amountMinor = givesMinor;
    const question = JSON.stringify([paymentId, amountMinor, ticked]);
    if (held.current?.question !== question) held.current = { question, key: crypto.randomUUID() };
    const found = await client.call('suggest_payment_matches', { workspaceId, direction: 'incoming', currency: item.currency, amountMinor, documentIds: [...ticked], rest: 'open', ...(customerId === null ? {} : { counterpartyId: customerId }) });
    const allocations = isErr(found.body) ? null : ((found.body.settlement as { allocations?: AllocationRequest[] } | undefined)?.allocations ?? null);
    const response = allocations === null ? found : await client.call('allocate_payment', allocatePaymentRequest({ workspaceId, paymentId, allocations, seenOpen: seen, idempotencyKey: held.current.key }));
    setBusy(false);
    if (isErr(response.body) || allocations === null) {
      sending.current = false;
      const error: Err = isErr(response.body) ? response.body : { ok: false, error: 'invalid_input' };
      const closed = closedOf(error);
      if (closed !== null) {
        onStale(closedWords(t, closed));
        onClosed(closed, true);
        return;
      }
      const changed = movedOf(error);
      if (changed !== null) {
        onMoved(changed, true);
        onStale(changed.some((m) => m.openMinor === 0) ? t('openItems.pay.nothingBooked', { what: movedWords(t, changed) }) : undefined);
        return;
      }
      setRefused(error);
      // It may have been given all the same: the list says so.
      if (error.error === 'transport_error' || error.error === 'idempotency_key_conflict' || response.status >= 500) onStale();
      return;
    }
    // Stays locked: the block goes with its old figures.
    const given = allocations.reduce((n, a) => n + a.amountMinor, 0);
    const after = response.body.after as { owedMinor: number } | undefined;
    onAssigned({ amountMinor: given, currency: item.currency, ...(after === undefined ? {} : { owedAfterMinor: after.owedMinor }) });
  };

  if (lines) {
    /** One word on every button of this kind: what it gives stands in its line. */
    const word = t('openItems.assignCredit');
    const part = ticked.length > 0 && givesMinor > 0 && givesMinor < available;
    return (
      <RowLine
        what={t('openItems.pay.line.credit')}
        detail={part ? t('openItems.pay.line.partOf', { amount: amountText(givesMinor) }) : t('openItems.pay.line.unassigned')}
        date={day}
        amount={sum(available)}
        act={
          !allowed ? (
            <OffButton label={word} reason={t('openItems.pay.noRight')} lock tall />
          ) : !choice ? null : ticked.length === 0 || givesMinor <= 0 ? (
            <OffButton label={word} reason={t('openItems.pay.missing.invoice')} tall />
          ) : (
            <button type="button" className="btn btn--secondary" disabled={busy} aria-busy={busy || undefined} aria-label={t('openItems.pay.assignAmount', { amount: amountText(givesMinor) })} onClick={() => void assign()}>{word}</button>
          )
        }
        below={refused !== null && <PaymentError error={refused} currency={item.currency} />}
      />
    );
  }

  return (
    <div className="oi-credit">
      <span className="t-num">{t('openItems.pay.creditFrom', { amount: `${item.currency === base ? '' : `${item.currency} `}${amountText(available)}`, date: item.issueDate === null ? '' : formatDate(item.issueDate) })}</span>
      {!allowed ? (
        <OffButton label={label} reason={t('openItems.pay.noRight')} lock />
      ) : !choice ? null : ticked.length === 0 ? (
        <OffButton label={label} reason={t('openItems.pay.missing.invoice')} />
      ) : (
        <button type="button" className="btn btn--secondary btn--sm" disabled={busy} aria-busy={busy || undefined} onClick={() => void assign()}>{label}</button>
      )}
      {refused !== null && <PaymentError error={refused} currency={item.currency} />}
    </div>
  );
}

/**
 * The last line of an opened row: where the reminders stand, and the letter. One invoice says its own step; several say
 * the furthest one.
 */
function ReminderLine({ invoices, reminders, onLetter }: { invoices: readonly OpenItem[]; reminders: readonly InvoiceRow[] | undefined; onLetter: (() => void) | undefined }) {
  const t = useT();
  if (invoices.length === 0) return null;
  const states = invoices.map((i) => reminders?.find((r) => r.documentId === i.documentId)?.reminder ?? (i.dunningLevel > 0 ? { level: i.dunningLevel, on: null, drafted: null, next: null } : null));
  /**
   * Which state speaks for several invoices, in the engine's own order (`louder`, src/core/debtors/worklist.ts): a letter
   * that waits to go out before any step sent, then the highest step sent, then a day from which one is due. A state with
   * nothing to say never wins.
   */
  const rank = (r: (typeof states)[number]): number => (r === null ? -1 : r.drafted !== null ? 3000 + r.drafted : r.level > 0 ? 2000 + r.level : r.next !== null ? 1000 : 0);
  const furthest = states.reduce((best, r) => (rank(r) > rank(best) ? r : best), null as (typeof states)[number]);
  if (furthest === null && onLetter === undefined) return null;
  return (
    <RowLine
      what={t('openItems.pay.line.reminder')}
      detail={reminderText(t, furthest) ?? t('openItems.pay.line.noReminder')}
      act={onLetter === undefined ? null : <button type="button" className="btn btn--secondary" onClick={onLetter}>{t('openItems.pay.letter')}</button>}
    />
  );
}

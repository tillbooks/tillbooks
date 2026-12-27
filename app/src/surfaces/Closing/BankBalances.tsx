/**
 * «Bank per 31.12.» of a year (G22 §12, the owner's pick A of 24.12.2026): the point's line, and below it one line per
 * bank account and currency, the books against the bank. A figure is typed where no statement says it, an unclear line is
 * confirmed, and every write has its way back. `closing.bank_check_layout` puts the same lines in the panel beside the page.
 *
 * Equal, different, open and unclear are the engine's words (`bankLines.ts`); this file only shows them and writes one
 * line at a time. The page reads the books again after each write.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';

import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { useHeaderFilter, type HeaderColumn } from '../../components/HeaderFilter';
import { useColumnChoice } from '../../components/TableList';
import { IconButton } from '../../components/IconButton';
import { ChevronRightGlyph, DoneCheckGlyph, HelpGlyph, NotNeededGlyph, OpenRingGlyph, StatusWarnGlyph } from '../../components/icons';
import { LockGlyph } from '../../components/states/glyphs';
import { backState } from '../../components/SurfaceHeader';
import { Tooltip } from '../../components/Tooltip';
import { DockedPanel } from '../../components/workspace/DockedPanel';
import { useUndo } from '../../components/workspace/useUndo';
import { formatDate, useT } from '../../i18n';
import { bookDayOf } from '../../lib/bookDay';
import { CAP, useCan } from '../../lib/capabilities';
import type { Err } from '../../lib/client';
import { usePref } from '../../lib/prefs';
import { groupIban } from '../BankAccounts/model';
import { BANK_TYPED_ITEM_ID, bankFigureExample, knownKey, type BankLineView } from '../Checklists/model';
import type { ItemWrite, StepProps } from './acts';
import { figure, linesOf, POINT, pointOf, readFigure, say, sayAsNow, sayFigure, sayOk, sayProposal, tallyOf } from './bankLines';
import { Difference, pressable, WithReason, type Off } from './parts';
import { useFolded, usePhone } from './usePhone';

const keyOf = (l: BankLineView): string => l.key.replace(' ', ':');
/** What needs a hand first. */
const RANK = ['differs', 'missing', 'unclear', 'confirmed', 'equal'];
const rankOf = (l: BankLineView): number => (l.quiet ? RANK.length : RANK.indexOf(l.status));
/** Up to here every line is on screen: nothing to filter. */
const SHORT = 5;
const CONTROLS = 'a, button, input, label';
const ADD_BANK_ACCOUNT = '/bank-accounts?new=1';

const typed = (ref: string): ItemWrite => ({ verb: 'checklist_item_complete', itemId: BANK_TYPED_ITEM_ID, input: { evidence: { kind: 'signoff', ref } } });

export function BankBalances({ view, step, here, acts, dock }: StepProps) {
  const t = useT();
  const phone = usePhone();
  const folded = useFolded();
  const canManage = useCan(CAP.manageChecklists);
  const [layout] = usePref<string>('closing.bank_check_layout');
  const beside = layout === 'panel';
  const point = pointOf(view);
  const lines = useMemo(() => linesOf(view) ?? [], [view]);
  const tally = tallyOf(lines);
  const skipped = point?.status === 'skipped';
  const met = !skipped && point?.status === 'done';
  /** Nothing is written before the year has ended, nor after it was sealed. */
  const shut = step.state === 'waiting' || (view.lock?.kind === 'hard' && view.lock.reason === 'year_close');
  const off: Off | null = canManage ? null : { reason: t('closing.needsRight', { right: t('closing.right.checklists') }), lock: true };

  // What still waits stands open; where the panel covers the page it waits for a tap.
  const [open, setOpen] = useState(() => !met && !skipped && !(beside && folded));
  const [refused, setRefused] = useState<string | null>(null);
  const pointRef = useRef<HTMLButtonElement | null>(null);
  const root = useRef<HTMLDivElement | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  // --- writing: one after the other, each with its way back ---------------------------------------
  const latest = useRef(acts);
  latest.current = acts;
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const back = useRef<{ write: ItemWrite; focus: string }[]>([]);

  /** The control that was pressed is gone once the line changed: the focus goes to what took its place. */
  const land = (focus: string) =>
    window.requestAnimationFrame(() => {
      if (document.activeElement === null || document.activeElement === document.body) root.current?.querySelector<HTMLElement>(`[data-focus="${focus}"]`)?.focus({ preventScroll: true });
    });
  const words = (error: Err, line: BankLineView | null): string => {
    const key = `checklists.bankRefusal.${error.error}`;
    return knownKey(key) ? t(key, { example: line === null ? '' : bankFigureExample([line]) }) : t('checklists.error.refused', { code: error.error });
  };
  const send = (write: ItemWrite, line: BankLineView | null): Promise<boolean> => {
    const mine = queue.current.then(() => latest.current.write(write));
    queue.current = mine.catch(() => undefined);
    return mine.then((error) => {
      if (live.current) setRefused(error === null ? null : words(error, line));
      return error === null;
    });
  };
  const toast = useUndo({
    canUndo: () => back.current.length > 0 && !shut,
    undo: () => {
      const last = back.current.pop();
      if (last !== undefined) void send(last.write, null).then((done) => done && land(last.focus));
    },
  });
  const act = async (write: ItemWrite, undo: ItemWrite, said: string, focus: { next?: string; back: string }, line: BankLineView | null = null): Promise<boolean> => {
    const done = await send(write, line);
    if (!done || !live.current) return done;
    back.current.push({ write: undo, focus: focus.back });
    toast.say(t(`closing.balances.said.${said}`), true);
    if (focus.next !== undefined) land(focus.next);
    return true;
  };
  const save = (l: BankLineView, minor: number | null) => {
    const takes = minor !== null && minor === l.proposal?.minor && l.bankMinor === null;
    const field = `field:${keyOf(l)}`;
    return act(typed(takes ? sayProposal(l, minor) : sayFigure(l, minor)), typed(sayAsNow(l)), 'saved', takes ? { next: field, back: field } : { back: field }, l);
  };
  const confirm = (l: BankLineView) => void act(typed(sayOk(l)), typed(say(l, 'open')), 'confirmed', { next: `back:${keyOf(l)}`, back: `ok:${keyOf(l)}` }, l);
  const takeBack = (l: BankLineView) => void act(typed(say(l, 'open')), typed(sayOk(l)), 'takenBack', { next: `ok:${keyOf(l)}`, back: `back:${keyOf(l)}` }, l);
  const skip: ItemWrite = { verb: 'checklist_item_skip', itemId: POINT, input: {} };
  const reopen: ItemWrite = { verb: 'checklist_item_reopen', itemId: POINT, input: {} };

  // --- the panel beside the page ------------------------------------------------------------------
  const inPanel = open && beside && dock !== null;
  /** Pressed, not just there when the page came up: only then the focus goes along (the panel takes it by itself). */
  const pressed = useRef(false);
  useEffect(() => {
    if (!inPanel) return;
    const panel = root.current?.closest('.wsp-panel');
    if (pressed.current) (panel?.querySelector<HTMLElement>('[data-stop]') ?? panel?.querySelector<HTMLElement>('button'))?.focus({ preventScroll: true });
    else if (panel?.contains(document.activeElement) === true) (document.activeElement as HTMLElement).blur();
  }, [inPanel]);
  const close = useCallback(() => {
    setOpen(false);
    window.requestAnimationFrame(() => pointRef.current?.focus({ preventScroll: true }));
  }, []);

  /** The book has no line to compare: the point stays open and names the way out. */
  const none = !skipped && !met && lines.length === 0;
  const state = skipped
    ? t('closing.balances.point.skipped')
    : none
      ? t('closing.balances.point.none')
      : tally.differs > 0
      ? t(tally.differs === 1 ? 'closing.balances.point.differsOne' : 'closing.balances.point.differs', { count: tally.differs })
      : tally.missing + tally.unclear > 0
        ? t('closing.balances.point.open', { count: tally.missing + tally.unclear, total: tally.total })
        : t('closing.balances.point.met');

  const body = (
    <div ref={root} className="clo-bank" data-shut={shut ? '' : undefined}>
      {!skipped && lines.length > 0 && <BankLines lines={lines} view={view} narrow={phone || beside} off={off} shut={shut} here={here} onSave={save} onConfirm={confirm} onTakeBack={takeBack} />}
      {refused !== null && (
        <p role="alert" className="clo-refused">
          {refused}
        </p>
      )}
      {!shut && (
        <div className="clo-bank__acts">
          {none && (
            <Link className="btn btn--secondary btn--sm" to={ADD_BANK_ACCOUNT} state={backState(here, t('closing.title'))}>
              {t('closing.balances.add')}
            </Link>
          )}
          <WithReason off={off}>
            <button
              {...pressable(off, acts.working, () => void (skipped ? act(reopen, skip, 'reopened', { next: 'skip', back: 'reopen' }) : act(skip, reopen, 'skipped', { next: 'reopen', back: 'skip' })))}
              className={skipped ? 'btn btn--secondary btn--sm' : 'btn btn--ghost btn--sm clo-bank__quiet'}
              data-focus={skipped ? 'reopen' : 'skip'}
            >
              {off !== null && <LockGlyph size={16} />}
              {t(skipped ? 'closing.balances.reopen' : 'closing.balances.skip')}
            </button>
          </WithReason>
        </div>
      )}
    </div>
  );

  return (
    <>
      <div className="clo-point" data-beside={beside && open ? '' : undefined}>
        <button ref={pointRef} type="button" className="clo-point__head" aria-expanded={open} onClick={() => {
            pressed.current = true;
            if (open && beside) close();
            else setOpen((x) => !x);
          }}>
          {skipped ? <NotNeededGlyph size={16} className="clo-dim" /> : met ? <DoneCheckGlyph size={16} className="clo-ok" /> : <OpenRingGlyph size={16} className="clo-dim" />}
          <span className="clo-point__name">{t(`checklists.item.${POINT}`)}</span>
          <span className={tally.differs > 0 && !skipped ? 'clo-point__state clo-warn' : met || skipped ? 'clo-point__state clo-dim' : 'clo-point__state'}>
            {tally.differs > 0 && !skipped && <StatusWarnGlyph size={14} />}
            {state}
          </span>
          <ChevronRightGlyph size={16} className="clo-point__chev" />
        </button>
        {open && !beside && body}
      </div>
      {inPanel &&
        createPortal(
          <DockedPanel title={t('closing.balances.panel', { date: formatDate(view.periodEnd) })} onClose={close}>
            {body}
          </DockedPanel>,
          dock,
        )}
      {toast.line}
    </>
  );
}

interface LinesProps {
  lines: readonly BankLineView[];
  view: StepProps['view'];
  narrow: boolean;
  off: Off | null;
  shut: boolean;
  here: string;
  onSave: (line: BankLineView, minor: number | null) => Promise<boolean>;
  onConfirm: (line: BankLineView) => void;
  onTakeBack: (line: BankLineView) => void;
}

function BankLines({ lines, view, narrow: asked, off, shut, here, onSave, onConfirm, onTakeBack }: LinesProps) {
  const t = useT();
  const box = useRef<HTMLDivElement | null>(null);
  /** The columns do not fit beside each other: a small window beside the menu has less room than a tablet. */
  const [tight, setTight] = useState(false);
  /** What they last needed. A line that got shorter does not turn the table around under the hand. */
  const need = useRef(0);
  /** One IBAN does not fit: none is shown, and each bank says its own on hover, so the lines stay alike. */
  const [short, setShort] = useState(false);
  const narrow = asked || tight;
  const day = formatDate(view.periodEnd);

  useLayoutEffect(() => {
    const el = box.current;
    if (el === null) return undefined;
    const measure = () => {
      // Inside the border of the wide form, which the narrow one has not: the room is the same in both.
      const width = el.offsetWidth - 2;
      const table = el.querySelector('table');
      if (width <= 0 || table === null || asked) return;
      if (tight) {
        if (width >= need.current) setTight(false);
        return;
      }
      el.removeAttribute('data-short');
      el.removeAttribute('data-dense');
      const cut = [...el.querySelectorAll<HTMLElement>('.clo-bank__iban')].some((iban) => {
        const cell = iban.closest('.clo-bank__name');
        return cell !== null && iban.getBoundingClientRect().left + iban.scrollWidth > cell.getBoundingClientRect().right;
      });
      if (cut) el.setAttribute('data-short', '');
      setShort(cut);
      if (table.offsetWidth > width) el.setAttribute('data-dense', '');
      if (table.offsetWidth > width) {
        need.current = table.offsetWidth;
        setTight(true);
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    const table = el.querySelector('table');
    if (table !== null) observer.observe(table);
    return () => observer.disconnect();
  }, [asked, tight, lines]);

  const word = (l: BankLineView): string => t(`closing.balances.line.${l.quiet ? 'quiet' : l.status}`);
  const difference = (l: BankLineView): number => (l.quiet || l.booksMinor === null || l.bankMinor === null ? 0 : l.bankMinor - l.booksMinor);
  const amount = (l: BankLineView, minor: number | null) => (minor === null ? null : { minor, currency: l.currency });
  const differs = lines.some((l) => difference(l) !== 0);
  const heads: HeaderColumn<BankLineView>[] = [
    { key: 'account', label: t('closing.balances.col.account'), kind: 'account', value: (l) => ({ number: l.account, name: l.name }), filterable: false },
    { key: 'currency', label: t('closing.balances.col.currency'), kind: 'text', value: (l) => l.currency, filterable: false },
    { key: 'books', label: t('closing.balances.col.books'), kind: 'amount', value: (l) => amount(l, l.booksMinor), align: 'end', filterable: false },
    { key: 'bank', label: t('closing.balances.col.bank'), kind: 'amount', value: (l) => amount(l, l.bankMinor), align: 'end', filterable: false },
    ...(differs ? [{ key: 'difference', label: t('closing.balances.col.difference'), kind: 'amount' as const, value: (l: BankLineView) => amount(l, difference(l)), align: 'end' as const, filterable: false }] : []),
    { key: 'state', label: t('closing.balances.col.state'), kind: 'text', value: word },
  ];
  // What is typed and confirmed here stays: the bank's figure and its state.
  const chosen = useColumnChoice({ id: 'closing-bank-balances', name: t(`checklists.item.${POINT}`), columns: heads, rowNames: ['account', 'bank', 'state'], off: narrow });
  const head = useHeaderFilter(lines, chosen.of(heads), { id: 'closing-bank', clears: chosen.has, sortOnly: narrow || lines.length <= SHORT, remember: false });
  const sort = head.view.state.sort;
  // The states sort by what needs a hand, not by their first letter.
  const rows = sort?.key === 'state' ? [...head.rows].sort((a, b) => (rankOf(a) - rankOf(b)) * (sort.dir === 'asc' ? 1 : -1)) : head.rows;

  const nameOf = (l: BankLineView): string => `${l.account} ${l.name}`;
  /** No statement says it, so a person does. */
  const typable = (l: BankLineView): boolean => !shut && !l.quiet && l.from !== 'statement';

  const bankCell = (l: BankLineView): ReactNode => {
    if (l.quiet) return null;
    const label = t('closing.balances.field', { account: nameOf(l), currency: l.currency });
    if (typable(l) && off !== null) {
      return (
        <Tooltip content={off.reason}>
          <span className="clo-bank__field" data-off="" role="group" tabIndex={0} aria-label={label}>
            <span className="clo-bank__unit">{l.currency}</span>
            <span className="clo-bank__held">{l.bankMinor === null ? '' : figure(l.bankMinor, l.currency)}</span>
            <LockGlyph size={14} />
          </span>
        </Tooltip>
      );
    }
    const lapsed = l.bankMinor === null ? l.proposal : null;
    if (typable(l) && lapsed !== null) {
      return (
        <span className="clo-bank__two">
          <BankField line={l} label={label} onSave={(minor) => onSave(l, minor)} />
          <Tooltip content={lapsed.day !== null ? t('closing.balances.lapsedStatement', { date: formatDate(lapsed.day) }) : t('closing.balances.lapsed', { date: lapsed.at === null ? '' : formatDate(bookDayOf(lapsed.at)) })}>
            <button type="button" className="clo-bank__take link-inline" aria-label={`${t('closing.balances.take')}, ${nameOf(l)}, ${l.currency}`} onClick={() => void onSave(l, lapsed.minor)}>
              {t('closing.balances.take')}
            </button>
          </Tooltip>
        </span>
      );
    }
    if (typable(l)) return <BankField line={l} label={label} onSave={(minor) => onSave(l, minor)} />;
    if (l.bankMinor === null) return null;
    if (l.typedMinor === null) return <span className="clo-bank__plain">{figure(l.bankMinor, l.currency)}</span>;
    return (
      <span className="clo-bank__two clo-bank__plain">
        <span>{figure(l.bankMinor, l.currency)}</span>
        <span className="clo-bank__small">{t('closing.balances.typed', { amount: figure(l.typedMinor, l.currency) })}</span>
      </span>
    );
  };

  /** Where a difference is fixed: the bank account's lines not booked yet, up to the balance day. */
  const bankPage = (l: BankLineView): string => `/bank?tab=open${l.banks.length === 1 ? `&account=${encodeURIComponent(l.banks[0]?.bankAccountId ?? '')}` : ''}&to=${view.periodEnd}`;
  const plain = (glyph: ReactNode, l: BankLineView): ReactNode => (
    <span className="clo-bank__word">
      {glyph}
      {word(l)}
    </span>
  );

  /** An open line with what to know before typing behind its «?». */
  const hinted = (l: BankLineView, glyph: ReactNode, className = 'clo-bank__word'): ReactNode => {
    if (l.hint === null) return <span className={className}>{glyph}{word(l)}</span>;
    return (
      <Tooltip content={t(`closing.balances.hint.${l.hint}`)}>
        <span className={className} tabIndex={0}>
          {glyph}
          {word(l)}
          <HelpGlyph size={14} className="clo-dim" />
        </span>
      </Tooltip>
    );
  };

  const stateCell = (l: BankLineView): ReactNode => {
    if (l.quiet) return plain(null, l);
    if (l.status === 'equal') return plain(<DoneCheckGlyph size={16} className="clo-ok" />, l);
    if (l.status === 'missing') return hinted(l, <OpenRingGlyph size={16} className="clo-dim" />);
    if (l.status === 'differs') {
      if (l.openBankLines === 0) return hinted(l, <StatusWarnGlyph size={14} />, 'clo-bank__word clo-warn');
      return (
        <Tooltip content={t('closing.balances.openLines', { date: day })}>
          <Link className="clo-bank__door" to={bankPage(l)} state={backState(here, t('closing.title'))}>
            <StatusWarnGlyph size={14} />
            {word(l)}
            <ChevronRightGlyph size={14} />
          </Link>
        </Tooltip>
      );
    }
    if (l.status === 'unclear') {
      return (
        <>
          <Tooltip content={t('closing.balances.unreadable', { currency: l.currency })}>
            <span className="clo-bank__word" tabIndex={0}>
              <HelpGlyph size={16} className="clo-warn" />
              {word(l)}
            </span>
          </Tooltip>
          {!shut && l.bankMinor !== null && (
            <WithReason off={off}>
              <button {...pressable(off, false, () => onConfirm(l))} className="btn btn--secondary btn--sm clo-bank__ok" data-focus={`ok:${keyOf(l)}`} data-stop={off === null ? '' : undefined} aria-label={`${t('closing.balances.confirm')}, ${nameOf(l)}, ${l.currency}`}>
                {off !== null && <LockGlyph size={16} />}
                {t('closing.balances.confirm')}
              </button>
            </WithReason>
          )}
        </>
      );
    }
    const who = l.by === null ? '' : l.by.kind === 'member' && l.by.name !== null ? l.by.name : t(`closing.who.${l.by.kind}`);
    return (
      <>
        <span className="clo-bank__two">
          {plain(<DoneCheckGlyph size={16} className="clo-ok" />, l)}
          <span className="clo-bank__small">{[l.at === null ? '' : formatDate(bookDayOf(l.at)), who].filter((x) => x !== '').join(' · ')}</span>
        </span>
        {!shut && off === null && <IconButton icon="restore" small name={t('closing.balances.takeBack')} context={nameOf(l)} data-focus={`back:${keyOf(l)}`} onClick={() => onTakeBack(l)} />}
      </>
    );
  };

  const nameCell = (l: BankLineView): ReactNode => {
    const banks = [...new Set(l.banks.map((b) => b.name))].join(', ');
    const ibans = l.banks.flatMap((b) => (b.iban === null ? [] : [groupIban(b.iban)])).join(', ');
    const bank = <span className="clo-bank__bank" tabIndex={short && !narrow && ibans !== '' ? 0 : undefined}>{banks}</span>;
    return (
      <span className="clo-bank__name">
        <span className="t-num">{l.account}</span>
        <span className="clo-bank__title">{l.name}</span>
        {(narrow || !chosen.has('currency')) && <span className="clo-bank__unit">{l.currency}</span>}
        <span className="clo-bank__sub">
          {short && !narrow && ibans !== '' ? <Tooltip content={ibans}>{bank}</Tooltip> : bank}
          {l.hint === 'link' && !shut && (
            <Link className="link-inline" to={ADD_BANK_ACCOUNT} state={backState(here, t('closing.title'))}>
              {t('closing.balances.link')}
            </Link>
          )}
          {ibans !== '' && <span className="clo-bank__iban">{` · ${ibans}`}</span>}
        </span>
      </span>
    );
  };

  const columns: DataTableColumn<BankLineView>[] = [
    { key: 'account', header: t('closing.balances.col.account'), rowHeader: true, fill: true, render: nameCell },
    { key: 'currency', header: t('closing.balances.col.currency'), render: (l) => <span className="clo-bank__unit">{l.currency}</span> },
    { key: 'books', header: t('closing.balances.col.books'), numeric: true, render: (l) => (l.booksMinor === null ? null : figure(l.booksMinor, l.currency)) },
    { key: 'bank', header: t('closing.balances.col.bank'), numeric: true, control: true, render: bankCell },
    ...(differs ? [{ key: 'difference', header: t('closing.balances.col.difference'), numeric: true, render: (l: BankLineView) => (difference(l) === 0 ? null : <Difference minor={difference(l)} currency={l.currency} showCurrency={false} />) }] : []),
    { key: 'state', header: t('closing.balances.col.state'), control: true, render: (l) => <span className="clo-bank__state">{stateCell(l)}</span> },
  ];

  /** The whole line leads where its «weicht ab» does; what stands in it keeps its own click. */
  const follow = (e: MouseEvent<HTMLDivElement>) => {
    const target = e.target as Element;
    if (target.closest(CONTROLS) !== null || (window.getSelection?.()?.toString() ?? '') !== '') return;
    target.closest('tr')?.querySelector<HTMLAnchorElement>('a.clo-bank__door')?.click();
  };
  /** Enter goes on to what waits next: the next field, or the next line to confirm. */
  const next = (e: KeyboardEvent<HTMLDivElement>) => {
    const from = e.target as HTMLElement;
    if (e.key !== 'Enter' || !(from instanceof HTMLInputElement) || !from.hasAttribute('data-stop')) return;
    e.preventDefault();
    if (from.getAttribute('aria-invalid') === 'true') return;
    const stops = [...(box.current?.querySelectorAll<HTMLElement>('[data-stop]') ?? [])];
    const to = stops[stops.indexOf(from) + 1];
    if (to === undefined) from.blur();
    else to.focus({ preventScroll: true });
  };

  return (
    <div ref={box} className={narrow ? 'clo-records clo-bank__lines clo-bank__lines--narrow' : 'clo-records clo-bank__lines'} data-differs={differs ? '' : undefined} onClick={follow} onKeyDown={next}>
      <DataTable<BankLineView> columns={chosen.of(columns)} rows={rows} rowKey={keyOf} caption={t(`checklists.item.${POINT}`)} headerFilter={head.view} tableId="closing-bank" rowClassName={(l) => (l.quiet ? 'clo-bank__row--quiet' : undefined)} />
    </div>
  );
}

function BankField({ line, label, onSave }: { line: BankLineView; label: string; onSave: (minor: number | null) => Promise<boolean> }) {
  const t = useT();
  const text = (minor: number | null): string => (minor === null ? '' : figure(minor, line.currency));
  /** What stands in the field: the figure on file, else the one that waits to be said again. */
  const standing = line.bankMinor ?? line.proposal?.minor ?? null;
  const [raw, setRaw] = useState(() => text(standing));
  const [bad, setBad] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  /** The last figure that is stored or on its way. */
  const sent = useRef(standing);
  /** Enter takes a proposal over; passing through the field does not. */
  const taken = useRef(false);
  const shown = useRef(raw);
  shown.current = raw;
  const settle = (minor: number | null) => {
    sent.current = minor;
    setRaw(text(minor));
    setBad(false);
  };
  // What the books answer replaces the text, unless the person is already typing the next figure.
  useEffect(() => {
    if (document.activeElement === input.current && shown.current !== text(sent.current)) sent.current = standing;
    else settle(standing);
  }, [standing]);

  const commit = () => {
    const minor = raw.trim() === '' ? null : readFigure(raw, line.currency);
    if (minor === null && raw.trim() !== '') return setBad(true);
    const same = minor === sent.current && !(taken.current && line.bankMinor === null && minor !== null);
    taken.current = false;
    if (same) return settle(minor);
    settle(minor);
    // Refused: what was typed stays to be corrected, and the same figure may be sent again.
    void onSave(minor).then((done) => {
      if (!done) sent.current = standing;
    });
  };
  const key = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      // Read here too: the line's own Enter moves on only from a figure that can be read.
      const reads = raw.trim() === '' || readFigure(raw, line.currency) !== null;
      if (!reads) {
        e.preventDefault();
        e.stopPropagation();
        setBad(true);
      } else taken.current = true;
    }
    if (e.key === 'Escape' && (bad || raw !== text(sent.current))) {
      // Restores the figure; the panel around it stays open.
      e.preventDefault();
      e.stopPropagation();
      settle(sent.current);
    }
  };
  return (
    <label className="clo-bank__field" data-bad={bad ? '' : undefined}>
      <span className="clo-bank__unit" aria-hidden="true">
        {line.currency}
      </span>
      <input
        ref={input}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        aria-label={label}
        aria-invalid={bad ? true : undefined}
        aria-describedby={bad ? `${line.account}-${line.currency}-bad` : undefined}
        data-stop=""
        data-focus={`field:${keyOf(line)}`}
        value={raw}
        onChange={(e) => {
          setRaw(e.target.value);
          setBad(false);
        }}
        onBlur={commit}
        onKeyDown={key}
      />
      {bad && (
        <span id={`${line.account}-${line.currency}-bad`} role="alert" className="clo-bank__bad">
          {t('closing.balances.bad')}
        </span>
      )}
    </label>
  );
}

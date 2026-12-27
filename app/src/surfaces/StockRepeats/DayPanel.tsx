/**
 * One day of a repeat, opened (the owner's pick «Fällige Tage», 25.12.2026; the same in all three forms). It stands on the
 * columns of the list: item, lot, what lies there, what is planned, what to book. A day still open has a quantity per line
 * (0 leaves the line out), the date and «Auslassen» and «Buchen»; a booked day what moved and «Zurücknehmen»; a skipped one
 * «Wieder anbieten». What an agent proposes stands at the quantity it would change, with «Ablehnen» and «Annehmen und buchen».
 *
 * More than what lies there is said at the line before anybody books, and one press takes what is there. A refusal stands at
 * the field that stops it, with the way on in one press where the engine names one.
 *
 * The page adds nothing up and books nothing by itself: every act is one call, made by the page (`onAct`), and the engine
 * decides. What lies there and what has left since is `stock_repeat_list` with `on`, read when the day opens.
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { formatDate, formatMoney, useI18n, useT } from '../../i18n';
import { plainNumber } from '../../lib/plainNumber';
import { DateField } from '../../components/DateField';
import { IconButton } from '../../components/IconButton';
import { Select } from '../../components/Select';
import { Tooltip } from '../../components/Tooltip';
import { DashGlyph, DoneCheckGlyph, VOCABULARY, WarnTriangleGlyph } from '../../components/icons';
import { LockGlyph } from '../../components/states/glyphs';
import { refusalText } from '../../components/states';
import { parseStockQty } from '../../lib/stockInput';
import { parseDayFacts, type DayFacts, type DayRow, type GoneMove, type Proposal } from './repeats';

const AgentGlyph = VOCABULARY.agent.glyph;

export interface ItemFacts {
  unit: string | null;
  /** `lot`, `serial` or both, as the engine names the tracking; null for an item without. */
  tracking: string | null;
}

/** What can be done with a day. The page maps each to its verb and to its words, taken and refused. */
export type DayAct = 'booked' | 'skipped' | 'back' | 'again';

/** How much room the list has: all columns, the narrow ones, or the phone's two lines. */
export type Size = 'wide' | 'mid' | 'phone';

interface Part {
  qty: string;
  lotId: string;
  /** The piece an agent's proposal names; a person cannot pick one here yet. */
  serialId?: string;
}
/** «Kühlraum» says that it is a place; «Filiale Bern» does not, and is called one. */
export const saysWhatItIs = (place: string): boolean => /(lager|raum|lokal|keller|laden|depot|magazin|regal)$/i.test(place);

type Draft = Record<string, Part[]>;

const hasLots = (facts: ItemFacts | undefined): boolean => facts?.tracking?.includes('lot') === true;
const hasSerials = (facts: ItemFacts | undefined): boolean => facts?.tracking?.includes('serial') === true;
/** An emptied field books nothing, like a 0. */
const qtyOf = (p: Part): number | null => (p.qty.trim() === '' ? 0 : parseStockQty(p.qty));
const sameParts = (a: readonly Part[], b: readonly Part[]): boolean => a.length === b.length && a.every((p, i) => p.lotId === b[i]!.lotId && qtyOf(p) === qtyOf(b[i]!));

/** An act that needs a right the person lacks: it stays where it is, with a padlock and the cause on hover and focus. */
export function Locked({ label, reason }: { label: string; reason: string }) {
  return (
    <Tooltip content={reason}>
      <button type="button" className="btn stock-repeats__locked" aria-disabled="true">
        <LockGlyph size={16} />
        {label}
      </button>
    </Tooltip>
  );
}

/** What stops or warns, with the way on when there is one. `hard`: the engine or the field says no. */
export function Fix({ hard = false, onPress, children }: { hard?: boolean; onPress?: () => void; children: ReactNode }) {
  const inside = (
    <>
      <WarnTriangleGlyph size={16} aria-hidden="true" />
      <span>{children}</span>
    </>
  );
  const look = `stock-repeats__fix${hard ? ' is-hard' : ''}`;
  return (
    <div className="stock-repeats__say" role={hard ? 'alert' : undefined}>
      {onPress === undefined ? (
        <span className={look}>{inside}</span>
      ) : (
        <button type="button" className={look} onClick={onPress}>
          {inside}
        </button>
      )}
    </div>
  );
}

export interface DayPanelProps {
  row: DayRow;
  size: Size;
  today: string;
  items: ReadonlyMap<string, ItemFacts>;
  canWrite: boolean;
  /** May approve what an agent proposes. */
  canDecide: boolean;
  /** May cancel a delivery note. */
  canCancel: boolean;
  /** May take back what a day booked. */
  canTakeBack: boolean;
  proposal: Proposal | null;
  /** A call for this day is under way (held by the page). */
  busy: boolean;
  /** What the engine last refused for this day (held by the page, so it outlives this row). */
  refusal: Err | null;
  /** Moves with every reading of the page: what lies there is read again. */
  readNo: number;
  onAct: (row: DayRow, act: DayAct, input: Record<string, unknown>) => void;
  /** `instead`: the person changed the rest of the day, so it is booked as it stands and the proposal is closed. */
  onDecide: (row: DayRow, proposal: Proposal, yes: boolean, instead?: Record<string, unknown>) => void;
  /** Brings back goods that have left since. */
  onReturn: (row: DayRow, move: GoneMove) => void;
  /** Somebody changed what was refused: the refusal no longer describes the screen. */
  onClearRefusal: (row: DayRow) => void;
  onEdit: () => void;
}

export function DayPanel({ row, size, today, items, canWrite, canDecide, canCancel, canTakeBack, proposal, busy, refusal, readNo, onAct, onDecide, onReturn, onClearRefusal, onEdit }: DayPanelProps) {
  const t = useT();
  const { locale } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { repeat, on } = row;
  const open = row.status === 'due' || row.status === 'next';
  const receipt = repeat.kind === 'receipt';
  const dateId = useId();
  const phone = size === 'phone';

  /** What stands in the fields at first: the plan, or what the agent proposes where it names the item. */
  const first = useMemo<Draft>(
    () =>
      Object.fromEntries(
        repeat.lines.map((l) => {
          const named = proposal?.lines.filter((p) => p.itemId === l.itemId) ?? [];
          return [l.itemId, named.length === 0 ? [{ qty: String(l.qty), lotId: '' }] : named.map((p) => ({ qty: String(p.qty ?? l.qty), lotId: p.lotId ?? '', ...(p.serialId === null ? {} : { serialId: p.serialId }) }))];
        }),
      ),
    [repeat.lines, proposal],
  );
  const [draft, setDraft] = useState<Draft>(first);
  // A day still to come is booked on a day somebody names: today stands there (the engine refuses it otherwise).
  const firstDate = proposal?.effectiveDate ?? (row.status === 'next' ? today : on);
  const [date, setDate] = useState<string | null>(firstDate);
  const [facts, setFacts] = useState<DayFacts | null>(null);
  const [showGone, setShowGone] = useState(false);
  /** «Buchen» was pressed with nothing to book, or without the lot of an item. */
  const [stopped, setStopped] = useState<'nothing' | 'lot' | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (workspaceId === null) return;
    void client.call('stock_repeat_list', { workspaceId, repeatId: repeat.id, on }).then((res) => {
      if (alive.current && !isErr(res.body)) setFacts(parseDayFacts(res.body));
    });
  }, [client, workspaceId, repeat.id, on, readNo]);

  const unitOf = (itemId: string): string => items.get(itemId)?.unit ?? '';
  const withUnit = (qty: number, itemId: string): string => `${plainNumber(qty)} ${unitOf(itemId)}`.trim();
  /** «Im Kühlraum», and «Am Lagerort Filiale Bern» where the name does not say what it is. */
  const at = (name: string): string => t(saysWhatItIs(name) ? 'stockRepeats.day.in' : 'stockRepeats.day.at', { place: name });
  const shelfOf = (itemId: string) => facts?.shelf.find((s) => s.itemId === itemId);

  const changed = () => {
    setStopped(null);
    onClearRefusal(row);
  };
  const setPart = (itemId: string, index: number, change: Partial<Part>) => {
    changed();
    setDraft((now) => ({ ...now, [itemId]: (now[itemId] ?? []).map((p, i) => (i === index ? { ...p, ...change } : p)) }));
  };

  const parts = (itemId: string): Part[] => draft[itemId] ?? [];
  const wrong = (p: Part): boolean => qtyOf(p) === null;
  const lotMissing = (itemId: string, p: Part): boolean => hasLots(items.get(itemId)) && (qtyOf(p) ?? 0) > 0 && p.lotId === '';
  const anyWrong = repeat.lines.some((l) => parts(l.itemId).some(wrong));
  const allZero = repeat.lines.every((l) => parts(l.itemId).every((p) => qtyOf(p) === 0));

  /** Every act goes to the page, which owns the call, its answer and the words for it (also when this row has closed). */
  const send = (act: DayAct, input: Record<string, unknown>) => {
    if (!busy) onAct(row, act, input);
  };

  /** What «Buchen» sends, or null with the reason at its field. */
  const asked = (): Record<string, unknown> | null => {
    if (anyWrong || date === null) return null;
    if (allZero) {
      setStopped('nothing');
      return null;
    }
    // Of an item that arrives the engine says whether a lot is due; of one that leaves it is asked for here.
    if (!receipt && repeat.lines.some((l) => parts(l.itemId).some((p) => lotMissing(l.itemId, p)))) {
      setStopped('lot');
      return null;
    }
    const lines = repeat.lines.flatMap((l) => {
      const above = parts(l.itemId).filter((p) => (qtyOf(p) ?? 0) > 0);
      // 0 leaves the item out, and the engine takes that as ONE line saying 0; of several lots, a 0 is simply not sent.
      if (above.length === 0) return [{ itemId: l.itemId, qty: 0 }];
      return above.map((p) => ({ itemId: l.itemId, qty: qtyOf(p) ?? 0, ...(p.lotId === '' ? {} : { lotId: p.lotId }), ...(p.serialId === undefined ? {} : { serialId: p.serialId }) }));
    });
    // The day in the date field is always sent: left out, the engine picks the day itself (after a take-back, a later one).
    return { lines, effectiveDate: date };
  };
  const book = () => {
    const input = asked();
    if (input !== null) send('booked', input);
  };

  const code = refusal?.error ?? null;
  const refusedItem = typeof refusal?.itemId === 'string' ? refusal.itemId : null;
  const available = typeof refusal?.available === 'number' ? refusal.available : null;
  // The day the engine names as the way on: the next open day of a locked period, or the day a booking was taken back.
  const nextOpen = typeof refusal?.nextOpenDate === 'string' ? refusal.nextOpenDate : typeof refusal?.takenBackOn === 'string' ? refusal.takenBackOn : null;
  const atLine = code === 'insufficient_stock' || code === 'lot_required' || code === 'serial_required' || code === 'invalid_qty';
  const atDate = code === 'period_locked' || code === 'stock_repeat_not_due' || (code === 'invalid_input' && refusal?.field === 'effectiveDate');
  const refusedHere = (itemId: string): boolean => refusal !== null && atLine && (refusedItem === null ? repeat.lines[0]?.itemId === itemId : refusedItem === itemId);

  const elsewhere =
    refusal !== null && (!open || (!atLine && !atDate)) ? (
      <Fix hard>
        {code === 'invalid_transition' && refusal.reason === 'corrected by hand' ? t('stockRepeats.day.byHand') : code === 'stock_repeat_booked' ? t('stockRepeats.day.already') : refusalText(t, refusal, { own: 'stockRepeats.errors' })}
      </Fix>
    ) : null;

  /** Under the name: what one costs, and on a line of its own what is planned. */
  const under = (cost: string | null, planned: string) =>
    cost === null ? (
      planned
    ) : (
      <>
        {cost}
        <br />
        {planned}
      </>
    );
  /** One line on the list's columns; on the phone the name and what belongs to it left, the quantity right. */
  const line = (key: string, name: ReactNode, small: ReactNode, lot: ReactNode, there: ReactNode, planned: ReactNode, qty: ReactNode) =>
    phone ? (
      <div key={key} className="stock-repeats__line">
        <span className="stock-repeats__item">
          {name}
          {small !== null && <small>{small}</small>}
          {lot !== null && <span className="stock-repeats__lot">{lot}</span>}
        </span>
        <span className="stock-repeats__right t-num">{qty}</span>
      </div>
    ) : (
      <div key={key} className="stock-repeats__line">
        <span />
        <span className="stock-repeats__item">
          {name}
          {small !== null && <small>{small}</small>}
        </span>
        <span className="stock-repeats__lot">{lot}</span>
        <span className="stock-repeats__right t-num">{there}</span>
        {size === 'wide' && <span className="stock-repeats__right t-num">{planned}</span>}
        <span className="stock-repeats__right t-num">{qty}</span>
      </div>
    );

  const noRight = t('stockRepeats.day.noRight');
  const act = (label: string, look: string, onPress: () => void, may: boolean, reason: string) =>
    may ? (
      <button type="button" className={`btn ${look}`} disabled={busy} onClick={onPress}>
        {label}
      </button>
    ) : (
      <Locked label={label} reason={reason} />
    );

  if (!open) {
    const handled = row.handled;
    // Only what holds the take-back up: the item that is missing, and its lot.
    const refusedLot = typeof refusal?.lotId === 'string' ? refusal.lotId : null;
    const missed = (g: GoneMove): boolean => (refusedItem === null || g.itemId === refusedItem) && (refusedLot === null || g.lotId === refusedLot);
    const gone = (facts?.gone ?? []).filter(missed);
    const others = (facts?.gone.length ?? 0) - gone.length;
    /** One act brings back all that left with it: a note may name the item twice. */
    const backWith = (g: GoneMove): number => gone.reduce((n, o) => (JSON.stringify(o.undo) === JSON.stringify(g.undo) ? n + o.qty : n), 0);
    const moved = (g: GoneMove): ReactNode => {
      if (g.undo?.act !== 'delivery_note_reverse') return g.name ?? t('stockRepeats.day.move');
      const [before = '', after = ''] = t('stockRepeats.day.note', { number: '\n' }).split('\n');
      return (
        <>
          {before}
          <span className="stock-repeats__number t-num">{g.name ?? ''}</span>
          {after}
        </>
      );
    };
    return (
      <div className="stock-repeats__day" data-status={row.status} data-size={size}>
        {row.status === 'booked' &&
          handled?.booked.map((b) => line(b.itemId, b.itemName, null, b.lots.length === 0 ? null : <span className="t-num">{b.lots.join(', ')}</span>, null, null, withUnit(b.qty, b.itemId)))}
        {code === 'insufficient_stock' && refusal !== null ? (
          <>
            <p className="stock-repeats__short" role="alert">
              <WarnTriangleGlyph size={16} aria-hidden="true" />
              <span>
                {t('stockRepeats.day.shortBack', {
                  requested: withUnit(typeof refusal.requested === 'number' ? Math.abs(refusal.requested) : 0, refusedItem ?? ''),
                  item: handled?.booked.find((b) => b.itemId === refusedItem)?.itemName ?? '',
                  at: at(repeat.toLocationName ?? repeat.locationName),
                  available: withUnit(available ?? 0, refusedItem ?? ''),
                })}
              </span>
              {gone.length > 0 && (
                <button type="button" className="stock-repeats__link" aria-expanded={showGone} onClick={() => setShowGone((v) => !v)}>
                  {t(showGone ? 'stockRepeats.day.goneHide' : 'stockRepeats.day.goneShow')}
                </button>
              )}
            </p>
            {showGone && (
              <ul className="stock-repeats__gone">
                {gone.map((g) => (
                  <li key={g.movementId}>
                    <span>
                      <span className="t-num">{formatDate(g.on)}</span> {moved(g)}
                    </span>
                    <span className="t-num">{withUnit(g.qty, g.itemId)}</span>
                    {g.undo === null ? (
                      <Link className="btn btn--ghost" to="/inventory-movements">
                        {t('stockRepeats.moves')}
                      </Link>
                    ) : g.undo.act === 'delivery_note_reverse' ? (
                      act(t('stockRepeats.day.cancel'), 'btn--secondary', () => onReturn(row, { ...g, qty: backWith(g) }), canCancel, t(!canWrite ? 'stockRepeats.day.noRight' : canTakeBack ? 'stockRepeats.day.noRightSales' : 'stockRepeats.day.noRightCancel'))
                    ) : (
                      act(t('stockRepeats.day.takeBack'), 'btn--secondary', () => onReturn(row, { ...g, qty: backWith(g) }), canTakeBack, canWrite ? t('stockRepeats.day.noRightCancel') : noRight)
                    )}
                  </li>
                ))}
                {(facts?.goneTotal ?? 0) - others > gone.length && (
                  <li>
                    <Link className="stock-repeats__link" to="/inventory-movements">
                      {t('stockRepeats.day.goneMore', { n: String((facts?.goneTotal ?? 0) - others - gone.length) })}
                    </Link>
                  </li>
                )}
              </ul>
            )}
          </>
        ) : (
          elsewhere
        )}
        <div className="stock-repeats__acts">
          <span className="stock-repeats__state" data-status={row.status}>
            {row.status === 'booked' ? <DoneCheckGlyph size={16} aria-hidden="true" /> : <DashGlyph size={16} aria-hidden="true" />}
            {row.status === 'booked'
              ? t('stockRepeats.day.bookedOn', { date: formatDate(handled?.bookedOn ?? on) })
              : handled?.skippedReason != null
                ? t('stockRepeats.day.skippedWhy', { reason: handled.skippedReason })
                : t('stockRepeats.day.skippedPlain')}
          </span>
          <span className="stock-repeats__gap" />
          {row.status === 'booked'
            ? act(t('stockRepeats.day.takeBack'), 'btn--secondary', () => send('back', { takeBack: true }), canTakeBack, canWrite ? t('stockRepeats.day.noRightCancel') : noRight)
            : act(t('stockRepeats.day.offerAgain'), 'btn--secondary', () => send('again', { offerAgain: true }), canWrite, noRight)}
        </div>
      </div>
    );
  }

  /** The agent would book another quantity here than the plan, and nobody has touched it. */
  const proposedHere = (itemId: string, planned: number): number | null => {
    if (proposal === null) return null;
    const total = proposal.lines.filter((p) => p.itemId === itemId);
    const sum = total.reduce((n, p) => n + (p.qty ?? planned), 0);
    return total.length > 0 && sum !== planned ? sum : null;
  };
  const untouched = repeat.lines.every((l) => sameParts(parts(l.itemId), first[l.itemId] ?? []));
  const anyLots = repeat.lines.some((l) => hasLots(items.get(l.itemId)));

  const itemLines = repeat.lines.map((l) => {
    const known = items.get(l.itemId);
    const unit = unitOf(l.itemId);
    const shelf = shelfOf(l.itemId);
    const mine = parts(l.itemId);
    const agentQty = proposedHere(l.itemId, l.qty);
    const cost = receipt && l.unitCostMinor !== null ? (unit === '' ? t('stockRepeats.day.costPlain', { amount: formatMoney(l.unitCostMinor, 'CHF') }) : t('stockRepeats.day.cost', { amount: formatMoney(l.unitCostMinor, 'CHF'), unit })) : null;
    // A lot that something names though nothing of it lies there (a proposal, a booking meanwhile) keeps its place in the list.
    const lotOptions = (shelf?.lots ?? []).map((o) => ({
      value: o.lotId,
      label: o.expiryDate === null ? t('stockRepeats.day.lotLine', { number: o.number, qty: withUnit(o.qty, l.itemId) }) : t('stockRepeats.day.lotUntil', { number: o.number, qty: withUnit(o.qty, l.itemId), date: formatDate(o.expiryDate) }),
    }));
    return (
      <div key={l.itemId} className="stock-repeats__of">
        {(agentQty !== null ? mine.slice(0, 1) : mine).map((part, index) => {
          const lot = shelf?.lots.find((o) => o.lotId === part.lotId);
          const lies = lot === undefined ? shelf?.qty : lot.qty;
          const qty = qtyOf(part);
          const refusedQty = refusedHere(l.itemId) && code === 'insufficient_stock' && index === 0;
          const over = !receipt && lies !== undefined && qty !== null && qty > lies;
          const missing = lotMissing(l.itemId, part) && (stopped === 'lot' || (refusedHere(l.itemId) && code === 'lot_required'));
          const there = index > 0 || receipt || lies === undefined ? null : withUnit(lies, l.itemId);
          const small =
            index > 0
              ? null
              : phone
                ? under(cost, there === null ? t('stockRepeats.day.plannedAfter', { qty: withUnit(l.qty, l.itemId) }) : t('stockRepeats.day.thereAndPlanned', { there, planned: withUnit(l.qty, l.itemId) }))
                : size === 'mid'
                  ? under(cost, t('stockRepeats.day.planned', { qty: withUnit(l.qty, l.itemId) }))
                  : cost;
          const lotCell =
            !hasLots(known) || receipt ? null : agentQty !== null ? (
              <span className="t-num">{(proposal?.lines ?? []).flatMap((p) => (p.itemId === l.itemId && p.lotId !== null ? [shelf?.lots.find((o) => o.lotId === p.lotId)?.number ?? ''] : [])).join(', ')}</span>
            ) : (
              <Select
                ariaLabel={t('stockRepeats.day.lot', { item: l.itemName })}
                value={part.lotId}
                placeholder={t('stockRepeats.day.lotPick')}
                disabled={!canWrite}
                invalid={missing}
                options={lotOptions}
                {...(lot === undefined ? {} : { displayLabel: lot.number })}
                onChange={(lotId) => setPart(l.itemId, index, { lotId })}
              />
            );
          const field =
            agentQty !== null ? (
              <span className="stock-repeats__was">
                <s>{withUnit(l.qty, l.itemId)}</s> {withUnit(agentQty, l.itemId)}
              </span>
            ) : (
              <span className="stock-repeats__field">
                <input
                  className="field t-num"
                  inputMode="numeric"
                  aria-label={t('stockRepeats.day.qty', { item: l.itemName })}
                  aria-invalid={wrong(part) || over || refusedQty ? true : undefined}
                  readOnly={!canWrite}
                  value={part.qty}
                  onChange={(e) => setPart(l.itemId, index, { qty: e.target.value })}
                />
                <span className="stock-repeats__unit" title={unit}>
                  {unit}
                </span>
              </span>
            );
          const take = refusedQty && available !== null ? available : (lies ?? 0);
          return [
            line(`${l.itemId}-${index}`, index === 0 ? l.itemName : <span className="stock-repeats__dim">{t('stockRepeats.day.secondLot')}</span>, small === '' ? null : small, lotCell, there, index > 0 ? null : withUnit(l.qty, l.itemId), field),
            wrong(part) ? (
              <Fix key={`${index}-wrong`} hard>
                {t('stockRepeats.day.qtyWrong')}
              </Fix>
            ) : missing ? (
              <Fix key={`${index}-lot`} hard>
                {t('stockRepeats.day.lotNeeded')}
              </Fix>
            ) : (over || refusedQty) && agentQty === null ? (
              <Fix key={`${index}-over`} hard={refusedQty} onPress={() => setPart(l.itemId, index, { qty: String(take) })}>
                {t(lot === undefined ? (take === 1 ? 'stockRepeats.day.take1' : 'stockRepeats.day.take') : take === 1 ? 'stockRepeats.day.takeLot1' : 'stockRepeats.day.takeLot', { available: withUnit(take, l.itemId) })}
              </Fix>
            ) : null,
          ];
        })}
        {hasLots(known) && !receipt && agentQty === null && canWrite && mine.length === 1 && (
          <div className="stock-repeats__say">
            <button
              type="button"
              className="stock-repeats__link"
              onClick={() => {
                changed();
                setDraft((now) => ({ ...now, [l.itemId]: [...(now[l.itemId] ?? []), { qty: '', lotId: '' }] }));
              }}
            >
              {t('stockRepeats.day.secondLot')}
            </button>
          </div>
        )}
        {hasSerials(known) && !mine.some((p) => p.serialId !== undefined) && <Fix hard>{t('stockRepeats.day.serialNeeded')}</Fix>}
        {refusedHere(l.itemId) && (code === 'invalid_qty' || (code === 'lot_required' && receipt) || (code === 'insufficient_stock' && agentQty !== null)) && refusal !== null && <Fix hard>{refusalText(t, refusal, { own: 'stockRepeats.errors' })}</Fix>}
      </div>
    );
  });

  const month = (iso: string): string => new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'de-CH', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${iso}T00:00:00.000Z`));
  const takeDay =
    nextOpen === null
      ? undefined
      : () => {
          changed();
          setDate(nextOpen);
        };

  return (
    <div className="stock-repeats__day" data-status={row.status} data-size={size}>
      {!phone && (
        <div className="stock-repeats__line stock-repeats__linesHead">
          <span />
          <span>{t('stockRepeats.col.item')}</span>
          <span>{anyLots && !receipt ? t('stockRepeats.col.lot') : ''}</span>
          <span className="stock-repeats__right">{receipt ? '' : t('stockRepeats.col.there')}</span>
          {size === 'wide' && <span className="stock-repeats__right">{t('stockRepeats.col.planned')}</span>}
          <span className="stock-repeats__right">{t('stockRepeats.col.book')}</span>
        </div>
      )}
      {itemLines}
      {stopped === 'nothing' && <Fix hard>{t('stockRepeats.day.nothing')}</Fix>}
      {elsewhere}
      {refusal !== null && atDate && (
        <Fix hard {...(takeDay === undefined ? {} : { onPress: takeDay })}>
          {code === 'period_locked' && nextOpen !== null
            ? t('stockRepeats.day.locked', { month: month(date ?? on), date: formatDate(nextOpen) })
            : nextOpen !== null
              ? t('stockRepeats.day.afterBack', { date: formatDate(nextOpen) })
              : refusalText(t, refusal, { own: 'stockRepeats.errors' })}
        </Fix>
      )}
      {proposal !== null ? (
        <div className="stock-repeats__acts">
          <span className="stock-repeats__state">
            <AgentGlyph size={16} aria-hidden="true" />
            <span>
              {date !== null && date !== on
                ? t(proposal.reason === null ? 'stockRepeats.day.proposedOnPlain' : 'stockRepeats.day.proposedOn', { date: formatDate(date), reason: proposal.reason ?? '' })
                : t(proposal.reason === null ? 'stockRepeats.day.proposedPlain' : 'stockRepeats.day.proposed', { reason: proposal.reason ?? '' })}
            </span>
          </span>
          <span className="stock-repeats__gap" />
          {act(t('stockRepeats.day.decline'), 'btn--secondary', () => onDecide(row, proposal, false), canDecide, t('stockRepeats.day.noRightDecide'))}
          {act(
            t('stockRepeats.day.accept'),
            'stock-repeats__ink',
            () => {
              // As it is, or booked by the person: with other quantities, or on another day than the draft would book it.
              if (untouched && date === (proposal.effectiveDate ?? on)) return onDecide(row, proposal, true);
              const input = asked();
              if (input !== null) onDecide(row, proposal, true, input);
            },
            canDecide && canWrite,
            t(canWrite ? 'stockRepeats.day.noRightDecide' : 'stockRepeats.day.noRight'),
          )}
        </div>
      ) : (
        <div className="stock-repeats__acts">
          <IconButton icon="edit" small context={t('stockRepeats.day.edit')} name={t('stockRepeats.day.edit')} onClick={onEdit} />
          <span className="stock-repeats__gap" />
          <span className="stock-repeats__date">
            <label className="stock-repeats__dateLabel" htmlFor={dateId}>
              {t('stockRepeats.day.date')}
            </label>
            <DateField
              id={dateId}
              value={date}
              readOnly={!canWrite}
              invalid={refusal !== null && atDate}
              draft
              onChange={(next) => {
                changed();
                setDate(next);
              }}
            />
          </span>
          {act(t('stockRepeats.day.skip'), 'btn--secondary', () => send('skipped', {}), canWrite, noRight)}
          {act(t('stockRepeats.day.book'), 'btn--primary', book, canWrite, noRight)}
        </div>
      )}
    </div>
  );
}

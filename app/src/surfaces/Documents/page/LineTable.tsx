/** The table of a draft (P9 to P17): positions, heads, texts, sums and page breaks in the order they print. */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';

import { ChevronDownGlyph, ChevronRightGlyph, ExchangeGlyph, TextLinesGlyph, VOCABULARY, WarnTriangleGlyph } from '../../../components/icons';
import { Tooltip } from '../../../components/Tooltip';
import { formatMoney, useT } from '../../../i18n';
import { registerMountedTable, useColumnWidths } from '../../../lib/columnWidths';
import { CAP, useCan } from '../../../lib/capabilities';
import { usePref } from '../../../lib/prefs';
import type { ItemChange } from '../ItemChangesHint';
import { bookToday } from '../../../lib/bookDay';
import { ActIcon, LongText, NumberField, PickWords, PickIcon, TextField } from './bound';
import { ColumnEdge, EDITOR_TABLE_ID } from './ColumnEdges';
import { nowhere } from './focus';
import type { DraftView, EditOp, PageLine, PagePart, Told } from './draftTypes';
import { amountText, quantityText } from './figures';
import { LastLine, type PartKind } from './LastLine';
import { KeepRows } from './KeepRows';
import { FollowMark, MissingRows, type MissingRowsProps } from './MissingContainers';
import { LineFacts, LineOptions, OPTION_FIELDS } from './LineOptions';
import { OpenWhy } from './OpenEntries';
import { underTotal } from './offer';
import { usePage } from './pageContext';
import { PriceMark } from './PriceSlot';
import { Ib, NoteMark } from './parts';
import { slotsFor, stepSlot, type Dragged, type Slot } from './placement';
import { rowsAt, useWidth } from './room';
import { rowOf } from './draftStore';
import { comingRows, commonCode, nameOf, placeModel, printedRate, tableRows, type TableRow } from './rows';
import { tellWords } from './tell';
import { lineUnit, UnitCell, useUnitWord } from './UnitCell';
import { typedAt, wantedAt } from './useDraft';
import type { SheetTotals } from './useSheet';
import { moveOps, placeWords, useMove, type MoveApi, type Moving } from './useMove';

const CrossGlyph = VOCABULARY.close.glyph;
const ResetGlyph = VOCABULARY.reset.glyph;
const ShowGlyph = VOCABULARY.show.glyph;
const HideGlyph = VOCABULARY.hide.glyph;
const MoveGlyph = VOCABULARY.sort.glyph;

export const TABLE_COLUMNS = ['description', 'quantity', 'unit', 'price', 'amount'] as const;

/** A column is as wide as its longest figure, never narrower than it looks right with short ones. */
const fit = (texts: readonly string[], min: number, pad: number, glyph = 7.8) => Math.max(min, Math.ceil(Math.max(0, ...texts.map((s) => s.length)) * glyph + pad));

export interface SumRow {
  label: string;
  minor: number;
  strong?: boolean;
}

export interface LineTableProps {
  /** The one position whose options are open. */
  open: string | null;
  onOpen: (id: string | null) => void;
  /** Article changes waiting for this draft (US-D00.54), by position. */
  changes: ItemChange[];
  onTakeChange: (line: PageLine) => void;
  /** The width of everything in a row but its description. */
  onFigures?: (width: number) => void;
  /** The containers the goods lack, where the person has them in the table: where they would stand, not counted yet. */
  lacks?: MissingRowsProps | null;
  /** The mark of a container that comes by itself was pressed (`containers.follow`). */
  onFollow?: (line: PageLine) => void;
  /** An accepted offer: what follows its total, in place of the options offered. */
  after?: readonly SumRow[] | null;
}

/** Which rows are ticked to be kept; null where nothing can be kept. */
interface Ticks {
  has: (id: string) => boolean;
  tick: (id: string, on: boolean) => void;
}

interface RowProps {
  row: TableRow;
  move: MoveApi;
  ticks: Ticks | null;
  flash: string | null;
}

export function LineTable({ open, onOpen, changes, onTakeChange, onFigures, lacks = null, onFollow, after = null }: LineTableProps) {
  const t = useT();
  const { draft, view, book, sheet, currency, derived, locked, phone, toasts, itemOf, act, undo, focusField, lead } = usePage();
  const root = useRef<HTMLDivElement | null>(null);
  const [folds, setFolds] = useState<ReadonlySet<string>>(new Set());
  const [flash, setFlash] = useState<{ id: string; n: number } | null>(null);
  const [say, setSay] = useState('');
  const [numbers] = usePref<string>('documents.line_numbers');
  const [vatPref] = usePref<string>('documents.line_vat');
  const [vatOpen, setVatOpen] = useState(false);
  const word = useUnitWord();
  const widths = useColumnWidths(EDITOR_TABLE_ID, TABLE_COLUMNS);
  useEffect(() => registerMountedTable(EDITOR_TABLE_ID), []);

  // Rows ticked to be kept as a «Vorlage». Only who may write a document may keep one (US-A10.33).
  const mayKeep = useCan(CAP.issue) && !locked && !derived;
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [kept, setKept] = useState(0);
  const tick = (id: string, on: boolean) =>
    setTicked((was) => {
      const next = new Set(was);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const ticks: Ticks | null = mayKeep ? { has: (id) => ticked.has(id), tick } : null;

  const model = useMemo(() => (view === null ? { head: [], rows: [], foot: [] } : placeModel(view, folds)), [view, folds]);
  const { store } = draft;
  const { coming } = draft.state;
  const rows = useMemo(() => [...(view === null ? [] : tableRows(view, model)), ...comingRows(coming, view?.lines.length ?? 0)], [view, model, coming]);
  // The page leads to an entry in a folded group: the group opens.
  const ledTo = rowOf(lead?.key ?? '');
  useEffect(() => {
    if (ledTo !== null && rows.some((r) => r.id === ledTo && r.folded)) setFolds(new Set());
    // Only when the page leads somewhere: a group folded afterwards stays folded.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lead]);
  const outside = (place: 'head' | 'foot') => (view?.parts ?? []).filter((p) => p.place === place).sort((a, b) => a.seq - b.seq);

  const light = (id: string) => {
    setFlash({ id, n: Date.now() });
    requestAnimationFrame(() => root.current?.querySelector(`[data-slot="${CSS.escape(id)}"]`)?.scrollIntoView?.({ block: 'nearest' }));
  };
  /** `to`: the place itself, or a step from where the row stands when its turn comes: two quick keys are two places. */
  const moveTo = async (what: Moving, to: Slot | 'up' | 'down') => {
    let slot: Slot | null = typeof to === 'string' ? null : to;
    let beside: string | undefined;
    const ops = (now: DraftView): EditOp[] => {
      const { dragged: was } = what;
      const dragged: Dragged = 'id' in was && was.id !== undefined ? ({ ...was, id: store.idOf(was.id) } as Dragged) : was;
      if (typeof to === 'string') slot = stepSlot(slotsFor(placeModel(now, folds), dragged), to);
      if (slot === null) return [];
      // «nach Position 3» names the numbers as they stand after the move, not the ones the marker showed.
      const old = 'n' in slot.words ? slot.words.n : null;
      beside = old === null ? undefined : (typeof to === 'string' ? now : (view ?? now)).lines.find((l) => l.position === old)?.id;
      return moveOps(now, dragged, slot);
    };
    const saying = (after: readonly PageLine[]) => {
      if (slot === null) return null;
      const now = after.find((l) => l.id === beside)?.position;
      return t('beleg.move.done', { name: what.name, place: placeWords(t, now === undefined ? slot.words : ({ ...slot.words, n: now } as Slot['words'])) });
    };
    const done = await act(ops, saying);
    if (!done.ok) return;
    if (typeof to === 'string') {
      setSay(saying(done.view.lines) ?? t('beleg.move.end'));
      // Drawn in another place the grip loses the cursor in a browser: it comes back, unless the person took it elsewhere.
      if (nowhere()) focusField(`grip:${what.id}`);
    }
    if (slot !== null) light(store.idOf(what.id));
  };
  const move = useMove({ root, model, onMove: (w, s) => void moveTo(w, s), onStep: (w, way) => void moveTo(w, way), enabled: !locked && !derived });
  // Someone else's change lights up where it happened.
  const othersAt = draft.state.others.at;
  useEffect(() => {
    const id = draft.state.others.rows[0];
    if (othersAt > 0 && id !== undefined) setFlash({ id, n: othersAt });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [othersAt]);
  useEffect(() => {
    if (flash === null) return undefined;
    const timer = setTimeout(() => setFlash(null), 1800);
    return () => clearTimeout(timer);
  }, [flash]);

  const addPart = async (kind: PartKind) => {
    const { id, done } = store.add({ op: 'part_add', part: { kind, ...(kind === 'text' ? { body: '' } : kind === 'group' ? { label: '' } : {}) } });
    if (kind === 'text' || kind === 'group') focusField(`part:${id}`);
    else if ((await done).ok) light(store.idOf(id));
  };

  /** A new line goes to the end, on a phone out of sight: the toast offers its place (P28). */
  const added = (told: Told, id: string) => {
    const line = store.get().view?.lines.find((l) => l.id === id);
    if (!phone || line === undefined || line.position === 1) return;
    const name = nameOf(line) === '' ? t('beleg.line.nameless', { n: line.position }) : nameOf(line);
    toasts.show({
      text: [t('beleg.added', { n: line.position }), ...tellWords(t, told, true, (u) => word(typeof u === 'string' ? u : ''))].join('. '),
      acts: [
        { label: t('beleg.move.act'), run: () => move.start({ dragged: { kind: 'row', id: line.id }, id: line.id, name }) },
        { label: t('beleg.undo'), run: () => undo(told.revisionId ?? undefined) },
      ],
    });
  };

  const lines = view?.lines ?? [];
  const units = lines.map((l) => word(lineUnit(l, itemOf(l)?.unit)));
  const noUnits = units.every((u) => u === '');
  const lead1 = ticks === null ? 24 : 48;
  const fixed = [
    phone ? 0 : lead1,
    widths.widths.quantity ?? fit(lines.map((l) => quantityText(l.quantityMilli)), 56, 24),
    // Without a unit on any line the column says nothing: its room goes to the words.
    noUnits ? 0 : (widths.widths.unit ?? fit(units, 58, 22, 7)),
    widths.widths.price ?? fit(lines.map((l) => amountText(l.unitPriceMinor)), 88, 20),
    widths.widths.amount ?? Math.max(fit(lines.map((l) => amountText(l.lineTotalMinor)), 96, 26), fit([amountText(sheet.sheet?.totals.totalMinor ?? 0)], 96, 12)),
    // Read only, a line has no acts: the figures end where the line ends.
    derived ? 0 : 56,
  ];
  // With the gaps between the eight columns and the padding of the card.
  const figures = fixed.reduce((a, b) => a + b, 7 * 8 + 24);
  useEffect(() => onFigures?.(figures), [onFigures, figures]);
  const [measure, width] = useWidth();
  const frame = useCallback(
    (el: HTMLDivElement | null) => {
      root.current = el;
      measure(el);
    },
    [measure],
  );
  const shape = rowsAt(width, figures);
  const own = widths.widths.description;
  const template = {
    '--beleg-lead': `${lead1}px`,
    '--beleg-cols': [phone ? '' : `${lead1}px`, own === undefined ? 'minmax(0, 1fr)' : `minmax(0, ${own}px)`, own === undefined ? 'max-content' : 'minmax(max-content, 1fr)', ...fixed.slice(1).map((w) => `${w}px`)].join(' '),
  } as CSSProperties;

  // The usual rate is the one of the goods: a deposit has none, however many containers stand there.
  const goods = lines.filter((l) => l.container === undefined);
  const common = commonCode(goods.length > 0 ? goods : lines);
  // The rate its paper prints: a code says today's, which need not be the one of the line's day.
  const rateOf = (l: PageLine) => printedRate(l, book.taxCodes, sheet.sheet?.rateOf, derived);
  const usualLines = lines.filter((l) => (l.taxCode ?? '') === common).map(rateOf);
  const commonRate = [...usualLines].sort((a, b) => usualLines.filter((x) => x === b).length - usualLines.filter((x) => x === a).length)[0] ?? null;
  const drawn = sheet.sheet?.totals ?? null;
  const vatOf = (x: SheetTotals | null) => (x === null || x.netMinor === null || x.totalMinor === null ? null : x.totalMinor - x.netMinor);
  // What was posted is a stored fact. The breakdown per rate is shown when it adds up to exactly that, else the fact alone.
  const booked = view !== null && (view.document.postedEntryId ?? null) !== null ? view.document : null;
  const totals: SheetTotals | null =
    booked === null || (drawn !== null && drawn.totalMinor === booked.totalMinor && vatOf(drawn) === booked.taxMinor)
      ? drawn
      : { netMinor: booked.subtotalMinor, vat: [{ key: 'booked', label: t('document.editor.vat'), minor: booked.taxMinor }], totalMinor: booked.totalMinor, optionsMinor: null, optionsNet: false };
  const vatSum = vatOf(totals);
  const rates = totals?.vat.map((v) => v.label.replace(/ (auf|on|sur|su) .*$/, '')) ?? [];
  // «MWST 8.1 % und 2.6 %»: the first word once. Beside a rate, what bears no VAT («Ohne MWST») stands in the opened list
  // only; without a rate every kind is named in full.
  const oneLabel = (labels: string[]) => {
    const and = ` ${t('beleg.and')} `;
    const rated = labels.filter((l) => l.includes('%'));
    return rated.length === 0 ? labels.join(and) : rated.map((l, i) => (i === 0 ? l : l.replace(/^\S+ /, ''))).join(and);
  };
  const place = (below: string): ReactNode =>
    move.placing === null
      ? null
      : move.slots
          .filter((s) => s.below === below && !s.self)
          .map((s) => (
            <button key={`${below}:${JSON.stringify(s.to)}`} type="button" className="beleg-slot" onClick={() => move.choose(s)}>
              {t('beleg.move.here', { place: placeWords(t, s.words) })}
            </button>
          ));
  const lit = flash?.id ?? null;
  const picked = ticks === null ? [] : rows.filter((r) => r.coming !== true && ticked.has(r.id));
  const pickedLines = picked.filter((r) => r.kind === 'line').length;
  // On the phone the line that finds stands on top, where the thumb is after the head; what it adds still goes to the end.
  const lastLine = !derived && move.placing === null && <LastLine onPart={(k) => void addPart(k)} onAdded={added} kept={kept} />;
  const partRow = (p: PagePart) => <PartRow key={p.id} row={{ kind: 'part', id: p.id, folded: false, boundTo: null, part: p, sumMinor: null, count: 0 }} move={move} ticks={null} flash={lit} folded={false} onFold={() => undefined} />;
  return (
    <div
      ref={frame}
      className={`beleg-card beleg-table${phone || shape === 'all' ? '' : ` is-${shape}`}${move.placing === null ? '' : ' is-placing'}`} style={template}>
      <span className="visually-hidden" role="status" aria-live="assertive">
        {say}
      </span>
      {move.placing !== null && (
        <div className="beleg-movebar" role="status">
          <span>{t('beleg.move.where', { name: move.placing.name })}</span>
          <Ib quiet name={t('beleg.move.cancel')} onClick={move.cancel}>
            <CrossGlyph size={16} />
          </Ib>
        </div>
      )}
      {phone && lastLine}
      {!phone && (
        <div className={derived ? 'beleg-lh is-read' : 'beleg-lh'}>
          <span />
          {TABLE_COLUMNS.map((c) => {
            const label = c === 'amount' ? t('beleg.col.amount', { currency }) : t(`beleg.col.${c}`);
            return (
              <span key={c} className={`beleg-hc is-${c}`}>
                <span className={c === 'unit' ? 'visually-hidden' : undefined}>{label}</span>
                {!locked && !(c === 'unit' && noUnits) && <ColumnEdge column={c} label={label} api={widths} />}
              </span>
            );
          })}
        </div>
      )}
      <div data-slot="table_head" className="beleg-anchor" />
      {place('table_head')}
      {outside('head').map((p) => [partRow(p), <Places key={`s-${p.id}`}>{place(p.id)}</Places>])}
      {rows
        .filter((r) => !r.folded)
        .flatMap((r) => [
          r.kind === 'line' ? (
            <LineRow
              key={store.rowKey(r.id)}
              row={r}
              move={move}
              ticks={ticks}
              flash={lit}
              open={open !== null && store.idOf(open) === r.id}
              onOpen={(o) => onOpen(o ? r.id : null)}
              rate={r.coming !== true && (vatPref === 'always' || (r.line.taxCode ?? '') !== common || rateOf(r.line) !== commonRate) ? rateOf(r.line) : null}
              numbered={numbers !== 'off'}
              change={changes.find((c) => c.position === r.line.position)}
              onTakeChange={() => onTakeChange(r.line)}
              follow={r.line.container !== undefined && r.line.container !== 'deposit' && onFollow !== undefined ? <FollowMark state={r.line.container} onPress={() => onFollow(r.line)} /> : null}
            />
          ) : (
            <PartRow
              key={store.rowKey(r.id)}
              row={r}
              move={move}
              ticks={ticks}
              flash={lit}
              folded={folds.has(r.id)}
              onFold={() =>
                setFolds((was) => {
                  const next = new Set(was);
                  if (!next.delete(r.id)) next.add(r.id);
                  return next;
                })
              }
            />
          ),
          <Places key={`s-${store.rowKey(r.id)}`}>{place(r.id)}</Places>,
        ])}
      {lacks !== null && move.placing === null && <MissingRows {...lacks} phone={phone} />}
      {!phone && lastLine}
      {pickedLines > 0 && move.placing === null && (
        <KeepRows
          rows={picked.map((r) => r.id)}
          lines={pickedLines}
          onKept={() => {
            setTicked(new Set());
            setKept(kept + 1);
          }}
        />
      )}
      {view !== null && (view.lines.length > 0 || view.parts.length > 0) && totals !== null && (
        <div className={`beleg-totals${sheet.stale ? ' is-stale' : ''}`} data-slot="totals" aria-busy={sheet.stale}>
          {totals.netMinor !== null && <TotalRow label={t('beleg.net')} minor={totals.netMinor} />}
          {totals.vat.length === 1 && <TotalRow label={rates[0] ?? ''} minor={totals.vat[0]?.minor ?? 0} />}
          {totals.vat.length > 1 && (
            <TotalRow
              label={
                <button type="button" className="beleg-vat-fold" aria-expanded={vatOpen} onClick={() => setVatOpen(!vatOpen)}>
                  {oneLabel(rates)} {vatOpen ? <ChevronDownGlyph size={14} /> : <ChevronRightGlyph size={14} />}
                </button>
              }
              minor={vatSum ?? 0}
            />
          )}
          {vatOpen && totals.vat.length > 1 && totals.vat.map((v) => <TotalRow key={v.key} label={v.label} minor={v.minor} quiet />)}
          {totals.totalMinor !== null && <TotalRow label={t('beleg.total', { currency })} minor={totals.totalMinor} strong />}
          {after === null && totals.optionsMinor !== null && <TotalRow label={t(totals.optionsNet ? 'beleg.optionsNet' : 'beleg.options')} minor={totals.optionsMinor} quiet />}
          {after !== null && underTotal(after, totals.totalMinor).map((r) => <TotalRow key={r.label} {...r} />)}
        </div>
      )}
      {view !== null && totals === null && (sheet.denied || sheet.out) && view.lines.length > 0 && (
        <div className="beleg-totals" data-slot="totals">
          <TotalRow label={t('beleg.net')} minor={view.document.subtotalMinor} />
        </div>
      )}
      {place('totals')}
      {outside('foot').map((p) => [partRow(p), <Places key={`s-${p.id}`}>{place(p.id)}</Places>])}
      {move.overlay}
    </div>
  );
}

const Places = ({ children }: { children: ReactNode }) => <>{children}</>;

function TotalRow({ label, minor, strong = false, quiet = false }: Omit<SumRow, 'label'> & { label: ReactNode; quiet?: boolean }) {
  return (
    <div className={`beleg-lt${strong ? ' is-total' : ''}${quiet ? ' is-quiet' : ''}`}>
      <span className="beleg-lab">{label}</span>
      <span className="beleg-amt t-num t-money">{amountText(minor)}</span>
    </div>
  );
}

/** The grip of a row: drag it, or move the row with the arrow keys while it has the focus. */
function Grip({ what, move, children, slot }: { what: Moving; move: MoveApi; children: ReactNode; slot: string }) {
  const t = useT();
  return (
    <Tooltip content={t('beleg.move.grip')}>
      <button type="button" className="beleg-grip" data-field={`grip:${slot}`} aria-label={t('beleg.move.name', { name: what.name })} {...move.grip(what)}>
        {children}
      </button>
    </Tooltip>
  );
}

function RowTick({ name, on, off, onTick }: { name: string; on: boolean; off: boolean; onTick: (on: boolean) => void }) {
  return (
    <label className="beleg-tick is-row">
      <input type="checkbox" aria-label={name} checked={on} disabled={off} onChange={(e) => onTick(e.target.checked)} />
    </label>
  );
}

function LineRow({ row, move, ticks, flash, open, onOpen, rate, numbered, change, onTakeChange, follow }: RowProps & { row: Extract<TableRow, { kind: 'line' }>; open: boolean; onOpen: (open: boolean) => void; rate: string | null; numbered: boolean; change: ItemChange | undefined; onTakeChange: () => void; follow: ReactNode }) {
  const t = useT();
  const { draft, view, currency, derived, locked, phone, notes, itemOf, openOf, focusField, type, picks, taken } = usePage();
  const [longPref] = usePref<string>('documents.long_description');
  const [whole, setWhole] = useState(false);
  const word = useUnitWord();
  const { line, n } = row;
  const coming = row.coming === true;
  const name = nameOf(line) === '' ? t('beleg.line.nameless', { n }) : nameOf(line);
  const field = (what: string) => `line:${line.id}:${what}`;
  const set = (fields: Record<string, unknown>): EditOp[] => [{ op: 'line_set', lineId: line.id, fields }];
  const open_ = line.priceOpen === true;
  // The day of a line is worth a word only where it is not the day at the top of the document.
  const topDay = (view?.document.supplyDate ?? view?.document.issueDate ?? bookToday()).slice(0, 10);
  const ownDay = (line.supplyDate ?? null) !== null && (line.supplyDate?.slice(0, 10) !== topDay || (line.supplyPeriodEnd ?? null) !== null);
  const itemUnit = itemOf(line)?.unit;
  const unit = word(lineUnit(line, itemUnit));
  // Until the engine answers for what was just typed, its old amount is shown pale: the page never works one out.
  const typed = (what: string) => typedAt(draft, field(what));
  const pale = typed('quantity') !== null || typed('price') !== null || wantedAt(draft, field('unit'), null) !== null;
  const amount = open_ || coming ? '' : amountText(line.lineTotalMinor);
  const source = line.source ?? null;
  const rest = openOf(line);
  const over = rest?.than === 'over';
  const partly = rest?.than === 'under';
  const itemCode = itemOf(line)?.defaultTaxCode ?? '';
  // The person's own words on an article: one press takes the article's again, and the undo gives theirs back.
  const itemText = itemOf(line)?.name ?? '';
  const ownWords = !derived && !locked && !coming && itemText !== '' && (typed('description') ?? line.description ?? '').trim() !== itemText.trim();
  const ownMark = ownWords && (
    <PickWords at={field('description')} name={(of) => t('beleg.line.description', { n: of })} n={n} words={itemText} says={t('beleg.line.itemText', { n })} tip={t('beleg.line.itemTextTip')} said={t('beleg.line.itemTextTaken')} ops={(text) => set({ description: text })}>
      <ResetGlyph size={16} />
    </PickWords>
  );
  const marks = (
    <span className="beleg-mks">
      {!phone && follow}
      {rate !== null && !phone && (
        <Tooltip content={t('beleg.line.vatDiffers')}>
          <button type="button" className={`beleg-mk is-rate t-num${line.container === undefined ? '' : ' is-deposit'}`} disabled={derived} onClick={() => onOpen(true)}>
            {rate}
          </button>
        </Tooltip>
      )}
      {line.itemId !== null && (line.taxCode ?? '') === '' && itemCode !== '' && !derived && !coming && (
        <Ib name={t('itemPicker.codeMissingName')} tip={t('itemPicker.codeMissing', { code: itemCode })} className="is-small beleg-mk is-warn" onClick={() => onOpen(true)}>
          <WarnTriangleGlyph size={14} />
        </Ib>
      )}
      <NoteMark note={notes[line.id]} />
      {(over || partly) && (
        <Tooltip content={t(over ? 'beleg.line.overTip' : 'beleg.line.openTip', { number: source?.number ?? '' })}>
          <span className={over ? 'beleg-mk is-warn t-num' : 'beleg-mk t-num'} tabIndex={0}>
            {over && <WarnTriangleGlyph size={14} />}
            {t('beleg.line.open', { n: quantityText(rest?.openMilli ?? 0) })}
          </span>
        </Tooltip>
      )}
      {change !== undefined && !derived && (
        <Tooltip content={change.field === 'unitPriceMinor' && typeof change.to === 'number' ? t('beleg.line.newPrice', { price: formatMoney(change.to, currency) }) : t('beleg.line.newValue', { field: t(`document.itemChanges.field.${change.field}`), value: String(change.to ?? '') })}>
          <button type="button" className="beleg-mk t-num" data-field={field('change')} data-change={change.field} disabled={change.blocked !== null && change.restamp === undefined} onClick={onTakeChange}>
            <ExchangeGlyph size={14} />
            {change.field === 'unitPriceMinor' && typeof change.to === 'number' ? amountText(change.to) : ''}
          </button>
        </Tooltip>
      )}
    </span>
  );
  // Said with the words of its own line, so that the other lines keep their room.
  const optional = line.optional === true && !(open && !derived) && <span className="beleg-opt beleg-dim">{t(taken?.has(line.position ?? 0) ? 'beleg.offer.taken' : 'beleg.line.option')}</span>;
  // The tick stands in the words of its line, on a draft of nothing: only where an act asks which positions it takes.
  const words =
    picks?.can(line.position ?? 0) === true ? (
      <label className="beleg-tick">
        <Tooltip content={t('beleg.offer.pickTip')}>
          <input type="checkbox" aria-label={t('beleg.offer.pick', { n })} checked={picks.has(line.position ?? 0)} disabled={picks.off} onChange={(e) => picks.pick(line.position ?? 0, e.target.checked)} />
        </Tooltip>
        <span>{line.description}</span>
      </label>
    ) : picks !== null ? (
      // It can not go along: no box, its words under the others.
      <span className="beleg-tick is-out">
        <span />
        <span>{line.description}</span>
      </span>
    ) : (
      line.description
    );
  const keepTick = ticks !== null && <RowTick name={t('beleg.sets.tick', { n })} on={ticks.has(line.id)} off={coming} onTick={(on) => ticks.tick(line.id, on)} />;
  const priceMark = <PriceMark line={line} n={n} open={open} onPress={() => onOpen(!open)} />;
  const what: Moving = { dragged: { kind: 'row', id: line.id }, id: line.id, name };
  const remove = !locked && (
    <ActIcon
      name={t('beleg.line.remove', { n })}
      tip={t('beleg.line.removeTip')}
      ops={() => [{ op: 'line_remove', lineId: line.id }]}
      say={t('beleg.removed.line')}
      then={() => {
        onOpen(false);
        focusField('last');
      }}
    >
      <CrossGlyph size={16} />
    </ActIcon>
  );
  const why = <OpenWhy keys={['description', 'quantity', 'unit', 'price', ...(open ? [] : OPTION_FIELDS)].map(field)} />;
  const className = `beleg-lw is-line${line.optional === true ? ` is-optional${taken?.has(line.position ?? 0) === true ? ' is-taken' : ''}` : ''}${open ? ' is-open' : ''}${flash === line.id ? ' is-flash' : ''}${move.moving?.id === line.id ? ' is-from' : ''}${row.boundTo !== null ? ' is-bound' : ''}`;
  if (derived && !phone) {
    return (
      <div className={className} data-slot={line.id} data-row={line.id} role="group" aria-label={t('beleg.line.name', { n, name })}>
        <div className="beleg-ln is-read">
          <span className="beleg-grip is-still t-num">{n}</span>
          <span className="beleg-read-text">
            {words}
            {ownDay && <SupplyWords line={line} />}
            {optional}
          </span>
          {marks}
          <span className="beleg-amt t-num">{quantityText(line.quantityMilli)}</span>
          <span>{unit}</span>
          <span className="beleg-amt t-num">{amountText(line.unitPriceMinor)}</span>
          <span className="beleg-amt beleg-priced">
            {priceMark}
            <span className="t-num t-money">{amount}</span>
          </span>
          <span />
          {open && <LineFacts line={line} />}
        </div>
      </div>
    );
  }
  const quantityField = (
    <NumberField of="quantity" at={field('quantity')} name={(of) => t('beleg.line.quantity', { n: of })} n={n} stored={quantityText(line.quantityMilli)} ops={(q) => set({ quantityMilli: q })} onEnter={() => focusField(open_ && (typed('price') ?? '').trim() === '' ? field('price') : 'last')} />
  );
  const priceField = (
    <NumberField
      of="amount"
      at={field('price')}
      name={(of) => t('beleg.line.price', { n: of })}
      n={n}
      says={t(line.itemId !== null && line.priceOrigin === 'typed' ? 'beleg.line.priceTyped' : 'beleg.line.price', { n })}
      stored={open_ || coming ? '' : amountText(line.unitPriceMinor)}
      ops={(p) => set({ unitPriceMinor: p })}
      empty={() => set({ unitPriceMinor: null })}
      className={open_ && typed('price') === null ? ' is-miss' : ''}
      placeholder={coming && !open_ ? '' : t('beleg.line.noPrice')}
      onEnter={() => focusField('last')}
    />
  );
  const textField = <LongText at={field('description')} name={(of) => t('beleg.line.description', { n: of })} n={n} stored={line.description ?? ''} ops={(text) => set({ description: text })} fold={longPref !== 'whole' && !(phone && open)} open={whole} onOpen={setWhole} end={ownMark} />;
  if (phone && derived) {
    return (
      <div className={className} data-slot={line.id} data-row={line.id} role="group" aria-label={t('beleg.line.name', { n, name })}>
        <div className="beleg-prow-open">
          <span className="beleg-prow-1">
            <span className="beleg-read-text">{words}</span>
            <span className="t-num t-money">{amount}</span>
          </span>
          <span className="beleg-prow-2 t-num">
            <span>
              {quantityText(line.quantityMilli)} {unit} × {amountText(line.unitPriceMinor)} {rate}
            </span>
            {priceMark}
          </span>
          {ownDay && <SupplyWords line={line} />}
          {optional}
          {marks}
          {open && <LineFacts line={line} />}
        </div>
      </div>
    );
  }
  if (phone) {
    return (
      <div className={className} data-slot={line.id} data-row={line.id} role="group" aria-label={t('beleg.line.name', { n, name })}>
        <div className="beleg-prow">
          {keepTick}
          {follow}
          <button type="button" className="beleg-prow-open" aria-expanded={open} data-field={`row:${line.id}`} onClick={() => onOpen(!open)}>
            <span className="beleg-prow-1">
              <span>{name}</span>
              <span className={`t-num t-money${pale ? ' is-stale' : ''}`}>{open_ ? t('beleg.line.noPrice') : amount}</span>
            </span>
            <span className="beleg-prow-2 t-num">
              {quantityText(line.quantityMilli)} {unit} × {open_ || (coming && line.unitPriceMinor === 0) ? '–' : amountText(line.unitPriceMinor)} {rate}
              {line.optional === true && !open && <> · {t('beleg.line.option')}</>}
            </span>
          </button>
          {!locked && (
            <Ib name={t('beleg.move.name', { name })} data-field={`grip:${line.id}`} onClick={() => move.start(what)}>
              <MoveGlyph size={16} />
            </Ib>
          )}
        </div>
        {why}
        {open && (
          <div className="beleg-popen">
            {textField}
            <div className="beleg-popen-row">
              {quantityField}
              <UnitCell line={line} n={n} />
              {priceField}
              {remove}
            </div>
            {marks}
            <LineOptions line={line} n={n} />
          </div>
        )}
      </div>
    );
  }
  return (
    <div className={className} data-slot={line.id} data-row={line.id} role="group" aria-label={t('beleg.line.name', { n, name })}>
      <div className={`beleg-ln${whole ? ' is-whole' : ''}`}>
        <span className="beleg-lead">
          {keepTick}
          <Grip what={what} move={move} slot={line.id}>
            {numbered ? <span className="t-num">{n}</span> : <VOCABULARY.sort.glyph size={14} />}
          </Grip>
        </span>
        {/* An opened long text stands below its figures; its first line keeps the place. */}
        {whole && (
          <span className="beleg-first" aria-hidden="true">
            {(typed('description') ?? line.description ?? '').split('\n')[0]}
          </span>
        )}
        {textField}
        {optional}
        {marks}
        {quantityField}
        <UnitCell line={line} n={n} />
        {priceField}
        <span className="beleg-amt beleg-priced">
          {priceMark}
          <span className={`t-num t-money${pale ? ' is-stale' : ''}`} data-testid={`amount-${n}`}>
            {amount}
          </span>
        </span>
        <span className="beleg-acts">
          <Ib name={t(open ? 'beleg.line.close' : 'beleg.line.more', { n })} tip={t(type === 'quote' ? 'beleg.line.moreTipQuote' : 'beleg.line.moreTip')} aria-expanded={open} onClick={() => onOpen(!open)}>
            {open ? <ChevronDownGlyph size={16} /> : <ChevronRightGlyph size={16} />}
          </Ib>
          {remove}
        </span>
      </div>
      {why}
      {open && <LineOptions line={line} n={n} />}
    </div>
  );
}

function SupplyWords({ line }: { line: PageLine }) {
  const t = useT();
  const day = (iso: string) => iso.slice(0, 10).split('-').reverse().join('.');
  return (
    <span className="beleg-dim beleg-supply">
      {t('document.editor.lineSupplyDate', { date: day(line.supplyDate as string) })}
      {(line.supplyPeriodEnd ?? null) !== null && ` ${t('document.editor.linePeriodEndRead', { date: day(line.supplyPeriodEnd as string) })}`}
    </span>
  );
}

function PartRow({ row, move, ticks, flash, folded, onFold }: RowProps & { row: Extract<TableRow, { kind: 'part' }>; folded: boolean; onFold: () => void }) {
  const t = useT();
  const { draft, sheet, derived, locked, phone, focusField, lead } = usePage();
  const [longPref] = usePref<string>('documents.long_description');
  const [whole, setWhole] = useState(false);
  const { part } = row;
  const [writing, setWriting] = useState((part.body ?? '').trim() === '');
  useEffect(() => {
    if (lead?.key === `part:${part.id}`) setWriting(true);
  }, [lead, part.id]);
  const set = (fields: Record<string, unknown>): EditOp[] => [{ op: 'part_set', partId: part.id, fields }];
  const first = ((part.kind === 'text' ? part.body : part.label) ?? '').split('\n')[0]?.trim() ?? '';
  const name = first === '' ? t(`beleg.part.${part.kind}`) : first;
  const dragged: Dragged = part.kind === 'group' ? { kind: 'block', id: part.id } : part.kind === 'text' ? { kind: 'text', id: part.id } : { kind: 'row', id: part.id };
  const what: Moving = { dragged, id: part.id, name };
  const still = locked || derived;
  const className = `beleg-lw is-${part.kind}${part.hidden ? ' is-hidden' : ''}${flash === part.id ? ' is-flash' : ''}${move.moving?.id === part.id ? ' is-from' : ''}`;
  const label = t(`beleg.part.${part.kind}`);
  const why = <OpenWhy keys={[`part:${part.id}`, `part:${part.id}:hidden`]} />;
  const body = { at: `part:${part.id}`, name: label, still: derived, stored: (part.kind === 'text' ? part.body : part.label) ?? '', ops: (text: string) => set(part.kind === 'text' ? { body: text } : { label: text }) };
  const hidden = wantedAt(draft, `part:${part.id}:hidden`, part.hidden);
  const print = (
    <PickIcon at={`part:${part.id}:hidden`} value={!hidden} held={part.hidden} name={label} says={t(hidden ? 'beleg.text.hidden' : 'beleg.text.prints')} words={t(hidden ? 'beleg.text.prints' : 'beleg.text.hidden')} pressed={!hidden} ops={() => set({ hidden: !hidden })}>
      {hidden ? <HideGlyph size={16} /> : <ShowGlyph size={16} />}
    </PickIcon>
  );
  const remove = part.sourceKind === null && (
    <ActIcon name={t(`beleg.remove.${part.kind}`)} ops={() => [{ op: 'part_remove', partId: part.id }]} say={t(`beleg.removed.${part.kind}`)} then={() => focusField('last')}>
      <CrossGlyph size={16} />
    </ActIcon>
  );
  // The head of a source stays behind: it names what this document bills (`lineSets.ts`).
  const keepTick = ticks !== null && <RowTick name={t('beleg.sets.tickRow', { name })} on={ticks.has(part.id)} off={row.coming === true || part.sourceKind !== null} onTick={(on) => ticks.tick(part.id, on)} />;
  const sum = part.kind === 'subtotal' ? (sheet.sheet?.partMinor[part.id] ?? null) : row.sumMinor;
  const moveButton = phone && !still && (
    <Ib name={t('beleg.move.name', { name })} data-field={`grip:${part.id}`} onClick={() => move.start(what)}>
      <MoveGlyph size={16} />
    </Ib>
  );
  if (phone && part.kind === 'text') {
    return (
      <div className={`${className}${writing ? ' is-open' : ''}`} data-slot={part.id} data-row={part.id} role="group" aria-label={`${t('beleg.part.text')}${first === '' ? '' : `: ${first}`}`}>
        <div className="beleg-prow">
          {keepTick}
          {still ? (
            <span className="beleg-prow-open beleg-read-text">{part.body}</span>
          ) : (
            <button type="button" className="beleg-prow-open beleg-prow-text" aria-expanded={writing} onClick={() => setWriting(!writing)}>
              <TextLinesGlyph size={14} />
              <span>{part.body}</span>
            </button>
          )}
          {moveButton}
        </div>
        {why}
        {writing && !still && (
          <div className="beleg-popen">
            <LongText {...body} placeholder={t('beleg.part.textHint')} open={whole} onOpen={setWhole} />
            <span className="beleg-acts">
              {print}
              {remove}
            </span>
          </div>
        )}
      </div>
    );
  }
  return (
    <div className={className} data-slot={part.id} data-row={part.id} role="group" aria-label={`${t(`beleg.part.${part.kind}`)}${first === '' ? '' : `: ${first}`}`}>
      <div className="beleg-ln">
        {!phone && (still ? <span className="beleg-grip is-still"><TextLinesGlyph size={14} /></span> : (
          <span className="beleg-lead">
            {keepTick}
            <Grip what={what} move={move} slot={part.id}>
              {part.kind === 'text' ? <TextLinesGlyph size={14} /> : <MoveGlyph size={14} />}
            </Grip>
          </span>
        ))}
        {phone && keepTick}
        {part.kind === 'text' && derived && <span className="beleg-wide beleg-read-text">{part.body}</span>}
        {part.kind === 'text' && !derived && (
          <span className="beleg-wide">
            <LongText {...body} placeholder={t('beleg.part.textHint')} fold={longPref !== 'whole'} open={whole} onOpen={setWhole} />
          </span>
        )}
        {part.kind === 'group' && (
          <span className="beleg-wide is-head">
            <Ib quiet name={t(folded ? 'beleg.group.unfold' : 'beleg.group.fold', { name })} aria-expanded={!folded} onClick={onFold}>
              {folded ? <ChevronRightGlyph size={16} /> : <ChevronDownGlyph size={16} />}
            </Ib>
            <TextField {...body} className="beleg-f is-plain" placeholder={t('beleg.part.groupHint')} />
            {part.sourceRef !== null && <span className="beleg-dim">{part.sourceRef}</span>}
          </span>
        )}
        {part.kind === 'subtotal' && (
          <span className="beleg-wide is-head">
            <TextField {...body} className="beleg-f is-plain" placeholder={t('beleg.part.subtotal')} />
          </span>
        )}
        {part.kind === 'page_break' && (
          <span className="beleg-wide is-break">
            <span className="beleg-rule" />
            {t('beleg.part.page_break')}
            <span className="beleg-rule" />
          </span>
        )}
        <span className={`beleg-amt t-num t-money${sheet.stale ? ' is-stale' : ''}`}>{sum === null ? '' : amountText(sum)}</span>
        <span className="beleg-acts">
          {part.kind === 'text' && !still && print}
          {!still && remove}
          {moveButton}
        </span>
      </div>
      {why}
    </div>
  );
}

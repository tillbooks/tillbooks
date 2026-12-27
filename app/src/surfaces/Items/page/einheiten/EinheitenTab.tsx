/**
 * The tab «Einheiten» of the item page (the owner's pick of 24.12.2026, «Table»; promises T1 to T16 in
 * docs/ux/artikel-einheiten-frame.md): one row per unit with what it holds, opened to its sizes by day; one line to convert;
 * beside it what moves on the next day a size changes.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useAgentAsk } from '../../../../app/agent/store';
import { useWorkspaceId } from '../../../../app/workspace';
import { ChevronRightGlyph, PlusGlyph } from '../../../../components/icons';
import { Select } from '../../../../components/Select';
import { ErrorBanner, PermissionDenied, useSkeletonHold } from '../../../../components/states';
import { useT } from '../../../../i18n';
import { bookToday } from '../../../../lib/bookDay';
import type { Line, Undo } from '../../../../lib/desk';
import { usePref } from '../../../../lib/prefs';
import { useDeskNow } from '../../../../lib/useDesk';
import { InRoom, useHome, useItemRoom } from '../parts/ItemRoom';
import { unitWord } from '../parts/qty';
import { useNarrow } from '../parts/TabRoom';
import { OWN_LINES, useUnitActs } from './acts';
import { Convert } from './Convert';
import { bySize, daysAhead, planned } from './model';
import { changesOn, MovesCard, type Open } from './Moves';
import { NewUnit, UnitRow, Uses, type Look } from './UnitRow';
import { useMoves, useUnits, type Units } from './useUnits';
import '../parts/card.css';
import './einheiten.css';

export interface EinheitenTabProps {
  itemId: string;
  canEdit: boolean;
  /** The way to another tab of the page; null where it is not shown. */
  door: (tab: 'preise' | 'einkauf' | 'lager' | 'stammdaten') => (() => void) | null;
}

/** One page per item: a size typed for one item never lands on another. */
export function EinheitenTab(props: EinheitenTabProps) {
  const workspaceId = useWorkspaceId();
  return (
    <InRoom id={props.itemId}>
      <Page key={`${workspaceId}:${props.itemId}`} {...props} />
    </InRoom>
  );
}

function Page(props: EinheitenTabProps) {
  const t = useT();
  const { desk } = useItemRoom();
  const { value, reading, error, again } = useUnits(desk, props.itemId);
  const waiting = useSkeletonHold(value === null && error === null);
  if (error !== null && value === null) {
    if (error.error === 'permission_denied') return <PermissionDenied />;
    return (
      <section className="ip-card ieu-failed" role="alert">
        <span>{t('itemEinheiten.failed')}</span>
        <button type="button" className="btn btn--secondary" onClick={again}>
          {t('itemEinheiten.again')}
        </button>
      </section>
    );
  }
  if (value === null || waiting) {
    return (
      <section className="ip-card ieu-wait" aria-busy="true">
        {[0, 1, 2, 3].map((row) => (
          <div key={row}>
            <i />
            <i />
            <i />
          </div>
        ))}
      </section>
    );
  }
  const { stock } = value;
  if (stock === null) {
    const go = props.door('stammdaten');
    return (
      <section className="ip-card">
        <p className="ip-empty">
          {t('itemEinheiten.noMain')}{' '}
          {go === null ? null : (
            <button type="button" className="ieu-link" onClick={go}>
              {t('itemPage.tab.stammdaten')}
            </button>
          )}
        </p>
      </section>
    );
  }
  return (
    <div className="ip-tab" aria-busy={reading}>
      {error === null ? null : <ErrorBanner error={error} context="read" onRetry={again} />}
      <Table {...props} data={value as Units & { stock: string }} />
    </div>
  );
}

/** The width of the tab: beside an open panel a wide window leaves it little. */
function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(1000);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null || typeof ResizeObserver === 'undefined') return undefined;
    const look = () => el.clientWidth > 0 && setWidth(el.clientWidth);
    look();
    const watch = new ResizeObserver(look);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  return { ref, width };
}
/** From here the card stands beside the table; it takes this much with the gap. */
const BESIDE = 900;
const CARD = 364;
/** From here the words and the bar code have columns of their own. */
const COLUMNS = 700;

function Table({ itemId, canEdit, door, data }: EinheitenTabProps & { data: Units & { stock: string } }) {
  const t = useT();
  const home = useHome();
  const { desk, card } = useItemRoom();
  const { units, stock, sells, priced } = data;
  const today = bookToday();
  const main = unitWord(t, stock);
  const acts = useUnitActs(desk, itemId, stock);
  const { ref, width } = useWidth();
  const phone = useNarrow();
  const [old, setOld] = usePref<string>('items.unit_old_sizes');
  // What the page opens with: the unit that gets a new size, else the smallest.
  const [first] = useState(() => {
    const sorted = bySize(units, today);
    return (sorted.find((u) => planned(u, today).length > 0) ?? sorted[0])?.unit ?? null;
  });
  const [adding, setAdding] = useState(false);
  /** Why a unit was not removed: what needs it, or the refusal. */
  const [stays, setStays] = useState<{ unit: string; uses: string[] | null; counts?: Readonly<Record<string, number>>; why?: string } | null>(null);
  const [refusedSell, setRefusedSell] = useState<string | null>(null);
  // Read again after another act: what was said about the state before is over.
  useEffect(() => {
    setStays(null);
    setRefusedSell(null);
  }, [units, sells]);

  // Ctrl+Z takes the last act of the tab back, also when its message has gone. Once: the step back is a write of its own, and
  // the engine refuses it when the unit was written again since.
  const { line } = useDeskNow(desk);
  const last = useRef<{ id: number; text: string; undo: Undo; why: Line['why'] } | null>(null);
  // Only a line an act of this tab left: the desk is the item's, and what another tab did is not taken back from here.
  if (line !== null && line.id !== last.current?.id) last.current = line.undo === undefined || line.refused !== undefined || !OWN_LINES.has(line.why) ? null : { id: line.id, text: line.text, undo: line.undo, why: line.why };
  const askAgent = useAgentAsk();
  const [undoKey] = usePref<boolean>('items.unit_undo_key');
  const shown = useRef(line);
  shown.current = line;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'z') return;
      const on = e.target as HTMLElement | null;
      // Only on this tab: not while a dialog or a hint stands open, and not from another part of the page.
      const here = on === null || on === document.body || on === document.documentElement || ref.current?.contains(on) === true;
      if (!here || document.querySelector('[role=dialog], [aria-modal=true], dialog[open]') !== null) return;
      // Inside a field with something typed the key is the field's own.
      if (on instanceof HTMLInputElement || on instanceof HTMLTextAreaElement) {
        if (on.dataset.dirty !== undefined || (on.dataset.at === undefined && on.value !== '')) return;
      } else if (on?.isContentEditable === true) return;
      const act = last.current;
      if (act === null) return;
      e.preventDefault();
      last.current = null;
      // A busy desk does nothing with it: its line still stands at the foot, so the next drawing holds the step again.
      if (shown.current?.id === act.id) void desk.back(act.id);
      else {
        void desk.beside({
          name: act.text,
          why: act.why,
          act: async (writes) => {
            const refused = await act.undo(writes);
            return refused === null ? { done: null } : { refused };
          },
        });
      }
    };
    if (undoKey === false) return undefined;
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [desk, undoKey, ref]);

  // A day only planned with the size that stands moves nothing: it has no card.
  const days = daysAhead(units, today).filter((d) => changesOn(units, d));
  const [asked, setAsked] = useState<string | null>(null);
  // A day entered just now (typed, moved, or taken over from the agent) is the day the card shows.
  const known = useRef(days);
  useEffect(() => {
    const fresh = days.filter((d) => !known.current.includes(d));
    known.current = days;
    if (fresh.length === 1) setAsked(fresh[0] as string);
  }, [days.join(' ')]);
  const day = asked !== null && days.includes(asked) ? asked : (days[0] ?? null);
  const moves = useMoves(desk, itemId, day);
  const beside = day !== null && width >= BESIDE && !phone;
  const look: Look = { wide: !phone && (beside ? width - CARD : width) >= COLUMNS, words: true, codes: true, old: old === 'shown', onOld: (show) => void setOld(show ? 'shown' : 'folded'), canEdit };

  const toPrices = door('preise');
  const sell = useRef<HTMLSpanElement>(null);
  // The records themselves are the agent's answer, as picked; without the agent on the page the lists stay the way.
  const keptDoors = (unit: string): Record<string, () => void> => {
    if (askAgent === null) return {};
    const kept = (records: 'orders' | 'series') => () => askAgent('unit_kept', { of: itemId, unit, records }, t(`itemAsk.example.kept.${records}`, { unit: unitWord(t, unit) }));
    return { so_line: kept('orders'), recurring_schedule: kept('series') };
  };
  const doors = {
    price_list_item: toPrices,
    price_list_group_price: toPrices,
    'item.unit_price': toPrices,
    'item.unit_purchase': door('einkauf'),
    // The foot's own field, opened: the unit is chosen there.
    'item.unit_sales': () => {
      setStays(null);
      const field = sell.current?.querySelector('button');
      field?.focus();
      field?.click();
    },
    document_line: '/documents',
    so_line: '/sales-orders',
    recurring_schedule: '/recurring',
    requisition_line: '/requisitions',
  };
  const open: Open = door;
  const options = [stock, ...bySize(units, today).map((u) => u.unit)];
  return (
    <div
      ref={ref}
      className="ieu"
      data-beside={beside || undefined}
      data-phone={phone || undefined}
      data-columns={look.wide || undefined}
      data-boxes
      // What was said about a unit that stays is over with the next act, or with Escape.
      onClickCapture={(e) => {
        const on = (e.target as Element).closest('button, a, [role="option"]');
        if (stays !== null && on !== null && on.closest('.ieu-x, .ieu-uses') === null) setStays(null);
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || stays === null) return;
        e.stopPropagation();
        setStays(null);
      }}
    >
      <section ref={card} tabIndex={-1} className="ip-card">
        <div className="ip-card__head">
          <h2>{t('itemPage.tab.einheiten')}</h2>
        </div>
        <table className="ieu-table" aria-label={t('itemPage.tab.einheiten')}>
          <thead>
            <tr>
              <th scope="col">{t('itemEinheiten.unit')}</th>
              <th scope="col" className="ieu-size">
                {t('itemEinheiten.content')}
                {look.wide ? null : ` ${main}`}
              </th>
              {look.wide && look.words ? <td /> : null}
              {look.wide && look.codes ? <th scope="col">{t('itemEinheiten.code')}</th> : null}
              <td className="ieu-x" />
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">
                <span className="ieu-name">
                  <span className="ieu-open" />
                  <span>
                    {main} <span className="ieu-dim">{t('itemEinheiten.main')}</span>
                  </span>
                </span>
              </th>
              <td />
              {look.wide && look.words ? <td /> : null}
              {look.wide && look.codes ? <td /> : null}
              <td />
            </tr>
            {bySize(units, today).map((u) => (
              <UnitRow
                key={u.unit}
                u={u}
                starts={u.unit === first}
                units={units}
                stock={stock}
                today={today}
                day={day}
                at={look}
                acts={acts}
                uses={stays?.unit !== u.unit ? null : stays.uses === null ? <span role="alert" className="ieu-box__why">{stays.why}</span> : <Uses uses={stays.uses} counts={stays.counts ?? {}} doors={{ ...doors, ...keptDoors(u.unit) }} />}
                onUses={(uses, why, counts) => setStays(uses === null && why === undefined ? null : { unit: u.unit, uses, ...(why === undefined ? {} : { why }), ...(counts === undefined ? {} : { counts }) })}
              />
            ))}
            {!canEdit ? null : adding ? (
              <NewUnit
                units={units}
                stock={stock}
                at={look}
                acts={acts}
                onEnd={() => {
                  setAdding(false);
                  home();
                }}
              />
            ) : (
              <tr className="ieu-more">
                <td colSpan={5}>
                  <button type="button" className="ieu-add" onClick={() => setAdding(true)}>
                    <PlusGlyph size={16} />
                    {t('itemEinheiten.newUnit')}
                  </button>
                </td>
              </tr>
            )}
          </tbody>
        </table>
        {units.length === 0 ? null : (
          <>
            <Convert units={units} stock={stock} today={today} />
            <div className="ieu-foot">
              <span className="ieu-pair" ref={sell}>
                <span className="ieu-dim">{t('itemEinheiten.sells')}</span>
                {canEdit ? (
                  <Select
                    ariaLabel={t('itemEinheiten.sells')}
                    value={sells ?? stock}
                    options={options.map((x) => ({ value: x, label: unitWord(t, x) }))}
                    invalid={refusedSell !== null}
                    onChange={(to) => {
                      const next = to === stock ? null : to;
                      setRefusedSell(null);
                      void acts.sellIn(data, next).then(setRefusedSell);
                    }}
                  />
                ) : (
                  <span className="ieu-sells">{unitWord(t, sells ?? stock)}</span>
                )}
              </span>
              <span className="ieu-pair">
                <span className="ieu-dim">{t('itemEinheiten.pricedIn')}</span>
                {toPrices === null ? (
                  <span>{unitWord(t, priced ?? stock)}</span>
                ) : (
                  <button type="button" className="ieu-door" onClick={toPrices}>
                    {unitWord(t, priced ?? stock)}
                    <ChevronRightGlyph size={16} />
                  </button>
                )}
              </span>
              {refusedSell === null ? null : (
                <span role="alert" className="ieu-box__why">
                  {refusedSell}
                </span>
              )}
            </div>
          </>
        )}
      </section>
      {day === null ? null : <MovesCard read={moves} data={data} day={day} days={days} onDay={setAsked} open={open} wide={!beside && !phone} />}
    </div>
  );
}

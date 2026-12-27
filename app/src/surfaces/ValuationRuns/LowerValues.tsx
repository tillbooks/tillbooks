/**
 * J06 §11.10, the lower values of OR 960c where a run is started: one table of the goods at the cut-off, with one field per
 * item for what a unit can be sold for after the costs still to come. What a value takes off stands beside it before
 * anything is drafted or booked. Shared by the runs surface and the Lager steps, like `ChangeReasons`.
 *
 * Every figure is the engine's (`inventory_valuation_preview` per place, the way the run itself values; it writes nothing).
 * A value typed here is given to the run, which records it as a statement for the whole item when it is posted; a value
 * that stands already is in its field. Lifting or ending one is an act of its own on «Lagerbewertung».
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import { Field } from '../../components/Field';
import { refusalText } from '../../components/states';
import { recordedNotes, WriteDownNotes } from '../../components/WriteDownNotes';
import { useTableList, type TableColumn } from '../../components/TableList';
import { DataTable } from '../../components/DataTable';
import { formatMoney, useI18n } from '../../i18n';
import { isErr, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { plainNumber } from '../../lib/plainNumber';
import { parseFrancsToMinor } from '../../lib/stockInput';
import { PHONE, useMedia } from '../Reports/useMedia';
import { accountsNamedIn, stockRefusal } from './ChangeReasons';
import './ValuationRuns.css';

/** One item of a valuation, summed over its places. */
export interface ValuedItem {
  itemId: string;
  itemName: string;
  qty: number;
  /** Pieces nobody recorded a cost for: they are worth nothing in the valuation. */
  uncostedQty: number;
  costUnitRappen: number | null;
  /** The value that stands for the whole item on the day, null where none does. */
  standingRappen: number | null;
  /** What all its statements and the value typed for it take off. */
  writeDownRappen: number;
}
export type GivenValues = Record<string, number>;
interface Goods {
  asOf: string;
  items: ValuedItem[];
  /** What the engine says about each value given (J06 §11.10). */
  given: Record<string, unknown>[];
}

/** What the preview hands to the run it starts (router state): its day, and the value typed for its item. */
export interface RunStart {
  workspaceId: string;
  asOf: string;
  /** As typed: the field here says what is wrong with it, or what it takes off. */
  lower?: {
    itemId: string;
    itemName: string;
    text: string;
    reason: string;
    /** The day a recorded value begins, where nobody typed it: from there on the run reads it by itself. */
    since?: string;
  };
}
export function runStartOf(state: unknown, workspaceId: string | null): RunStart | null {
  const s = (state as { valuationRun?: RunStart } | null)?.valuationRun;
  return s !== undefined && s !== null && s.workspaceId === workspaceId && typeof s.asOf === 'string' ? s : null;
}

/** Whole Rappen as a person types them: 3800 is "38.00". */
const francsText = (rappen: number): string => `${Math.trunc(rappen / 100)}.${String(rappen % 100).padStart(2, '0')}`;

/** Every field that holds an amount, by item. */
function amountsOf(typed: Record<string, string>): GivenValues {
  const read: GivenValues = {};
  for (const [itemId, text] of Object.entries(typed)) {
    const value = parseFrancsToMinor(text);
    if (value !== null && Number.isSafeInteger(value)) read[itemId] = value;
  }
  return read;
}

const num = (v: unknown): number => (typeof v === 'number' ? v : 0);

/** The rows per place as items. A unit costs what the pieces with a recorded cost come to. */
function goodsOf(body: unknown, asOf: string): Goods {
  const b = body as { items?: unknown; givenValues?: unknown };
  const items = new Map<string, ValuedItem & { costed: number; cost: number; value: number }>();
  for (const r of (Array.isArray(b.items) ? b.items : []) as Record<string, unknown>[]) {
    const itemId = String(r.itemId ?? '');
    const standing = (r.standingWriteDown as { unitValueMinor?: unknown } | null | undefined)?.unitValueMinor;
    const i = items.get(itemId) ?? { itemId, itemName: String(r.itemName ?? itemId), qty: 0, uncostedQty: 0, costUnitRappen: null, standingRappen: typeof standing === 'number' ? standing : null, writeDownRappen: 0, costed: 0, cost: 0, value: 0 };
    i.qty += num(r.qtyOnHand);
    i.uncostedQty += num(r.uncostedQty);
    i.costed += num(r.costedQty);
    i.cost += num(r.costValueMinor);
    i.value += num(r.totalValueMinor);
    i.writeDownRappen += num(r.writeDownMinor);
    items.set(itemId, i);
  }
  return {
    asOf,
    items: [...items.values()]
      .filter((i) => i.qty !== 0 || i.value !== 0)
      .map(({ costed, cost, value: _value, ...i }) => ({ ...i, costUnitRappen: costed > 0 ? Math.round(cost / costed) : null })),
    given: Array.isArray(b.givenValues) ? (b.givenValues as Record<string, unknown>[]) : [],
  };
}

export interface LowerValuesState {
  /** The goods at the cut-off as the engine values them with what was typed, or null while nothing is read. */
  goods: Goods | null;
  error: Err | null;
  /** What the person says on this day, as typed. */
  typed: Record<string, string>;
  type: (itemId: string, text: string) => void;
  /** Value the goods again with what is typed: a field was left. */
  settle: () => void;
  /** Empty fields, or the one the preview filled. */
  reset: (start?: RunStart['lower']) => void;
  /** Items with a value typed that are not there on this day: no field, so they are named. */
  absent: { itemId: string; itemName: string }[];
  reason: string;
  setReason: (text: string) => void;
  /**
   * What a run is started with: the fields on screen, so never a value of an item that is not there on this day. Null while
   * one holds no amount or the goods of the day are not read yet. Nothing typed: nothing to send.
   */
  given: { netRealisableValues?: GivenValues; writeDownReason?: string } | null;
  wrong: string[];
  /** Read the goods again: the figures beside a draft are those of the draft. */
  refresh: () => void;
  /** Whether the company asks for a reason (`valuation.writedown_reason_required`): the engine says so. */
  reasonAsked: boolean;
  askReason: () => void;
}

/**
 * The goods at a cut-off and what a person says they are worth. Reads only while `active`. What is typed is the one source:
 * the table is asked with every amount in it, on every day, and the run gets those of the items the table shows.
 */
export function useLowerValues(workspaceId: string | null, asOf: string, active: boolean): LowerValuesState {
  const client = useClient();
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [sent, setSent] = useState<GivenValues>({});
  const [handed, setHanded] = useState<{ itemId: string; since: string } | null>(null);
  const [reason, setReason] = useState('');
  const [reasonAsked, setReasonAsked] = useState(false);
  const [round, setRound] = useState(0);
  const [goods, setGoods] = useState<Goods | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  const [error, setError] = useState<Err | null>(null);

  const reset = useCallback((start?: RunStart['lower']) => {
    const first: Record<string, string> = start === undefined ? {} : { [start.itemId]: start.text };
    setTyped(first);
    setHanded(start?.since === undefined ? null : { itemId: start.itemId, since: start.since });
    setSent(amountsOf(first));
    setNames(start === undefined ? {} : { [start.itemId]: start.itemName });
    setReason(start?.reason ?? '');
    setReasonAsked((start?.reason ?? '') !== '');
    setGoods(null);
    setError(null);
  }, []);
  // What was typed for one company never reaches another.
  const [shown, setShown] = useState(workspaceId);
  if (shown !== workspaceId) {
    setShown(workspaceId);
    if (shown !== null) reset();
  }

  // A recorded value handed over for an earlier day says nothing from the day it begins: stated again it would bind a place
  // or lot with a value of its own (§11.4). Typed here, it is what the person says.
  const silent = handed !== null && asOf >= handed.since ? handed.itemId : null;
  const spoken = <T,>(of: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(of).filter(([id]) => id !== silent));
  const said = spoken(typed);

  const read = useCallback(
    async (given: GivenValues) =>
      (await client.call('inventory_valuation_preview', { workspaceId, asOf, valueByLocation: true, ...(Object.keys(given).length > 0 ? { netRealisableValues: given } : {}) })).body,
    [client, workspaceId, asOf],
  );
  const key = JSON.stringify(spoken(sent));
  const seq = useRef(0);
  useEffect(() => {
    const mine = ++seq.current;
    if (!active) return; // what was read stays: a question answered on a later step calculates with it
    if (workspaceId === null || asOf === '') {
      setGoods(null);
      setError(null);
      return;
    }
    void (async () => {
      let values = JSON.parse(key) as GivenValues;
      let body = await read(values);
      // A refused value leaves the goods of this day on screen, as they stand without it, with the field to put it right.
      let shown = isErr(body) && Object.keys(values).length > 0 ? await read({}) : body;
      const there = new Set(isErr(shown) ? [] : goodsOf(shown, asOf).items.map((i) => i.itemId));
      const here = Object.entries(values).filter(([id]) => there.has(id));
      // A value typed for another day, of an item that is not there on this one, has no field and says nothing here.
      if (!isErr(shown) && here.length < Object.keys(values).length) {
        values = Object.fromEntries(here);
        body = await read(values);
        if (!isErr(body)) shown = body;
      }
      if (mine !== seq.current) return; // a later read answers
      setError(isErr(body) ? body : null);
      const latest = isErr(shown) ? null : goodsOf(shown, asOf);
      setGoods(latest);
      if (latest !== null) setNames((now) => ({ ...now, ...Object.fromEntries(latest.items.map((i) => [i.itemId, i.itemName])) }));
    })();
  }, [read, workspaceId, asOf, active, key, round]);

  const type = (itemId: string, text: string) => {
    setTyped((now) => ({ ...now, [itemId]: text }));
    if (handed?.itemId !== itemId) return;
    // From here on the person speaks for it, and an amount that was silent is not asked about again meanwhile.
    setHanded(null);
    if (silent !== null) setSent(({ [itemId]: _silent, ...rest }) => rest);
  };
  const settle = useCallback(() => {
    // An emptied field shows again what stands. A run cannot end a statement, so it says where that is done.
    const emptied = Object.keys(typed).filter((id) => (typed[id] as string).trim() === '');
    if (emptied.length > 0) setTyped((now) => Object.fromEntries(Object.entries(now).filter(([id]) => !emptied.includes(id))));
    setSent(amountsOf(typed));
    const stands = emptied.find((id) => sent[id] === undefined && (goods?.items ?? []).some((i) => i.itemId === id && i.standingRappen !== null));
    if (stands !== undefined) setError({ ok: false, error: 'write_down_stands', itemId: stands });
  }, [typed, sent, goods]);
  const refresh = useCallback(() => {
    setSent(amountsOf(typed));
    setRound((n) => n + 1);
  }, [typed]);
  const askReason = useCallback(() => setReasonAsked(true), []);

  const amounts = amountsOf(said);
  const filled = Object.keys(said).filter((id) => (said[id] as string).trim() !== '');
  const there = new Set(goods?.items.map((i) => i.itemId));
  const wrong = filled.filter((id) => there.has(id) && amounts[id] === undefined);
  const absent = goods?.asOf === asOf ? filled.filter((id) => !there.has(id)).map((itemId) => ({ itemId, itemName: names[itemId] ?? itemId })) : [];
  const values = Object.fromEntries(Object.entries(amounts).filter(([id]) => there.has(id)));
  const given =
    filled.length === 0 ? {}
    : wrong.length > 0 || goods?.asOf !== asOf ? null
    : Object.keys(values).length === 0 ? {}
    : { netRealisableValues: values, ...(reason.trim() === '' ? {} : { writeDownReason: reason.trim() }) };
  return { goods, error, typed: said, type, settle, reset, absent, reason, setReason, given, wrong, refresh, reasonAsked, askReason };
}

/** The sentence of a refusal while a run is made: about a lower value it names the item, and where the value is changed. */
export function runRefusal(t: ReturnType<typeof useI18n>['t'], e: Err, items: readonly ValuedItem[] = []): string | undefined {
  const item = items.find((i) => i.itemId === e.itemId)?.itemName ?? '';
  if (e.error === 'write_down_stands') return t('invRun.lower.stands', { item });
  if (e.error === 'reason_required') return refusalText(t, e, { own: 'invValuation.errors' });
  return refusalText(t, stockRefusal(e), { own: 'stock.error', params: accountsNamedIn(e) });
}

/** The reason of a write-down, only where the company asks for one (`valuation.writedown_reason_required`). */
export function WriteDownReason({ edit, disabled }: { edit: LowerValuesState; disabled: boolean }) {
  const { t } = useI18n();
  if (!edit.reasonAsked) return null;
  return (
    <Field label={t('invValuation.writeDownReason')}>
      <input className="field" disabled={disabled} value={edit.reason} onChange={(e) => edit.setReason(e.target.value)} />
    </Field>
  );
}

/** What the lines of a run take off, by item: what the question before the post names. */
export function WrittenDown({ lines }: { lines: unknown }) {
  const { t } = useI18n();
  const down = new Map<string, { name: string; off: number }>();
  for (const l of (Array.isArray(lines) ? lines : []) as Record<string, unknown>[]) {
    const id = String(l.itemId ?? '');
    down.set(id, { name: String(l.itemName ?? id), off: (down.get(id)?.off ?? 0) + num(l.writeDownRappen) });
  }
  const said = [...down].filter(([, d]) => d.off > 0);
  if (said.length === 0) return null;
  return (
    <ul className="valrun-reasons" data-testid="written-down">
      {said.map(([id, d]) => (
        <li key={id}>
          {t('invRun.lower.writeDown')} {d.name}: <strong className="t-money">{formatMoney(d.off, 'CHF')}</strong>
        </li>
      ))}
    </ul>
  );
}

const rowKey = (i: ValuedItem): string => i.itemId;

/**
 * The goods of a valuation, one line per item: what there is and what it cost stand under the name, so what a value takes
 * off is in sight beside its field, in a drawer too. On a phone it stands under the name as well.
 */
export function LowerValuesTable({ edit, onEdit, disabled }: { edit: LowerValuesState; onEdit: () => void; disabled: boolean }) {
  const { t } = useI18n();
  const phone = useMedia(PHONE);
  const items = edit.goods?.items ?? [];
  const given = edit.goods?.given ?? [];
  const field = (i: ValuedItem): ReactNode => {
    const bad = edit.wrong.includes(i.itemId);
    return (
      <input
        className="field t-num valrun-lower"
        inputMode="decimal"
        disabled={disabled}
        aria-label={t('invRun.lower.label', { item: i.itemName })}
        aria-invalid={bad || undefined}
        aria-describedby={bad ? 'valrun-lower-wrong' : undefined}
        value={edit.typed[i.itemId] ?? (i.standingRappen === null ? '' : francsText(i.standingRappen))}
        onChange={(e) => {
          edit.type(i.itemId, e.target.value);
          onEdit();
        }}
        onBlur={edit.settle}
      />
    );
  };
  const item = (i: ValuedItem): ReactNode => (
    <span className="valrun-item">
      <span>{i.itemName}</span>
      <span className="valrun-item__cost">
        {[
          i.uncostedQty !== 0 && i.costUnitRappen === null ? '' : `${plainNumber(i.qty - i.uncostedQty)}${i.costUnitRappen === null ? '' : ` × ${formatMoney(i.costUnitRappen, 'CHF')}`}`,
          i.uncostedQty === 0 ? '' : t('invRun.lower.uncosted', { qty: plainNumber(i.uncostedQty) }),
        ]
          .filter((x) => x !== '')
          .join(', ')}
      </span>
      {phone && i.writeDownRappen > 0 ? (
        <span className="valrun-item__cost">
          {t('invRun.lower.writeDown')} <strong className="t-money">{formatMoney(i.writeDownRappen, 'CHF')}</strong>
        </span>
      ) : null}
    </span>
  );
  const columns: TableColumn<ValuedItem>[] = [
    { key: 'item', name: true, header: t('invRun.col.item'), value: (i) => i.itemName, render: item },
    { key: 'lower', header: t(phone ? 'invRun.lower.short' : 'invRun.lower.value'), align: 'end', control: true, render: field },
    // A column that says nothing in any row is folded (S32).
    ...(!phone && items.some((i) => i.writeDownRappen > 0) ? [{ key: 'writeDown', header: t('invRun.lower.writeDown'), kind: 'amount', value: (i) => (i.writeDownRappen > 0 ? { minor: i.writeDownRappen, currency: 'CHF' } : null) } satisfies TableColumn<ValuedItem>] : []),
  ];
  // The run books every item, so the list sorts and never hides one.
  const list = useTableList({ id: 'valuation-goods', columns, rows: items, rowKey, loads: 'all', sortOnly: true });
  // A value that changes nothing says why; one that stands already is in its field.
  const idle = given.filter((g) => g.lowers !== true && g.reason !== 'already_stands');
  if (items.length === 0 && edit.absent.length === 0) return null;
  return (
    <div className="valrun-lowers" data-testid="lower-values">
      {items.length > 0 ? <DataTable list={list} caption={t('invRun.caption.lines')} /> : null}
      {edit.wrong.length > 0 ? (
        <p className="field-error" id="valrun-lower-wrong" role="alert">
          {t('invRun.lower.wrong')}
        </p>
      ) : null}
      {idle.length + edit.absent.length > 0 ? (
        <ul className="valrun-reasons" data-testid="lower-idle">
          {idle.map((g) => (
            <li key={String(g.itemId)}>
              {String(g.itemName ?? g.itemId)}: {refusalText(t, { ok: false, error: String(g.reason) }, { own: 'invValuation.errors' })}
            </li>
          ))}
          {edit.absent.map(({ itemId, itemName }) => (
            <li key={itemId}>
              {itemName}: {t('invValuation.errors.nothing_to_write_down')}
            </li>
          ))}
        </ul>
      ) : null}
      <WriteDownNotes notes={given.flatMap(recordedNotes)} />
    </div>
  );
}

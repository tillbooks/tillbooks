/**
 * D236 ek-blanket-calloff, the owner's pick «Quantities in the agreement» (24.12.2026): the lines of an agreement with a
 * quantity field each. A line left empty is not ordered, «Alles» fills in what is left, and more than is left is said and
 * never stopped (`blanket_overrun`). A line that is used up, or that names no item, stays in sight and takes no quantity.
 * The amount is counted by the engine's own line arithmetic; the draft is priced by the engine again (`prepareCallOff`).
 */
import { useEffect, useRef, useState } from 'react';

import { formatMoney, groupThousands, useT } from '../../i18n';
import { formatQtyMilli, formatUnitPriceMicro, parseQtyMilli, parseScaledDecimal } from '../../lib/decimalInput';
import { lineTotalRappen } from '../../../../src/core/purchase/poLineMath.js';

export interface AgreementLine {
  blanketLineId: string;
  itemId: string | null;
  name: string;
  /** Where the line goes, when it names a place. */
  place: string | null;
  remainingQty: number;
  unitPriceMicro: number | null;
  priceUnit: number;
  /** The word the quantity is counted in; empty when the item has none. */
  unit: string;
}

export interface CallOffPick {
  blanketLineId: string;
  qtyMilli: number;
}

/** A line goods can be called off from: it names an item, and something is left of it. */
export const callable = (l: Pick<AgreementLine, 'itemId' | 'remainingQty'>): boolean => l.itemId !== null && l.remainingQty > 0;
const leftMilli = (l: Pick<AgreementLine, 'remainingQty'>): number => Math.round(l.remainingQty * 1000);
const grouped = (milli: number): string => {
  const [whole = '', part] = formatQtyMilli(milli).split('.');
  return part === undefined ? groupThousands(whole) : `${groupThousands(whole)}.${part}`;
};

/** What stands in the quantity fields, per agreement line. */
export type Typed = Record<string, string>;

/** What was typed on each line: the quantities, and whether one does not read. An empty field and a zero order nothing. */
export function picksOf(lines: readonly AgreementLine[], typed: Typed): { picks: CallOffPick[]; bad: ReadonlySet<string> } {
  const picks: CallOffPick[] = [];
  const bad = new Set<string>();
  for (const l of lines.filter(callable)) {
    const raw = typed[l.blanketLineId] ?? '';
    const qtyMilli = parseQtyMilli(raw);
    if (qtyMilli !== null) picks.push({ blanketLineId: l.blanketLineId, qtyMilli });
    else if (raw.trim() !== '' && parseScaledDecimal(raw, 3) !== 0) bad.add(l.blanketLineId);
  }
  return { picks, bad };
}

/** The net of what is chosen; null while a chosen line has no price. */
function netOf(lines: readonly AgreementLine[], picks: readonly CallOffPick[]): number | null {
  let net = 0;
  for (const p of picks) {
    const l = lines.find((x) => x.blanketLineId === p.blanketLineId);
    if (l === undefined || l.unitPriceMicro === null) return null;
    net += lineTotalRappen(p.qtyMilli, l.unitPriceMicro, l.priceUnit);
  }
  return net;
}

/** The page keeps what was typed (`typed`, `setTyped`), so an agreement closed by mistake still has its quantities. */
export function callOffEntry(lines: readonly AgreementLine[], typed: Typed, setTyped: (next: Typed) => void) {
  return {
    lines,
    typed,
    ...picksOf(lines, typed),
    // A field emptied again is a field nobody typed into.
    type: (id: string, value: string) => setTyped(Object.fromEntries(Object.entries({ ...typed, [id]: value }).filter(([, v]) => v !== ''))),
    all: () => setTyped(Object.fromEntries(lines.filter(callable).map((l) => [l.blanketLineId, formatQtyMilli(leftMilli(l))]))),
  };
}
export type CallOffEntry = ReturnType<typeof callOffEntry>;

export function CallOffTable({ entry, currency }: { entry: CallOffEntry; currency: string }) {
  const t = useT();
  // «Abrufen» was pressed to type a quantity. A finger gets the table first: the keyboard would stand over it.
  const table = useRef<HTMLTableElement | null>(null);
  useEffect(() => {
    if (window.matchMedia?.('(pointer: coarse)').matches !== true) table.current?.querySelector('input')?.focus();
  }, []);
  const units = new Set(entry.lines.filter(callable).map((l) => l.unit));
  // One unit for all stands once, in the head; several stand at their line.
  const [one] = units.size === 1 ? [...units] : [''];
  return (
    <table ref={table} className="po-lines po-calloff">
      <caption className="visually-hidden">{t('po.callOff.caption')}</caption>
      <thead>
        <tr>
          <th scope="col">{t('po.field.item')}</th>
          <th scope="col" className="num po-calloff__price">{t('po.d236.field.priceIn', { currency })}</th>
          <th scope="col" className="num">{t('po.callOff.left')}</th>
          <th scope="col" className="num">{one === '' || one === undefined ? t('po.callOff.qty') : t('po.callOff.qtyIn', { unit: one })}</th>
        </tr>
      </thead>
      <tbody>
        {entry.lines.map((l) => {
          const id = l.blanketLineId;
          const price = l.unitPriceMicro === null ? t('states.priceMissing') : `${formatUnitPriceMicro(l.unitPriceMicro)}${l.priceUnit > 1 ? ` / ${l.priceUnit}` : ''}`;
          const over = (entry.picks.find((p) => p.blanketLineId === id)?.qtyMilli ?? 0) - leftMilli(l);
          const said = (milli: number): string => `${grouped(milli)} ${l.unit}`.trim();
          return (
            <tr key={id} className={callable(l) ? undefined : 'po-calloff__off'}>
              <td className="po-lines__item">
                {l.name}
                {l.place !== null && <span className="po-lines__sub">{l.place}</span>}
                <span className="po-lines__sub po-calloff__priceBelow">{l.unitPriceMicro === null ? price : `${currency} ${price}`}</span>
              </td>
              <td className="num po-calloff__price">{price}</td>
              <td className="num">{l.itemId === null ? t('po.callOff.noItem') : l.remainingQty > 0 ? said(leftMilli(l)) : t('po.w3.blanket.state.used_up')}</td>
              <td className="num">
                {callable(l) && (
                  <>
                    <input
                      className="field t-num po-num"
                      type="text"
                      inputMode="decimal"
                      aria-label={t('po.callOff.qtyOf', { line: [l.name, l.place, l.unitPriceMicro === null ? null : `${currency} ${price}`, l.unit].filter(Boolean).join(', ') })}
                      aria-invalid={entry.bad.has(id) || undefined}
                      value={entry.typed[id] ?? ''}
                      onChange={(e) => entry.type(id, e.target.value)}
                    />
                    {over > 0 && (
                      <button type="button" className="po-calloff__over" onClick={() => entry.type(id, formatQtyMilli(leftMilli(l)))}>
                        {t('po.callOff.over', { qty: said(over) })}
                        <b>{t('po.callOff.take', { qty: grouped(leftMilli(l)) })}</b>
                      </button>
                    )}
                  </>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** The foot: what is chosen costs, everything that is left, and the draft. */
export function CallOffActs({ entry, currency, onCreate }: { entry: CallOffEntry; currency: string; onCreate: (picks: CallOffPick[]) => Promise<void> }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const { picks, bad } = entry;
  const net = netOf(entry.lines, picks);
  const why = bad.size > 0 ? t('po.error.invalid_qty') : picks.length === 0 ? t('po.callOff.nothing') : undefined;
  return (
    <>
      <span className="po-calloff__net t-money" role="status">
        {picks.length === 0 ? '' : net === null ? t('states.priceMissing') : formatMoney(net, currency)}
      </span>
      <button type="button" className="btn btn--secondary" onClick={entry.all}>
        {t('po.callOff.all')}
      </button>
      <button
        type="button"
        className="btn btn--primary"
        disabled={why !== undefined || busy}
        title={why}
        onClick={() => {
          setBusy(true);
          void onCreate(picks).finally(() => setBusy(false));
        }}
      >
        {t('po.w3.action.callOff')}
      </button>
    </>
  );
}

/**
 * THE STOCK LINE (S7, S13; COMPONENTS.md block 4): Am Lager − Gesperrt − Reserviert = Frei, then Wareneingang. One component
 * for the tab «Lager», the box on the first page and a list. Every figure is a door: a click says which one, the host
 * opens what it is made of. Red only below zero. On a phone the line is the same sum in rows, the result last.
 */
import { Fragment, type ReactNode } from 'react';

import { formatDate, useT } from '../../../../i18n';
import { nextGoods, ordersOf, sitesOf, type ItemStock, type LagerDoor, type Location, type Warehouse } from '../lager/model';
import { qtyText, unitWord } from './qty';
import './StockLine.css';

export interface StockLineProps {
  stock: ItemStock;
  warehouses: readonly Warehouse[];
  locations: readonly Location[];
  /** The figure that stands open; leave it out where the line only leads somewhere. */
  sel?: LagerDoor | null;
  onOpen: (door: LagerDoor) => void;
  /** `big` on the work screen, `small` in a box. */
  size?: 'big' | 'small';
  /** Leaves the goods still to come away. */
  short?: boolean;
}

/** Parts beside each other; a line breaks between two of them, never inside one. */
const Parts = ({ of }: { of: readonly string[] }) => of.map((p, i) => <Fragment key={p}>{i === 0 ? '' : ' '}<span className="stock-line__part">{i === of.length - 1 ? p : `${p} ·`}</span></Fragment>);

export function StockLine({ stock, warehouses, locations, sel, onOpen, size = 'big', short = false }: StockLineProps) {
  const t = useT();
  const unit = unitWord(t, stock.unit);
  const next = nextGoods(stock);
  const sites = sitesOf(stock, warehouses, locations).filter((s) => s.onHand !== 0);
  const orders = ordersOf(stock);
  const lots = stock.blockedParts;
  const inbound = [
    stock.inInspection !== 0 ? t('itemLager.sub.inspection', { n: qtyText(stock.inInspection) }) : null,
    stock.onOrder !== 0 ? t('itemLager.sub.ordered', { n: qtyText(stock.onOrder) }) : null,
  ].filter((x) => x !== null);
  const under: Record<Exclude<LagerDoor, 'moves'>, string | string[]> = {
    on_hand: sites.map((s) => `${s.name} ${qtyText(s.onHand)}`),
    blocked:
      lots.length === 0
        ? ''
        : lots.length === 1 && lots[0]!.reason === 'expired'
          ? t('itemLager.sub.expired', { lot: lots[0]!.number })
          : lots.length === 1 && lots[0]!.reason === 'day_unreadable'
            ? t('itemLager.sub.day_unreadable', { lot: lots[0]!.number })
          : new Set(lots.map((l) => l.lotId ?? l.serialId)).size === 1
            ? lots[0]!.number
            : t('itemLager.sub.lots', { n: new Set(lots.map((l) => l.lotId ?? l.serialId)).size }),
    reserved: stock.reservedWithheld ? '' : orders === 0 ? '' : orders === 1 ? t('itemLager.sub.oneOrder') : t('itemLager.sub.orders', { n: orders }),
    free: next === null ? '' : next.what === 'inspection' ? t('itemLager.sub.afterInspection', { n: qtyText(next.free) }) : t('itemLager.sub.onDay', { day: formatDate(next.day), n: qtyText(next.free) }),
    inbound,
  };
  const figure = (door: Exclude<LagerDoor, 'moves'>, value: number): ReactNode => (
    <button
      type="button"
      className="stock-line__item"
      data-door={door}
      {...(sel === undefined ? {} : { 'aria-pressed': sel === door })}
      onClick={() => onOpen(door)}
    >
      <span className="stock-line__label">{t(`itemLager.figure.${door}`)}</span>
      <span className="stock-line__value" data-negative={value < 0 || undefined}>
        {qtyText(value)}
        <span className="stock-line__unit"> {unit}</span>
      </span>
      <span className="stock-line__sub">{Array.isArray(under[door]) ? <Parts of={under[door] as string[]} /> : under[door]}</span>
    </button>
  );
  const sum: [string | null, Exclude<LagerDoor, 'moves'>, number][] = [
    [null, 'on_hand', stock.onHand],
    ['\u2212', 'blocked', stock.blocked],
    ['\u2212', 'reserved', stock.reserved],
    ['=', 'free', stock.free],
  ];
  return (
    <div className="stock-line" data-size={size} role="group" aria-label={t('itemLager.line')}>
      {sum.map(([sign, door, value]) => (
        <Fragment key={door}>
          {sign === null ? null : (
            <span className="stock-line__sign" aria-hidden="true">
              {sign}
            </span>
          )}
          {figure(door, value)}
        </Fragment>
      ))}
      {short ? null : (
        <>
          <span className="stock-line__gap" aria-hidden="true" />
          {figure('inbound', stock.onOrder + stock.inInspection)}
        </>
      )}
    </div>
  );
}

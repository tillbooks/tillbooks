/**
 * UI pass 25.11.2026, Einkauf pick A "Liste mit Zeile" (and C "Liste und Bestellung nebeneinander"): ONE order read
 * whole, the panel that opens under its row (A) or beside the list (C). The head (supplier, ordered, expected, the
 * supplier's confirmation, the version), the lines with ordered, received and open, the goods receipts, the bill and
 * its match. Every figure is the engine's (`po_get`, `po_bill_links`): the panel formats integer Rappen and adds
 * nothing up. The acts are the order's own: send a draft, record a receipt, and "Alle Aktionen" opens the full order
 * (the existing drawer, every verb, refusal and reason prompt unchanged). Nothing here posts, so nothing is brass.
 *
 * `ChainMarks` is the three small marks of a row: ordered, delivered, billed (done, part or not yet).
 */
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { formatDate, formatMoney, useT } from '../../i18n';
import { IconButton } from '../../components/IconButton';
import { Status, type StatusKind } from '../../components/Status';
import { WarnTriangleGlyph } from '../../components/icons';
import { NavIcon } from '../../app/nav-icons';
import { bookDayOf } from '../../lib/bookDay';
import { unitPriceText } from '../../lib/decimalInput';
import { vatWord } from '../../lib/vatWord';
import { billHref } from '../../lib/addresses';
import { NextStep, stepAt, type Advice } from './OrderAdvice';
import { SendActs, type StopState, type SendAnyway } from './SendActs';

/** The order row fields the panel and the marks read (a subset of `po_list`'s row). */
export interface PanelOrder {
  id: string;
  number: string;
  /** `blanket` is an agreement: it is called off, never received (`blanket_not_receivable`). */
  kind?: string;
  status: string;
  revision: number;
  currency: string;
  netRappen?: number;
  /** Lines without a price: the total is not known then. */
  unpricedLines?: number;
  vatRappen?: number;
  totalRappen: number;
  orderDate?: string | null;
  expectedOn: string | null;
  supplierReference?: string | null;
  confirmedOn?: string | null;
  billingStatus?: string;
  overdue?: boolean;
  /** D353: on hold; what it stops is not offered here. */
  hold?: { stopsReceipts: boolean } | null;
}

export interface PanelLine {
  id: string;
  itemId: string | null;
  itemName?: string | null;
  description: string | null;
  qty: number;
  /** Null while nobody has a price for the line. */
  unitPriceRappen: number | null;
  /** The exact price, per `priceUnit`: what times the quantity is the amount beside it. */
  unitPriceMicro?: number | null;
  priceUnit?: number;
  lineTotalRappen?: number | null;
  taxCode?: string | null;
  projectId?: string | null;
  /** D354 buy-places: where this line goes; absent: with the order. */
  locationName?: string | null;
  purchaseUnit?: string | null;
  purchaseFactor?: number | null;
  receivedQty: number;
  openQty: number;
}

export interface PanelDetail {
  po: PanelOrder;
  lines: PanelLine[];
  receipts: { id: string; receivedAt: string }[];
  matches: { id: string; billId: string; status: string; priceVarianceRappen: number }[];
}

export interface PanelBill {
  billId: string;
  billNumber: string | null;
  billNetMinor: number | null;
  billStatus?: string | null;
  billCurrency: string | null;
}

/** Where an order stands in the chain. `part` = some goods in, some open; a match with a variance marks the bill. */
export type MarkState = 'done' | 'part' | 'none';
export interface Marks {
  ordered: MarkState;
  delivered: MarkState;
  billed: MarkState;
}

/** The marks from the list row alone, plus whether any line of it is part-received (`po_open_lines`). */
export function chainMarks(po: Pick<PanelOrder, 'status' | 'billingStatus'>, partReceived: boolean): Marks {
  const ordered: MarkState = po.status === 'draft' || po.status === 'cancelled' ? 'none' : 'done';
  const delivered: MarkState = po.status === 'received' || po.status === 'closed' ? 'done' : partReceived ? 'part' : 'none';
  const billed: MarkState = po.billingStatus === 'billed' ? 'done' : 'none';
  return { ordered, delivered, billed };
}

const MARK_ICON = { ordered: 'purchasing', delivered: 'inventory', billed: 'bills' } as const;

export function ChainMarks({ marks }: { marks: Marks }) {
  const t = useT();
  const label = (['ordered', 'delivered', 'billed'] as const).map((k) => `${t(`po.marks.${k}`)}: ${t(`po.marks.state.${marks[k]}`)}`).join(', ');
  return (
    <span className="po-marks" role="img" aria-label={label} title={label}>
      {(['ordered', 'delivered', 'billed'] as const).map((k) => (
        <span key={k} className="po-mark" data-state={marks[k]}>
          <NavIcon name={MARK_ICON[k]} size={13} aria-hidden="true" />
        </span>
      ))}
    </span>
  );
}

function Fig({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div className="po-fig">
      <span className="po-fig__k">{k}</span>
      <span className="po-fig__v">{children}</span>
    </div>
  );
}

const MATCH_KIND: Record<string, StatusKind> = { matched: 'success', variance: 'warn', overridden: 'pending' };

export interface OrderPanelProps {
  detail: PanelDetail | null;
  supplierName: string;
  itemName: (id: string) => string;
  /** The item's main unit, for a line without a purchase unit. */
  itemUnit: (id: string) => string;
  projectName: (id: string) => string;
  bills: PanelBill[];
  canWrite: boolean;
  /** The order's status as the one `Status` word (the surface's own). */
  statusTag?: ReactNode;
  /** What the order says at its head. */
  notice?: ReactNode;
  /** D352: the cheaper next step of a line stands under its item. */
  advice?: Advice | null;
  /** The draft is below the supplier's minimum and the company stops it: the act says so. */
  stop?: StopState;
  /** More facts of the head, already worded. */
  facts?: readonly [string, ReactNode][];
  onSend: (anyway?: SendAnyway) => void;
  onEdit: () => void;
  onReceipt: () => void;
  /** An agreement something is left of: call it off. */
  onCallOff?: () => void;
  onOpenAll: () => void;
}

export function OrderPanel({ detail, supplierName, itemName, itemUnit, projectName, bills, canWrite, statusTag, notice, advice, stop = null, facts = [], onSend, onEdit, onReceipt, onCallOff, onOpenAll }: OrderPanelProps) {
  const t = useT();
  if (detail === null) return <div className="po-panel po-panel--loading" aria-busy="true" />;
  const { po, lines, receipts, matches } = detail;
  const cur = po.currency;
  const net = po.netRappen ?? po.totalRappen;
  const toReceive = po.kind !== 'blanket' && (po.status === 'sent' || po.status === 'received') && po.hold?.stopsReceipts !== true && lines.some((l) => l.openQty > 0);
  const missingCode = lines.some((l) => (l.taxCode ?? null) === null);

  return (
    <div className="po-panel" data-po={po.id}>
      <div className="po-figs">
        <Fig k={t('po.field.supplier')}>{supplierName}</Fig>
        <Fig k={t('po.d236.field.orderDate')}>{po.orderDate ? formatDate(po.orderDate) : '–'}</Fig>
        <Fig k={t('po.field.expectedOn')}>
          <span className={po.overdue === true ? 'po-overdue' : undefined}>{po.expectedOn ? formatDate(po.expectedOn) : '–'}</span>
        </Fig>
        {po.supplierReference || po.confirmedOn ? (
          <Fig k={t('po.panel.confirmation')}>
            {[po.supplierReference, po.confirmedOn ? formatDate(po.confirmedOn) : null].filter(Boolean).join(' · ')}
          </Fig>
        ) : null}
        {po.revision > 1 ? <Fig k={t('po.panel.version')}>{t('po.field.revision', { n: String(po.revision) })}</Fig> : null}
        {facts.map(([k, v]) => (
          <Fig key={k} k={k}>{v}</Fig>
        ))}
        {statusTag !== undefined ? <Fig k={t('po.field.status')}>{statusTag}</Fig> : null}
      </div>

      {notice}

      {lines.length === 0 ? (
        <p className="po-panel__warn">
          <WarnTriangleGlyph size={14} aria-hidden="true" /> {t('po.panel.noLines')}
        </p>
      ) : (
        <div className="po-panel__scroll">
          <table className="po-lines">
            <thead>
              <tr>
                <th scope="col">{t('po.field.item')}</th>
                <th scope="col" className="num">{t('po.field.ordered')}</th>
                <th scope="col" className="num">{t('po.panel.delivered')}</th>
                <th scope="col" className="num">{t('po.field.open')}</th>
                <th scope="col" className="num">{t('po.panel.price')}</th>
                <th scope="col" className="num">{t('po.d236.field.net')}</th>
                <th scope="col">{t('po.panel.vat')}</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l, index) => (
                <tr key={l.id}>
                  <td className="po-lines__item">
                    {l.itemId !== null ? (l.itemName ?? itemName(l.itemId)) : (l.description ?? '')}
                    {l.projectId ? <span className="po-lines__sub">{projectName(l.projectId)}</span> : null}
                    {l.locationName ? <span className="po-lines__sub">{l.locationName}</span> : null}
                    <NextStep step={stepAt(advice, index)} currency={cur} unit={l.itemId !== null ? itemUnit(l.itemId) : ''} />
                  </td>
                  <td className="num">{l.purchaseUnit ? `${l.qty} ${l.purchaseUnit} (${l.purchaseFactor ?? 1})` : `${l.qty} ${l.itemId !== null ? itemUnit(l.itemId) : ''}`.trim()}</td>
                  <td className="num" data-label={t('po.panel.delivered')}>{l.receivedQty}</td>
                  <td className="num" data-label={t('po.field.open')}>{l.openQty > 0 ? <b>{l.openQty}</b> : l.openQty}</td>
                  <td className="num">{l.unitPriceRappen === null ? t('states.priceMissing') : `${cur} ${unitPriceText({ ...l, unitPriceRappen: l.unitPriceRappen })}`}</td>
                  <td className="num">{l.unitPriceRappen === null ? t('states.priceMissing') : formatMoney(l.lineTotalRappen ?? Math.round(l.qty * l.unitPriceRappen), cur)}</td>
                  <td data-label={t('po.panel.vat')}>
                    {(l.taxCode ?? null) === null ? (
                      <span className="po-panel__warnText" title={t('po.panel.noCode')}>
                        <WarnTriangleGlyph size={13} aria-label={t('po.panel.noCode')} />
                      </span>
                    ) : (
                      vatWord(t, l.taxCode)
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              {[
                { key: 'net', label: t('po.d236.field.net'), amount: net },
                ...(po.vatRappen === undefined ? [] : [{ key: 'vat', label: t('po.panel.vat'), amount: po.vatRappen }, { key: 'gross', label: t('po.d236.field.gross'), amount: net + po.vatRappen }]),
              ].map((r, i, all) => (
                <tr key={r.key}>
                  <th scope="row">{r.label}</th>
                  <td colSpan={4} />
                  <td className="num">{(po.unpricedLines ?? 0) > 0 ? (i === 0 ? t('states.priceMissing') : '') : i === all.length - 1 ? <b>{formatMoney(r.amount, cur)}</b> : formatMoney(r.amount, cur)}</td>
                  <td />
                </tr>
              ))}
            </tfoot>
          </table>
        </div>
      )}
      {missingCode ? (
        <p className="po-panel__warn">
          <WarnTriangleGlyph size={14} aria-hidden="true" /> {t('po.panel.noCode')}
        </p>
      ) : null}

      <h4 className="po-panel__grp">{t('po.receipts.title')}</h4>
      {receipts.length === 0 ? (
        <span className="po-panel__mute">{t('po.panel.noReceipts')}</span>
      ) : (
        <ul className="po-panel__list">
          {receipts.map((r) => (
            <li key={r.id}>
              <Link to={`/goods-receipts?focus=${encodeURIComponent(r.id)}`}>{formatDate(bookDayOf(r.receivedAt))}</Link>
            </li>
          ))}
        </ul>
      )}

      <h4 className="po-panel__grp">{t('po.panel.billAndMatch')}</h4>
      {bills.length === 0 && matches.length === 0 ? (
        <span className="po-panel__mute">{t('po.panel.noBill')}</span>
      ) : (
        <ul className="po-panel__list">
          {bills.map((b) => {
            const m = matches.find((x) => x.billId === b.billId);
            return (
              <li key={b.billId} className="po-figs">
                <Fig k={t('po.panel.bill')}>
                  <Link to={billHref(b.billId)}>{b.billNumber ?? t('po.panel.billDraft')}</Link>
                </Fig>
                {b.billNetMinor !== null ? <Fig k={t(b.billStatus === 'draft' ? 'po.panel.draftNet' : b.billStatus === 'void' ? 'po.panel.voidNet' : 'po.panel.billedNet')}>{formatMoney(b.billNetMinor, b.billCurrency ?? cur)}</Fig> : null}
                {m !== undefined ? (
                  <Fig k={t('po.panel.match')}>
                    <Status kind={MATCH_KIND[m.status] ?? 'neutral'} label={t(`po.matchStatus.${m.status}`)} />
                  </Fig>
                ) : null}
                {m !== undefined && m.priceVarianceRappen !== 0 ? (
                  <Fig k={t('po.panel.variance')}>
                    <span className="po-panel__warnText">{formatMoney(m.priceVarianceRappen, cur)}</span>
                  </Fig>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      <div className="po-panel__acts">
        {canWrite && !po.hold && po.status === 'draft' ? (
          <SendActs stop={stop} onSend={onSend} onEdit={onEdit} inPanel />
        ) : null}
        {onCallOff !== undefined ? (
          <button type="button" className="btn btn--secondary btn--sm" onClick={onCallOff}>
            {t('po.callOff.start')}
          </button>
        ) : null}
        {canWrite && toReceive ? (
          <button type="button" className="btn btn--secondary btn--sm" onClick={onReceipt}>
            {t('po.action.receipt')}
          </button>
        ) : null}
        <IconButton icon="open" small name={t('po.panel.openAll')} context={po.number} onClick={onOpenAll} />
      </div>
    </div>
  );
}

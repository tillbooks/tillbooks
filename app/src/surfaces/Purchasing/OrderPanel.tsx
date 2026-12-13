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

/** The order row fields the panel and the marks read (a subset of `po_list`'s row). */
export interface PanelOrder {
  id: string;
  number: string;
  status: string;
  revision: number;
  currency: string;
  netRappen?: number;
  vatRappen?: number;
  totalRappen: number;
  orderDate?: string | null;
  expectedOn: string | null;
  supplierReference?: string | null;
  confirmedOn?: string | null;
  billingStatus?: string;
  overdue?: boolean;
}

export interface PanelLine {
  id: string;
  itemId: string | null;
  description: string | null;
  qty: number;
  unitPriceRappen: number;
  lineTotalRappen?: number;
  taxCode?: string | null;
  projectId?: string | null;
  purchaseUnit?: string | null;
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
  projectName: (id: string) => string;
  bills: PanelBill[];
  canWrite: boolean;
  /** The order's status as the one `Status` word (the surface's own). */
  statusTag?: ReactNode;
  onSend: () => void;
  onReceipt: () => void;
  onOpenAll: () => void;
}

export function OrderPanel({ detail, supplierName, itemName, projectName, bills, canWrite, statusTag, onSend, onReceipt, onOpenAll }: OrderPanelProps) {
  const t = useT();
  if (detail === null) return <div className="po-panel po-panel--loading" aria-busy="true" />;
  const { po, lines, receipts, matches } = detail;
  const cur = po.currency;
  const net = po.netRappen ?? po.totalRappen;
  const toReceive = (po.status === 'sent' || po.status === 'received') && lines.some((l) => l.openQty > 0);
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
        {statusTag !== undefined ? <Fig k={t('po.field.status')}>{statusTag}</Fig> : null}
      </div>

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
              {lines.map((l) => (
                <tr key={l.id}>
                  <td className="po-lines__item">
                    {l.itemId !== null ? itemName(l.itemId) : (l.description ?? '')}
                    {l.projectId ? <span className="po-lines__sub">{projectName(l.projectId)}</span> : null}
                  </td>
                  <td className="num">{`${l.qty}${l.purchaseUnit ? ` ${l.purchaseUnit}` : ''}`}</td>
                  <td className="num">{l.receivedQty}</td>
                  <td className="num">{l.openQty > 0 ? <b>{l.openQty}</b> : l.openQty}</td>
                  <td className="num">{formatMoney(l.unitPriceRappen, cur)}</td>
                  <td className="num">{formatMoney(l.lineTotalRappen ?? Math.round(l.qty * l.unitPriceRappen), cur)}</td>
                  <td>
                    {(l.taxCode ?? null) === null ? (
                      <span className="po-panel__warnText" title={t('po.panel.noCode')}>
                        <WarnTriangleGlyph size={13} aria-label={t('po.panel.noCode')} />
                      </span>
                    ) : (
                      l.taxCode
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">{t('po.d236.field.total')}</th>
                <td colSpan={4} />
                <td className="num">
                  <b>{formatMoney(net, cur)}</b>
                </td>
                <td className="num po-lines__vat">{po.vatRappen !== undefined ? formatMoney(po.vatRappen, cur) : ''}</td>
              </tr>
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
                  <Link to={`/bills?bill=${encodeURIComponent(b.billId)}`}>{b.billNumber ?? t('po.panel.billDraft')}</Link>
                </Fig>
                {b.billNetMinor !== null ? <Fig k={t('po.panel.billedNet')}>{formatMoney(b.billNetMinor, b.billCurrency ?? cur)}</Fig> : null}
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
        {canWrite && po.status === 'draft' ? (
          <button type="button" className="btn btn--secondary btn--sm" onClick={onSend}>
            {t('po.action.send')}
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

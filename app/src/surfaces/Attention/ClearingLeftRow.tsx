/**
 * «Rest auf altem Durchlaufkonto» where the company books it in the row (`settlement.clearing_left_pendenz` = `book`, A42 §18):
 * the row says the whole entry and «Umbuchen» books it. Opened, it shows both accounts now and afterwards.
 */
import { useId, type ReactNode } from 'react';

import { formatDate, formatMoney, useI18n } from '../../i18n';
import { MoveButton, MoveRefused, wayOf } from '../BankAccounts/useClearingMove';
import { numberIn, offerId, type ClearingOffers, type Offer } from '../BankAccounts/useClearingOffers';
import { isRowBody } from './AttentionRow';
import { itemTitle } from './itemText';
import type { Item } from './model';

/** The queue's option that lets the Studio book the entry in the row. */
export const booksHere = (item: Item): boolean => item.queueId === 'settlement_clearing_left' && item.decisionOptions?.some((o) => o.id === 'move_here') === true;

export const offerIdOf = (item: Item): string =>
  offerId({ system: item.deepLink.params.system ?? '', processor: item.deepLink.params.processor ?? '', accountNumber: String(item.titleParams.account ?? '') });

function Balances({ offer, currency }: { offer: Offer; currency: string }) {
  const { t } = useI18n();
  const money = (minor: number) => <td className={minor < 0 ? 'att-rest-below' : undefined}>{formatMoney(minor, currency).slice(currency.length + 1)}</td>;
  return (
    <table className="att-rest-table">
      <thead>
        <tr>
          <th scope="col" colSpan={2}>{t('attention.rest.account')}</th>
          <th scope="col">{t('attention.rest.now', { currency })}</th>
          <th scope="col">{t('attention.rest.after', { currency })}</th>
        </tr>
      </thead>
      <tbody>
        {[
          { ...offer, after: 0 },
          { ...offer.to, after: offer.to.balanceMinor + offer.balanceMinor },
        ].map((a) => (
          <tr key={a.accountId}>
            <td>{a.accountNumber}</td>
            <th scope="row">{a.accountName}</th>
            {money(a.balanceMinor)}
            {money(a.after)}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function ClearingLeftRow({ item, lead, rest, mayBook, locked, focusRef, focusTabIndex, focusCurrent, onFocusIn }: {
  item: Item;
  lead: ReactNode;
  rest: ClearingOffers;
  mayBook: boolean;
  /** Another act of the page is on its way. */
  locked: boolean;
  focusRef: (el: HTMLButtonElement | null) => void;
  focusTabIndex: number;
  focusCurrent: boolean;
  onFocusIn: () => void;
}) {
  const { t } = useI18n();
  const underId = useId();
  const id = offerIdOf(item);
  const offer = rest.offers?.find((o) => offerId(o) === id);
  const open = rest.open === id && offer !== undefined;
  const refused = rest.refused?.id === id ? rest.refused : null;
  // What the button books is what the row says: once the entry is read, its own amount, account and day.
  const way = wayOf(offer?.transfer ?? null);
  const said = {
    amount: formatMoney(Math.abs(offer?.balanceMinor ?? item.amountMinor ?? 0), item.currency ?? ''),
    account: offer === undefined || way === null ? String(item.titleParams.to ?? '') : numberIn(offer, way.to),
    date: formatDate(offer?.transfer.date ?? item.since.slice(0, 10)),
  };
  const toggle = () => rest.toggle(id);
  return (
    <div className="att-row" data-todo="row" data-queue={item.queueId} data-row-count={item.count} data-urgency={item.urgency} aria-busy={rest.booking ? 'true' : undefined}>
      <div className={open ? 'att-row-line att-rest-line--open' : 'att-row-line'} data-opens="true" onClick={(e) => isRowBody(e) && toggle()}>
        <span className="att-lead" aria-hidden="true">{lead}</span>
        <div className="att-row-text">
          <button type="button" className="att-row-title" ref={focusRef} tabIndex={focusTabIndex} aria-current={focusCurrent ? 'true' : undefined} aria-expanded={open} aria-controls={open ? underId : undefined} onFocus={onFocusIn} onClick={toggle}>
            {itemTitle(t, item)}
          </button>
          <span className="att-row-meta">{t('attention.rest.to', said)}</span>
        </div>
        <span className="att-row-end">
          <div className="att-row-action">
            <MoveButton mayBook={mayBook} disabled={rest.booking || locked || offer === undefined} entry={offer === undefined ? '' : rest.entry(offer)} {...(offer === undefined ? {} : { say: rest.words(offer) })} onMove={() => offer !== undefined && void rest.move(offer)} />
          </div>
        </span>
      </div>
      {(open || refused !== null) && (
        <div id={underId} className="att-row-detail att-rest">
          {open && (
            <div>
              <Balances offer={offer} currency={rest.currency} />
            </div>
          )}
          {refused !== null && <MoveRefused text={refused.text} to={refused.to} title={t('attention.title')} onLeave={rest.leave} />}
        </div>
      )}
    </div>
  );
}

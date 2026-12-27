/**
 * The head of Kreditoren in «Nach Arbeit» (US-A17.39): the pages of the area, what is owed, the difference to account 2000
 * while there is one, the search, «Rechnung erfassen», the rare acts behind «Mehr» and the gear.
 */
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { formatMoney, useT, useTRich } from '../../i18n';
import { accountEntriesHref } from '../../lib/addresses';
import { HeadSearch } from '../../components/HeadSearch';
import { IconButton } from '../../components/IconButton';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Tooltip } from '../../components/Tooltip';
import { CloseGlyph, WarnTriangleGlyph } from '../../components/icons';
import { amountText } from '../OpenItems/paySelection';
import type { BillsView } from './model';

/** A filter that came with the address or a saved view: named, and taken off by a press. */
export interface HeadChip {
  key: string;
  words: string;
  onClear: () => void;
}

export interface BillsWorkHeadProps {
  nav: ReactNode;
  /** Null while it is read, and on the views beside the bills: no figure is ever invented. */
  view: BillsView | null;
  chips: readonly HeadChip[];
  search: string;
  onSearch: (text: string) => void;
  canPost: boolean;
  onNew: () => void;
  menu: OverflowMenuItem[];
  gear: ReactNode;
  toolbar?: ReactNode;
  phone: boolean;
}

export function BillsWorkHead({ nav, view, chips, search, onSearch, canPost, onNew, menu, gear, toolbar, phone }: BillsWorkHeadProps) {
  const t = useT();
  const base = view?.baseCurrency ?? '';
  // A filtered list knows nothing of the credits, so its figure is the open bills it shows.
  const figure = view === null || view.worklist == null ? null : view.filtered ? view.baseTotalOpenMinor : view.worklist.baseOwedMinor;
  return (
    <SurfaceHeader
      title={t('bills.title')}
      titleId="bills-title"
      nav={nav}
      help={<SurfaceHelp surface="Bills" />}
      titleAside={
        <span className="bills-pills">
          {view !== null && figure !== null && (
            <Tooltip content={t(view.filtered ? 'bills.work.owedFiltered' : 'bills.work.owedHint')}>
              <span className="bills-pill t-num" tabIndex={0}>
                <span className="bills-dim">{t(view.filtered ? 'bills.work.open' : 'bills.work.owed')}{phone ? '' : ` ${base}`}</span> <b>{figure < 0 ? '−' : ''}{amountText(Math.abs(figure))}</b>
              </span>
            </Tooltip>
          )}
          {view !== null && !view.reconciled && !view.filtered && <Difference view={view} phone={phone} />}
          {chips.map((chip) => (
            <button key={chip.key} type="button" className="bills-pill" aria-label={t('bills.work.chipOff', { name: chip.words })} onClick={chip.onClear}>
              {chip.words}
              <CloseGlyph size={14} />
            </button>
          ))}
        </span>
      }
      actions={
        <>
          <HeadSearch small value={search} onChange={onSearch} label={t('bills.search')} />
          {phone ? (
            <IconButton icon="add" small name={t('bills.new')} context={canPost ? '' : t('bills.needsPostRight')} disabled={!canPost} onClick={onNew} />
          ) : (
            <button type="button" className="btn btn--primary btn--sm" disabled={!canPost} title={canPost ? undefined : t('bills.needsPostRight')} onClick={onNew}>
              {t('bills.new')}
            </button>
          )}
          <OverflowMenu label={t('bills.work.more')} items={menu} />
          {gear}
        </>
      }
      {...(toolbar === undefined ? {} : { toolbar })}
    />
  );
}

/** The list and account 2000 differ: the sum, what it means on hover, and the entries of the account one press away. */
function Difference({ view, phone }: { view: BillsView; phone: boolean }) {
  const t = useT();
  const tRich = useTRich();
  const money = (minor: number) => <span className="t-money">{formatMoney(minor, view.baseCurrency)}</span>;
  return (
    <Tooltip
      content={
        // The list's side as the engine compares it: money a supplier has without a bill is taken off.
        <>{tRich('bills.work.differenceHint', { list: money(view.payablesBalanceMinor + view.reconciliationDifferenceMinor), ledger: money(view.payablesBalanceMinor) })}</>
      }
    >
      <Link className="bills-pill bills-pill--wrong t-num" to={accountEntriesHref('2000')}>
        <WarnTriangleGlyph size={16} />
        <span>
          {t('bills.work.differenceShort')}{!phone && <span className="bills-pill-account"> {t('bills.work.differenceAccount')}</span>}
        </span>{' '}
        <b>{view.reconciliationDifferenceMinor < 0 ? '−' : ''}{amountText(Math.abs(view.reconciliationDifferenceMinor))}</b>
      </Link>
    </Tooltip>
  );
}

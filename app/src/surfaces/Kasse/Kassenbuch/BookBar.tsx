/**
 * D243 R01, the Kassenbuch's toolbar (layout A and C): the Kasse with its balance (A only: C shows the Kassen as
 * tiles), the month, the search, and the Filter icon that opens the facets (Einnahmen or Ausgaben, the saved
 * views and «Ansicht speichern», a G00 view of kind `journal_entry` marked `scope: cash_book`). The filters narrow
 * the rows, never the Saldo.
 */
import { useState, type ReactNode } from 'react';

import { useI18n, formatMoney } from '../../../i18n';
import { Select } from '../../../components/Select';
import { Segmented } from '../../../components/Segmented';
import { IconButton } from '../../../components/IconButton';
import { FilterToggle } from '../../../components/FilterToggle';
import { OverflowMenu, type OverflowMenuItem } from '../../../components/OverflowMenu';
import { CashInGlyph, CashOutGlyph, VOCABULARY } from '../../../components/icons';
import '../../../components/FilterBar.css';

const SearchGlyph = VOCABULARY.search.glyph;
const FilterGlyph = VOCABULARY.filter.glyph;

/** A secondary act of the bar: its own control on a wide window, an item of the «Weitere» menu on the phone. */
export interface BarExtra {
  readonly key: string;
  readonly label: string;
  readonly glyph?: ReactNode;
  readonly onSelect: () => void;
  /** The control a wide window shows in the bar. */
  readonly node: ReactNode;
}
import { periodOptions, todayIso } from './model';
import type { CashBookState } from './useCashBook';
import { KasseAmount } from './KasseAmount';

/**
 * `withSearch` false leaves the text search out (a tab whose list has no text to search); `withPeriod` false the month.
 * `act` is the tab's main act (it carries the class `kasse-bar__act`), `more` its secondary acts.
 *
 * At phone width the bar holds at most two rows (class d): the Kasse and the main act, then the month and «Weitere»,
 * a menu that holds the search, the filter and the secondary acts. The search opens as its own row when picked
 * (or while it holds a query).
 */
export function BookBar({
  cash,
  withRegister,
  withSearch = true,
  withPeriod = true,
  act,
  more = [],
}: {
  cash: CashBookState;
  withRegister: boolean;
  withSearch?: boolean;
  withPeriod?: boolean;
  act?: ReactNode;
  more?: readonly BarExtra[];
}) {
  const { t, locale } = useI18n();
  const [facets, setFacets] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [viewName, setViewName] = useState<string | null>(null);
  const count = cash.book?.rows.length;
  const reg = cash.registers.find((r) => r.id === cash.registerId);
  const bal = cash.balances[cash.registerId];
  // The closed picker names the Kasse; its balance up to today stands beside it, whole (the mockup's «Kasse Laden Thun
  // CHF 300.00»): a long name may end in an ellipsis, a money figure never does.
  const periods = periodOptions(todayIso(), locale);
  const hasRegister = withRegister && cash.registers.length > 0;
  const items: OverflowMenuItem[] = [
    ...(withSearch
      ? [
          { key: 'search', label: t('kasse.book.search'), glyph: <SearchGlyph size={16} />, onSelect: () => setSearchOpen((v) => !v) },
          { key: 'filter', label: t('kasse.book.filter'), glyph: <FilterGlyph size={16} />, onSelect: () => setFacets((v) => !v) },
        ]
      : []),
    ...more.map((m) => ({ key: m.key, label: m.label, ...(m.glyph !== undefined ? { glyph: m.glyph } : {}), onSelect: m.onSelect })),
  ];

  return (
    <>
      <div className="kasse-bar" {...(searchOpen || cash.query !== '' ? { 'data-search-open': '' } : {})}>
        {hasRegister ? (
          <Select
            className="kasse-bar__reg"
            ariaLabel={t('kasse.book.register')}
            value={cash.registerId}
            onChange={cash.setRegisterId}
            options={cash.registers.map((r) => ({
              value: r.id,
              label: r.name,
              ...(cash.balances[r.id] !== undefined ? { hint: formatMoney(cash.balances[r.id] as number, r.currency) } : {}),
            }))}
          />
        ) : null}
        {hasRegister && reg !== undefined && bal !== undefined ? (
          <span className="kasse-bar__bal" aria-label={`${t('kasse.book.balance')} ${formatMoney(bal, reg.currency)}`}>
            <KasseAmount minor={bal} currency={reg.currency} />
          </span>
        ) : null}
        {act}
        {hasRegister && (withPeriod || items.length > 0) ? <span className="kasse-bar__break" aria-hidden="true" /> : null}
        {withPeriod ? (
          <Select
            className="kasse-bar__per"
            ariaLabel={t('kasse.book.period')}
            value={cash.period}
            onChange={cash.setPeriod}
            options={periods}
            {...(count !== undefined && withSearch ? { displayLabel: `${periods.find((o) => o.value === cash.period)?.label ?? cash.period} · ${count}` } : {})}
          />
        ) : null}
        {withSearch ? (
          <>
            <label className="filter-bar-search kasse-bar__search">
              <span className="visually-hidden">{t('kasse.book.search')}</span>
              <span className="filter-bar-search-glyph" aria-hidden="true">
                <SearchGlyph size={16} />
              </span>
              <input type="search" className="field filter-bar-input" placeholder={t('kasse.book.searchPlaceholder')} value={cash.query} onChange={(e) => cash.setQuery(e.target.value)} />
            </label>
            <span className="kasse-bar__filter">
              <FilterToggle context={t('kasse.book.filterContext')} count={cash.dir !== 'all' ? 1 : 0} open={facets} onToggle={setFacets} />
            </span>
          </>
        ) : null}
        {more.map((m) => (
          <span key={m.key} className="kasse-bar__x">
            {m.node}
          </span>
        ))}
        {items.length > 0 ? (
          <span className="kasse-bar__more">
            <OverflowMenu label={t('kasse.book.more')} items={items} portal />
          </span>
        ) : null}
      </div>
      {facets && withSearch ? (
        <div className="kasse-facets">
          <Segmented
            label={t('kasse.book.filterDirection')}
            value={cash.dir}
            onChange={cash.setDir}
            options={[
              { value: 'all', label: t('kasse.book.all') },
              { value: 'in', label: t('kasse.book.in'), icon: <CashInGlyph /> },
              { value: 'out', label: t('kasse.book.out'), icon: <CashOutGlyph /> },
            ]}
          />
          {cash.views.length > 0 ? (
            <Select ariaLabel={t('kasse.book.views')} value="" placeholder={t('kasse.book.views')} onChange={cash.applyView} options={cash.views.map((v) => ({ value: v.viewId, label: v.name }))} />
          ) : null}
          {viewName === null ? (
            <IconButton icon="add" name={t('kasse.book.saveView')} context={t('kasse.book.saveViewContext')} onClick={() => setViewName('')} />
          ) : (
            <span className="kasse-facets__view">
              <input className="field" aria-label={t('kasse.book.viewName')} placeholder={t('kasse.book.viewName')} value={viewName} onChange={(e) => setViewName(e.target.value)} />
              <IconButton
                icon="done"
                name={t('kasse.book.saveView')}
                context={t('kasse.book.saveViewContext')}
                disabled={viewName.trim() === ''}
                onClick={() => void cash.saveView(viewName).then((ok) => (ok ? setViewName(null) : undefined))}
              />
              <IconButton icon="close" context={t('kasse.book.saveViewContext')} onClick={() => setViewName(null)} />
            </span>
          )}
        </div>
      ) : null}
    </>
  );
}

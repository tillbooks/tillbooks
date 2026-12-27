/**
 * The chart as one table (audit point accounts-2): the groups in the order of the Swiss chart, each with its sums, and
 * per account the opening, Soll, Haben and Saldo of the year from the engine's Saldenbilanz.
 *
 * WHAT A CLICK OPENS is the person's setting (`accounts.row_click`): the account's settings or its
 * last entries below the row. The other one stays one click away on the same row: a figure and the arrow always open
 * the entries, the pencil the settings.
 *
 * EVERY SUM ADDS UP ON SCREEN. A group is the sum of the rows under it. Archived accounts are hidden until asked for,
 * and the ones that still carry a figure stand as one line with their sum, which shows them.
 *
 * Groups and entries are rows of the one flat table, not `DataTable` groups and not a second table in a detail row: a
 * spanning cell could not put a sum or a running balance under Soll, Haben and Saldo.
 */
import { useState, type MouseEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { formatDate, useT } from '../../i18n';
import { ErrorBanner } from '../../components/states';
import { backState } from '../../components/SurfaceHeader';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import type { HeaderFilterView } from '../../components/HeaderFilter';
import { IconButton } from '../../components/IconButton';
import type { ColumnsChosen } from '../../components/TableList';
import { Status } from '../../components/Status';
import { Tooltip } from '../../components/Tooltip';
import { ChevronDownGlyph, ChevronRightGlyph } from '../../components/icons';
import { MoveButton, MoveRefused } from '../BankAccounts/useClearingMove';
import { offerId, type ClearingOffers, type Offer } from '../BankAccounts/useClearingOffers';
import { amountText, figuresOf, sumFigures, type EntryLine, type Figures, type YearFigures } from './figures';
import { useAccountEntries } from './useAccountEntries';
import type { Fold } from './place';
import { GROUP_ORDER, groupOf, isInUse, type Account, type AccountGroup } from './model';

export type AccountListRow = { kind: 'account'; key: string; account: Account; sums: Figures };

export type ListRow =
  | { kind: 'group'; key: string; group: AccountGroup; sums: Figures }
  | { kind: 'prior'; key: string; sums: Figures }
  | { kind: 'fold'; fold: Fold; key: string; group: AccountGroup; count: number; sums: Figures }
  | AccountListRow
  | { kind: 'entry'; key: string; line: EntryLine }
  | { kind: 'opening'; key: string; openingMinor: number }
  | { kind: 'more'; key: string; account: Account; count: number }
  | { kind: 'note'; key: string; content: ReactNode };

const NO_FIGURES = sumFigures([]);

/** One account as a row of the list, with its figures when this person has them. */
export function accountRow(account: Account, figures: YearFigures | null): AccountListRow {
  return { kind: 'account', key: account.id, account, sums: figures === null ? NO_FIGURES : figuresOf(figures, account.id) };
}

export interface AccountTableProps {
  workspaceId: string;
  /** The accounts on the page in their order, those behind a line included. */
  members: readonly ListRow[];
  head: HeaderFilterView<ListRow>;
  /** Some account is archived or a Konzernkonto: the state gets its column. */
  hasState: boolean;
  /** A balance was carried in: without it Soll less Haben is the Saldo, and the opening has no column. */
  hasOpening: boolean;
  /** The columns the person chose, in their order. */
  of: ColumnsChosen['of'];
  /** The line an account stands behind; null: it is a row of the list. */
  foldOf: (row: AccountListRow) => Fold | null;
  /** null: this person may not read the figures, or they could not be read. */
  figures: YearFigures | null;
  /** The result of open earlier years as a line of the equity; null: there is none, or the list is narrowed to accounts. */
  priorYears: Figures | null;
  rowClick: 'edit' | 'entries';
  canManage: boolean;
  phone: boolean;
  onEdit: (account: Account) => void;
  onArchive: (account: Account) => void;
  onDelete: (account: Account) => void;
  /** The delete was refused: Archive instead. */
  kept: ReadonlySet<string>;
  onOpenEntry: (entryId: string) => void;
  /** The accounts with a rest a source left on them, where the company marks them here (A42 §18). */
  rests: ClearingOffers;
  mayBook: boolean;
}

/** The account's number in its row, which names the mark's account to a reader. */
const numberId = (accountId: string) => `acc-num-${accountId}`;

/** The mark on an account that still holds a source's rest: it opens the entry below the account. */
function RestMark({ offer, rests }: { offer: Offer; rests: ClearingOffers }) {
  const t = useT();
  return (
    <IconButton
      icon="warn"
      small
      hint
      name={t('attention.queue.settlementClearingLeft')}
      context=""
      describedBy={numberId(offer.accountId)}
      className="acc-rest-mark"
      aria-expanded={rests.open === offerId(offer)}
      onClick={() => rests.toggle(offerId(offer))}
    />
  );
}

const INTERACTIVE = 'a, button, input, select, textarea, label, [role="menu"], [role="menuitem"], [role="separator"]';

export function AccountTable({
  workspaceId,
  members,
  head,
  hasState,
  hasOpening,
  of,
  foldOf,
  figures,
  priorYears,
  rowClick,
  canManage,
  phone,
  onEdit,
  onArchive,
  onDelete,
  kept,
  onOpenEntry,
  rests,
  mayBook,
}: AccountTableProps) {
  const t = useT();
  const [collapsed, setCollapsed] = useState<ReadonlySet<AccountGroup>>(new Set());
  const [foldsOpen, setFoldsOpen] = useState<ReadonlySet<string>>(new Set());
  const [openKey, setOpenKey] = useState<string | null>(null);

  // Without figures there are no entries to open either: the click then keeps the one act it has.
  const editOnClick = canManage && (rowClick === 'edit' || figures === null);
  const entries = useAccountEntries(workspaceId, openKey, figures);

  /** What stands below an open account: its last entries, the opening once they are all there, the way to the rest. */
  const entryRows = (account: Account, window: YearFigures): ListRow[] => {
    if (entries.state === 'loading') {
      return [{ kind: 'note', key: 'note', content: <span className="skeleton acc-entries-loading" role="status" aria-busy="true" aria-label={t('states.loading.label')} /> }];
    }
    if (entries.state === 'failed') {
      return [{ kind: 'note', key: 'note', content: <ErrorBanner error={entries.error} onRetry={entries.retry} context="read" /> }];
    }
    return [
      ...entries.lines.map((line): ListRow => ({ kind: 'entry', key: `entry:${line.key}`, line })),
      ...(entries.count === 0 ? [{ kind: 'note' as const, key: 'note', content: t('account.entries.none', { from: formatDate(window.from) }) }] : []),
      ...(entries.openingMinor !== null ? [{ kind: 'opening' as const, key: 'opening', openingMinor: entries.openingMinor }] : []),
      ...(entries.count > 0 ? [{ kind: 'more' as const, key: 'more', account, count: entries.count }] : []),
    ];
  };

  const restOf = (account: Account): Offer | undefined => rests.offers?.find((o) => o.accountId === account.id);

  const rows: ListRow[] = [];
  for (const group of GROUP_ORDER) {
    const inGroup = members.filter((row): row is AccountListRow => row.kind === 'account' && groupOf(row.account.number) === group);
    const prior = group === 'eigenkapital' ? priorYears : null;
    if (inGroup.length === 0 && prior === null) continue;
    rows.push({ kind: 'group', key: `group:${group}`, group, sums: sumFigures([...inGroup.map((row) => row.sums), ...(prior === null ? [] : [prior])]) });
    if (collapsed.has(group)) continue;
    const push = (row: AccountListRow) => {
      rows.push(row);
      const rest = restOf(row.account);
      if (figures !== null && rest !== undefined && rests.open === offerId(rest)) {
        const refused = rests.refused?.id === offerId(rest) ? rests.refused : null;
        rows.push({
          kind: 'note',
          key: `rest:${row.key}`,
          content: (
            <div className="acc-rest">
              <div className="acc-rest-line">
                <span>{rests.words(rest)}</span>
                <MoveButton mayBook={mayBook} disabled={rests.booking} entry={rests.entry(rest)} onMove={() => void rests.move(rest)} />
                {refused !== null && <MoveRefused text={refused.text} to={refused.to} title={t('account.title')} onLeave={rests.leave} />}
              </div>
            </div>
          ),
        });
      }
      if (figures !== null && row.key === openKey) rows.push(...entryRows(row.account, figures));
    };
    inGroup.filter((row) => foldOf(row) === null).forEach(push);
    if (prior !== null) rows.push({ kind: 'prior', key: 'prior', sums: prior });
    for (const fold of ['empty', 'archived'] as const) {
      const behind = inGroup.filter((row) => foldOf(row) === fold);
      if (behind.length === 0) continue;
      const key = `${fold}:${group}`;
      rows.push({ kind: 'fold', fold, key, group, count: behind.length, sums: sumFigures(behind.map((row) => row.sums)) });
      if (foldsOpen.has(key)) behind.forEach(push);
    }
  }

  const toggled = <T,>(item: T) => (prev: ReadonlySet<T>) => {
    const next = new Set(prev);
    if (!next.delete(item)) next.add(item);
    return next;
  };
  const toggleGroup = (group: AccountGroup) => setCollapsed(toggled(group));
  const toggleFold = (key: string) => setFoldsOpen(toggled(key));

  const toggleEntries = (key: string) => setOpenKey((prev) => (prev === key ? null : key));

  /** The whole row is the target; a control inside it keeps its own click, and a figure always opens the entries. */
  const onRowClick = (event: MouseEvent<HTMLElement>) => {
    const target = event.target as Element;
    if (target.closest(INTERACTIVE) !== null || (window.getSelection?.()?.toString() ?? '') !== '') return;
    const key = target.closest('tr.data-table-row')?.querySelector<HTMLElement>('[data-row]')?.dataset.row;
    const row = rows.find((r) => r.key === key);
    if (row === undefined) return;
    if (row.kind === 'group') toggleGroup(row.group);
    else if (row.kind === 'fold') toggleFold(row.key);
    else if (row.kind === 'entry') onOpenEntry(row.line.entryId);
    else if (row.kind === 'account') {
      if (editOnClick && (figures === null || target.closest('td.t-num, .acc-arrow') === null)) onEdit(row.account);
      else if (figures !== null) toggleEntries(row.key);
    }
  };

  const entriesLabel = (account: Account) => t('account.entries.caption', { number: account.number, name: account.name });

  const konto = (row: ListRow) => {
    if (row.kind === 'group') {
      const isCollapsed = collapsed.has(row.group);
      return (
        <h2 className="acc-group-title" data-row={row.key}>
          <button type="button" className="data-table-group-toggle" aria-expanded={!isCollapsed} onClick={() => toggleGroup(row.group)}>
            <ChevronDownGlyph aria-hidden="true" className={isCollapsed ? 'cc-caret cc-caret--collapsed' : 'cc-caret'} />
            {t(`account.group.${row.group}`)}
          </button>
        </h2>
      );
    }
    if (row.kind === 'fold') {
      const isOpen = foldsOpen.has(row.key);
      return (
        <span className="acc-konto" data-row={row.key}>
          <button type="button" className="data-table-group-toggle acc-fold-toggle" aria-expanded={isOpen} onClick={() => toggleFold(row.key)}>
            <ChevronDownGlyph aria-hidden="true" className={isOpen ? 'cc-caret' : 'cc-caret cc-caret--collapsed'} />
            {t(row.fold === 'empty' ? 'account.emptyFolded' : 'account.archivedHidden', { n: row.count })}
          </button>
        </span>
      );
    }
    if (row.kind === 'entry') {
      const { line } = row;
      const text = line.description ?? '';
      return (
        <span className="acc-konto" data-row={row.key}>
          <span className="acc-entry-date t-num">{formatDate(line.date)}</span>
          {!phone && <span className="acc-entry-number">{line.number ?? line.ref ?? ''}</span>}
          <button
            type="button"
            className="acc-name acc-name-open"
            title={text}
            aria-label={t('account.entries.open', { date: formatDate(line.date), text: text || (line.number ?? '') })}
            onClick={() => onOpenEntry(line.entryId)}
          >
            {text}
          </button>
          {phone && figures !== null && <span className="acc-entry-amount t-num">{amountText(line.debitMinor - line.creditMinor, figures.currency)}</span>}
        </span>
      );
    }
    if (row.kind === 'prior') {
      // The words of the Saldenbilanz, which shows the same line.
      const { closingMinor } = row.sums;
      return (
        <span className="acc-konto" data-row={row.key}>
          <span className="acc-num" />
          <Tooltip content={t('reports.computed.carriedTip')}>
            <span className="acc-name" tabIndex={0}>
              {t(`reports.computed.carried.${closingMinor === 0 ? 'zero' : closingMinor > 0 ? 'loss' : 'profit'}`)}
            </span>
          </Tooltip>
        </span>
      );
    }
    if (row.kind === 'opening') return <span data-row={row.key}>{t('account.opening')}</span>;
    if (row.kind === 'note') return <div className="acc-entries-note">{row.content}</div>;
    if (row.kind === 'more') {
      const { from, to } = figures as YearFigures;
      return (
        <Link
          className="btn btn--ghost btn--sm acc-entries-all"
          to={`/reports?${new URLSearchParams({ report: 'ledger', account: row.account.id, from, to }).toString()}`}
          state={backState('/accounts', t('account.title'))}
          aria-label={t('account.entries.allLabel', { n: row.count, number: row.account.number, name: row.account.name })}
        >
          {t(row.count === 1 ? 'account.entries.one' : 'account.entries.all', { n: row.count })}
          <ChevronRightGlyph size={14} aria-hidden="true" />
        </Link>
      );
    }
    const { account } = row;
    return (
      <span className="acc-konto" data-row={row.key}>
        {figures === null || of([{ key: 'balance' }]).length > 0 ? (
          <span id={numberId(account.id)} className="acc-num t-num">{account.number}</span>
        ) : (
          // Without the Saldo the number opens the entries: the arrow is no control.
          <button type="button" id={numberId(account.id)} className="acc-num t-num acc-balance-open" aria-expanded={openKey === row.key} aria-label={entriesLabel(account)} onClick={() => toggleEntries(row.key)}>
            {account.number}
          </button>
        )}
        {editOnClick ? (
          <button
            type="button"
            className="acc-name acc-name-open"
            title={account.name}
            aria-label={t('account.rowOpen', { number: account.number, name: account.name })}
            onClick={() => onEdit(account)}
          >
            {account.name}
          </button>
        ) : (
          <span className="acc-name" title={account.name}>
            {account.name}
          </span>
        )}
        {/* A phone has no Status column: the mark stands under the name. */}
        {phone && account.archived === true && <Status kind="inactive" label={t('account.archived')} />}
      </span>
    );
  };

  const figureColumns: DataTableColumn<ListRow>[] = [];
  if (figures !== null) {
    const { currency } = figures;
    const money = (minor: number) => (minor === 0 ? '' : amountText(minor, currency));
    if (!phone) {
      if (hasOpening) {
        figureColumns.push({
          key: 'opening',
          header: t('account.opening'),
          numeric: true,
          render: (row) => ('sums' in row ? money(row.sums.openingMinor) : ''),
        });
      }
      for (const [key, header, field] of [
        ['debit', t('account.debit'), 'debitMinor'],
        ['credit', t('account.credit'), 'creditMinor'],
      ] as const) {
        figureColumns.push({
          key,
          header,
          numeric: true,
          render: (row) => ('sums' in row ? money(row.sums[field]) : row.kind === 'entry' ? money(row.line[field]) : ''),
        });
      }
    }
    figureColumns.push({
      key: 'balance',
      header: t('account.balance'),
      numeric: true,
      render: (row) => {
        if (row.kind === 'entry') return amountText(row.line.runningMinor, currency);
        if (row.kind === 'opening') return amountText(row.openingMinor, currency);
        if (!('sums' in row)) return '';
        const balance = <span className={row.sums.closingMinor === 0 ? 'acc-zero' : undefined}>{amountText(row.sums.closingMinor, currency)}</span>;
        const rest = row.kind === 'account' ? restOf(row.account) : undefined;
        return row.kind === 'account' ? (
          <span className="acc-balance">
            {rest !== undefined && <RestMark offer={rest} rests={rests} />}
            <button type="button" className="acc-balance-open" aria-expanded={openKey === row.key} aria-label={`${entriesLabel(row.account)}: ${amountText(row.sums.closingMinor, currency)}`} onClick={() => toggleEntries(row.key)}>
              {balance}
            </button>
          </span>
        ) : (
          balance
        );
      },
    });
  }

  const columns: DataTableColumn<ListRow>[] = [
    { key: 'konto', header: t('account.konto'), fill: phone ? '12ch' : '20ch', rowHeader: true, render: konto },
    ...(hasState
      ? [
          {
            key: 'state',
            header: t('account.state'),
            render: (row: ListRow) =>
              row.kind !== 'account' ? null : (
                <span className="acc-state">
                  {row.account.archived === true && <Status kind="inactive" label={t('account.archived')} />}
                  {/* A46 K2 (US-A46.84): a Konzernkonto is a state of the account, shown only where the flag is set. */}
                  {row.account.icAccount === true && <Status kind="neutral" label={t('account.icAccount')} />}
                </span>
              ),
          },
        ]
      : []),
    ...figureColumns,
    // The pencil and the arrow share one column, so the name keeps the width; a phone has the room for neither, its
    // pencil is the first act of the row's menu.
    ...(!phone && ((canManage && !editOnClick) || figures !== null)
      ? [
          {
            key: 'tools',
            header: t('account.entries.title'),
            headerHidden: true,
            render: (row: ListRow) =>
              row.kind === 'account' ? (
                <span className="acc-tools">
                  {canManage && !editOnClick && (
                    <span className="row-reveal">
                      <IconButton icon="edit" small name={t('account.edit')} context={`${row.account.number} ${row.account.name}`} onClick={() => onEdit(row.account)} />
                    </span>
                  )}
                  {figures !== null && (
                    // The arrow is the pointer's sign; the Saldo beside it is the control for the keyboard and a reader, or the number without one.
                    <span className="acc-arrow" data-open={openKey === row.key ? '' : undefined} aria-hidden="true">
                      <ChevronRightGlyph size={16} />
                    </span>
                  )}
                </span>
              ) : null,
          },
        ]
      : []),
  ];

  return (
    // The keyboard's way is the buttons in the row; this click is the pointer's convenience on top.
    <div className="acc-table panel" onClick={onRowClick}>
      <DataTable
        tableId={phone ? 'accounts.phone' : 'accounts'}
        caption={t('account.title')}
        columns={of(columns)}
        rows={rows}
        headerFilter={head}
        rowKey={(row) => row.key}
        rowClassName={(row) => `acc-row acc-row--${row.kind}${row.key === openKey ? ' acc-row--open' : ''}${row.kind === 'account' && row.account.archived === true ? ' acc-row-archived' : ''}`}
        // Archive XOR Delete, never both, so the operator cannot choose wrong (US-A01.4). A person who may do neither
        // gets the empty cell, because the table's head keeps one for its hint.
        rowActions={(row: ListRow) =>
          !canManage || row.kind !== 'account'
            ? []
            : [
                ...(phone && !editOnClick ? [{ key: 'edit', label: t('account.edit'), onSelect: () => onEdit(row.account) }] : []),
                isInUse(row.account) || kept.has(row.account.id)
                  ? { key: 'archive', label: t('account.archive'), onSelect: () => onArchive(row.account) }
                  : { key: 'delete', label: t('account.delete'), onSelect: () => onDelete(row.account), danger: true },
              ]
        }
        rowActionsLabel={(row: ListRow) => (row.kind === 'account' ? t('account.rowActions', { number: row.account.number, name: row.account.name }) : '')}
      />
    </div>
  );
}

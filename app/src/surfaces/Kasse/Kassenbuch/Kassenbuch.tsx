/**
 * D243 R01, THE KASSENBUCH TAB of `/kasse`, layout A "Reiter mit Zeile" (the owner's pick of 25.11.2026).
 *
 *  - On top the entry in one line (`EntryForm`): it books through `book_cash_entry`.
 *  - The toolbar (`BookBar`): the Kasse with its balance, the month, the search, the Filter icon.
 *  - The list is `cash_book`, newest first: Datum, Beleg, Text, Grund, Einnahme, Ausgabe, the running Saldo the
 *    ENGINE computed, and the Beleg as a glyph. A row opens below itself (`EntryDetail`). The opening balance of the
 *    period closes the list. A Saldo below zero carries the warning glyph, its words on hover and in the open row.
 *  - `cash.closed_days` (a person's view) may leave out the closed days; the Saldi stay the engine's.
 *
 * Money is the engine's: the tab formats integer Rappen and adds nothing up.
 */
import { useMemo, useRef, useState, type ReactNode } from 'react';

import { useI18n, formatMoney, formatDate, type I18n } from '../../../i18n';
import { CAP, useCapabilities } from '../../../lib/capabilities';
import { DataTable, type DataTableColumn, type DataTableFooterCell } from '../../../components/DataTable';
import { useTableList, type TableColumn } from '../../../components/TableList';
import { OwnCurrency } from '../OwnCurrency';
import { EmptyState, ErrorBanner } from '../../../components/states';
import { NoteGlyph, VOCABULARY, WarnTriangleGlyph } from '../../../components/icons';
import { KasseAmount } from './KasseAmount';
import { EntryForm } from './EntryForm';
import { EntryDetail, sourceWord } from './EntryDetail';
import { BookBar } from './BookBar';
import { newestFirst, type CashBookRowDto, type CashReasonDto } from './model';
import { usePref } from '../../../lib/prefs';
import type { CashBookState } from './useCashBook';
import './Kassenbuch.css';
import '../phone.css';

export type { CashBookRowDto, CashRegisterDto, CashReasonDto } from './model';

const AttachGlyph = VOCABULARY.attach.glyph;
const AddGlyph = VOCABULARY.add.glyph;

/**
 * The Beleg of a row as one glyph, its words on hover: a sheet where a Beleg (or an Eigenbeleg) exists, the attach
 * mark where a manual line still lacks one. A line booked elsewhere (a payment, a reversal) shows nothing. The
 * warning triangle belongs to the balance alone (one glyph, one meaning).
 */
export function BelegMark({ row }: { row: CashBookRowDto }) {
  const { t } = useI18n();
  if (row.belegFileIds.length > 0 || row.eigenbeleg) {
    const word = row.eigenbeleg ? t('kasse.book.detail.eigenbeleg') : t('kasse.book.belegAttached');
    return (
      <span className="kasse-mark" title={word} aria-label={word} role="img">
        <NoteGlyph size={16} aria-hidden="true" />
      </span>
    );
  }
  if (sourceWord(row) !== 'manual') return null;
  return (
    <span className="kasse-mark kasse-mark--missing" title={t('kasse.book.belegMissing')} aria-label={t('kasse.book.belegMissing')} role="img">
      <AttachGlyph size={16} aria-hidden="true" />
    </span>
  );
}

export { KasseAmount } from './KasseAmount';

/**
 * The Grund cell. A line the book booked itself (a Tagesumsatz, a count's difference, a transfer) carries no Grund
 * in the engine's read: it shows a dash, its words on hover, never an empty cell.
 */
export function ReasonCell({ row }: { row: CashBookRowDto }) {
  const { t } = useI18n();
  if (row.reasonName !== null) return <span className="kasse-dim">{row.reasonName}</span>;
  const source = sourceWord(row);
  const word = source === 'manual' ? t('kasse.book.reasonBySystem') : t(`kasse.book.source.${source}`);
  return (
    <span className="kasse-dim" title={word} aria-label={word}>
      –
    </span>
  );
}

/** The Text cell: the warning glyph when the Kasse stood below zero after this line, then the text. */
export function TextCell({ row, currency }: { row: CashBookRowDto; currency: string }) {
  const { t } = useI18n();
  const below = row.balanceMinor < 0 ? t('kasse.book.belowZero', { amount: formatMoney(row.balanceMinor, currency) }) : null;
  return (
    <span className="kasse-text" data-ph="a">
      {below !== null ? (
        <span className="kasse-mark kasse-mark--warn" title={below} aria-label={below} role="img">
          <WarnTriangleGlyph size={16} aria-hidden="true" />
        </span>
      ) : null}
      <span className="kasse-text__t" title={row.text ?? row.purpose ?? undefined}>
        {row.text ?? row.purpose ?? ''}
      </span>
    </span>
  );
}

/** The columns of the Kassenbuch list, shared with layout C. */
/** The account a line books against, from its Grund. */
const counterOf = (r: CashBookRowDto, reasons: readonly CashReasonDto[]): string | null => reasons.find((x) => x.code === r.reasonCode)?.counterAccountNumber ?? null;

/**
 * `counter` (the person's `cash.book_columns` = `counter`): the account each line books against, its number in the
 * cell and its name on hover, from the line's Grund.
 */
export function bookColumns(
  t: I18n['t'],
  currency: string,
  withReason: boolean,
  counter?: { reasons: readonly CashReasonDto[]; accountNames: Readonly<Record<string, string>> },
): DataTableColumn<CashBookRowDto>[] {
  return [
    // The shared column rule (class j): Text is the ONE fill column, every other column is as wide as its content,
    // so Text cuts with an ellipsis (its words on hover) only when the row has no free space left.
    { key: 'date', header: t('kasse.book.col.date'), render: (r) => <span data-ph="c">{formatDate(r.date)}</span> },
    // The Beleg column: its number, then its mark (a sheet where a Beleg exists, the attach glyph where one is missing).
    {
      key: 'beleg',
      header: t('kasse.book.col.beleg'),
      render: (r) => (
        <span className="kasse-beleg">
          <span className="t-num">{r.belegNumber ?? ''}</span>
          <BelegMark row={r} />
        </span>
      ),
      rowHeader: false,
    },
    { key: 'text', header: t('kasse.book.col.text'), fill: true, render: (r) => <TextCell row={r} currency={currency} /> },
    ...(withReason ? [{ key: 'reason', header: t('kasse.book.col.reason'), render: (r: CashBookRowDto) => <ReasonCell row={r} /> }] : []),
    ...(counter !== undefined
      ? [
          {
            key: 'counter',
            header: t('kasse.book.col.counter'),
            render: (r: CashBookRowDto) => {
              const n = counterOf(r, counter.reasons);
              return n === null ? '' : (
                <span className="t-num kasse-dim" title={counter.accountNames[n] !== undefined ? `${n} ${counter.accountNames[n]}` : n}>
                  {n}
                </span>
              );
            },
          },
        ]
      : []),
    // At phone width the one amount of a row (in or out) sits on line 1, the Saldo on line 2 (phone.css).
    { key: 'in', header: t('kasse.book.col.in'), numeric: true, render: (r) => (r.inMinor > 0 ? <span data-ph="b">{formatMoney(r.inMinor, currency)}</span> : '') },
    // Line 1 on the phone holds one amount, the column word gone: money out reads there as «CHF -100.00» (class f).
    {
      key: 'out',
      header: t('kasse.book.col.out'),
      numeric: true,
      render: (r) =>
        r.outMinor > 0 ? (
          <span data-ph="b">
            <span className="kasse-ph__wide">{formatMoney(r.outMinor, currency)}</span>
            <KasseAmount minor={-r.outMinor} currency={currency} className="kasse-ph__narrow" />
          </span>
        ) : (
          ''
        ),
    },
    {
      key: 'balance',
      header: t('kasse.book.col.balance'),
      numeric: true,
      render: (r) => (
        <span data-ph="d" className="kasse-saldo">
          <span className="kasse-ph__l">{t('kasse.book.col.balance')}</span>
          <KasseAmount minor={r.balanceMinor} currency={currency} />
        </span>
      ),
    },
  ];
}

/**
 * The Kassenbuch tab's columns on the shared list: the cells of `bookColumns`, and what each sorts and filters by. Every
 * figure is in the Kasse's own currency (the engine's `cash_book`). The Saldo is the engine's running balance: it means
 * something in the book's own order only.
 */
export function bookTableColumns(
  t: I18n['t'],
  currency: string,
  withReason: boolean,
  counter?: { reasons: readonly CashReasonDto[]; accountNames: Readonly<Record<string, string>> },
): TableColumn<CashBookRowDto>[] {
  const money = (minor: number) => ({ minor, currency });
  // Einnahme and Ausgabe are the two sides of the cash book: both stand, also in a month that has only one of them, so
  // a blank cell draws an empty element and the column does not fold away.
  const side = (minor: number, out: boolean): ReactNode =>
    minor > 0 ? (
      <span data-ph="b">
        {out ? (
          <>
            <span className="kasse-ph__wide">
              <KasseAmount minor={minor} currency={currency} />
            </span>
            <OwnCurrency>
              <KasseAmount minor={-minor} currency={currency} className="kasse-ph__narrow" />
            </OwnCurrency>
          </>
        ) : (
          <OwnCurrency>
            <KasseAmount minor={minor} currency={currency} />
          </OwnCurrency>
        )}
      </span>
    ) : (
      <span />
    );
  const own: Record<string, Partial<TableColumn<CashBookRowDto>>> = {
    date: { kind: 'date', value: (r) => r.date },
    beleg: { value: (r) => r.belegNumber },
    text: { name: true, fill: true, value: (r) => r.text ?? r.purpose },
    reason: { kind: 'category', value: (r) => r.reasonName },
    counter: { kind: 'category', value: (r) => (counter === undefined ? null : counterOf(r, counter.reasons)) },
    in: { kind: 'amount', value: (r) => (r.inMinor > 0 ? money(r.inMinor) : null), render: (r) => side(r.inMinor, false) },
    out: { kind: 'amount', value: (r) => (r.outMinor > 0 ? money(r.outMinor) : null), render: (r) => side(r.outMinor, true) },
    balance: {
      kind: 'amount',
      ownOrder: true,
      value: (r) => money(r.balanceMinor),
      render: (r) => (
        <span data-ph="d" className="kasse-saldo">
          <span className="kasse-ph__l">{t('kasse.book.col.balance')}</span>
          <OwnCurrency>
            <KasseAmount minor={r.balanceMinor} currency={currency} />
          </OwnCurrency>
        </span>
      ),
    },
  };
  return bookColumns(t, currency, withReason, counter).map((c): TableColumn<CashBookRowDto> => ({ key: c.key, header: c.header, render: c.render, ...own[c.key] }));
}

const entryKey = (r: CashBookRowDto): string => r.entryId;

export function Kassenbuch({ cash, hideClosed = false }: { cash: CashBookState; hideClosed?: boolean }) {
  const { t } = useI18n();
  const { can } = useCapabilities();
  const amountRef = useRef<HTMLInputElement | null>(null);
  // At phone width the entry sits behind «+ Eintrag» (the pick); on a wider window it is always there.
  const [entryOpen, setEntryOpen] = useState(false);
  const book = cash.book;
  const currency = book?.register.currency ?? cash.registers.find((r) => r.id === cash.registerId)?.currency ?? 'CHF';
  const cashAccount = book?.register.ledgerAccountNumber ?? cash.registers.find((r) => r.id === cash.registerId)?.ledgerAccountNumber;

  const rows = useMemo(() => {
    const all = newestFirst(book?.rows ?? []);
    return hideClosed ? all.filter((r) => !cash.closedDays.has(r.date)) : all;
  }, [book, hideClosed, cash.closedDays]);
  const reversedIds = useMemo(() => new Set((book?.rows ?? []).map((r) => r.reversesEntryId).filter((x): x is string => x !== null)), [book]);
  const withReason = book?.columns.includes('reasonName') ?? true;
  const [bookCols] = usePref<string>('cash.book_columns');
  const columns = useMemo(
    () => bookTableColumns(t, currency, withReason, bookCols === 'counter' ? { reasons: cash.reasons, accountNames: cash.accountNames } : undefined),
    [t, currency, withReason, bookCols, cash.reasons, cash.accountNames],
  );
  const list = useTableList<CashBookRowDto>({ id: 'kasse-book', columns, rows, rowKey: entryKey, loads: 'all' });

  const footer: DataTableFooterCell[] | undefined =
    book !== null && book.rows.length > 0
      ? [
          { key: 'text', content: t('kasse.book.opening') },
          { key: 'balance', content: formatMoney(book.openingMinor, currency) },
        ]
      : undefined;

  const empty = cash.filtered ? (
    <EmptyState filtered={{ onClear: cash.clearFilters }} />
  ) : (
    <EmptyState
      title={t('kasse.book.empty.title')}
      hint={t('kasse.book.empty.hint')}
      {...(can(CAP.cashEnter) ? { action: { label: t('kasse.book.empty.action'), onClick: () => { setEntryOpen(true); setTimeout(() => amountRef.current?.focus(), 0); } } } : {})}
    />
  );

  return (
    <div className="kassenbuch kasse-ph" {...(entryOpen ? { 'data-entry-open': '' } : {})}>
      <EntryForm key={cash.registerId} ref={amountRef} registerId={cash.registerId} currency={currency} reasons={cash.reasons} onBooked={cash.reload} />
      <BookBar
        cash={cash}
        withRegister
        act={
          can(CAP.cashEnter) ? (
            <button type="button" className="btn btn--secondary btn--sm kasse-entry-open kasse-bar__act" aria-expanded={entryOpen} onClick={() => setEntryOpen((v) => !v)}>
              <AddGlyph size={16} aria-hidden="true" /> {t('kasse.statement.entry')}
            </button>
          ) : undefined
        }
      />
      {book !== null && book.negativeDays > 0 ? (
        <p className="kasse-notice kasse-notice--warn" role="status">
          <WarnTriangleGlyph size={16} aria-hidden="true" /> {t('kasse.book.negativeDays', { n: String(book.negativeDays) })}
        </p>
      ) : null}
      {cash.error !== null ? (
        <ErrorBanner context="read" error={cash.error} onRetry={cash.reload} />
      ) : (
        <DataTable<CashBookRowDto>
          list={list}
          caption={t('kasse.tab.kassenbuch')}
          loading={book === null}
          emptyState={empty}
          rowClassName={(r) => (r.balanceMinor < 0 ? 'kasse-row--neg' : undefined)}
          expand={{
            label: (r) => r.belegNumber ?? formatDate(r.date),
            render: (r) => <EntryDetail row={r} currency={currency} cashAccount={cashAccount} accountNames={cash.accountNames} reasons={cash.reasons} reversed={reversedIds.has(r.entryId)} onChanged={cash.reload} />,
          }}
          {...(footer !== undefined ? { footer } : {})}
        />
      )}
    </div>
  );
}

export default Kassenbuch;

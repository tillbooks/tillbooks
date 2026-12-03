/**
 * D243, layout C "Kassenbuch als Auszug" (a value of `cash.page_layout`, the owner's pick of 25.11.2026 keeps A as
 * the default). On top the Kassen as tiles with their balance; under them one running statement like the paper
 * Kassenbuch: a head per day with its Anfang and Ende (both Saldi the engine computed), its state and its acts,
 * then the day's entries, newest first. A row opens below itself (`EntryDetail`, shared with A).
 *
 * The day's acts open the existing parts in place: «Zählen» the Kassensturz, «Tagesumsatz» the Tagesumsatz; a
 * closed day downloads its Z-Bericht. «Eintrag» opens the same one-line entry as A. Nothing here posts on its own.
 */
import { useMemo, useRef, useState } from 'react';

import { useI18n, formatMoney, formatDate } from '../../../i18n';
import { useClient } from '../../../lib/client-context';
import { isErr } from '../../../lib/client';
import { useWorkspaceId } from '../../../app/workspace';
import { CAP, useCapabilities } from '../../../lib/capabilities';
import { DataTable, type DataTableGroup } from '../../../components/DataTable';
import { EmptyState } from '../../../components/states/EmptyState';
import { IconButton } from '../../../components/IconButton';
import { ClockGlyph, StatusPendingGlyph, VOCABULARY, WarnTriangleGlyph } from '../../../components/icons';
import { Status } from '../../../components/Status';
import { usePref } from '../../../lib/prefs';
import type { LastCountDto } from '../Kassenbuch/useCashBook';

const AddGlyph = VOCABULARY.add.glyph;
import { LockGlyph } from '../../../components/states/glyphs';
import { EntryForm } from '../Kassenbuch/EntryForm';
import { EntryDetail } from '../Kassenbuch/EntryDetail';
import { BookBar } from '../Kassenbuch/BookBar';
import { bookColumns } from '../Kassenbuch/Kassenbuch';
import { byDay, dayState, todayIso, type CashBookRowDto, type DayState } from '../Kassenbuch/model';
import type { CashBookState } from '../Kassenbuch/useCashBook';
import '../Kassenbuch/Kassenbuch.css';
import './Statement.css';
import '../phone.css';

export type StatementPart = 'count' | 'takings';

/** A tile's third line: the Kasse's last count, its difference and whether it waits for the confirmation. */
function TileState({ last, currency }: { last: LastCountDto | undefined; currency: string }) {
  const { t } = useI18n();
  if (last === undefined) return <Status kind="neutral" label={t('kasse.statement.tile.none')} />;
  const day = formatDate(last.businessDay).slice(0, 6);
  const amount = formatMoney(Math.abs(last.differenceMinor), currency);
  const what = last.differenceMinor < 0 ? t('kasse.statement.tile.short', { day, amount }) : last.differenceMinor > 0 ? t('kasse.statement.tile.over', { day, amount }) : t('kasse.statement.tile.even', { day });
  return last.confirmed ? (
    <Status kind={last.differenceMinor === 0 ? 'success' : 'neutral'} label={what} />
  ) : (
    <Status kind="warn" label={`${what}, ${t('kassensturz.state.confirm')}`} />
  );
}

function StateMark({ state, today }: { state: DayState; today: boolean }) {
  const { t } = useI18n();
  const word = t(`kasse.statement.state.${state}`);
  const Glyph = state === 'closed' ? LockGlyph : state === 'confirm' ? StatusPendingGlyph : ClockGlyph;
  return (
    <span className={`kasse-state kasse-state--${state}${today ? ' kasse-state--today' : ''}`}>
      <Glyph size={14} aria-hidden="true" /> {word}
    </span>
  );
}

/** Hand a Z-Bericht file to the browser (the engine renders it). */
function downloadFile(name: string, mime: string, body: string, base64: boolean): void {
  const bytes = base64 ? Uint8Array.from(atob(body), (c) => c.charCodeAt(0)) : body;
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

export function Statement({
  cash,
  hideClosed = false,
  onPart,
  onRegisters,
}: {
  cash: CashBookState;
  hideClosed?: boolean;
  /** Open the Kassensturz or the Tagesumsatz in place. */
  onPart: (part: StatementPart) => void;
  /** Open the Kassen (manage, transfer). */
  onRegisters: () => void;
}) {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const [entryOpen, setEntryOpen] = useState(false);
  const amountRef = useRef<HTMLInputElement | null>(null);
  const book = cash.book;
  const currency = book?.register.currency ?? cash.registers.find((r) => r.id === cash.registerId)?.currency ?? 'CHF';
  const cashAccount = book?.register.ledgerAccountNumber ?? cash.registers.find((r) => r.id === cash.registerId)?.ledgerAccountNumber;
  const reversedIds = useMemo(() => new Set((book?.rows ?? []).map((r) => r.reversesEntryId).filter((x): x is string => x !== null)), [book]);
  const withReason = book?.columns.includes('reasonName') ?? true;
  const [bookCols] = usePref<string>('cash.book_columns');
  const counter = bookCols === 'counter' ? { reasons: cash.reasons, accountNames: cash.accountNames } : undefined;

  const zReport = async (day: string) => {
    if (workspaceId === null) return;
    const res = await client.call('cash_z_report', { workspaceId, registerId: cash.registerId, day, format: 'pdf' });
    if (isErr(res.body)) return;
    const b = res.body as unknown as { filename: string; mime: string; content?: string; contentBase64?: string };
    downloadFile(b.filename, b.mime, b.contentBase64 ?? b.content ?? '', b.contentBase64 !== undefined);
  };

  const groups: DataTableGroup<CashBookRowDto>[] = useMemo(() => {
    if (book === null) return [];
    return byDay(book)
      .filter((g) => !(hideClosed && cash.closedDays.has(g.day)))
      .map((g) => {
        const state = dayState(g.day, cash.closedDays, cash.unconfirmedDays);
        return {
          key: g.day,
          rows: g.rows,
          header: (
            <span className="kasse-dayhead">
              <span className="kasse-dayhead__d">{formatDate(g.day)}</span>
              <span className="kasse-dayhead__n t-num">
                {t('kasse.statement.span', { from: formatMoney(g.openingMinor, currency), to: formatMoney(g.closingMinor, currency) })}
              </span>
              {g.closingMinor < 0 ? (
                <span className="kasse-mark kasse-mark--warn" title={t('kasse.book.belowZero', { amount: formatMoney(g.closingMinor, currency) })} role="img" aria-label={t('kasse.book.belowZero', { amount: formatMoney(g.closingMinor, currency) })}>
                  <WarnTriangleGlyph size={14} aria-hidden="true" />
                </span>
              ) : null}
              <StateMark state={state} today={g.day === todayIso()} />
              <span className="kasse-dayhead__acts">
                {state !== 'closed' && can(CAP.cashEnter) ? (
                  <button type="button" className="btn btn--ghost btn--sm" onClick={() => onPart('takings')}>
                    {t('kasse.tab.tagesumsatz')}
                  </button>
                ) : null}
                {state !== 'closed' ? (
                  <button type="button" className="btn btn--ghost btn--sm" onClick={() => onPart('count')}>
                    {t('kasse.statement.count')}
                  </button>
                ) : (
                  <IconButton icon="download" size={16} name={t('kasse.statement.zReport')} context={formatDate(g.day)} onClick={() => void zReport(g.day)} />
                )}
              </span>
            </span>
          ),
        };
      });
  }, [book, hideClosed, cash.closedDays, cash.unconfirmedDays, currency, t, can, onPart]);

  const empty = cash.filtered ? (
    <EmptyState filtered={{ onClear: cash.clearFilters }} />
  ) : (
    <EmptyState
      title={t('kasse.book.empty.title')}
      hint={t('kasse.book.empty.hint')}
      {...(can(CAP.cashEnter)
        ? {
            action: {
              label: t('kasse.book.empty.action'),
              onClick: () => {
                setEntryOpen(true);
                setTimeout(() => amountRef.current?.focus(), 0);
              },
            },
          }
        : {})}
    />
  );

  return (
    <div className="kassenbuch kasse-statement kasse-ph" {...(entryOpen ? { 'data-entry-open': '' } : {})}>
      <div className="kasse-tiles" role="group" aria-label={t('kasse.tab.kassen')}>
        {cash.registers.map((r) => {
          const on = r.id === cash.registerId;
          const bal = cash.balances[r.id];
          return (
            <button type="button" key={r.id} className={on ? 'kasse-tile kasse-tile--on' : 'kasse-tile'} aria-pressed={on} onClick={() => cash.setRegisterId(r.id)}>
              <span className="kasse-tile__t">{r.name}</span>
              <span className="kasse-tile__b t-num">{bal !== undefined ? formatMoney(bal, r.currency) : ''}</span>
              <span className="kasse-tile__s">
                <TileState last={cash.lastCounts[r.id]} currency={r.currency} />
              </span>
            </button>
          );
        })}
      </div>
      {/* The Kassen (manage, transfer) open from here: one word, no second gear on the page. */}
      <BookBar
        cash={cash}
        withRegister={false}
        act={
          can(CAP.cashEnter) ? (
            <button type="button" className="btn btn--secondary btn--sm kasse-bar__act" aria-expanded={entryOpen} onClick={() => setEntryOpen((v) => !v)}>
              <AddGlyph size={16} aria-hidden="true" /> {t('kasse.statement.entry')}
            </button>
          ) : undefined
        }
        more={[
          {
            key: 'registers',
            label: t('kasse.statement.registers'),
            onSelect: onRegisters,
            node: (
              <button type="button" className="btn btn--ghost btn--sm" title={t('kasse.statement.registersContext')} onClick={onRegisters}>
                {t('kasse.statement.registers')}
              </button>
            ),
          },
        ]}
      />
      {entryOpen ? <EntryForm ref={amountRef} registerId={cash.registerId} currency={currency} reasons={cash.reasons} onBooked={cash.reload} /> : null}
      {cash.error !== null ? (
        <p className="kasse-notice kasse-notice--error" role="alert">
          {t('kasse.book.error.generic', { code: cash.error })}
        </p>
      ) : null}
      <DataTable<CashBookRowDto>
        columns={bookColumns(t, currency, withReason, counter)}
        groups={groups}
        rowKey={(r) => r.entryId}
        caption={t('kasse.statement.caption')}
        loading={book === null && cash.error === null}
        emptyState={empty}
        rowClassName={(r) => (r.balanceMinor < 0 ? 'kasse-row--neg' : undefined)}
        expand={{
          label: (r) => r.belegNumber ?? formatDate(r.date),
          render: (r) => <EntryDetail row={r} currency={currency} cashAccount={cashAccount} accountNames={cash.accountNames} reasons={cash.reasons} reversed={reversedIds.has(r.entryId)} onChanged={cash.reload} />,
        }}
      />
    </div>
  );
}

/**
 * What an opened line of a statement shows: its five newest bookings, the earlier ones as one row that leads to the
 * Kontoblatt, and for a balance what stood there on the first day of the year. Together they are the line's figure,
 * and every one of them comes from the engine (`general_ledger` with `latest`, A08 §11): nothing is summed here.
 *
 * A booking opens its own lines below itself; the whole entry opens from there.
 */
import { useEffect, useState } from 'react';

import { useT, formatDate } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { ChevronDownGlyph, ChevronRightGlyph } from '../../components/icons';
import { Amount, figure, figureCells, type FigureColumns, type Figures, shortDay, signedFigure } from './parts';
import { parseGeneralLedger, sourceLabelKey, type GeneralLedgerView, type LedgerLine, type PickerAccount } from './model';

/** How many bookings an opened line shows. */
const NEWEST = 5;

/** The accounts by id, read once for the page, so a booking's lines name their accounts. */
export type AccountNames = ReadonlyMap<string, PickerAccount>;

export interface BookingsProps {
  accountId: string;
  /** The window whose bookings make up the line: the fiscal year for a balance, the period for a result. */
  from: string;
  to: string;
  /** The side the statement shows the account on: a Haben balance reads positive on the Passiven side. */
  sign: 1 | -1;
  /** A result line leaves the closing entry out, as the statement does. */
  result: boolean;
  cols: FigureColumns;
  row: Figures;
  names: AccountNames;
  onLedger: (accountId: string) => void;
  onOpenEntry: (entryId: string) => void;
}

/** A booking's amount on its account, on the statement's side. One side of a line is always zero. */
export function lineAmount(line: Pick<LedgerLine, 'debitMinor' | 'creditMinor'>, sign: 1 | -1 = 1): number {
  const own = line.debitMinor !== 0 ? line.debitMinor : -line.creditMinor;
  return own === 0 ? 0 : own * sign;
}

export function Bookings({ accountId, from, to, sign, result, cols, row, names, onLedger, onOpenEntry }: BookingsProps) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [view, setView] = useState<GeneralLedgerView | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setFailed(false);
    void (async () => {
      const response = await client.call('general_ledger', {
        workspaceId,
        accountId,
        periodStart: from,
        periodEnd: to,
        latest: NEWEST,
        // Both read the account as their statement does, whatever the Kontoblatt itself is set to (D331).
        ...(result ? { withoutClose: true } : { closingEntry: 'before' }),
      });
      if (!live) return;
      const parsed = isErr(response.body) ? null : parseGeneralLedger(response.body as Record<string, unknown>);
      if (parsed === null) setFailed(true);
      setView(parsed);
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId, accountId, from, to, result, attempt]);

  const cells = figureCells(cols);
  const year = to.slice(0, 4);
  /** The amount stands in the report's own column; the comparison's cells stay empty. */
  const amount = (value: number) => (
    <>
      <td className="rp-n t-money"><Amount text={figure(value, cols.currency)} /></td>
      {cells > 1 && <td colSpan={cells - 1} />}
    </>
  );

  if (failed) {
    return (
      <tr className="rp-open">
        <td />
        <td className="rp-nm" colSpan={cells + 2}>
          <span className="rp-inline-error" role="alert">
            {t('reports.error.bookings')}{' '}
            <button type="button" className="rp-link" onClick={() => setAttempt((n) => n + 1)}>
              {t('reports.error.transportRetry')}
            </button>
          </span>
        </td>
      </tr>
    );
  }
  if (view === null) {
    return (
      <tr className="rp-open" aria-busy="true">
        <td />
        <td className="rp-nm" colSpan={cells + 2}>
          <span className="rp-bar" aria-label={t('reports.loading')} role="img" />
        </td>
      </tr>
    );
  }

  const newestFirst = [...view.lines].reverse();
  const earlier = view.earlier ?? { count: 0, netMinor: 0 };
  const opening = result ? 0 : view.openingMinor;
  const compareShown = cols.compare !== null && (cols.phone || !cols.deltaColumn) && row.delta !== undefined;

  return (
    <>
      {compareShown && (
        <tr className="rp-open">
          <td />
          <td className="rp-nm" colSpan={cells + 2}>
            <span className="rp-dim">
              {t('reports.differenceTo', { what: cols.compare?.head ?? '' })} <b className="t-money"><Amount text={signedFigure(row.delta ?? 0, cols.currency)} /></b>
            </span>
          </td>
        </tr>
      )}
      {newestFirst.map((line, index) => {
        const key = `${line.entryId}-${String(index)}`;
        const expanded = open === key;
        const words = line.description ?? line.ref ?? t('reports.booking');
        return [
          <tr key={key} className={`rp-open rp-act${expanded ? ' rp-row--open' : ''}`} onClick={() => setOpen(expanded ? null : key)}>
            <td className="rp-dim">{shortDay(line.date, year)}</td>
            <td className="rp-nm">
              <button type="button" aria-expanded={expanded}>
                {words}
              </button>
            </td>
            {amount(lineAmount(line, sign))}
            <td className="rp-cv">
              <ChevronDownGlyph size={16} />
            </td>
          </tr>,
          expanded ? <EntryLines key={`${key}-lines`} line={line} span={cells + 2} lead names={names} currency={cols.currency} onOpenEntry={onOpenEntry} /> : null,
        ];
      })}
      {earlier.count > 0 && (
        <tr className="rp-open rp-act" onClick={() => onLedger(accountId)}>
          <td />
          <td className="rp-nm">
            <button type="button">{t(earlier.count === 1 ? 'reports.earlierOne' : 'reports.earlier', { n: earlier.count })}</button>
          </td>
          {amount(earlier.netMinor === 0 ? 0 : earlier.netMinor * sign)}
          <td className="rp-cv">
            <ChevronRightGlyph size={16} />
          </td>
        </tr>
      )}
      {opening !== 0 && (
        <tr className="rp-open">
          <td />
          <td className="rp-nm">
            <span>{t('reports.balanceOn', { date: formatDate(from) })}</span>
          </td>
          {amount(opening * sign)}
          <td />
        </tr>
      )}
      {newestFirst.length === 0 && opening === 0 && (
        <tr className="rp-open">
          <td />
          <td className="rp-nm">
            <span>{t('reports.noBookings')}</span>
          </td>
          {amount(0)}
          <td />
        </tr>
      )}
    </>
  );
}

interface EntryLine {
  account: string;
  debit: number;
  credit: number;
}

function parseEntryLines(value: unknown): EntryLine[] | null {
  if (!Array.isArray(value)) return null;
  const out: EntryLine[] = [];
  for (const raw of value as Record<string, unknown>[]) {
    // The base figures: the page is in the base currency, whatever the booking was made in.
    const debit = typeof raw.baseDebit === 'number' ? raw.baseDebit : raw.debit;
    const credit = typeof raw.baseCredit === 'number' ? raw.baseCredit : raw.credit;
    if (typeof raw.account !== 'string' || typeof debit !== 'number' || typeof credit !== 'number') return null;
    out.push({ account: raw.account, debit, credit });
  }
  return out;
}

interface EntryLegsProps {
  line: LedgerLine;
  names: AccountNames;
  currency: string;
  onOpenEntry: (entryId: string) => void;
}

/** One booking's own lines in a row of a statement. */
export function EntryLines({ span, lead = false, ...legs }: EntryLegsProps & { span: number; lead?: boolean }) {
  return (
    <tr className="rp-open">
      {lead && <td />}
      <td className="rp-nm" colSpan={span}>
        <EntryLegs {...legs} />
      </td>
    </tr>
  );
}

/** One booking's own lines, Soll and Haben, and the way to the whole entry. */
export function EntryLegs({ line, names, currency, onOpenEntry }: EntryLegsProps) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [lines, setLines] = useState<EntryLine[] | null | 'failed'>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      const response = await client.call('get_entry', { workspaceId, entryId: line.entryId });
      if (!live) return;
      setLines(isErr(response.body) ? 'failed' : (parseEntryLines((response.body as Record<string, unknown>).lines) ?? 'failed'));
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId, line.entryId]);

  const source = sourceLabelKey(line.source);
  const facts = [line.ref ?? line.number, source === null ? null : t(source)].filter((x): x is string => typeof x === 'string' && x !== '');
  return (
    <span className="rp-legs" aria-busy={lines === null}>
      {lines === null && <span className="rp-bar" aria-label={t('reports.loading')} role="img" />}
      {lines === 'failed' && <span role="alert">{t('reports.error.bookings')}</span>}
      {Array.isArray(lines) &&
        lines.map((leg, index) => {
          const account = names.get(leg.account);
          const debit = leg.debit !== 0;
          return (
            <span key={index} className="rp-leg">
              <span>{t(debit ? 'reports.column.debit' : 'reports.column.credit')}</span>
              <span>{account === undefined ? '' : `${account.number} ${account.name}`}</span>
              <span className="rp-n t-money">{figure(debit ? leg.debit : leg.credit, currency)}</span>
            </span>
          );
        })}
      <span className="rp-leg-foot">
        {facts.length > 0 && <span>{facts.join(' · ')}</span>}
        <button type="button" className="rp-link" onClick={() => onOpenEntry(line.entryId)}>
          {t('reports.openEntry')}
        </button>
      </span>
    </span>
  );
}

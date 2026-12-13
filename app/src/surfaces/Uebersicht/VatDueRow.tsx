/**
 * The Übersicht's ONE MWST line (r-home-row, round 3 of 12.12.2026, frame §9.1).
 *
 * The engine's checklist provider lists every due step of a MWST-Periode run; the card shows the period once:
 * «MWST Q3/2026», its due date (the warn icon when overdue, «verlängert» when an ESTV extension is recorded, the
 * interest words on hover), the amount, and two icon-plus-number marks (open bank lines in the period, bookings
 * without a receipt), each only when it is not zero. The row opens `/mwst`. No sentence, no step list.
 *
 * The facts come with the item (`titleParams.vat*`, `amountMinor`), read by `checklistItemsDueProvider`.
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useT, formatDate, formatMoney } from '../../i18n';
import { Tooltip } from '../../components/Tooltip';
import { IconButton } from '../../components/IconButton';
import type { Item as AttentionItem } from '../Attention/model';
import type { VorschlagItem } from '../Agent/vorschlagView';

/** Is this Pendenz a step of a MWST-Periode run (the one MWST line stands for its period)? */
export function isVatPeriodStep(p: Pick<AttentionItem, 'queueId' | 'subtitleParams'>): boolean {
  return p.queueId === 'checklist_items_due' && p.subtitleParams?.checklistKind === 'vat_period';
}

/** One item per MWST period: the earliest due step stands for the period; every other Pendenz passes through. */
export function oneVatRowPerPeriod<T extends Pick<AttentionItem, 'queueId' | 'subtitleParams' | 'titleParams' | 'dueAt'>>(items: readonly T[]): T[] {
  const kept = new Map<string, T>();
  const out: T[] = [];
  for (const item of items) {
    if (!isVatPeriodStep(item)) {
      out.push(item);
      continue;
    }
    const period = String(item.titleParams.period ?? '');
    const cur = kept.get(period);
    if (cur === undefined || (item.dueAt ?? '') < (cur.dueAt ?? '')) kept.set(period, item);
  }
  return [...out, ...kept.values()];
}

/** «2026-Q3» as «Q3/2026», the screen's own name for a period. */
export function vatPeriodName(label: string): string {
  const m = /^(\d{4})-(Q[1-4]|H[12])$/.exec(label);
  return m === null ? label : `${m[2]}/${m[1]}`;
}

function num(v: string | number | undefined): number {
  return typeof v === 'number' ? v : Number(v ?? 0) || 0;
}

/** The marks after the date: due state, open bank lines, bookings without a receipt. */
export function VatDueMarks({ item }: { item: Pick<AttentionItem, 'titleParams'> }) {
  const t = useT();
  const p = item.titleParams;
  const state = String(p.vatDueState ?? 'none');
  const statutory = typeof p.vatStatutoryDueDate === 'string' ? p.vatStatutoryDueDate : null;
  const bank = num(p.vatOpenBankLines);
  const missing = num(p.vatWithoutReceipt);
  const extendedUntil = typeof p.vatExtendedUntil === 'string' && p.vatExtendedUntil !== '' ? p.vatExtendedUntil : null;
  const interest = statutory === null ? null : t('dashboard.vatRow.interest', { date: formatDate(statutory) });
  return (
    <span className="uebersicht-vat-marks" data-due-state={state}>
      {state === 'overdue' && interest !== null && (
        <Tooltip content={interest}>
          <span className="uebersicht-vat-mark" tabIndex={0}>
            {t('dashboard.vatRow.overdue')}
          </span>
        </Tooltip>
      )}
      {extendedUntil !== null && interest !== null && (
        <Tooltip content={interest}>
          <span className="uebersicht-vat-mark" tabIndex={0} data-mark="extended">
            {t('dashboard.vatRow.extendedUntil', { date: formatDate(extendedUntil) })}
          </span>
        </Tooltip>
      )}
      {bank > 0 && (
        <Tooltip content={t('dashboard.vatRow.bank', { count: bank })}>
          <span className="uebersicht-vat-mark t-money" tabIndex={0} data-mark="bank">
            {t('dashboard.vatRow.bankShort', { count: bank })}
          </span>
        </Tooltip>
      )}
      {missing > 0 && (
        <Tooltip content={t('dashboard.vatRow.receipts', { count: missing })}>
          <span className="uebersicht-vat-mark t-money" tabIndex={0} data-mark="receipts">
            {t('dashboard.vatRow.receiptsShort', { count: missing })}
          </span>
        </Tooltip>
      )}
    </span>
  );
}

/** The first and last day of a period label («2026-Q3», «2026-H1»), or null for a label of another shape. */
export function vatPeriodBounds(label: string): { start: string; end: string } | null {
  const m = /^(\d{4})-(Q([1-4])|H([12]))$/.exec(label);
  if (m === null) return null;
  const year = Number(m[1]);
  const firstMonth = m[3] !== undefined ? (Number(m[3]) - 1) * 3 + 1 : m[4] === '1' ? 1 : 7;
  const months = m[3] !== undefined ? 3 : 6;
  const lastMonth = firstMonth + months - 1;
  const lastDay = new Date(Date.UTC(year, lastMonth, 0)).getUTCDate();
  const pad = (n: number) => String(n).padStart(2, '0');
  return { start: `${year}-${pad(firstMonth)}-01`, end: `${year}-${pad(lastMonth)}-${pad(lastDay)}` };
}

/**
 * The Vorschläge an agent ALREADY drafted for the period's bank lines (r-agent (b), D272): pending
 * `book_bank_line` proposals whose line is dated inside the period. A derived, read-only view: no new kind of
 * proposal, nothing decided or posted from it.
 */
export function vatPeriodVorschlaege(items: readonly VorschlagItem[], label: string): VorschlagItem[] {
  const bounds = vatPeriodBounds(label);
  if (bounds === null) return [];
  return items.filter((item) => {
    if (item.status !== 'pending' || item.actionTool !== 'book_bank_line') return false;
    const day = item.lineFacts?.date ?? null;
    return day !== null && day.slice(0, 10) >= bounds.start && day.slice(0, 10) <= bounds.end;
  });
}

/**
 * THE AGENT ROW UNDER THE MWST LINE (D272, frame §12.1): «Q3/2026 vorbereiten», drawn only when Vorschläge already
 * exist for the period's open bank lines. It expands to those Vorschläge (date, counterparty, amount, the proposed
 * account), and each opens its bank line, where it is decided. No accept or dismiss here: accent stays on the clicks
 * that post, and those happen on the bank line.
 */
export function VatAgentRow({
  period,
  items,
  accountsOf,
}: {
  period: string;
  items: readonly VorschlagItem[];
  accountsOf: (item: VorschlagItem) => string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (items.length === 0) return null;
  const name = t('dashboard.vatRow.agent', { period: vatPeriodName(period) });
  return (
    <li className="uebersicht-sugg__row uebersicht-vat-agent" data-vat-agent={period}>
      <div className="uebersicht-vat-agent__line">
        <span className="uebersicht-vat-agent__name">{name}</span>
        <Tooltip content={items.length === 1 ? t('dashboard.vatRow.agentCountOne') : t('dashboard.vatRow.agentCount', { count: items.length })}>
          <span className="uebersicht-vat-mark t-money" tabIndex={0} data-mark="vorschlaege">
            {items.length}
          </span>
        </Tooltip>
        <IconButton
          icon={open ? 'hide' : 'show'}
          small
          name={open ? t('dashboard.vatRow.agentHide') : t('dashboard.vatRow.agentShow')}
          context={name}
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
        />
      </div>
      {open && (
        <ul className="uebersicht-vat-agent__list">
          {items.map((item) => {
            const facts = item.lineFacts;
            const line = typeof item.payload.bankTxnId === 'string' ? item.payload.bankTxnId : null;
            if (facts == null || line === null) return null;
            return (
              <li key={item.actionId}>
                <Link className="uebersicht-vat-agent__item" to={`/bank?line=${encodeURIComponent(line)}`}>
                  <span className="t-money">{facts.date === null ? '' : formatDate(facts.date)}</span>
                  <span className="uebersicht-vat-agent__party">{facts.counterparty ?? facts.text ?? ''}</span>
                  <span className="t-money">{formatMoney(facts.amountMinor, facts.currency)}</span>
                  <span className="uebersicht-vat-agent__acc">{accountsOf(item)}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </li>
  );
}

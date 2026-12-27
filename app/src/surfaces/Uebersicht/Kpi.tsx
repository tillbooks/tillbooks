/**
 * D186 (owner, 09.11.2026): the faces of the Übersicht's key figures, "reduce to max".
 *
 * A key figure is its label, ONE value and at most one line under it: the comparison ("▲ +12.5 % Vorjahr"),
 * or for the turnover the estimate of the open bank lines ("+ 1'422.14 geschätzt"). Explanations are never
 * on the face: the one sentence a derived figure needs sits in the tile's tooltip (DESIGN.md "Words on
 * demand"). A tile the person widened (double width) reveals what its engine answer carries beyond the
 * figure: its twelve-month line, the comparison's base, the parts of a sum.
 *
 * The bank figure is its own face: per Bankkonto ONE number, the money on the bank from the latest
 * statement, named "ZKB Geschäftskonto ·· 2957" with the statement's date. Only when bank and books differ
 * do two more rows appear, Gebucht and Offen, with Buchen, the door to the open lines; an unexplained rest
 * is a third row. Nothing is recounted here: every figure is the engine's (`dashboard_overview`).
 */
import { useContext, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { formatDate, formatMoney, groupThousands, useT } from '../../i18n';
import type { BankTileFigures } from './BankTile';
import { Sparkline } from '../../components/charts/LineChart';
import type { CompareMode } from './layout';
import { BoxRows, askOf } from '../../components/workspace/boxRows';
import { PageExplain } from '../../components/PageExplain';
import { Fill } from './Fill';
import { shortDate, trueMinus } from './listDate';
import { NavIcon } from '../../app/nav-icons';
import { vatPeriodName } from './VatDueRow';
import { vatLead, vatUnmarked, VAT_LISTED } from './vatTile';

type T = ReturnType<typeof useT>;

export interface Comparison {
  from: string;
  to: string;
  value: number;
  changeBp: number | null;
}

export interface BankAccountFigure {
  bankAccountId: string;
  name: string;
  ibanLast4: string;
  currency: string;
  bankMinor: number | null;
  statementDate: string | null;
  bookedMinor: number;
  openCount: number;
  openMinor: number;
  differenceMinor: number | null;
  /** The Bankkonto whose row carries this one's books too: the books know one sum for both. */
  countedIn?: string | null;
  reason: 'no_statement' | 'no_balance' | 'currency_differs' | 'partly_no_balance' | null;
}

/** The parts of a tile this module reads, all optional: an older engine simply shows less. */
export interface KpiTile {
  tile: string;
  valueRappen?: number;
  valueBp?: number | null;
  valueQuantity?: { value: number; decimals: number; unit: 'months' | 'days' } | null;
  currency?: string;
  comparisons?: Partial<Record<'previous_period' | 'previous_year', Comparison | null>>;
  /** The previous period's change, from an engine that predates `comparisons` (D186). */
  trendBp?: number | null;
  changeUnit?: 'points';
  estimate?: { revenueMinor: number; lineCount: number };
  accounts?: BankAccountFigure[];
  detail?: Record<string, unknown>;
}

/** `8250` -> `82.5`: basis points to one display decimal, rounded once. */
export function bpNumber(bp: number): string {
  const tenths = Math.round(Math.abs(bp) / 10);
  const whole = Math.floor(tenths / 10);
  const frac = tenths % 10;
  return `${bp < 0 ? '-' : ''}${groupThousands(String(whole))}${frac === 0 ? '' : `.${frac}`}`;
}

/** A quantity in tenths or units, one decimal at most, de-CH style. */
function quantity(q: { value: number; decimals: number }): string {
  if (q.decimals === 0) return String(q.value);
  const sign = q.value < 0 ? '-' : '';
  const v = Math.abs(q.value);
  return `${sign}${Math.floor(v / 10)}.${v % 10}`;
}

/** The face's value: money, a share, a quantity, or "–" when the engine answered no figure (never a fake zero). */
export function valueOf(t: T, tile: KpiTile): { text: string; money: boolean } {
  if (typeof tile.valueRappen === 'number') return { text: formatMoney(tile.valueRappen, tile.currency ?? 'CHF'), money: true };
  if (typeof tile.valueBp === 'number') return { text: `${bpNumber(tile.valueBp)} %`, money: false };
  if (tile.valueQuantity !== undefined && tile.valueQuantity !== null) {
    return { text: t(`dashboard.unit.${tile.valueQuantity.unit}`, { value: quantity(tile.valueQuantity) }), money: false };
  }
  return { text: '–', money: false };
}

/**
 * D214 point 5 (U9): does the engine answer a figure at all? A real zero is a figure; a tile whose source is not
 * set up (no time tracking, no Buchungsregel decisions, no expenses) answers none and its face would say "–".
 */
export function hasFigure(tile: KpiTile): boolean {
  // A MWST period whose return gives no sum still stands with its date: never an unset figure.
  if (vatLead(tile) !== null) return true;
  return typeof tile.valueRappen === 'number' || typeof tile.valueBp === 'number' || (tile.valueQuantity !== undefined && tile.valueQuantity !== null);
}

/** The one comparison line, or null (no comparison chosen, none answered, or a base no percentage fits). */
export function CompareLine({ tile, mode }: { tile: KpiTile; mode: CompareMode }) {
  const t = useT();
  if (mode === 'none') return null;
  // An engine before D186 answered only the previous period's change: said as exactly that.
  const legacy = tile.comparisons === undefined && typeof tile.trendBp === 'number';
  const shown: CompareMode = legacy ? 'previous_period' : mode;
  const bp = legacy ? (tile.trendBp as number) : (tile.comparisons?.[mode]?.changeBp ?? null);
  if (bp === null) return null;
  const glyph = bp > 0 ? '▲' : bp < 0 ? '▼' : '–';
  const number = `${bp > 0 ? '+' : ''}${bpNumber(bp)}`;
  const value = tile.changeUnit === 'points' ? t('dashboard.compare.points', { value: number }) : `${number} %`;
  const against = t(`dashboard.compare.short.${shown}`);
  return (
    <span className="uebersicht-trend" aria-label={t('dashboard.compare.aria', { value, against })}>
      <span aria-hidden="true">{glyph}</span> {t('dashboard.compare.change', { value, against })}
    </span>
  );
}

/** What the figure was in the time it is compared with, for the tile's hover: «Vorjahr: CHF 3'284.00», or null. */
export function compareTip(t: T, tile: KpiTile, mode: CompareMode): string | null {
  const before = mode === 'none' ? undefined : tile.comparisons?.[mode];
  if (before === undefined || before === null || before.value === 0 || typeof tile.valueRappen !== 'number') return null;
  return t('dashboard.compare.before', { against: t(`dashboard.compare.short.${mode}`), value: formatMoney(before.value, tile.currency ?? 'CHF') });
}

/** The turnover estimate's one line, shown while it is not zero. */
export function EstimateLine({ tile }: { tile: KpiTile }) {
  const t = useT();
  const e = tile.estimate;
  if (e === undefined || e.lineCount === 0 || e.revenueMinor === 0) return null;
  return (
    <span className="uebersicht-estimate">
      <span className="uebersicht-estimate__mark" aria-hidden="true" />
      {t('dashboard.estimate.line', { amount: bareText(e.revenueMinor, tile.currency ?? 'CHF') })}
    </span>
  );
}

/** One bank account behind the money at hand (the engine's `moneyAtHand`). */
interface AtHandAccount {
  names: string[];
  currency: string;
  foreign: boolean;
}

/** "ZKB Geschäftskonto und Eurokonto (EUR zum Buchwert)": at most three named, the rest counted. */
function accountNames(t: T, accounts: readonly AtHandAccount[]): string {
  const named = accounts.map((a) => (a.foreign ? t('dashboard.atHand.foreign', { name: a.names.join(', '), currency: a.currency }) : a.names.join(', ')));
  return named.length <= 3 ? named.join(', ') : t('dashboard.atHand.more', { names: named.slice(0, 3).join(', '), count: named.length - 3 });
}

/**
 * Walk 10 (Geld 10): what a cash figure is calculated with, for its tooltip only. Reichweite, Frei verfügbar and
 * Tiefpunkt start from the same money at hand, so they open with the same sentence, account by account; every
 * amount is the engine's. Null for any other tile, or for an engine that does not answer it.
 */
export function cashTip(t: T, tile: KpiTile): string | null {
  const d = tile.detail ?? {};
  if (tile.tile === 'cash') return t(`dashboard.atHand.${d.scope === 'bank_only' ? 'cashBankOnly' : 'cash'}`);
  const at = d.moneyAtHand as { totalMinor: number; currency: string; accounts: AtHandAccount[]; leftOut: AtHandAccount[] } | null | undefined;
  if (at === null || at === undefined) return null;
  const amount = (minor: number): string => formatMoney(minor, at.currency);
  const num = (key: string): number => (typeof d[key] === 'number' ? (d[key] as number) : 0);
  const out: string[] = [];
  if (at.accounts.length > 0) out.push(t('dashboard.atHand.start', { amount: amount(at.totalMinor), accounts: accountNames(t, at.accounts) }));
  else if (at.leftOut.length === 0) out.push(t('dashboard.atHand.noAccount'));
  if (at.leftOut.length > 0) out.push(t('dashboard.atHand.leftOut', { accounts: at.leftOut.map((a) => a.names.join(', ')).join(', ') }));
  if (tile.tile === 'free_cash') {
    out.push(t('dashboard.atHand.freeCash', { payables: amount(num('payablesMinor')), vat: amount(num('vatDueMinor')) }));
    const without = num('payablesWithoutBillMinor');
    if (without !== 0) out.push(t(`dashboard.atHand.${without > 0 ? 'withoutBill' : 'billsMore'}`, { amount: amount(Math.abs(without)), bills: amount(num('payablesOpenBillsMinor')) }));
    out.push(t('dashboard.atHand.freeCashLimits'));
  } else if (tile.tile === 'runway') {
    // The months counted are the ones the books have (the engine's `months`), which a young book has fewer of.
    const months = Number(d.months ?? 6);
    const short = months < Number(d.monthsAsked ?? months);
    if (months === 0) out.push(t('dashboard.atHand.runwayNone'));
    else out.push(t(`dashboard.atHand.${months === 1 ? 'runwayOne' : short ? 'runwayShort' : 'runway'}`, { months }));
  } else if (tile.tile === 'low_point') {
    out.push(t('dashboard.atHand.lowPoint'));
    const missed = num('foreignNotCounted');
    if (missed > 0) out.push(t(`dashboard.atHand.foreignNotCounted.${missed === 1 ? 'one' : 'other'}`, { count: missed }));
  }
  return out.join(' ');
}

/** The estimate's tooltip sentence, or null. */
export function estimateTip(t: T, tile: KpiTile): string | null {
  const e = tile.estimate;
  if (e === undefined || e.lineCount === 0 || e.revenueMinor === 0) return null;
  return t(`dashboard.estimate.tip.${e.lineCount === 1 ? 'one' : 'other'}`, { count: e.lineCount });
}

/**
 * One row of a widened tile's detail: a label and a figure. Spans, not a `<dl>`: the face may sit inside
 * the tile's button, whose content must be phrasing content.
 */
function Row({ label, children, money = true }: { label: string; children: ReactNode; money?: boolean }) {
  return (
    <span className="uebersicht-detail__row">
      <span className="uebersicht-detail__label">{label}</span>
      <span className={money ? 't-money' : 't-num'}>{children}</span>
    </span>
  );
}

/**
 * What a widened tile reveals beyond its figure, from the engine's own answer. Null when the tile carries
 * nothing more: then the wider face is simply roomier.
 */
export function KpiDetail({ tile, mode, trend, lineHeight }: { tile: KpiTile; mode: CompareMode; trend: number[] | null; /** The line's height in a box pulled higher. */ lineHeight?: number }) {
  const t = useT();
  const cur = tile.currency ?? 'CHF';
  const d = tile.detail ?? {};
  // Judge round 4 (U3): the detail lines say no "CHF", as the big figure above them (a screen reader still hears it).
  const money = (key: string): ReactNode => <BareMoney minor={typeof d[key] === 'number' ? (d[key] as number) : 0} currency={cur} />;
  let rows: ReactNode = null;
  switch (tile.tile) {
    case 'free_cash':
      rows = (
        <span className="uebersicht-detail">
          <Row label={t('dashboard.detail.bankBooked')}>{money('bankMinor')}</Row>
          <Row label={t('dashboard.detail.payables')}>- {money('payablesMinor')}</Row>
          <Row label={t('dashboard.detail.vat')}>- {money('vatDueMinor')}</Row>
        </span>
      );
      break;
    case 'runway':
      rows = (
        <span className="uebersicht-detail-line">
          {t('dashboard.detail.monthly')} <span className="t-money">{money('monthlyExpenseMinor')}</span>, {Number(d.months ?? 6) === 1 ? t('dashboard.detail.monthsOne') : t('dashboard.detail.months', { months: Number(d.months ?? 6) })}
        </span>
      );
      break;
    case 'low_point':
      rows = typeof d.lowestDate === 'string' ? <span className="uebersicht-detail-line">{t('dashboard.detail.on', { date: formatDate(d.lowestDate) })}</span> : null;
      break;
    case 'dso':
      rows = typeof d.invoices === 'number' ? <span className="uebersicht-detail-line">{t(`dashboard.detail.invoices.${d.invoices === 1 ? 'one' : 'other'}`, { count: d.invoices })}</span> : null;
      break;
    case 'top_customer':
      rows = typeof d.name === 'string' ? <span className="uebersicht-detail-line">{d.name}</span> : null;
      break;
    case 'auto_rate':
      rows = (
        <span className="uebersicht-detail">
          <Row label={t('dashboard.detail.autopilot')} money={false}>{Number(d.autopilot ?? 0)}</Row>
          <Row label={t('dashboard.detail.byRule')} money={false}>{Number(d.byRule ?? 0)}</Row>
          <Row label={t('dashboard.detail.decided')} money={false}>{Number(d.decided ?? 0)}</Row>
        </span>
      );
      break;
    // D215 point 9: the open items' own overdue part (the engine's `overdueMinor`), shown when there is one.
    case 'ar_aging':
    case 'ap_aging':
      rows =
        typeof d.overdueMinor === 'number' && d.overdueMinor > 0 ? (
          <span className="uebersicht-detail">
            <Row label={t('dashboard.detail.overdue')}>{money('overdueMinor')}</Row>
            {/* Judge round 4: the customers' credits the figure nets (an over-payment, a credit note of a paid
                invoice), so an overdue part above the open total adds up on the card itself. */}
            {typeof d.creditMinor === 'number' && d.creditMinor < 0 ? <Row label={t('dashboard.detail.credit')}>{money('creditMinor')}</Row> : null}
          </span>
        ) : null;
      break;
    // D215 point 9: the result's two parts, from the same answer.
    case 'result':
      rows =
        typeof d.revenueMinor === 'number' && typeof d.expenseMinor === 'number' ? (
          <span className="uebersicht-detail">
            <Row label={t('dashboard.tile.revenue')}>{money('revenueMinor')}</Row>
            <Row label={t('dashboard.tile.expense')}>{money('expenseMinor')}</Row>
          </span>
        ) : null;
      break;
    case 'mwst_due': {
      const open = vatUnmarked(tile);
      rows =
        open.length > 1 ? (
          <span className="uebersicht-detail">
            {open.slice(0, VAT_LISTED).map((p) => (
              <Row key={p.period} label={vatPeriodName(p.period)} money={false}>
                {formatDate(p.dueDate)}
              </Row>
            ))}
          </span>
        ) : null;
      break;
    }
    case 'receipt_rate':
      rows = (
        <span className="uebersicht-detail-line">
          {t('dashboard.detail.missing')} <span className="t-num">{Number(d.missing ?? 0)}</span>
        </span>
      );
      break;
    default: {
      // A compared money figure shows the base it is compared with.
      const c = mode === 'none' ? null : tile.comparisons?.[mode] ?? null;
      if (c !== null && c !== undefined && typeof tile.valueRappen === 'number') {
        rows = (
          <span className="uebersicht-detail-line">
            {t('dashboard.detail.previous', { against: t(`dashboard.compare.short.${mode}`), amount: bareText(c.value, cur) })}
          </span>
        );
      }
    }
  }
  return (
    <>
      {rows}
      {trend !== null ? <Sparkline values={trend} {...(lineHeight === undefined ? {} : { height: lineHeight })} /> : null}
    </>
  );
}

// --- the bank figure ------------------------------------------------------------------------------

/** Judge round 4 (U3): a figure in a detail sentence without its currency code, the true minus as everywhere. */
function bareText(minor: number, currency: string): string {
  const text = formatMoney(minor, currency);
  const at = text.indexOf(' ');
  return trueMinus(at > 0 && text.slice(0, at) === currency ? text.slice(at + 1) : text) as string;
}

/**
 * D214 U8: a figure of the bank breakdown without its currency ("4'596'015.00"); the block names the currency
 * once above the figures, and a screen reader still hears it with every figure.
 */
function BareMoney({ minor, currency }: { minor: number; currency: string }) {
  const text = formatMoney(minor, currency);
  const at = text.indexOf(' ');
  // D216 U3: the true minus (U+2212) the preview sets, never a hyphen.
  return (
    <>
      <span className="visually-hidden">{currency} </span>
      {trueMinus(at > 0 && text.slice(0, at) === currency ? text.slice(at + 1) : text)}
    </>
  );
}

/** The rows to show: accounts whose books are one sum stand as ONE row with every name, never one of them as 0.00. */
interface AccountRow extends BankAccountFigure {
  label: string;
  /** Names more than one Bankkonto, so it may take a second line instead of being cut. */
  several: boolean;
}
function accountRows(t: T, accounts: readonly BankAccountFigure[]): AccountRow[] {
  const label = (a: BankAccountFigure): string => t('dashboard.balance.account', { name: a.name, last4: a.ibanLast4 });
  const shown = new Set(accounts.map((a) => a.bankAccountId));
  const carried = (a: BankAccountFigure): boolean => typeof a.countedIn === 'string' && shown.has(a.countedIn);
  return accounts
    .filter((a) => !carried(a))
    .map((a) => {
      const members = [a, ...accounts.filter((o) => carried(o) && o.countedIn === a.bankAccountId)];
      return { ...a, label: members.length > 1 ? members.map((m) => label(m).replace(/ (··) /, '\u00a0$1\u00a0')).join(', ') : label(a), several: members.length > 1 };
    });
}

function AccountFigure({ a }: { a: AccountRow }) {
  const t = useT();
  const judged = a.bankMinor !== null;
  const open = a.openCount > 0;
  const unexplained = judged && a.differenceMinor !== null && a.differenceMinor !== 0;
  return (
    <div className="uebersicht-account">
      <p className="uebersicht-account__name">
        <span className={a.several ? 'uebersicht-account__label uebersicht-names--several' : 'uebersicht-account__label'}>{a.label}</span>
        {a.statementDate !== null && judged ? <span className="t-num">{t('dashboard.balance.asOf', { date: formatDate(a.statementDate) })}</span> : null}
      </p>
      <p className="uebersicht-account__figure t-money">{formatMoney(judged ? (a.bankMinor as number) : a.bookedMinor, a.currency)}</p>
      {!judged ? (
        <p className="uebersicht-account__state">{t(`dashboard.balance.reason.${a.reason ?? 'no_statement'}`)}</p>
      ) : a.differenceMinor === null ? (
        // Statements of different days on one ledger account: the books cannot be held against them, so no tick.
        <p className="uebersicht-account__state">{t('dashboard.balance.notCompared')}</p>
      ) : null}
      {open || unexplained ? (
        <div className="uebersicht-account__breakdown">
          {/* D214 U8: the currency once for the block, over the figures' column. */}
          <p className="uebersicht-account__cur" aria-hidden="true">
            {a.currency}
          </p>
          <dl className="uebersicht-account__diff">
            {judged && a.differenceMinor !== null ? (
              <>
                <dt>{t('dashboard.balance.booked')}</dt>
                <dd className="t-money">
                  <BareMoney minor={a.bookedMinor} currency={a.currency} />
                </dd>
              </>
            ) : null}
            {open ? (
              <>
                <dt>{t('dashboard.balance.open')}</dt>
                <dd className="t-money">
                  <BareMoney minor={a.openMinor} currency={a.currency} />
                </dd>
              </>
            ) : null}
            {unexplained ? (
              <>
                <dt>{t('dashboard.balance.unexplained')}</dt>
                <dd className="t-money">
                  <BareMoney minor={a.differenceMinor as number} currency={a.currency} />
                </dd>
              </>
            ) : null}
          </dl>
        </div>
      ) : a.differenceMinor === 0 ? (
        <p className="uebersicht-account__state">
          <span className="uebersicht-account__ok" aria-hidden="true">
            ✓
          </span>{' '}
          {t('dashboard.balance.reconciled')}
        </p>
      ) : null}
    </div>
  );
}

/**
 * D216 U3 (version A, `overview.bank_tile = table`): the accounts on the bank as ONE table, so Saldo, Gebucht,
 * Offen and Ungeklärt compare down a column: Konto and Stand as wide as their longest entry, the four figures
 * sharing the rest, a total in the base currency when two or more accounts hold it. A base-currency figure carries
 * no code (the total row names it once); a foreign one keeps its code. A figure that does not apply is a dash.
 */
function AccountsTable({ accounts, base }: { accounts: readonly AccountRow[]; base: string }) {
  const t = useT();
  const fig = (minor: number, currency: string): ReactNode =>
    currency === base ? <BareMoney minor={minor} currency={currency} /> : trueMinus(formatMoney(minor, currency));
  // The home currency's accounts first (they carry the total), the foreign ones after, each by name.
  const ordered = [...accounts].sort((a, b) => Number(a.currency !== base) - Number(b.currency !== base) || a.name.localeCompare(b.name));
  const dash = <span aria-hidden="true">–</span>;
  const inBase = accounts.filter((a) => a.currency === base);
  // A row whose statement could not be held against the books: then the total has no «Ungeklärt» either.
  const notCompared = inBase.some((a) => a.bankMinor !== null && a.differenceMinor === null);
  const saldo = (a: BankAccountFigure): number => (a.bankMinor !== null ? a.bankMinor : a.bookedMinor);
  const sum = (pick: (a: BankAccountFigure) => number): number => inBase.reduce((n, a) => n + pick(a), 0);
  return (
    <table className="uebersicht-acct" aria-label={t('dashboard.balance.tableLabel')}>
      <thead>
        <tr>
          <th scope="col" className="uebersicht-acct__name">{t('dashboard.balance.col.account')}</th>
          <th scope="col" className="uebersicht-acct__num">{t('dashboard.balance.col.balance')}</th>
          <th scope="col" className="uebersicht-acct__num uebersicht-acct__more">{t('dashboard.balance.booked')}</th>
          <th scope="col" className="uebersicht-acct__num uebersicht-acct__more">{t('dashboard.balance.open')}</th>
          <th scope="col" className="uebersicht-acct__num uebersicht-acct__more">{t('dashboard.balance.unexplained')}</th>
          <th scope="col" className="uebersicht-acct__date uebersicht-acct__more">{t('dashboard.balance.col.asOf')}</th>
        </tr>
      </thead>
      <tbody>
        {ordered.map((a) => {
          const judged = a.bankMinor !== null;
          return (
            <tr key={a.bankAccountId}>
              <th scope="row" className={a.several ? 'uebersicht-acct__name uebersicht-names--several' : 'uebersicht-acct__name'}>
                {a.label}
                {/* The narrow card has no columns for it, and a gap between the bank and the books must not go unsaid. */}
                {judged && a.differenceMinor !== null && a.differenceMinor !== 0 ? (
                  <small className="uebersicht-acct__gap t-num">
                    {a.statementDate !== null ? `${t('dashboard.balance.asOf', { date: shortDate(formatDate(a.statementDate)) })} · ` : null}
                    {t('dashboard.balance.unexplained')} <span className="t-money">{fig(a.differenceMinor, a.currency)}</span>
                  </small>
                ) : null}
              </th>
              <td className="uebersicht-acct__num t-money">{fig(saldo(a), a.currency)}</td>
              <td className="uebersicht-acct__num uebersicht-acct__more t-money">{judged && a.differenceMinor !== null ? fig(a.bookedMinor, a.currency) : dash}</td>
              <td className="uebersicht-acct__num uebersicht-acct__more t-money">{a.openCount > 0 ? fig(a.openMinor, a.currency) : dash}</td>
              <td className="uebersicht-acct__num uebersicht-acct__more t-money">
                {judged && a.differenceMinor !== null && a.differenceMinor !== 0 ? fig(a.differenceMinor, a.currency) : dash}
              </td>
              <td className="uebersicht-acct__date uebersicht-acct__more t-num">
                {judged && a.statementDate !== null ? shortDate(formatDate(a.statementDate)) : t(`dashboard.balance.reasonShort.${a.reason ?? 'no_statement'}`)}
              </td>
            </tr>
          );
        })}
      </tbody>
      {inBase.length > 1 ? (
        <tfoot>
          <tr>
            <th scope="row" className="uebersicht-acct__name">{t('dashboard.balance.total', { currency: base })}</th>
            <td className="uebersicht-acct__num uebersicht-acct__total t-money">{fig(sum(saldo), base)}</td>
            <td className="uebersicht-acct__num uebersicht-acct__more t-money">{fig(sum((a) => (a.bankMinor !== null ? a.bookedMinor : 0)), base)}</td>
            <td className="uebersicht-acct__num uebersicht-acct__more t-money">{fig(sum((a) => a.openMinor), base)}</td>
            <td className="uebersicht-acct__num uebersicht-acct__more t-money">{notCompared ? dash : fig(sum((a) => (a.bankMinor !== null ? (a.differenceMinor ?? 0) : 0)), base)}</td>
            <td className="uebersicht-acct__more" />
          </tr>
        </tfoot>
      ) : null}
    </table>
  );
}

/** The words under the balance line and the gaps around them, in px. */
const LINE_WORDS = 28;

/** The bank tile's face: one figure per Bankkonto, and Buchen once, where lines wait. */
export function BankBalanceFace({
  tile,
  bookHere = true,
  footer = null,
  fill = null,
  table = false,
}: {
  tile: KpiTile;
  bookHere?: boolean;
  footer?: BankTileFigures | null;
  /** D215 point 9 (`overview.item_height = row_filled`): the balance line that fills the card's spare room. */
  fill?: readonly number[] | null;
  /** D216 U3 (`overview.bank_tile = table`, the default): the accounts as one table with a total. */
  table?: boolean;
}) {
  const t = useT();
  const accounts = accountRows(t, tile.accounts ?? []);
  const base = tile.currency ?? accounts[0]?.currency ?? 'CHF';
  // In a box pulled higher the line takes the rows that were given; else only the room its line leaves it.
  const { own } = useContext(BoxRows);
  const balance =
    fill !== null && fill.length > 1 ? (
      <span className="uebersicht-fill__line">
        <Sparkline values={fill} {...(own > 1 ? { height: askOf(own) - LINE_WORDS } : {})} />
        <span className="uebersicht-asof">{t('dashboard.fill.balance')}</span>
      </span>
    ) : null;
  const waiting = accounts.some((a) => a.openCount > 0 || (a.bankMinor !== null && (a.differenceMinor ?? 0) !== 0));
  return (
    <section className={table ? 'uebersicht-tile uebersicht-tile--bank uebersicht-tile--table' : 'uebersicht-tile uebersicht-tile--bank'} aria-labelledby="uebersicht-bank-balance">
      {/* D216 U3: the bank's own glyph in the title, the (?) on the title's line at its right end. */}
      <div className="uebersicht-tile-headrow">
        <h2 id="uebersicht-bank-balance" className="uebersicht-tile-head uebersicht-tile-head--title">
          <span aria-hidden="true" className="uebersicht-glyph">
            <NavIcon name="bank" size={14} />
          </span>
          <span className="uebersicht-label">{t('dashboard.tile.bank_balance')}</span>
        </h2>
        <span className="uebersicht-tile-hint">
          <PageExplain of="bankBalance" help={{ label: t('dashboard.settings.about', { name: t('dashboard.tile.bank_balance') }), title: t('dashboard.tile.bank_balance') }} />
        </span>
      </div>
      {table ? (
        <div className="uebersicht-acct-frame">
          <AccountsTable accounts={accounts} base={base} />
        </div>
      ) : (
        <div className={accounts.length > 1 ? 'uebersicht-accounts uebersicht-accounts--several' : 'uebersicht-accounts'}>
          {accounts.map((a) => (
            <AccountFigure key={a.bankAccountId} a={a} />
          ))}
        </div>
      )}
      {/* One door to the open lines (D152 rule 3): only when the Bankeingang is not on the page already. */}
      {waiting && bookHere ? (
        <Link to="/bank?status=open" className="btn btn--secondary uebersicht-account__book">
          {t('dashboard.balance.book')}
        </Link>
      ) : null}
      {/* D215 point 9: a card taller than its content fills the room with its own balance line, never empty. */}
      {balance === null ? null : own > 1 ? balance : <Fill>{balance}</Fill>}
      {/* D214 point 6 (`overview.bank_action = footer`): the Bankeingang as this card's last line, the waiting
          count and the one door to the lines, instead of a tile of its own. */}
      {footer !== null ? (
        <p className="uebersicht-account__footer">
          <span className="t-num">{t(footer.open === 1 ? 'dashboard.bank.openOne' : 'dashboard.bank.open', { count: footer.open })}</span>
          <Link to="/bank" className={footer.open > 0 ? 'btn btn--secondary' : 'btn btn--ghost'}>
            {footer.open > 0 ? t('dashboard.bank.book') : t('dashboard.bank.toBank')}
          </Link>
        </p>
      ) : null}
    </section>
  );
}

// --- the library ----------------------------------------------------------------------------------

/** The library's groups, in order; a tile in no group falls to the last. */
export const LIBRARY_GROUPS: readonly { id: string; tiles: readonly string[] }[] = [
  { id: 'money', tiles: ['bank_balance', 'free_cash', 'runway', 'low_point', 'mwst_due', 'cash', 'bank_inbox'] },
  { id: 'result', tiles: ['revenue', 'expense', 'result', 'margin', 'revenue_ltm'] },
  { id: 'parties', tiles: ['ar_aging', 'dso', 'top_customer', 'ap_aging'] },
  { id: 'books', tiles: ['auto_rate', 'receipt_rate'] },
  { id: 'operations', tiles: ['utilisation', 'project_margin', 'stock_value'] },
];

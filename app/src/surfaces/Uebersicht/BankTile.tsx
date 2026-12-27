/**
 * D178 point 12: the bank action as a TILE in the key-figure grid (the default) or as an action CARD
 * above it (`overview.bank_action`). The third place, the slim bar, is the D142 `BankBand`.
 *
 * The owner's complaint was that the old link to the waiting lines read as plain text. Here the tile
 * states ONE figure ("24 offen") and the way to the lines is a real button that names the act
 * ("Bankzeilen buchen", the B5 judge's wording). With nothing open the tile is quiet: the figure
 * dimmed, a plain "Zur Bank", no colour anywhere.
 *
 * Every figure is the engine's `bank_inbox` tile (the same per-line definitions `/bank` filters by),
 * read from the one `dashboard_overview` answer the wall already holds; nothing is recounted here, and
 * no figure counts up (a bank figure is something you act on, DESIGN.md Motion levels).
 */
import { useContext, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import { formatDate, formatMoney, useT } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { parseInbox, type BankInboxLine } from '../Bank/model';
import { partyOf } from '../Bank/lookups';
import { BoxRows, askOf } from '../../components/workspace/boxRows';
import { Fill } from './Fill';
import { shortDate } from './listDate';
import { NavIcon } from '../../app/nav-icons';
import { useBankLead } from '../../app/chrome';
import { Tooltip } from '../../components/Tooltip';
import './BankTile.css';

export interface BankTileFigures {
  waiting: number;
  open: number;
  /** The engine's decorative glyph for the tile. */
  glyph: string;
  /** D215 point 9: the open lines by state, what fills a tile taller than its count (zero from an older engine). */
  needs?: number;
  sure?: number;
  noReceipt?: number;
  /** D276: the open lines a pending Vorschlag names (zero from an older engine); with `sure` the tile's «mit Vorschlag». */
  vorschlag?: number;
}

/** The `bank_inbox` tile's two figures, or null when the shape is not one this tile can read. */
export function bankFigures(tile: unknown): BankTileFigures | null {
  if (tile === null || typeof tile !== 'object') return null;
  const t = tile as { ok?: unknown; waiting?: unknown; open?: unknown; glyph?: unknown; needs?: unknown; sure?: unknown; noReceipt?: unknown; vorschlag?: unknown };
  if (t.ok !== true || typeof t.waiting !== 'number' || typeof t.open !== 'number') return null;
  const count = (v: unknown): number => (typeof v === 'number' && v > 0 ? v : 0);
  return {
    waiting: t.waiting,
    open: t.open,
    glyph: typeof t.glyph === 'string' ? t.glyph : '',
    needs: count(t.needs),
    sure: count(t.sure),
    noReceipt: count(t.noReceipt),
    vorschlag: count(t.vorschlag),
  };
}

/** The facets that fill a taller bank tile, in the band's order (D215 point 9). */
const FACETS = ['needs', 'sure', 'noReceipt'] as const;

/** D215 point 9: at most this many next open lines fill a taller tile; the ones that fit whole show. */
export const BANK_FILL_LINES = 24;

/** How many of them one row more of the box holds: how far its corner may be pulled. */
export const LINES_A_ROW = 5;

/** One open line as a row: its date, who, the signed amount (the Vorschläge row's look). */
interface FillLine {
  id: string;
  date: string | null;
  who: string;
  amountMinor: number;
  currency: string;
}

/** The row's name is the Bank list's own (`partyOf`): the name, the IBAN, the derived party, the text, the reference. */
function fillLineOf(t: ReturnType<typeof useT>, l: BankInboxLine): FillLine {
  const who = partyOf(t, l);
  return { id: l.bankTxnId, date: l.bookingDate ?? l.valueDate, who, amountMinor: l.amountMinor, currency: l.currency };
}

/**
 * The next open bank lines, read only while the tile fills (`list_bank_inbox`, the same open lines `/bank`
 * lists); null until they are read. A refused or failed read leaves the rows out; the count and its button stand alone as before.
 */
function useNextLines(on: boolean, skip: readonly string[]): FillLine[] | null {
  const client = useClient();
  const t = useT();
  const workspaceId = useWorkspaceId();
  const [lines, setLines] = useState<FillLine[] | null>(null);
  // A stable key for the skipped lines, so a new array with the same ids reads nothing again.
  const skipKey = skip.join('|');
  useEffect(() => {
    if (!on || workspaceId === null) {
      setLines(null);
      return undefined;
    }
    let live = true;
    const skipped = new Set(skipKey === '' ? [] : skipKey.split('|'));
    // Ask for as many more as are skipped, so the tile still fills with the next lines.
    void client.call('list_bank_inbox', { workspaceId, status: 'open', limit: BANK_FILL_LINES + skipped.size }).then((r) => {
      if (!live) return;
      const parsed = isErr(r.body) ? null : parseInbox(r.body);
      setLines(parsed === null ? [] : parsed.lines.filter((l) => !skipped.has(l.bankTxnId)).slice(0, BANK_FILL_LINES).map((l) => fillLineOf(t, l)));
    });
    return () => {
      live = false;
    };
    // `t` changes only with the locale; the rows are read again then, which is right.
  }, [client, workspaceId, on, skipKey, t]);
  return lines;
}

/**
 * D216 U3/U4: a row's amount as the preview sets it: the true minus (U+2212) in the danger ink against the figure,
 * money in a small plus in the success ink, the figure in ink, a foreign code small and dim before it. The sign is
 * text a screen reader reads.
 */
function SignedAmount({ minor, currency, showCurrency }: { minor: number; currency: string; showCurrency: boolean }) {
  const text = formatMoney(Math.abs(minor), currency);
  const figure = text.startsWith(`${currency} `) ? text.slice(currency.length + 1) : text;
  const sign = minor < 0 ? '\u2212' : minor > 0 ? '+' : '';
  return (
    <>
      {showCurrency && <span className="uebersicht-bank__cur">{currency}</span>}
      {sign !== '' && <span className={minor < 0 ? 'uebersicht-bank__sign uebersicht-bank__sign--out' : 'uebersicht-bank__sign uebersicht-bank__sign--in'}>{sign}</span>}
      {figure}
    </>
  );
}

/** D215 point 12 (`overview.bank_button`): the button beside the count when the tile has room (the default), or under it. */
export type BankButtonPlace = 'beside' | 'below';

export function BankTile({
  figures,
  variant,
  fill = false,
  button = 'beside',
  skip = [],
  base = 'CHF',
  onLength,
}: {
  figures: BankTileFigures;
  variant: 'tile' | 'card';
  fill?: boolean;
  button?: BankButtonPlace;
  /** D215: the bank lines another card on the page already shows (the Vorschläge); the fill lists the next ones. */
  skip?: readonly string[];
  /** D216 U4: the base currency, whose amounts carry no code on the rows; a foreign amount keeps its code. */
  base?: string;
  /** Says how many lines it has to list, so its corner offers no more rows than they fill. */
  onLength?: (id: string, length: number) => void;
}) {
  const t = useT();
  const { open } = figures;
  const busy = open > 0;
  // D276: the tile leads with the menu's figure and its words (`nav.bank_count`): «4 brauchen dich», the open lines
  // and the proposals small under it. `waiting` is the engine's `bank_lines_waiting` rule, the menu's own figure.
  // With nothing open the tile stays quiet («0 offen»), with no line of zeros under it.
  const lead = useBankLead(open, (figures.sure ?? 0) + (figures.vorschlag ?? 0), variant === 'tile' && busy ? figures.waiting : null);
  const titleId = `uebersicht-bank-${variant}`;
  const filling = fill && variant === 'tile';
  // The lines fill the room the box has; a box pulled higher asks for more of it, also while they are read.
  const { own } = useContext(BoxRows);
  const read = useNextLines(filling && open > 0, skip);
  const next = read ?? [];
  // Each fact once: a state that holds every open line ("34 brauchen dich" under "34 offen") says nothing new.
  const facets = FACETS.filter((f) => (figures[f] ?? 0) > 0 && (figures[f] ?? 0) !== open && !(lead !== null && f === 'needs'));
  // The facts take the room of a line each, so they count for how far the corner may be pulled.
  const listed = read === null ? undefined : read.length + facets.length;
  useEffect(() => {
    if (listed !== undefined) onLength?.('bank_inbox', listed);
  }, [listed, onLength]);
  // D216 X4: one bold figure per card, the count; its word beside it in the quiet ink ("34 offen").
  const figure =
    variant === 'tile' && lead !== null ? (
      <span className="uebersicht-bank__lead">
        <span className="uebersicht-bank__figure t-num">
          <Tooltip content={lead.words} placement="bottom" align="start" anchor=".uebersicht-bank">
            <span className="uebersicht-bank__count" tabIndex={-1} aria-hidden="true">
              {lead.count}
            </span>
          </Tooltip>{' '}
          <span className="uebersicht-bank__word" aria-hidden="true">
            {lead.word}
          </span>
          <span className="visually-hidden">{lead.words}</span>
        </span>
        <span className="uebersicht-bank__sub t-num">{lead.sub}</span>
      </span>
    ) : variant === 'tile' ? (
      <p className="uebersicht-bank__figure t-num">
        <span className="uebersicht-bank__count">{open}</span> <span className="uebersicht-bank__word">{t('dashboard.bank.openWord')}</span>
      </p>
    ) : (
      <p className="uebersicht-bank__figure t-num">{t(open === 1 ? 'dashboard.bank.openOne' : 'dashboard.bank.open', { count: open })}</p>
    );
  // D216 U4: on the tile the button says the act in one word beside the count ("Buchen"; the card's title already
  // says Bankzeilen), 32px like every control in a card head.
  const action = (
    <Link
      to="/bank"
      className={[busy ? 'btn btn--secondary' : 'btn btn--ghost', variant === 'tile' ? 'btn--sm' : '', 'uebersicht-bank__action'].filter(Boolean).join(' ')}
    >
      {busy ? t(variant === 'tile' ? 'dashboard.bank.bookShort' : 'dashboard.bank.book') : t('dashboard.bank.toBank')}
    </Link>
  );
  return (
    <section
      className={`uebersicht-bank uebersicht-bank--${variant}${busy ? ' is-waiting' : ''}`}
      aria-labelledby={titleId}
    >
      <h2 id={titleId} className="uebersicht-bank__head">
        {/* D216 U3: one title style for every card, the bank's own glyph (the engine's text glyph read as a symbol). */}
        <span aria-hidden="true" className="uebersicht-glyph">
          {variant === 'tile' ? <NavIcon name="bank" size={14} /> : figures.glyph}
        </span>
        <span className="uebersicht-label">{t('dashboard.bank.title')}</span>
      </h2>
      {/* D215 point 12: on the tile, the count and its button share one line when the TILE has room (a container
          query on the tile's own width, never the window's), and the button drops under the count when not. */}
      {variant === 'tile' ? (
        <div className="uebersicht-bank__line" data-button={button}>
          {figure}
          {action}
        </div>
      ) : (
        <>
          {figure}
          {action}
        </>
      )}
      {/* D215 point 9: a tile taller than its count fills the room with the open lines by state, never empty. */}
      {/* D215 point 9: a tile taller than its count fills the room with what waits, never empty: the states that
          say something beside the count, then the next open lines, as many as fit whole; the rest are behind the
          button. */}
      {filling && (facets.length > 0 || next.length > 0 || (own > 1 && open > 0 && read === null)) ? (
        <Fill as="div" align="start" ask={askOf(own)} className="uebersicht-bank__fill">
          {facets.map((f) => {
            const n = figures[f] ?? 0;
            return (
              <p key={f} className="uebersicht-bank__facet t-num">
                {t(`dashboard.bankBand.facet.${f}.${n === 1 ? 'one' : 'other'}`, { count: n })}
              </p>
            );
          })}
          {next.map((l) => (
            <Link key={l.id} to={`/bank?line=${encodeURIComponent(l.id)}`} className="uebersicht-bank__row">
              <span className="uebersicht-bank__who">{l.who}</span>
              {/* D216 U4: the list date TT.MM.; it is the first to go in a narrow card, before a name is cut. */}
              <span className="uebersicht-bank__date t-num">{l.date === null ? '' : shortDate(formatDate(l.date))}</span>
              <span className="uebersicht-bank__amount t-money">
                <SignedAmount minor={l.amountMinor} currency={l.currency} showCurrency={l.currency !== base} />
              </span>
            </Link>
          ))}
        </Fill>
      ) : null}
    </section>
  );
}

/**
 * D-S5, the reconciliation mismatch band, and D-S1's passing statement.
 *
 * A16's designed REFUSAL state, and it is not an error: the read succeeded and every figure on
 * screen is correct. What failed is the agreement between two independent derivations, one from
 * `document` and `payment_allocation` and one from `journal_line`, and the engine reports it rather
 * than hiding it. So the band answers the three questions an error UI owes: what happened (the list
 * and 1100 differ by CHF 12.50), why (one of a short named list), and the one action that recovers.
 *
 * FOUR RULES GOVERN THE PASSING MARK, AND TWO OVERRULE THE SPEC.
 *
 *  - It is a statement about the WORKSPACE, not about what is on screen. `reconciled` compares
 *    figures computed over ALL items while the total above it may be filtered, so when a filter is
 *    active the mark moves onto a second quiet line carrying the workspace figure, labelled as such.
 *    Putting it beside a filtered total would claim the ledger validated a figure it has never seen.
 *  - It carries NO COLOUR when it passes. A16 §6 asks for teal, "the one go/confirmed accent", and
 *    `brand/DESIGN.md` spends the accent budget on focus, the selected item and the single primary
 *    action, with money and status each carrying their own semantics and neither borrowing it. Green
 *    on everything makes green the background and dulls the genuinely urgent red.
 *  - When it FAILS the header line is replaced rather than recoloured: the header carries no
 *    reconciliation line at all, and this band carries the whole statement including its colour. One
 *    status, one place, one treatment.
 *  - It is never colour-only and never glyph-only. Glyph plus words, always, so it survives a
 *    grayscale printout, which is a real Treuhänder artefact.
 *
 * WHAT THE BAND MUST NEVER DO. It must not state a tolerance: `reconciled` is exact and boolean, and
 * copy saying a few Rappen are normal would license the drift the whole capability exists to detect.
 * It must not offer a correction: A16 writes nothing to the ledger, and a correction is a reversing
 * entry in the Journal.
 */
import { useId, useState } from 'react';
import { Link } from 'react-router-dom';

import { accountEntriesHref } from '../../lib/addresses';
import { useT, useTRich, formatMoney } from '../../i18n';
import { AlertGlyph, CheckGlyph } from '../../components/states/glyphs';
import { ChevronRightGlyph } from '../../components/icons';
import { IconButton } from '../../components/IconButton';
import { PageExplain } from '../../components/PageExplain';

export interface ReconciledLineProps {
  /** True when the caller is showing a narrowed set, which moves the statement onto its own line. */
  filtered: boolean;
  workspaceBaseTotalOpenMinor: number;
  baseCurrency: string;
}

/** The passing statement: a check glyph plus a sentence, dim, uncoloured, and always in words. */
export function ReconciledLine({ filtered, workspaceBaseTotalOpenMinor, baseCurrency }: ReconciledLineProps) {
  const t = useT();
  return (
    <p className={`oi-reconciled${filtered ? ' oi-reconciled--own-line' : ''}`}>
      <CheckGlyph size={14} className="oi-reconciled-glyph" role="img" aria-hidden={false} aria-label={t('openItems.reconciled.glyph')} />
      <span>
        {filtered
          ? t('openItems.reconciled.filteredTotal', {
              total: formatMoney(workspaceBaseTotalOpenMinor, baseCurrency),
            })
          : t('openItems.reconciled.statement')}
      </span>
    </p>
  );
}

/** The control account the open items are held against; the copy names it as well. */
const DEBTORS_ACCOUNT = '1100';

export interface ReconciliationBandProps {
  /** The signed difference, list minus ledger, in base-currency Rappen. */
  differenceMinor: number;
  listMinor: number;
  ledgerMinor: number;
  baseCurrency: string;
  /**
   * The currencies in view. The FX-plus-Skonto checklist line renders only when there is more than
   * one, because a base-currency-only workspace can never reach that corner and a permanent caveat
   * would train the operator to discount the one statement on this surface that has to stay
   * trustworthy.
   */
  currencies: readonly string[];
}

/**
 * The mismatch, in ONE line (D152, the owner's pick for this surface, after the Bank's TrustLine):
 *
 *   ⚠ Abweichung zum Hauptbuch: CHF -12.50 (i) ›
 *
 * The fact and the figure stay on the working surface. The sentence that explains it (both derivations
 * and their figures) sits behind the (i), the shared Tooltip on an icon button that names it through
 * `aria-describedby`. The causes and the door to the Journal sit behind the chevron, a disclosure the
 * operator opens on purpose, so nothing opens itself. The red is spent on the glyph and the words of the
 * line only: no box, no tinted ground, so the warning is one line tall and the list starts under it.
 */
export function ReconciliationBand({
  differenceMinor,
  listMinor,
  ledgerMinor,
  baseCurrency,
  currencies,
}: ReconciliationBandProps) {
  const t = useT();
  const tRich = useTRich();
  const [open, setOpen] = useState(false);
  const moreId = useId();

  return (
    <>
      <p className="oi-mismatch" role="status">
        <AlertGlyph size={14} className="oi-mismatch-glyph" aria-hidden="true" focusable="false" />
        <span className="oi-mismatch-title">
          {tRich('openItems.mismatch.short', {
            difference: <span className="t-money">{formatMoney(differenceMinor, baseCurrency)}</span>,
          })}
        </span>
        <PageExplain
          of="openItemsDifference"
          values={{ list: formatMoney(listMinor, baseCurrency), ledger: formatMoney(ledgerMinor, baseCurrency) }}
          draw={() => (
        <span className="oi-mismatch-info">
          <IconButton
            icon="info"
            small
            placement="bottom"
            name={t('openItems.mismatch.info')}
            context={
              <span className="oi-mismatch-explain">
                {tRich('openItems.mismatch.title', {
                  difference: <span className="t-money">{formatMoney(differenceMinor, baseCurrency)}</span>,
                })}{' '}
                {tRich('openItems.mismatch.body', {
                  list: <span className="t-money">{formatMoney(listMinor, baseCurrency)}</span>,
                  ledger: <span className="t-money">{formatMoney(ledgerMinor, baseCurrency)}</span>,
                })}
              </span>
            }
          />
        </span>
          )}
        />
        <button
          type="button"
          className={`btn btn--ghost btn--icon btn--sm oi-mismatch-toggle${open ? ' oi-mismatch-toggle--on' : ''}`}
          aria-label={t('openItems.mismatch.disclosure')}
          aria-expanded={open}
          aria-controls={moreId}
          onClick={() => setOpen(!open)}
        >
          <ChevronRightGlyph className="oi-mismatch-chevron" size={16} />
        </button>
      </p>
      <div id={moreId} className="oi-mismatch-more" hidden={!open}>
        <ol className="oi-mismatch-causes">
          <li>{t('openItems.mismatch.cause.direct')}</li>
          <li>{t('openItems.mismatch.cause.document')}</li>
          {currencies.length > 1 && <li>{t('openItems.mismatch.cause.fxSkonto')}</li>}
        </ol>
        <Link className="btn btn--secondary btn--sm oi-mismatch-journal" to={accountEntriesHref(DEBTORS_ACCOUNT)}>
          {t('openItems.mismatch.action')}
        </Link>
      </div>
    </>
  );
}

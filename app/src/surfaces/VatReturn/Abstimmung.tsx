/**
 * S4, the Abstimmung: whether the return agrees with the books, and what a difference is made of.
 *
 * A BRIDGE, NOT A BOOLEAN. A binary "reconciled" badge is the wrong instrument here for a structural
 * reason: in three of the four method x timing combinations a difference against the ledger is
 * either expected or meaningless. Effektiv x Soll reconciles cleanly; Saldo is not comparable at all
 * (Art. 37 makes the VAT invoiced and the VAT owed different figures by construction); and Ist does
 * not compute at all today. A red badge firing every period on most configurations is not a warning,
 * it is noise that trains the operator to ignore it. So the verdict sits on the REMAINDER.
 *
 * ONE CHECK, NOT THREE, AND THE SURFACE SAYS SO. The design asks for three checks (Umsatzsteuer,
 * Vorsteuer, Netto) and for the difference to be attributed to named causes. The engine sends one
 * comparison, Ziff. 399 against the movement on 2200, and no attribution at all. Rendering three
 * headings over one figure, or an "explained" row with nothing behind it, would be the surface
 * claiming work the engine did not do. Everything the engine cannot attribute lands in `ungeklärt`,
 * which the design itself names as the honest degradation.
 *
 * AN UNEXPLAINED DIFFERENCE WARNS, IT DOES NOT BLOCK (owner decision W2). Filing is a statutory
 * obligation with a deadline; this bridge is TILL's own heuristic. A check that locks a correct
 * filer out of recording a lawful filing creates steady pressure to weaken the check until it stops
 * firing, which is how a safety feature dies. The warn state is loud and the confirm dialog restates
 * the amount behind a checkbox, and that is where the friction belongs.
 *
 * IT STANDS IN THE PANEL OF THE DIFFERENZ CHIP (D272, the page approved on 12.12.2026): the three figures one below the
 * other, what the return says, what the account moved, and the difference. The bookings that make it up follow below
 * (`DifferenceRows`); the sentence why TILL names no cause is behind the word «Differenz». A check that agrees, or that does
 * not apply, is no problem: no chip, no panel.
 *
 * ON SALDO NOTHING IS CHECKED AND NO FIGURE IS SHOWN. The payload still carries a `driftMinor`, and
 * on the recorded one-rate fixture it is CHF -532.29 sitting right beside `applicable: false`.
 * Printing it would report a discrepancy the engine explicitly declined to compute.
 */
import { useT } from '../../i18n';
import { Tooltip } from '../../components/Tooltip';
import type { Bridge } from './model';
import { figure, type Unit } from './money';

export interface AbstimmungProps {
  /** Only an open one is shown. */
  bridge: Bridge;
  currency: Unit;
  /** The way into the movements while the engine names no booking behind the difference; null when it does. */
  onInvestigate: (() => void) | null;
}

/**
 * Three figures one below the other, the last one the difference of the first two, its reason on hover. The panel is
 * about one currency, so the figures stand bare as in the form; a book in another one names it beside the difference.
 */
export function Figures({ rows, why, currency }: { rows: [label: string, minor: number][]; why: string; currency: Unit }) {
  return (
    <dl className="vr-recon-rows">
      {rows.map(([label, minor], i) =>
        i < rows.length - 1 ? (
          <div className="vr-recon-row" key={label}>
            <dt>{label}</dt>
            <dd className="t-money">{figure(minor)}</dd>
          </div>
        ) : (
          <div className="vr-recon-row vr-recon-row--sum" key={label}>
            <dt>
              <Tooltip content={why} placement="bottom">
                <span tabIndex={0}>{currency === null || currency === 'CHF' ? label : `${label} ${currency}`}</span>
              </Tooltip>
            </dt>
            <dd className="t-money">{figure(minor)}</dd>
          </div>
        ),
      )}
    </dl>
  );
}

export function Abstimmung({ bridge, currency, onInvestigate }: AbstimmungProps) {
  const t = useT();
  return (
    <div className="vr-recon">
      <Figures
        rows={[
          [t('vat.return.recon.line399'), bridge.returnMinor],
          [t('vat.return.recon.booked', { account: bridge.account }), bridge.bookedMinor],
          [t('vat.return.recon.unexplained'), bridge.unexplainedMinor],
        ]}
        why={t('vat.return.recon.noCauses')}
        currency={currency}
      />
      {onInvestigate !== null && (
        <button type="button" className="btn btn--secondary btn--sm" onClick={onInvestigate}>
          {t('vat.return.recon.investigate')}
        </button>
      )}
    </div>
  );
}

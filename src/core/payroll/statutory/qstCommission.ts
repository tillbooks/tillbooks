/**
 * Q01 (D242) lo-qst-settlement: the Quellensteuer Bezugsprovision, the commission an employer keeps for
 * collecting the tax at source. A DATED table, read only when neither the workspace setting
 * `payroll.qst_commission_bp` nor the tax office's statement gives the figure; never a constant in logic.
 *
 * Source: ESTV, "Quellensteuer: Adressen, Bezugsprovision, Kirchensteuer 2026",
 * https://www.estv.admin.ch/dam/fr/sd-web/I6qWq5tEaoVH/qst-adressen-bezugsprovision-kirchensteuer-2026.pdf
 * (fetched 24.11.2026 by the night-12 research, claim ch-qst-commission, VERIFIED; a re-fetch was blocked by
 * this build session's network). The list gives 1 % to 2 % of the tax remitted per canton and filing channel;
 * only the rows the research quoted are seeded here. Capital payments: 1 %, at most CHF 50 per payment
 * (DBG Art. 100 Abs. 3, the same source). Every other canton takes its rate from the statement or from the
 * setting until its row is added with its own source.
 */

export type QstChannel = 'elm' | 'paper';

export interface QstCommissionRow {
  readonly canton: string;
  readonly channel: QstChannel;
  /** Basis points of the tax remitted (200 = 2 %). */
  readonly bp: number;
  readonly validFrom: string;
  readonly source: string;
}

const SOURCE_2026 = 'https://www.estv.admin.ch/dam/fr/sd-web/I6qWq5tEaoVH/qst-adressen-bezugsprovision-kirchensteuer-2026.pdf';

export const QST_COMMISSION_TABLE: readonly QstCommissionRow[] = [
  { canton: 'BE', channel: 'elm', bp: 200, validFrom: '2026-01-01', source: SOURCE_2026 },
  { canton: 'BE', channel: 'paper', bp: 100, validFrom: '2026-01-01', source: SOURCE_2026 },
];

/** Capital payments (DBG Art. 100 Abs. 3): 1 % of the tax, at most CHF 50 per payment. */
export const QST_CAPITAL_COMMISSION = { bp: 100, maxMinor: 5000, validFrom: '2026-01-01', source: SOURCE_2026 } as const;

/** The newest row for the canton and channel in force on `date`, or undefined when the table has none. */
export function qstCommissionRate(canton: string, channel: QstChannel, date: string): QstCommissionRow | undefined {
  return QST_COMMISSION_TABLE
    .filter((r) => r.canton === canton.toUpperCase() && r.channel === channel && r.validFrom <= date)
    .sort((a, b) => b.validFrom.localeCompare(a.validFrom))[0];
}

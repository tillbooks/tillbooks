/**
 * THE PROBLEMS OF A PERIOD AS CHIPS IN THE HEAD CARD (D272, the owner's go on round 4 of 12.12.2026; frame
 * `docs/ux/mwst-abrechnung-frame.md` §11.3). A chip is drawn only when its problem exists, so a period with
 * nothing wrong has no chip line at all. One warn glyph, the count, two words; the whole sentence on hover and as
 * the accessible name. Every chip ends where the problem is FIXED, never on a table to read: the caller decides
 * where (`onChip`). In the one-line head beside the open panel (`compact`) a chip is its glyph and count only.
 */

import type { ReactElement } from 'react';
import { useT, formatMoney } from '../../i18n';
import { Tooltip } from '../../components/Tooltip';
import { BankGlyph, ClipGlyph, ListGlyph, ScaleGlyph, WarnGlyph } from './glyphs';

export type ChipId = 'miss' | 'bank' | 'diff' | 'feed' | 'round';

export interface ChipFacts {
  /** Bookings of the period without a receipt, and all bookings of the period. */
  missing: number;
  bookings: number;
  /** Bank lines of the period not booked. */
  openBankLines: number;
  /** The A07 bridge's unexplained difference (Ziffer 399 against the MWST account), 0 when it agrees. */
  differenceMinor: number;
  /** The settlement feed's deviations in the period (missing, booked twice, changed, override to check). */
  feedDeviations: number;
  /** After an export: the ESTV recompute against the bookings, 0 or null when there is none. */
  roundingMinor: number | null;
}

interface Chip {
  id: ChipId;
  glyph: ReactElement;
  count: string;
  words: string;
  sentence: string;
}

export function chipsOf(t: ReturnType<typeof useT>, f: ChipFacts, currency: string): Chip[] {
  const out: Chip[] = [];
  const money = (minor: number) => formatMoney(Math.abs(minor), currency).replace(/^[A-Z]{3}\s?/, '');
  if (f.missing > 0) {
    out.push({
      id: 'miss',
      glyph: <ClipGlyph className="vr-chip-glyph" />,
      count: String(f.missing),
      words: t('vat.return.chip.miss.word'),
      sentence: t('vat.return.chip.miss.tip', { count: f.missing, total: f.bookings }),
    });
  }
  if (f.openBankLines > 0) {
    out.push({
      id: 'bank',
      glyph: <BankGlyph className="vr-chip-glyph" />,
      count: String(f.openBankLines),
      words: f.openBankLines === 1 ? t('vat.return.chip.bank.wordOne') : t('vat.return.chip.bank.word'),
      sentence: f.openBankLines === 1 ? t('vat.return.chip.bank.tipOne') : t('vat.return.chip.bank.tip', { count: f.openBankLines }),
    });
  }
  if (f.differenceMinor !== 0) {
    out.push({
      id: 'diff',
      glyph: <ScaleGlyph className="vr-chip-glyph" />,
      count: money(f.differenceMinor),
      words: t('vat.return.chip.diff.word'),
      sentence: t('vat.return.chip.diff.tip', { amount: money(f.differenceMinor) }),
    });
  }
  if (f.feedDeviations > 0) {
    out.push({
      id: 'feed',
      glyph: <ListGlyph className="vr-chip-glyph" />,
      count: String(f.feedDeviations),
      words: f.feedDeviations === 1 ? t('vat.return.chip.feed.wordOne') : t('vat.return.chip.feed.word'),
      sentence: f.feedDeviations === 1 ? t('vat.return.chip.feed.tipOne') : t('vat.return.chip.feed.tip', { count: f.feedDeviations }),
    });
  }
  if (f.roundingMinor !== null && f.roundingMinor !== 0) {
    out.push({
      id: 'round',
      glyph: <WarnGlyph className="vr-chip-glyph" />,
      count: money(f.roundingMinor),
      words: t('vat.return.chip.round.word'),
      sentence: t('vat.return.chip.round.tip', { amount: money(f.roundingMinor) }),
    });
  }
  return out;
}

export function ProblemChips({
  facts,
  currency,
  pressed,
  compact = false,
  onChip,
}: {
  facts: ChipFacts;
  currency: string;
  /** The chip whose destination is open on the page (the filter or the panel). */
  pressed: ChipId | null;
  compact?: boolean;
  onChip: (id: ChipId) => void;
}) {
  const t = useT();
  const chips = chipsOf(t, facts, currency);
  if (chips.length === 0) return null;
  return (
    <div className={compact ? 'vr-chips vr-chips--compact' : 'vr-chips'} role="group" aria-label={t('vat.return.chip.group')}>
      {chips.map((c) => (
        <Tooltip key={c.id} content={c.sentence}>
          <button
            type="button"
            className="vr-chip"
            data-chip={c.id}
            aria-label={c.sentence}
            aria-pressed={c.id === 'bank' || c.id === 'feed' ? undefined : pressed === c.id}
            onClick={() => onChip(c.id)}
          >
            {c.glyph}
            <span className="vr-chip-count t-money">{c.count}</span>
            {!compact && <span className="vr-chip-words">{c.words}</span>}
          </button>
        </Tooltip>
      ))}
    </div>
  );
}

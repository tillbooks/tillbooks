/**
 * The two pieces every step of the page «Abschluss» uses: an act that says why it is off (the padlock with its cause
 * on hover, D204), and the link to the page where a problem is fixed, with its way back (D272).
 */
import type { ReactElement, ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { SignedAmount } from '../../components/SignedAmount';
import { LockGlyph } from '../../components/states/glyphs';
import { Tooltip } from '../../components/Tooltip';
import { backState } from '../../components/SurfaceHeader';
import { ArrowAnGlyph } from '../../components/icons';
import { VOCABULARY } from '../../components/icons/vocabulary';
import { formatDate, useT } from '../../i18n';

const OpenGlyph = VOCABULARY.open.glyph;

/** Why an act is off. `lock`: a missing right or a locked period (padlock); otherwise something is still missing. */
export interface Off {
  reason: string;
  lock?: boolean;
}

export interface ActButtonProps {
  label: string;
  onClick: () => void;
  off?: Off | null;
  /** What the act does, on hover, while it is on (the engine's consequence sentence). */
  tip?: string | null;
  look?: 'ghost' | 'plain';
  busy?: boolean;
  /** The accessible name when the words alone do not say which one («Buchen» in a list). */
  name?: string;
}

/** What every act's button shares: off stays reachable, says why, and does nothing. */
export function pressable(off: Off | null, busy: boolean, onClick: () => void) {
  return {
    type: 'button' as const,
    'aria-disabled': off !== null || busy ? true : undefined,
    onClick: () => {
      if (off === null && !busy) onClick();
    },
  };
}

/** An act's button with its reason or its consequence on hover. A brass one is written out where it posts (D257). */
export function WithReason({ off, tip = null, children }: { off: Off | null; tip?: string | null; children: ReactElement }) {
  const words = off?.reason ?? tip;
  return words === null || words === '' ? children : <Tooltip content={words}>{children}</Tooltip>;
}

export function ActButton({ label, onClick, off = null, tip = null, look = 'plain', busy = false, name }: ActButtonProps) {
  return (
    <WithReason off={off} tip={tip}>
      <button {...pressable(off, busy, onClick)} className={look === 'ghost' ? 'btn btn--ghost' : 'btn btn--secondary'} aria-label={name}>
        {off?.lock === true && <LockGlyph size={16} />}
        {label}
      </button>
    </WithReason>
  );
}

/** «In Bank öffnen»: the page where it is fixed; its back chevron leads to this step again. */
export function OpenLink({ to, back, children }: { to: string; back: string; children: ReactNode }) {
  const t = useT();
  return (
    <Link className="btn btn--secondary" to={to} state={backState(back, t('closing.title'))}>
      <OpenGlyph size={16} />
      {children}
    </Link>
  );
}

/** Debit an credit: the glyph carries «an», its word for a screen reader and on hover. */
export function An() {
  const t = useT();
  return (
    <Tooltip content={t('closing.an')}>
      <span className="clo-an" tabIndex={0} role="img" aria-label={t('closing.an')}>
        <ArrowAnGlyph size={16} />
      </span>
    </Tooltip>
  );
}

/** A day without its year, as the step rows show it: «10.12.». A format that starts with the year stays whole. */
export function dayMonth(iso: string): string {
  return formatDate(iso).replace(/^(\d{1,2}\.\d{1,2}\.)\d{4}$/, '$1');
}

/** A figure TILL worked out by taking one from the other. Below zero it stands out in a calm red with its minus (D318). */
export function Difference({ minor, currency, showCurrency = true }: { minor: number; currency: string; showCurrency?: boolean }) {
  return <SignedAmount className={minor < 0 ? 'clo-below' : undefined} minor={minor} currency={currency} showCurrency={showCurrency} spaced />;
}

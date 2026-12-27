/**
 * The six steps of a return (D272, the approved page of 12.12.2026): numbered dots with a line between them, a tick once a
 * step is behind, its words, and its date where TILL knows one. The strip stands open in the head card; `vertical` is the
 * same list below each other, for a phone and for `vat.return_steps = folded` (`JourneyLine`).
 *
 * There is no ESTV submission API: eCH-0217 is a file FORMAT, not a transport, so step 4 happens in the ePortal and TILL
 * cannot observe it. Each tick therefore says what it stands on:
 *
 *   1 the figures are on screen            2 the bridge resolved and left nothing unexplained (a difference warns)
 *   3 the export verb answered with a file, or the checklist holds its evidence
 *   4 a person confirmed the upload, or marked the period as filed (which says the same)
 *   5 the period carries the `vat_filed` lock            6 the engine's settlement row is posted
 *
 * Steps 1 and 2 carry no date: TILL does both on every read, so there is no day to name. A press on a step says what it
 * means, and there is the way out to the ePortal and to the checklist.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { useT, formatDate } from '../../i18n';
import { FloatingCard } from '../../components/FloatingCard';
import { IconButton } from '../../components/IconButton';
import { CheckGlyph, ExternalGlyph, ListGlyph } from './glyphs';
import type { SettlementState } from './Settlement';

/** Who stood behind the attestation: the D13 seat kind, or a served member with the display name A24 knows. */
export interface JourneyActor {
  kind: string;
  name: string | null;
}

/**
 * The G22 checklist run for the shown period (D127), when one exists. `exportedAt` is the ISO day the
 * ENGINE recorded the export evidence (`checklist_item_complete` re-ran the export and bound its hash),
 * never a download click; `attestedAt` is the date the human stood behind in the Attest dialog, and
 * `attestedBy` who they were.
 */
export interface JourneyRun {
  runId: string;
  exportedAt: string | null;
  attestedAt: string | null;
  /** The attesting actor, null when no live attestation exists. Spec §6: "bestätigt am {date} durch {actor}". */
  attestedBy: JourneyActor | null;
}

export interface JourneyFactsView {
  /** The step that is next, null when all are behind, and how many there are (`journeyPosition`). */
  step: number | null;
  total: number;
  computed: boolean;
  checked: boolean;
  /** Saldo: the tax owed is not compared with the MWST account (Art. 37 MWSTG). */
  saldo: boolean;
  /** The day the period was marked as filed, null where the engine does not say it. */
  filedOn: string | null;
  /** The bridge's unexplained amount in words, null when it agrees or was not checked. */
  open: string | null;
  exported: boolean;
  marked: boolean;
  /** The period has not ended yet. */
  running: boolean;
  run: JourneyRun | null;
  /** A38: absent or null, the workspace has no sixth step to show. */
  settlement: SettlementState | null;
  onOpenEntry: (entryId: string) => void;
}

export type StepState = 'done' | 'warn' | 'now' | 'todo';

export function stepState(f: JourneyFactsView, n: number): StepState {
  const done =
    n === 1 ? f.computed
    : n === 2 ? f.checked
    : n === 3 ? f.exported
    : n === 4 ? f.marked || (f.run?.attestedAt ?? null) !== null
    : n === 5 ? f.marked
    : f.settlement?.posted === true;
  if (done) return 'done';
  if (n === 2 && f.open !== null) return 'warn';
  return n === f.step ? 'now' : 'todo';
}

function Step({ facts, n }: { facts: JourneyFactsView; n: number }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  const card = useRef<HTMLDivElement>(null);
  // Opened by the keyboard, the card takes the focus to its first link: it stands at the end of the document.
  const byKey = useRef(false);
  useEffect(() => {
    if (open && byKey.current) card.current?.querySelector<HTMLElement>('a')?.focus();
  }, [open]);
  const leave = (by?: string) => {
    const inside = card.current?.contains(document.activeElement) === true;
    setOpen(false);
    if (by === 'escape' && inside) wrap.current?.querySelector('button')?.focus();
  };
  const state = stepState(facts, n);
  const { run, settlement } = facts;
  const attestedAt = run?.attestedAt ?? null;
  const by = run?.attestedBy ?? null;
  // A member by name, a seat by its kind: an agent origin is named, a machine id never reaches the screen.
  const who = by !== null && by.kind === 'member' && by.name !== null ? by.name : t(`vat.return.journey.actor.${by?.kind ?? 'unknown'}`);
  const words = t(`vat.return.steps.${state === 'done' ? 'done' : 'next'}.${n}`);

  const fact = ((): ReactNode => {
    if (n === 1 && state === 'done' && facts.running) return t('vat.return.steps.ongoing');
    if (state === 'warn') return t('vat.return.steps.unexplained', { amount: facts.open ?? '' });
    if (n === 3 && (run?.exportedAt ?? null) !== null) return t('vat.return.steps.on', { date: formatDate(run?.exportedAt ?? '') });
    if (n === 4 && attestedAt !== null) return t('vat.return.steps.attested', { date: formatDate(attestedAt) });
    if (n === 5 && state === 'done' && facts.filedOn !== null) return t('vat.return.steps.on', { date: formatDate(facts.filedOn) });
    if (n === 6 && settlement?.posted === true && settlement.postedAt !== null) {
      const { entryId } = settlement;
      return (
        <>
          {t('vat.return.steps.on', { date: formatDate(settlement.postedAt) })}
          {entryId != null && (
            <IconButton icon="open" small className="vr-step-open" name={t('vat.settlement.openEntry')} context={formatDate(settlement.postedAt)} onClick={() => facts.onOpenEntry(entryId)} />
          )}
        </>
      );
    }
    return null;
  })();

  return (
    <li className={`vr-step vr-step--${state}`} data-step={n} aria-current={state === 'now' ? 'step' : undefined}>
      <span className="vr-step-dot" aria-hidden="true">
        {state === 'done' ? <CheckGlyph size={14} /> : state === 'warn' ? '!' : n}
      </span>
      <span className="vr-step-name" ref={wrap}>
        <button type="button" className="vr-step-words" aria-expanded={open} aria-haspopup="dialog" onClick={(e) => {
          byKey.current = e.detail === 0;
          setOpen((v) => !v);
        }}>
          <span className="visually-hidden">{`${n}. `}</span>
          {n === 4 && state !== 'done' ? (
            // The glyph stays on the line of the last word.
            <>
              {words.slice(0, words.lastIndexOf(' ') + 1)}
              <span className="vr-step-last">
                {words.slice(words.lastIndexOf(' ') + 1)}
                <ExternalGlyph className="vr-step-external" size={12} />
              </span>
            </>
          ) : (
            words
          )}
          {state === 'done' && <span className="visually-hidden">, {t('vat.return.steps.behind')}</span>}
        </button>
        <FloatingCard open={open} anchorRef={wrap} cardRef={card} align="start" onDismiss={() => leave()} onLeave={leave} dialog aria-label={`${n} ${words}`} className="vr-step-card panel">
          <strong>{`${n} ${words}`}</strong>
          <span>
            {n === 2 && facts.saldo ? t('vat.return.recon.notApplicable') : t(`vat.return.steps.why.${n}`)}
            {n === 5 && facts.running && !facts.marked && ` ${t('vat.return.periodNotEnded')}`}
          </span>
          {n === 4 && attestedAt !== null && <span>{t('vat.return.journey.attestedAt', { date: formatDate(attestedAt), who })}</span>}
          {n === 4 && (
            <a className="link-inline vr-step-out" href={t('vat.return.journey.portalUrl')} target="_blank" rel="noreferrer noopener">
              <ExternalGlyph className="vr-step-external" size={14} />
              {t('vat.return.steps.portal')}
            </a>
          )}
          {run !== null && (
            <Link className="link-inline vr-step-out" to={`/abschluss?run=${encodeURIComponent(run.runId)}`}>
              <ListGlyph className="vr-step-external" size={14} />
              {t('vat.return.journey.openRun')}
            </Link>
          )}
        </FloatingCard>
      </span>
      <span className="vr-step-fact">{fact}</span>
    </li>
  );
}

export function JourneyStrip({ facts, vertical = false }: { facts: JourneyFactsView; vertical?: boolean }) {
  const t = useT();
  return (
    <ol className={vertical ? 'vr-journey vr-journey--list' : 'vr-journey'} data-steps={facts.total} aria-label={t('vat.return.journey.label')}>
      {Array.from({ length: facts.total }, (_, i) => (
        <Step key={i + 1} facts={facts} n={i + 1} />
      ))}
    </ol>
  );
}

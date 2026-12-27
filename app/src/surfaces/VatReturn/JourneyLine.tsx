/**
 * The steps folded into ONE line (`vat.return_steps = folded`, and always on a phone): one pip per step, the step that is
 * next in words, and the chevron that opens all of them below each other.
 */
import { useId, useState } from 'react';

import { useT } from '../../i18n';
import { ChevronGlyph } from './glyphs';
import { JourneyStrip, stepState, type JourneyFactsView } from './JourneyStrip';

export function JourneyLine({ facts }: { facts: JourneyFactsView }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const moreId = useId();
  const { step, total } = facts;
  return (
    <div className="vr-steps">
      <p className="vr-steps-line">
        <span className="vr-pips" aria-hidden="true">
          {Array.from({ length: total }, (_, i) => (
            <span key={i} className={`vr-pip vr-pip--${stepState(facts, i + 1)}`} />
          ))}
        </span>
        <span className="vr-steps-words">
          {step === null ? t('vat.return.steps.allDone', { total }) : t('vat.return.steps.line', { n: step, total, step: t(`vat.return.steps.next.${step}`) })}
        </span>
        {facts.running && !facts.marked && <span className="vr-steps-running">{t('vat.return.steps.running')}</span>}
        <button
          type="button"
          className={`btn btn--ghost btn--icon btn--sm vr-steps-toggle${open ? ' vr-steps-toggle--on' : ''}`}
          aria-label={t('vat.return.steps.disclosure')}
          aria-expanded={open}
          aria-controls={moreId}
          onClick={() => setOpen((v) => !v)}
        >
          <ChevronGlyph className="vr-chevron" size={16} />
        </button>
      </p>
      <div id={moreId} className="vr-steps-more" hidden={!open}>
        <JourneyStrip facts={facts} vertical />
      </div>
    </div>
  );
}

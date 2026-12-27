/**
 * «Dein Agent» on the first start: whether one is connected, the one sentence that connects it and says what to do next,
 * and, once it is there, what it asks. The talk itself happens in the agent; here the screen only fills in.
 */
import { useEffect, useRef } from 'react';

import { AgentMarkGlyph } from '../../components/icons';
import { CopyButton } from '../../components/CopyButton';
import { IconButton } from '../../components/IconButton';
import { useT } from '../../i18n';
import type { AgentSeen, GuidedStep } from './guided';

export interface AgentRowProps {
  agent: AgentSeen | null;
  step: GuidedStep;
  /** The sentence shows (Verbinden or Dem Agenten sagen was pressed). */
  open: boolean;
  /** A file to show the agent, by name, instead of the step's own sentence. */
  file: string | null;
  /** Counts the presses that show a file: the sentence stands above the list, out of sight on a phone. */
  shown: number;
  /** What it asked is answered by a proposal that waits below: nothing is asked twice. */
  answered: boolean;
  onOpen: () => void;
  onFold: () => void;
}

export function AgentRow({ agent, step, open, file, shown, answered, onOpen, onFold }: AgentRowProps) {
  const t = useT();
  const on = agent !== null;
  const task = file !== null ? t('firstrun.agent.say.file', { name: file }) : t(`firstrun.agent.say.${step}`);
  const sentence = `${t('firstrun.agent.connectTo', { url: `${window.location.origin}/mcp` })} ${task}`;
  const saying = open && (!on || file !== null);
  const say = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (shown === 0) return;
    say.current?.scrollIntoView?.({ block: 'center' });
    say.current?.focus({ preventScroll: true });
  }, [shown]);
  return (
    <div className={`firstrun-agent${!on && step === 'company' ? ' firstrun-agent--lead' : ''}`} data-agent={on ? 'on' : open ? 'wait' : 'none'}>
      <div className="firstrun-agent-row">
        <AgentMarkGlyph size={16} aria-hidden="true" />
        <span className="firstrun-agent-who">
          <span className="firstrun-agent-name">{t('firstrun.agent.title')}</span>
          <span className="firstrun-agent-state" role="status">
            <span className="firstrun-agent-dot" aria-hidden="true" />
            {on ? t('firstrun.agent.on', { name: agent.client ?? t('firstrun.agent.anyName') }) : open ? t('firstrun.agent.wait') : t('firstrun.agent.none')}
          </span>
        </span>
        {!on && !open && (
          <button type="button" className={`btn ${step === 'company' ? 'btn--secondary firstrun-ink' : 'btn--secondary btn--sm'}`} onClick={onOpen}>
            {t(step === 'company' ? 'firstrun.agent.connect' : 'firstrun.agent.tell')}
          </button>
        )}
        {!on && <IconButton quiet={false} icon="close" small name={t('firstrun.agent.without')} context={t('firstrun.agent.without_context')} onClick={onFold} />}
      </div>
      {saying && (
        <div ref={say} tabIndex={-1} className="firstrun-agent-more">
          <p className="firstrun-agent-ask">{t('firstrun.agent.tellIt')}</p>
          <div className="firstrun-agent-say">
            <span>{on ? task : sentence}</span>
            <CopyButton value={on ? task : sentence} icon />
          </div>
        </div>
      )}
      {on && file === null && !answered && (
        <div className="firstrun-agent-more">
          <p className="firstrun-agent-ask">«{t(`firstrun.agent.ask.${step}`)}»</p>
        </div>
      )}
    </div>
  );
}

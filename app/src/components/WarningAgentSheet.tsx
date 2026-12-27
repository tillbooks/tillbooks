/**
 * O01 §2d, the owner's pick of 26.12.2026: THE WARNING IN THE AGENT SHEET, for a person who set «Ein Klick auf die
 * Warnung» to «Agent» (`releases.warning_click` = `agent`). It is the Studio's one docked panel (`DockedPanel`, S8, the
 * sheet of the agent panel on the item page): it docks on the right and the page moves beside it, on a phone it is a
 * full sheet, Escape and the cross close it.
 *
 * No model answers here. The sheet shows the question the click stands for and TILL's own check under it: what is wrong,
 * what it touches here, the records as rows that open, and how the repair comes. The same parts as the panel under the
 * line (`WarningDetail.tsx`). What TILL cannot look up goes to the person's own agent as the sentence under «Mehr dazu».
 */
import { useEffect } from 'react';

import { useI18n } from '../i18n';
import { AgentMarkGlyph } from './icons';
import { setWarningOpen, useUpdateStore } from './UpdateNotice.store';
import { WarningActs, WarningRows, WarningTook, calmOpens, warningHit, warningTodo, warningTouch } from './WarningDetail';
import { useWarningSay } from './WarningLine';
import { shortVersion } from './warningModel';
import { DockedPanel } from './workspace/DockedPanel';
import '../app/agent/agent.css';
import './WarningLine.css';

/** The class the Shell's page carries while the sheet is open, so the page moves beside it. */
export const WARNING_AGENT_CLASS = 'has-warn-agent';

export function WarningAgentSheet() {
  const { t } = useI18n();
  const { warningOpen } = useUpdateStore();
  const { say } = useWarningSay();
  const open = warningOpen === 'agent' && (say.kind === 'warn' || (say.kind === 'calm' && calmOpens(say)));
  // The page makes room for the sheet: the Shell's page element carries the class while it is open.
  useEffect(() => {
    const main = document.getElementById('main-content');
    if (!open || main === null) return undefined;
    main.classList.add(WARNING_AGENT_CLASS);
    return () => main.classList.remove(WARNING_AGENT_CLASS);
  }, [open]);
  if (warningOpen !== 'agent' || say.kind === 'none' || (say.kind === 'calm' && !calmOpens(say))) return null;
  const close = () => setWarningOpen(null);
  const security = say.kind === 'warn' ? say.security : say.repaired?.security === true;
  const version = shortVersion(say.kind === 'warn' ? say.warning.version : say.version);
  // The check's own sentence about this company («Bei dir sind 2 Abrechnungen betroffen, ...»), else the panel's words.
  const touch = say.kind === 'warn' ? (say.security ? null : (say.warning.told ?? warningTouch(t, say) ?? warningHit(t, say))) : null;
  return (
    <div className="warn-agent" data-testid="warning-agent">
      <DockedPanel title={t('releases.warning.agent')} icon={<AgentMarkGlyph size={16} />} onClose={close}>
        <ol className="iask-talk" aria-live="polite">
          <li>
            <p className="iask-me">{t(security ? 'releases.warning.agentAskSecurity' : 'releases.warning.agentAsk', { version })}</p>
            {say.kind === 'warn' ? (
              <>
                <p data-testid="warning-what">{say.warning.sentence ?? say.warning.text}</p>
                {touch === null ? null : <p data-testid="warning-touch">{touch}</p>}
                {say.security || (say.warning.records ?? null) === null ? null : <WarningRows records={say.warning.records ?? []} onGo={close} />}
                <p data-testid="warning-todo">{say.repair === null || say.security ? warningTodo(t, say) : t('releases.warning.agentFixes', { version: shortVersion(say.repair) })}</p>
                <WarningActs say={say} />
              </>
            ) : (
              <>
                <p data-testid="warning-what">{say.repaired?.sentence}</p>
                <WarningTook say={say} />
                {(say.repaired?.records ?? null) === null ? null : <WarningRows records={say.repaired?.records ?? []} after onGo={close} />}
              </>
            )}
          </li>
        </ol>
      </DockedPanel>
    </div>
  );
}

export default WarningAgentSheet;

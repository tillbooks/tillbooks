/**
 * The agent button of every page head (S27; round 2412-3): one icon, last and top right, on a phone too. It has no bubble
 * (the owner's page: «It has no tooltip»); a reader hears its name. Where no `AgentProvider` stands, or the person switched it
 * off (`agent.page_button`), it draws nothing.
 */
import { useLocation } from 'react-router-dom';

import { IconButton } from '../../components/IconButton';
import { useI18n } from '../../i18n';
import { useAgentPage, useAgentSees, useAgentToggle } from './store';

export function AgentButton() {
  const agent = useAgentToggle();
  return agent === null ? null : <Button open={agent.open} toggle={agent.toggle} />;
}

function Button({ open, toggle }: { open: boolean; toggle: () => void }) {
  const { t } = useI18n();
  return <IconButton icon="agent" quiet className="agent-open" name={t('agentPanel.title')} context="" aria-expanded={open} onClick={toggle} />;
}

/**
 * The agent button of a page whose head is its own (a document, the old item page, Benachrichtigungen): it tells the agent the
 * page, and the record where the page is one, as the shared `SurfaceHeader` does for every other page.
 */
export function PageAgent({ page, record }: { page: string; record?: string | null }) {
  // A page of its own stands at the record's own address.
  const at = useLocation().pathname;
  useAgentPage(page);
  useAgentSees('record', record === undefined || record === '' ? null : record, at);
  return <AgentButton />;
}

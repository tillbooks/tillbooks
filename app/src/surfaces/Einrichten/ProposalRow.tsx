/**
 * The agent's answers as ONE proposal (owner answer 2, 02.12.2026), in a dashed box like the answers it proposes:
 * the robot, "2 Antworten vom Agenten: Mitarbeitende: Nein · Anlagen: Nein", Bestätigen and a reject icon.
 * Bestätigen approves each Vorschlag in turn (`approve_drafted_action`; the batch verb takes bank lines only), the
 * icon rejects them. Set apart from TILL's own guesses, which are only marked options of an open question.
 */
import { useState } from 'react';

import { useI18n } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { IconButton } from '../../components/IconButton';
import { ErrorBanner } from '../../components/states';
import { AgentMarkGlyph as RobotGlyph } from '../../components/icons';
import { answerWords, say, type ProposalView, type QuestionView } from './model';

export function ProposalRow({ proposals, questions, onChanged }: { proposals: readonly ProposalView[]; questions: readonly QuestionView[]; onChanged: () => void }) {
  const { t, locale } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Err | null>(null);
  if (proposals.length === 0) return null;

  const words = proposals
    .map((p) => {
      const q = questions.find((x) => x.key === p.key);
      if (q === undefined) return String(p.value);
      return t('einrichten.proposal.pair', { topic: say(topicOf(q), locale), value: answerWords(q, p.value, locale, t('einrichten.question.none')) });
    })
    .join(' · ');
  const title = t(proposals.length === 1 ? 'einrichten.proposal.one' : 'einrichten.proposal.many', { n: proposals.length });

  const decide = async (verb: 'approve_drafted_action' | 'reject_drafted_action') => {
    if (workspaceId === null) return;
    setBusy(true);
    setError(null);
    for (const p of proposals) {
      const { body } = await client.call(verb, { workspaceId, actionId: p.actionId, ...(verb === 'reject_drafted_action' ? { reason: t('einrichten.proposal.rejectReason') } : {}) });
      if (isErr(body)) {
        setError(body);
        break;
      }
    }
    setBusy(false);
    onChanged();
  };

  return (
    <section className="ein-proposal" aria-label={title}>
      <span className="ein-robot" aria-hidden="true">
        <RobotGlyph size={16} />
      </span>
      <p className="ein-proposal-text">
        {title}: {words}
      </p>
      <span className="ein-proposal-acts">
        <button type="button" className="btn btn--secondary btn--sm" disabled={busy} onClick={() => void decide('approve_drafted_action')}>
          {t('einrichten.proposal.confirm')}
        </button>
        <IconButton icon="reject" small context={title} disabled={busy} onClick={() => void decide('reject_drafted_action')} />
      </span>
      {error !== null ? <ErrorBanner error={error} /> : null}
    </section>
  );
}

/** The short topic of a question for the proposal line ("Mitarbeitende"), from the catalog's own topic words. */
function topicOf(q: QuestionView): { 'de-CH': string; en: string } {
  return TOPICS[q.key] ?? q.label;
}

const TOPICS: Readonly<Record<string, { 'de-CH': string; en: string }>> = {
  'setup.source': { 'de-CH': 'Start', en: 'Start' },
  'setup.history': { 'de-CH': 'Altdaten', en: 'History' },
  'setup.sells': { 'de-CH': 'Verkauf', en: 'Sales' },
  'setup.stock': { 'de-CH': 'Lager', en: 'Stock' },
  'setup.price_groups': { 'de-CH': 'Preisgruppen', en: 'Price groups' },
  'setup.time_billing': { 'de-CH': 'Zeit', en: 'Time' },
  'setup.channels': { 'de-CH': 'Verkaufswege', en: 'Channels' },
  'setup.currencies': { 'de-CH': 'Währungen', en: 'Currencies' },
  'setup.suppliers': { 'de-CH': 'Lieferanten', en: 'Suppliers' },
  'setup.purchase_orders': { 'de-CH': 'Bestellungen', en: 'Purchase orders' },
  'setup.staff': { 'de-CH': 'Mitarbeitende', en: 'Staff' },
  'setup.bookkeeper': { 'de-CH': 'Bücher', en: 'Books' },
  'setup.agent': { 'de-CH': 'KI-Agent', en: 'AI agent' },
  'setup.connect': { 'de-CH': 'Software', en: 'Software' },
  'setup.assets': { 'de-CH': 'Anlagen', en: 'Assets' },
  'setup.cost_centres': { 'de-CH': 'Kostenstellen', en: 'Cost centres' },
};

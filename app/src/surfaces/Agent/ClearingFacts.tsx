/**
 * A42 §18 on an agent's card: a changed clearing account is decided on how the books stand NOW, not as the agent saw them.
 * Two rows of the read-back, from `settlement_clearing_question` with the days the proposal gives: the last booking on the
 * old account, and what would be left on it. Nothing for any other proposal, and nothing when the question is refused.
 */
import { useEffect, useState } from 'react';

import { useWorkspaceId } from '../../app/workspace';
import { formatDate, formatMoney, useT } from '../../i18n';
import { isErr } from '../../lib/client';
import { useClient } from '../../lib/client-context';

interface Facts {
  currency: string;
  lastDay: string | null;
  left: { accountNumber: string; balanceMinor: number }[];
}

export function ClearingFacts({ tool, payload }: { tool: string; payload: Record<string, unknown> }) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [facts, setFacts] = useState<Facts | null>(null);
  const { system, processor, clearingAccountId, clearingFrom, clearingDays } = payload;
  const asks = workspaceId !== null && tool === 'set_settlement_template' && (clearingFrom !== undefined || clearingDays !== undefined);
  const days = JSON.stringify([clearingFrom ?? null, clearingDays ?? null]);
  useEffect(() => {
    if (!asks) return;
    let live = true;
    void client
      .call('settlement_clearing_question', { workspaceId, system, processor, clearingAccountId, ...(clearingFrom === undefined ? {} : { clearingFrom }), ...(clearingDays === undefined ? {} : { clearingDays }) })
      .then(({ body }) => {
        if (live && !isErr(body)) setFacts(body as unknown as Facts);
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, workspaceId, asks, system, processor, clearingAccountId, days]);
  if (facts === null) return null;
  return (
    <>
      {facts.lastDay !== null && (
        <div className="vorschlag-readback-row">
          <dt>{t('agent.line.clearingLast')}</dt>
          <dd>{formatDate(facts.lastDay)}</dd>
        </div>
      )}
      {facts.left.map((l) => (
        <div className="vorschlag-readback-row" key={l.accountNumber}>
          <dt>{t('agent.line.clearingLeft', { account: l.accountNumber })}</dt>
          <dd>{formatMoney(l.balanceMinor, facts.currency)}</dd>
        </div>
      ))}
    </>
  );
}

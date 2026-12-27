/**
 * The questions TILL answers itself about open items, told to the agent panel by the page that shows them: the Übersicht
 * («Was ist heute zu tun?», «Was ist überfällig?») and Offene Posten («Was ist überfällig?», «Wer schuldet am meisten?»).
 * The answers and their laws: `./answers.ts`.
 *
 * `opened`: the row that stands open, for «Was ist mit R-… passiert?» and «Welche Guthaben gibt es?».
 * `revenue`: the days of the open figure «Umsatz» of the Übersicht, for «Woraus entsteht der Umsatz?».
 * `openItems`: the person may read the open items, known from the page's own load. It decides only WHETHER a question is
 * offered; the answer reads again, and says a right that is gone meanwhile.
 */
import { useCallback, useMemo } from 'react';

import { useSearchParams } from 'react-router-dom';

import { UNREADABLE_ANSWER } from '../../../lib/client';
import { useAgentSource, type AgentAnswer, type AgentSource } from '../../../app/agent/store';
import { formatDate, useI18n } from '../../../i18n';
import { isIsoDate } from '../../Review/model';
import { useClient } from '../../../lib/client-context';
import { creditsAnswer, debtorsAnswer, happenedAnswer, overdueAnswer, revenueAnswer, todayAnswer, type OpenedRow } from './answers';

export type OpenQuestion = 'today' | 'overdue' | 'debtors';

export function useOpenItemsAgent(workspaceId: string | null, questions: readonly OpenQuestion[], opened: OpenedRow | null = null, revenue: { from: string; to: string } | null = null): void {
  const { t } = useI18n();
  const client = useClient();
  const offered = questions.join(' ');
  const documentId = opened?.documentId ?? null;
  const number = opened?.number ?? null;
  const customerId = opened?.customerId ?? null;
  const from = revenue?.from ?? null;
  const to = revenue?.to ?? null;
  // Offene Posten can stand on an earlier day (`asOf`); an answer is of today, and says so only there.
  const day = useSearchParams()[0].get('asOf');
  const said = useCallback(
    (id: string): Promise<AgentAnswer> => {
      const ws = workspaceId as string;
      const row: OpenedRow = { documentId, number, customerId };
      // About a row, but none is open: no figure may be said of it.
      if ((id === 'happened' && (documentId === null || number === null)) || (id === 'credits' && documentId === null && customerId === null) || (id === 'revenue' && (from === null || to === null))) return Promise.resolve({ ok: false, error: UNREADABLE_ANSWER });
      if (id === 'revenue') return revenueAnswer(client, ws, { from: from as string, to: to as string }, t);
      if (id === 'happened') return happenedAnswer(client, ws, row, t);
      if (id === 'credits') return creditsAnswer(client, ws, row, t);
      return id === 'today' ? todayAnswer(client, ws, t) : id === 'debtors' ? debtorsAnswer(client, ws, t) : overdueAnswer(client, ws, t);
    },
    [client, workspaceId, documentId, number, customerId, from, to, t],
  );
  const answer = useCallback(
    async (id: string): Promise<AgentAnswer> => {
      const got = await said(id);
      return got.ok && day !== null && isIsoDate(day) ? { ...got, rows: [...got.rows, { label: t('openAsk.otherDay', { date: formatDate(day) }) }] } : got;
    },
    [said, day, t],
  );
  const source = useMemo<AgentSource | null>(() => {
    const open = offered === '' ? [] : (offered.split(' ') as OpenQuestion[]);
    if (open.length === 0 || workspaceId === null) return null;
    // As on the picked page: first what can be asked about the opened row, then the page.
    const ofRow = [...(from !== null && to !== null ? ['revenue'] : []), ...(documentId !== null && number !== null ? ['happened'] : []), ...(documentId !== null || customerId !== null ? ['credits'] : [])];
    const ids = [...ofRow, ...open];
    return { questions: ids.map((id) => ({ id, label: t(`openAsk.q.${id}`, number === null ? {} : { number }), heard: t(`openAsk.k.${id}`), ...(ofRow.includes(id) ? { ofRow: true as const } : {}) })), suggested: ids, answer };
  }, [offered, workspaceId, documentId, number, customerId, from, to, answer, t]);
  useAgentSource(source);
}

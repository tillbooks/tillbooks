/**
 * D216 (`bank.proposal_precedence`, the engine's workspace setting, D172): when a Buchungsregel and the agent
 * propose different bookings for one bank line. `show_both` (the default) names both on the open line: the rule in
 * the rule field, the agent's as a line at the head of the legs. `rule_first` and `agent_first` show the leading
 * one alone, as before. What Buchen books is the line's current target in every case: this setting only SHOWS.
 * Read once per workspace; the default while unread or unreadable.
 */
import { useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useOptionalWorkspaceId } from '../../app/workspace';

export const PROPOSAL_PRECEDENCE_SETTING = 'bank.proposal_precedence';
export const PROPOSAL_PRECEDENCES = ['show_both', 'rule_first', 'agent_first'] as const;
export type ProposalPrecedence = (typeof PROPOSAL_PRECEDENCES)[number];

/** The stored value when it is one the setting knows, else the default `show_both`. */
export function proposalPrecedenceOf(body: unknown): ProposalPrecedence {
  const setting = body !== null && typeof body === 'object' ? (body as { setting?: unknown }).setting : undefined;
  const value = setting !== null && typeof setting === 'object' ? (setting as { value?: unknown }).value : undefined;
  return typeof value === 'string' && (PROPOSAL_PRECEDENCES as readonly string[]).includes(value) ? (value as ProposalPrecedence) : 'show_both';
}

export function useProposalPrecedence(): ProposalPrecedence {
  const client = useClient();
  const workspaceId = useOptionalWorkspaceId();
  const [state, setState] = useState<{ workspaceId: string | null; value: ProposalPrecedence }>({ workspaceId: null, value: 'show_both' });
  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void client.call('settings_get', { workspaceId, key: PROPOSAL_PRECEDENCE_SETTING }).then(
      ({ body }) => {
        if (live) setState({ workspaceId, value: isErr(body) ? 'show_both' : proposalPrecedenceOf(body) });
      },
      () => {
        if (live) setState({ workspaceId, value: 'show_both' });
      },
    );
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  return state.workspaceId === workspaceId ? state.value : 'show_both';
}

/**
 * kr-agent-coding (D237, US-A17.21): once a supplier is chosen on a NEW bill, the coding of that
 * supplier's last posted bill (`suggest_vendor_bill_coding`) is offered as a proposal line with one act,
 * "Übernehmen". It is never filled in silently (D152 rule 5: a suggestion is said as a line, never as a
 * value the person did not choose). No suggestion (a first bill, the setting off, an archived account)
 * shows nothing.
 */
import { useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useT } from '../../i18n';
import { parseSuggestion, type CodingSuggestion } from './kreditorenModel';

export interface CodingChipProps {
  workspaceId: string;
  vendorId: string;
  /** The account on the form now: a proposal it already matches is not repeated. */
  currentAccountId: string;
  onAccept: (suggestion: CodingSuggestion) => void;
}

export function CodingChip({ workspaceId, vendorId, currentAccountId, onAccept }: CodingChipProps) {
  const t = useT();
  const client = useClient();
  const [held, setHeld] = useState<{ vendorId: string; suggestion: CodingSuggestion | null } | null>(null);

  useEffect(() => {
    let live = true;
    void client.call('suggest_vendor_bill_coding', { workspaceId, vendorId }).then((response) => {
      if (live) setHeld({ vendorId, suggestion: isErr(response.body) ? null : parseSuggestion(response.body) });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, vendorId]);

  const suggestion = held !== null && held.vendorId === vendorId ? held.suggestion : null;
  if (suggestion === null || suggestion.expenseAccountId === currentAccountId) return null;
  const code = suggestion.taxCode === null || suggestion.taxCode === 'none' ? t('bills.noVat') : suggestion.taxCode;
  return (
    <p className="bill-proposal" role="status">
      <span>
        {t('bills.coding.proposal', { account: `${suggestion.expenseAccountNumber} ${suggestion.expenseAccountName}`, code })}
      </span>
      <button type="button" className="btn btn--ghost btn--sm" onClick={() => onAccept(suggestion)}>
        {t('bills.coding.accept')}
      </button>
    </p>
  );
}

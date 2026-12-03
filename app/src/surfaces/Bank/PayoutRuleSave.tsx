/**
 * D221: "Als Regel speichern" on a BOOKED processor payout line (Bank's details). A payout books with all its parts,
 * so its rule is the settlement source's payout rule (`set_bank_standard { outcome: 'payout', fromBankTxnId }`), never
 * a Buchungsregel with legs: later payouts of the source book with all their parts, the account changes this booking
 * made are kept per part kind, and the line is "sicher" under `bank.buchungsregel_mode`.
 *
 * Never a silent replace (critic D207 F3): the source's live payout rule is read first; one standing there is named
 * and the save waits for a second click, pinned to it (`expectSlotStandardId`). One key per click, reused by its retry.
 */
import { useState } from 'react';

import { useClient } from '../../lib/client-context';
import { useT } from '../../i18n';
import { readPayoutSlot, savePayoutRule, type PayoutRef } from '../Attention/payoutRule';
import { ruleRefusalText } from '../Attention/autoRule';

type Phase =
  | { kind: 'idle' }
  | { kind: 'busy' }
  | { kind: 'confirm'; existing: { id: string; name: string }; key: string }
  | { kind: 'done'; message: string }
  | { kind: 'failed'; message: string; key: string; pin: string | null };

export function PayoutRuleSave({ workspaceId, bankTxnId, source, disabled }: { workspaceId: string; bankTxnId: string; source: PayoutRef; disabled: boolean }) {
  const t = useT();
  const client = useClient();
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });

  const save = async (pin: string | null, key: string) => {
    setPhase({ kind: 'busy' });
    const out = await savePayoutRule(client, workspaceId, { bankTxnId, expectSlotStandardId: pin, idempotencyKey: key });
    if (out.kind === 'failed') setPhase({ kind: 'failed', message: t('bankInbox.rules.payout.failed', { reason: ruleRefusalText(t, out.refusal) }), key, pin });
    else setPhase({ kind: 'done', message: t(out.kind === 'unchanged' ? 'bankInbox.rules.payout.unchanged' : 'bankInbox.rules.payout.saved', { processor: source.processor }) });
  };

  const start = async () => {
    setPhase({ kind: 'busy' });
    const key = `d221-payout-rule:${bankTxnId}:${crypto.randomUUID()}`;
    const slot = await readPayoutSlot(client, workspaceId, source);
    if (!slot.ok) {
      setPhase({ kind: 'failed', message: t('attention.autoRule.slotUnread'), key, pin: null });
      return;
    }
    if (slot.existing !== null) setPhase({ kind: 'confirm', existing: slot.existing, key });
    else await save(null, key);
  };

  if (phase.kind === 'done') {
    return (
      <p className="bank-panel__line" role="status">
        {phase.message}
      </p>
    );
  }
  return (
    <p className="bank-panel__line">
      {phase.kind === 'confirm' ? (
        <>
          <span>{t('attention.autoRule.replaces', { name: phase.existing.name })}</span>{' '}
          <button type="button" className="btn btn--secondary btn--sm" disabled={disabled} onClick={() => void save(phase.existing.id, phase.key)}>
            {t('bankInbox.rules.saveFromBooked.action')}
          </button>{' '}
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => setPhase({ kind: 'idle' })}>
            {t('attention.autoRule.confirmNo')}
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            className="btn btn--ghost btn--sm bank-panel__save-rule"
            disabled={disabled || phase.kind === 'busy'}
            title={t('attention.autoRule.confirmPayout', { processor: source.processor })}
            onClick={() => (phase.kind === 'failed' ? void save(phase.pin, phase.key) : void start())}
          >
            {phase.kind === 'failed' ? t('attention.autoRule.retry') : t('bankInbox.rules.saveFromBooked.action')}
          </button>
          {phase.kind === 'failed' && (
            <>
              {' '}
              <span role="alert">{phase.message}</span>
            </>
          )}
        </>
      )}
    </p>
  );
}

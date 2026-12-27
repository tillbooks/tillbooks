/**
 * N04 (D183), a Buchungsregel's autopilot on its rule card: the chip ("Automatisch", "Pausiert: <Grund>",
 * "Gestoppt" while `rules.autobook` is off) and, in the editor, the switch "Künftig automatisch". The switch
 * is enabled only when the engine says the rule may be granted now (or when it is on, to switch it off);
 * otherwise the reason is on hover. Granting is a person's act (the engine refuses a governed seat), and
 * the ceiling it fixes is shown beside it. Reads `autobook_candidates`; writes `grant_rule_autobook`,
 * `revoke_rule_autobook` and, while the rule books, `set_rule_autobook_ceiling` (the pen beside its limit).
 */

import { useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { formatMoney, useT } from '../../i18n';
import { IconButton } from '../../components/IconButton';
import { useCan, CAP } from '../../lib/capabilities';
import { parseAmountMinor } from '../../lib/decimalInput';
import { minorToInput } from '../Payments/amount';
import type { AutobookCandidate, AutobookCandidatesOk } from '../../../../src/core/banking/autobook';
import { AskFirstQuestion } from './AskFirstQuestion';

export type { AutobookCandidate, AutobookCandidatesOk };

/** The chip of a rule's grant state, or null when it has none worth showing. */
export function RuleAutopilotChip({ candidate }: { candidate: AutobookCandidate | undefined }) {
  const t = useT();
  const grant = candidate?.grant ?? null;
  if (grant === null) return null;
  if (grant.state === 'active') return <span className="bank-rules__auto" data-state="active">{t('autobook.chip.active')}</span>;
  if (grant.state === 'stopped') return <span className="bank-rules__auto" data-state="stopped">{t('autobook.chip.stopped')}</span>;
  if (grant.state === 'suspended') {
    return (
      <span className="bank-rules__auto" data-state="suspended">
        {t('autobook.chip.paused', { reason: t(`autobook.suspended.${grant.suspendedReason ?? 'reopened'}`) })}
      </span>
    );
  }
  return null;
}

export interface RuleAutopilotSwitchProps {
  workspaceId: string;
  candidate: AutobookCandidate | undefined;
  offerAfter: number;
  onChanged: () => void;
}

/** The switch "Künftig automatisch" in the rule editor. */
export function RuleAutopilotSwitch({ workspaceId, candidate, offerAfter, onChanged }: RuleAutopilotSwitchProps) {
  const t = useT();
  const client = useClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (candidate === undefined) return null;
  const on = candidate.grant !== null && candidate.grant.state === 'active';
  // A41.7 (D184 point 6): the threshold is asked first; nothing is offered or granted before the answer.
  if (!on && candidate.asksThreshold === true) {
    return (
      <div className="bank-rules__autoswitch">
        <AskFirstQuestion
          workspaceId={workspaceId}
          settingKey="rules.autobook_offer_after"
          question={t('autobook.ask.question')}
          choices={[3, 5, 10].map((n) => ({ value: n, label: String(n) }))}
          preselect={offerAfter}
          saveLabel={t('autobook.ask.save')}
          failedLabel={t('autobook.switch.failed')}
          onAnswered={() => onChanged()}
        />
      </div>
    );
  }
  const hint = on
    ? null
    : !candidate.eligible
      ? t(`autobook.ineligible.${candidate.ineligibleReason ?? 'rule_invalid'}`)
      : !candidate.grantable
        ? candidate.cleanUses < offerAfter
          ? t('autobook.switch.notEarned', { uses: candidate.cleanUses, needed: offerAfter })
          : t('autobook.switch.notNow')
        : null;
  const enabled = on || candidate.grantable;
  const flip = async () => {
    setBusy(true);
    setError(null);
    const verb = on ? 'revoke_rule_autobook' : 'grant_rule_autobook';
    // Critic N04 F2: a grant carries the ceiling the switch showed; the engine refuses offer_stale when it moved.
    const preview = candidate.ceilingPreview;
    const shown =
      !on && preview !== null
        ? { offerFacts: { standardId: candidate.standardId, counterparty: candidate.counterparty, label: candidate.label, cleanUses: candidate.cleanUses, ceilingMinor: preview.amountMinor, currency: preview.currency } }
        : {};
    const { body } = await client.call(verb, { workspaceId, standardId: candidate.standardId, ...shown, idempotencyKey: crypto.randomUUID() });
    setBusy(false);
    if (isErr(body)) {
      setError(t('autobook.switch.failed'));
      return;
    }
    onChanged();
  };
  const ceiling = on && candidate.grant !== null ? { amountMinor: candidate.grant.ceilingMinor, currency: candidate.grant.currency } : candidate.ceilingPreview;
  return (
    <div className="bank-rules__autoswitch" title={hint ?? undefined}>
      <label className="bank-rules__autoswitch-label">
        <input type="checkbox" role="switch" checked={on} disabled={!enabled || busy} aria-describedby={`autobook-hint-${candidate.standardId}`} onChange={() => void flip()} />
        {t('autobook.switch.label')}
      </label>
      <div className="bank-rules__limit">
        <p id={`autobook-hint-${candidate.standardId}`} className="bank-rules__autoswitch-hint">
          {hint ?? (ceiling !== null ? t('autobook.switch.ceiling', { ceiling: formatMoney(ceiling.amountMinor, ceiling.currency), currency: ceiling.currency }) : '')}
        </p>
        {on && ceiling !== null && <RuleLimit workspaceId={workspaceId} standardId={candidate.standardId} ceiling={ceiling} onChanged={onChanged} />}
      </div>
      {error !== null && (
        <p className="bank-rules__autoswitch-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

/** The pen beside the limit of a rule that books on its own: a person types another amount, and the rule goes on with it. */
function RuleLimit({ workspaceId, standardId, ceiling, onChanged }: { workspaceId: string; standardId: string; ceiling: { amountMinor: number; currency: string }; onChanged: () => void }) {
  const t = useT();
  const client = useClient();
  const mayPost = useCan(CAP.post);
  const [typed, setTyped] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // One key for one amount, also when the answer got lost and the same amount is sent again.
  const sent = useRef({ minor: 0, key: '' });
  const name = t('autobook.limit.name');
  if (typed === null) return <IconButton icon="edit" small name={t('autobook.limit.change')} context="" disabled={!mayPost} onClick={() => setTyped(minorToInput(ceiling.amountMinor))} />;
  const close = () => {
    setTyped(null);
    setError(null);
  };
  const save = async () => {
    const minor = parseAmountMinor(typed);
    if (minor === null || minor <= 0) return setError(t('autobook.limit.invalid'));
    if (minor === ceiling.amountMinor) return close();
    if (sent.current.minor !== minor) sent.current = { minor, key: crypto.randomUUID() };
    setBusy(true);
    const { body } = await client.call('set_rule_autobook_ceiling', { workspaceId, standardId, ceilingMinor: minor, idempotencyKey: sent.current.key });
    setBusy(false);
    if (isErr(body)) {
      const earned = (body as { earnedMinor?: unknown }).earnedMinor;
      return setError(body.error === 'autobook_ceiling_above_earned' && typeof earned === 'number' ? t('autobook.limit.aboveEarned', { earned: formatMoney(earned, ceiling.currency) }) : t('autobook.switch.failed'));
    }
    sent.current = { minor: 0, key: '' };
    close();
    onChanged();
  };
  return (
    <>
      <input
        className="field t-num bank-rules__limit-field"
        inputMode="decimal"
        aria-label={`${name} (${ceiling.currency})`}
        aria-invalid={error !== null || undefined}
        value={typed}
        disabled={busy}
        autoFocus
        onChange={(e) => {
          setTyped(e.target.value);
          setError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            void save();
          } else if (e.key === 'Escape') {
            e.stopPropagation();
            close();
          }
        }}
      />
      <IconButton icon="done" small context={name} disabled={busy} onClick={() => void save()} />
      {error !== null && (
        <p className="bank-rules__autoswitch-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

/**
 * A41.3 re-cut v2: the lines a live rule would book but that wait for their receipt NOW (`autobook_digest`
 * `waitingForBeleg`, empty unless `rules.autobook_requires_beleg` is on), counted per rule. A refused read, or an
 * engine without the field, is "none".
 */
export async function readWaitingByRule(client: ReturnType<typeof useClient>, workspaceId: string): Promise<ReadonlyMap<string, number>> {
  const { body } = await client.call('autobook_digest', { workspaceId });
  const out = new Map<string, number>();
  if (isErr(body)) return out;
  const waiting = (body as unknown as { waitingForBeleg?: unknown }).waitingForBeleg;
  if (!Array.isArray(waiting)) return out;
  for (const w of waiting as unknown[]) {
    const id = typeof w === 'object' && w !== null ? (w as { standardId?: unknown }).standardId : undefined;
    if (typeof id === 'string') out.set(id, (out.get(id) ?? 0) + 1);
  }
  return out;
}

/** "2 Zeilen warten auf Beleg" on a rule's card, nothing at zero. */
export function RuleWaitingChip({ count }: { count: number }) {
  const t = useT();
  if (count <= 0) return null;
  return (
    <span className="bank-rules__auto" data-state="waiting">
      {t(`bankInbox.assign.waitingCount.${count === 1 ? 'one' : 'other'}`, { count })}
    </span>
  );
}

/** Read the candidates once per sheet read; null while loading or when the read is refused. */
export async function readCandidates(client: ReturnType<typeof useClient>, workspaceId: string): Promise<AutobookCandidatesOk | null> {
  const { body } = await client.call('autobook_candidates', { workspaceId });
  if (isErr(body)) return null;
  return body as unknown as AutobookCandidatesOk;
}

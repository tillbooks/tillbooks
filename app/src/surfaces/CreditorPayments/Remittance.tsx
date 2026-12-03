/**
 * D237 (kr-pay-remittance): the Zahlungsavis of a run, inside the run's row (layout A). One icon reads
 * `payment_batch_remittance`; each supplier's advice shows its total and the engine's text in the supplier's
 * language, with a copy icon to put it in a mail. Nothing is sent from here and nothing is written.
 */
import { useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useT, formatMoney } from '../../i18n';
import { IconButton } from '../../components/IconButton';
import { ErrorBanner, refusalText } from '../../components/states';

export interface Advice {
  vendorId: string;
  creditorName: string;
  currency: string;
  totalMinor: number;
  text: string;
}

export function parseAdvices(body: unknown): Advice[] | null {
  if (body === null || typeof body !== 'object') return null;
  const list = (body as { advices?: unknown }).advices;
  if (!Array.isArray(list)) return null;
  return list.flatMap((a) => {
    if (a === null || typeof a !== 'object') return [];
    const { vendorId, creditorName, currency, totalMinor, text } = a as Record<string, unknown>;
    return typeof vendorId === 'string' && typeof creditorName === 'string' && typeof currency === 'string' && typeof totalMinor === 'number' && typeof text === 'string'
      ? [{ vendorId, creditorName, currency, totalMinor, text }]
      : [];
  });
}

export function Remittance({ workspaceId, batchId }: { workspaceId: string; batchId: string }) {
  const t = useT();
  const client = useClient();
  const [advices, setAdvices] = useState<Advice[] | null>(null);
  const [failure, setFailure] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  const load = async () => {
    if (advices !== null) {
      setAdvices(null);
      return;
    }
    setBusy(true);
    setFailure(null);
    const response = await client.call('payment_batch_remittance', { workspaceId, batchId });
    setBusy(false);
    if (isErr(response.body)) {
      setFailure(response.body);
      return;
    }
    setAdvices(parseAdvices(response.body) ?? []);
  };

  const copy = async (advice: Advice) => {
    try {
      await navigator.clipboard.writeText(advice.text);
      setCopied(advice.vendorId);
    } catch {
      setCopied(null);
    }
  };

  return (
    <div className="pay-cp-remittance">
      <IconButton
        icon="share"
        small
        name={t('pay.remittance.open')}
        context={t('pay.remittance.context')}
        aria-pressed={advices !== null}
        disabled={busy}
        onClick={() => void load()}
      />
      {failure !== null && (
        <ErrorBanner error={failure} message={refusalText(t, failure, { fallbackText: t('pay.error.unmapped', { code: failure.error }) })} />
      )}
      {advices !== null && (
        <ul className="pay-cp-remittance-list" aria-label={t('pay.remittance.open')}>
          {advices.map((advice) => (
            <li key={advice.vendorId}>
              <div className="pay-cp-remittance-head">
                <span>{advice.creditorName}</span>
                <span className="t-money">{formatMoney(advice.totalMinor, advice.currency)}</span>
                <IconButton
                  icon="copy"
                  small
                  name={copied === advice.vendorId ? t('pay.remittance.copied') : t('pay.remittance.copy')}
                  context={advice.creditorName}
                  onClick={() => void copy(advice)}
                />
              </div>
              <pre className="pay-cp-remittance-text">{advice.text}</pre>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

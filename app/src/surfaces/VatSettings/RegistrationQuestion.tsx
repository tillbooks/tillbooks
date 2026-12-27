/**
 * A05 US-A05.8: the book has a VAT method, but nobody said whether the company is registered. The one question, with both
 * answers; the periods stay as they are until it is answered. «Registered» keeps the method, the timing and the approval that
 * stand. A Saldo method without a rate cannot be confirmed here: the panel below takes the rate, and its save is the same answer.
 */

import { useState } from 'react';
import { ErrorBanner } from '../../components/states';
import { useT } from '../../i18n';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCan } from '../../lib/capabilities';
import { useClient } from '../../lib/client-context';
import { MethodDayDialog, dayQuestionOf, type DayQuestion, type MethodDay } from './MethodDayDialog';
import { idemKey, type VatConfig } from './model';
import { taxedByFlatRate } from '../../../../src/core/vat/flatRate.js';

export function RegistrationQuestion({ workspaceId, config, onAnswered }: { workspaceId: string; config: VatConfig; onAnswered: () => void }) {
  const t = useT();
  const client = useClient();
  const canManageVat = useCan(CAP.manageVatConfig);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Err | null>(null);
  const saldo = taxedByFlatRate(config.method);

  const [ask, setAsk] = useState<DayQuestion | null>(null);

  async function answer(registered: boolean, day?: MethodDay) {
    setBusy(true);
    setError(null);
    const said = registered
      ? { method: config.method, timing: config.timing, registered, ...(saldo ? { saldoRates: config.saldoRates.map(({ rateBp }) => ({ rateBp })) } : {}) }
      : { method: 'none', timing: 'soll', registered };
    const { body } = await client.call('vat_configure', { workspaceId, ...said, ...day, idempotencyKey: idemKey('vat-registration') });
    setBusy(false);
    const question = isErr(body) && day === undefined ? dayQuestionOf(body) : null;
    setAsk(question);
    if (question !== null) return;
    if (isErr(body)) setError(body);
    else onAnswered();
  }

  return (
    <div className="panel vat-explainer" role="group" aria-labelledby="vat-registration-q">
      <h2 className="vat-explainer-title" id="vat-registration-q">
        {t('vat.registration.question')}
      </h2>
      {canManageVat && (
        <div className="vat-explainer-actions">
          <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => void answer(false)}>
            {t('vat.notLiable')}
          </button>
          {(!saldo || config.saldoRates.length > 0) && (
            <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void answer(true)}>
              {t('vat.registration.yes')}
            </button>
          )}
        </div>
      )}
      {ask !== null && <MethodDayDialog question={ask} busy={busy} onCancel={() => setAsk(null)} onAnswer={(day) => void answer(false, day)} />}
      {error !== null && <ErrorBanner error={error} />}
    </div>
  );
}

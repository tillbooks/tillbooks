/**
 * D237 (US-A18.16, kr-pay-pain002): "Statusbericht einlesen" beside the earlier runs. The bank's pain.002
 * answer to an uploaded file is picked here and read by the engine (`import_pain002` with
 * `contentBase64`): a rejected payment leaves its run (or the whole run is discarded, or a paid run's
 * payment is reversed), and the answer names, per bill, what happened and the bank's reason.
 *
 * The bank's reason arrives as an ISO 20022 status reason code (AC01, AM04, ...). The common ones read
 * in words; any other shows its code, which the bank's own documentation explains. A report read a
 * second time is refused `already_imported` and said so. One key per picked file (D153).
 */
import { useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useT } from '../../i18n';
import { FileDrop } from '../../components/FileDrop';
import { ErrorBanner, refusalText } from '../../components/states';
import type { BatchView } from './model';

/** The ISO 20022 status reason codes a Swiss bank commonly answers with, worded by the catalogue. */
const REASON_CODES: ReadonlySet<string> = new Set(['AC01', 'AC04', 'AC06', 'AG01', 'AM04', 'AM05', 'BE04', 'MS03', 'RC01', 'RR04', 'DUPL', 'FF01']);

const ACTIONS: ReadonlySet<string> = new Set(['taken_out_of_run', 'run_discarded', 'payment_reversed']);

export interface StatusAction {
  vendorBillId: string;
  action: string;
  reason: string | null;
}

export function parseStatusAnswer(body: unknown): { groupStatus: string | null; rejected: number; actions: StatusAction[] } | null {
  if (body === null || typeof body !== 'object') return null;
  const b = body as { groupStatus?: unknown; rejected?: unknown; actions?: unknown };
  if (typeof b.rejected !== 'number' || !Array.isArray(b.actions)) return null;
  const actions = b.actions.flatMap((a) => {
    if (a === null || typeof a !== 'object') return [];
    const { vendorBillId, action, reason } = a as Record<string, unknown>;
    return typeof vendorBillId === 'string' && typeof action === 'string'
      ? [{ vendorBillId, action, reason: typeof reason === 'string' ? reason : null }]
      : [];
  });
  return { groupStatus: typeof b.groupStatus === 'string' ? b.groupStatus : null, rejected: b.rejected, actions };
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('read_failed'));
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

export interface StatusReportProps {
  workspaceId: string;
  /** The runs on screen: a bill the answer names is shown by its supplier. */
  runs: readonly BatchView[];
  canPay: boolean;
  onImported: () => void;
}

export function StatusReport({ workspaceId, runs, canPay, onImported }: StatusReportProps) {
  const t = useT();
  const client = useClient();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Err | null>(null);
  const [answer, setAnswer] = useState<ReturnType<typeof parseStatusAnswer>>(null);

  const read = async (file: File) => {
    setBusy(true);
    setFailure(null);
    setAnswer(null);
    const contentBase64 = await fileToBase64(file);
    const response = await client.call('import_pain002', { workspaceId, contentBase64, idempotencyKey: crypto.randomUUID() });
    setBusy(false);
    if (isErr(response.body)) {
      setFailure(response.body);
      return;
    }
    setAnswer(parseStatusAnswer(response.body));
    onImported();
  };

  const vendorOf = (billId: string) => {
    for (const run of runs) {
      const item = run.items.find((i) => i.vendorBillId === billId);
      if (item !== undefined) return item.vendorName ?? billId;
    }
    return billId;
  };
  const reasonWords = (code: string | null) =>
    code === null ? '' : REASON_CODES.has(code) ? t(`pay.status2.reasons.${code}`, { code }) : t('pay.status2.reasonCode', { code });

  return (
    <div className="pay-cp-status-report">
      <FileDrop
        variant="button"
        accept=".xml,application/xml,text/xml"
        label={t('pay.status2.read')}
        disabled={busy || !canPay}
        onFiles={(files) => {
          const file = files[0];
          if (file !== undefined) void read(file);
        }}
      />
      {failure !== null && (
        <ErrorBanner
          error={failure}
          message={refusalText(t, failure, {
            keys: { already_imported: 'pay.status2.alreadyImported', not_found: 'pay.status2.notFound', invalid_input: 'pay.status2.notPain002' },
            fallbackText: t('pay.error.unmapped', { code: failure.error }),
          })}
        />
      )}
      {answer !== null && (
        <div className="pay-cp-status-answer" role="status">
          <p className="pay-cp-hint">
            {answer.rejected === 0 ? t('pay.status2.allAccepted') : t('pay.status2.rejected', { n: answer.rejected })}
          </p>
          {answer.actions.length > 0 && (
            <ul className="pay-cp-run-items" aria-label={t('pay.status2.actions')}>
              {answer.actions.map((a, index) => (
                <li key={`${a.vendorBillId}:${index}`}>
                  <span>{vendorOf(a.vendorBillId)}</span>
                  <span>{ACTIONS.has(a.action) ? t(`pay.status2.action.${a.action}`) : a.action}</span>
                  <span className="pay-cp-hint" title={a.reason ?? undefined}>
                    {reasonWords(a.reason)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

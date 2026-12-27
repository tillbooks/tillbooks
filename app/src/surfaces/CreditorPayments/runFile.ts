/** What the two tabs of the page share about a run's file: the words of a refusal, and whether the file may leave. */
import { isErr, type Err } from '../../lib/client';
import type { useClient } from '../../lib/client-context';
import { formatDate } from '../../i18n';
import { refusalText } from '../../components/states';
import type { BatchView } from './model';

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** The suppliers a `vendor_on_hold` names, each once. */
function heldNames(error: Err): string {
  const held = Array.isArray(error.held) ? (error.held as { vendorName?: unknown }[]) : [error as { vendorName?: unknown }];
  return [...new Set(held.map((h) => h.vendorName).filter((n): n is string => typeof n === 'string' && n !== ''))].join(', ');
}

/**
 * Every refusal of the run verbs in words (US-A18.8, US-A18.9, US-A18.11 to US-A18.13), through the
 * shared `refusalText`: the surface's own `pay.error.<code>` sentence with the engine's detail (the
 * date, the currencies, the next banking day), else the shared `errors.<code>`, else the code itself
 * in a neutral line, never a retry sentence for a refusal a retry will not change.
 */
export function payErrorMessage(t: Translate, error: Err): string {
  const day = (value: unknown) => (typeof value === 'string' ? formatDate(value) : '');
  // A48: the Skonto refusals carry their fix in `reason`, under the general `invalid_input`.
  const reason = typeof error.reason === 'string' ? error.reason : '';
  const skontoKey =
    error.error === 'invalid_input' && reason === 'skonto_above_terms'
      ? 'pay.skonto.aboveTerms'
      : error.error === 'invalid_input' && reason === 'skonto_needs_full_settlement'
        ? 'pay.skonto.needsFull'
        : undefined;
  return refusalText(t, error, {
    own: 'pay.error',
    ...(skontoKey === undefined ? {} : { keys: { invalid_input: skontoKey } }),
    params: {
      until: day(error.untilDate),
      date: day(error.executionDate),
      next: day(error.nextBankingDay),
      runCurrency: typeof error.runCurrency === 'string' ? error.runCurrency : '',
      accountCurrency: typeof error.accountCurrency === 'string' ? error.accountCurrency : '',
      vendor: heldNames(error),
    },
    fallbackText: t('pay.error.unmapped', { code: error.error }),
  });
}

/** Read again before a file leaves the page: it may go, the run no longer stands, or the refusal to show. */
export async function runFileState(
  client: ReturnType<typeof useClient>,
  workspaceId: string,
  batchId: string,
): Promise<{ kind: 'ok' } | { kind: 'gone' } | { kind: 'refused'; error: Err }> {
  const response = await client.call('get_payment_batch', { workspaceId, batchId });
  if (isErr(response.body)) return { kind: 'refused', error: response.body };
  const batch = response.body.batch as BatchView | undefined;
  if (batch?.status !== 'generated') return { kind: 'gone' };
  // US-A18.13: a hold set since the file was made. The engine refuses the file; the bytes on the page must not leave either.
  const held = batch.items.filter((it) => typeof it.vendorHold === 'string');
  return held.length === 0 ? { kind: 'ok' } : { kind: 'refused', error: { ok: false, error: 'vendor_on_hold', held } };
}

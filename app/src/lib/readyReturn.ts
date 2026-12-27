/**
 * A03 §3b: a write booked into a VAT return that is ready (`vat.ready_period_booking` = warn). Every answer of the engine returns
 * through `TillClient.call`, so an invoice, a payment and an entry are heard here alike; `ReadyReturnToast` in the Shell says it.
 */
export interface ReadyReturnNotice {
  period: string;
  by: 'exported' | 'handed_in';
}

const listeners = new Set<(notices: ReadyReturnNotice[]) => void>();

export function noteReadyReturn(body: unknown): void {
  const given = (body as { ok?: unknown; vatReturnReady?: unknown } | null | undefined)?.vatReturnReady;
  if (!Array.isArray(given)) return;
  const notices = given.filter((n): n is ReadyReturnNotice => typeof n?.period === 'string' && (n.by === 'exported' || n.by === 'handed_in'));
  if (notices.length > 0) for (const l of [...listeners]) l(notices);
}

export function onReadyReturn(listener: (notices: ReadyReturnNotice[]) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

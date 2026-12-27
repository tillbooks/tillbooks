/**
 * US-A18.25, «In the bar» (the owner's pick of 25.12.2026): what the open credit notes of the ticked bills settle, beside the
 * total, before anything is written. The figures are the engine's own (`preview_payment_batch`): the total, less the
 * credits, is what is transferred. A click on the credits says which one settles which bill, and what stays open of it.
 */
import { useEffect, useId, useRef, useState } from 'react';

import { FloatingCard } from '../../components/FloatingCard';
import { ChevronDownGlyph, ClockGlyph, CompareGlyph } from '../../components/icons';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useT, formatMoney } from '../../i18n';
import { asArray } from './model';

export interface RunPreview {
  currency: string;
  selectedMinor: number;
  setOffMinor: number;
  transferMinor: number;
  /** The credits cover every bill: the run is settled without a transfer. */
  coversAll: boolean;
  setOffs: { vendorCreditId: string; vendorBillId: string; amountMinor: number; vendorName: string | null; billReference: string | null; creditReference: string | null; creditDate: string }[];
  creditsLeft: { vendorCreditId: string; creditReference: string | null; openMinor: number }[];
}

function previewOf(body: Record<string, unknown>): RunPreview | null {
  const { currency, selectedMinor, setOffMinor, transferMinor } = body;
  if (typeof currency !== 'string' || typeof selectedMinor !== 'number' || typeof setOffMinor !== 'number' || typeof transferMinor !== 'number') return null;
  // Nothing is set off: the bar stays the one of a run without credits.
  if (setOffMinor === 0) return null;
  return { currency, selectedMinor, setOffMinor, transferMinor, coversAll: body.coversAll === true, setOffs: asArray(body.setOffs), creditsLeft: asArray(body.creditsLeft) };
}

/**
 * The engine's answer for what is ticked now, or null. `reading`: the figures shown are still those of the selection before,
 * so they agree with each other and nothing is settled from them. `again` reads the same selection anew. `seen` is the
 * engine's receipt for the answer on screen (`previewSha256`): the run sends it back and is refused when anything moved.
 */
export function useRunPreview(workspaceId: string | null, input: Record<string, unknown> | null, again: unknown): { preview: RunPreview | null; reading: boolean; seen: string | null } {
  const client = useClient();
  const asked = input === null ? null : JSON.stringify(input);
  const [answer, setAnswer] = useState<{ asked: string; again: unknown; preview: RunPreview | null; seen: string | null } | null>(null);
  useEffect(() => {
    if (workspaceId === null || asked === null) {
      setAnswer(null);
      return undefined;
    }
    let live = true;
    const none = { asked, again, preview: null, seen: null };
    void client
      .call('preview_payment_batch', { workspaceId, ...(JSON.parse(asked) as Record<string, unknown>) })
      .then((response) => {
        // A bill no run takes is refused here too: the bar says nothing of credits, and the run names the refusal.
        if (!live) return;
        if (isErr(response.body)) return setAnswer(none);
        const sha = (response.body as { previewSha256?: unknown }).previewSha256;
        setAnswer({ asked, again, preview: previewOf(response.body), seen: typeof sha === 'string' ? sha : null });
      })
      // No answer at all: the bar is the one without credits, and the run judges by itself.
      .catch(() => {
        if (live) setAnswer(none);
      });
    return () => {
      live = false;
    };
  }, [client, workspaceId, asked, again]);
  if (asked === null) return { preview: null, reading: false, seen: null };
  // Until the answer for what is ticked now is in, nothing is made: the first reading counts like every later one.
  if (answer === null) return { preview: null, reading: true, seen: null };
  const current = answer.asked === asked && answer.again === again;
  return { preview: answer.preview, reading: !current, seen: current ? answer.seen : null };
}

/** «Gutschriften −1'588.95» with its card: one line per credit and bill, then what stays open. */
export function CreditsFigure({ preview }: { preview: RunPreview }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const labelId = useId();
  const cardId = useId();
  const money = (minor: number) => formatMoney(minor, preview.currency);
  return (
    <div className="pay-cp-total">
      <span id={labelId}>{t('pay.credits.title')}</span>
      <button
        ref={anchorRef}
        type="button"
        className="btn btn--ghost pay-cp-credits"
        aria-label={`${t('pay.credits.title')} ${money(-preview.setOffMinor)}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? cardId : undefined}
        onClick={() => setOpen((was) => !was)}
      >
        <span className="t-money">{money(-preview.setOffMinor)}</span>
        <ChevronDownGlyph size={16} />
      </button>
      <FloatingCard
        open={open}
        anchorRef={anchorRef}
        align="end"
        dialog
        follow
        id={cardId}
        aria-labelledby={labelId}
        className="pay-cp-credits-card"
        onDismiss={() => setOpen(false)}
        onLeave={(by) => {
          setOpen(false);
          if (by === 'escape') anchorRef.current?.focus();
        }}
      >
        <ul className="pay-cp-credits-list">
          {preview.setOffs.map((s) => (
            <li key={`${s.vendorCreditId} ${s.vendorBillId}`}>
              <CompareGlyph size={16} />
              <span>
                {s.vendorName ?? ''}{' '}
                <span className="pay-cp-dim">
                  {t('pay.credits.on', { credit: s.creditReference ?? t('pay.credits.noNumber'), bill: s.billReference ?? t('pay.credits.billNoNumber') })}
                </span>
              </span>
              <span className="t-money">{money(s.amountMinor)}</span>
            </li>
          ))}
          {preview.creditsLeft.map((c) => (
            <li key={c.vendorCreditId} className="pay-cp-dim">
              <ClockGlyph size={16} />
              <span>{t('pay.credits.left', { credit: c.creditReference ?? t('pay.credits.noNumber') })}</span>
              <span className="t-money">{money(c.openMinor)}</span>
            </li>
          ))}
        </ul>
      </FloatingCard>
    </div>
  );
}

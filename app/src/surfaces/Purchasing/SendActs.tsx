/**
 * D352 (US-D02.84), the owner's pick «Said beforehand» (24.12.2026): while the company stops orders below the supplier's
 * minimum (`purchasing.minimum_order` = `refuse` or `refuse_reason`), the button of such a draft says so before it is
 * pressed: «Trotzdem senden», with «Ergänzen» beside it. One press sends. The reason is asked only under `refuse_reason`.
 * The engine is the gate; a refusal nobody foresaw offers the same two ways on.
 */
import { useLayoutEffect, useRef, useState } from 'react';

import { useT } from '../../i18n';
import { Field } from '../../components/Field';
import type { Err } from '../../lib/client';
import type { Advice } from './OrderAdvice';

export interface MinimumStop {
  /** The company asks why (`refuse_reason`). */
  asksReason: boolean;
}

/** `unknown`: the company stops such orders and TILL is still reading whether this one is below. */
export type StopState = MinimumStop | 'unknown' | null;

/** What a person says when they send it anyway. */
export interface SendAnyway {
  belowMinimum: true;
  overrideReason?: string;
}

const SETTING = 'purchasing.minimum_order';

/**
 * Whether this draft is stopped by the supplier's minimum: the advice says it is not at it for certain, or the engine refused
 * it. The refusal counts whatever mode was read before: somebody may have changed the setting since.
 */
export function minimumStopOf(mode: unknown, advice: Advice | null, poId: string, refused: Err | null): StopState {
  const no = refused as (Err & { poId?: unknown; setting?: unknown }) | null;
  if (no !== null && no.poId === poId && no.setting === SETTING) {
    if (no.error === 'reason_required') return { asksReason: true };
    if (no.error === 'below_supplier_minimum') return { asksReason: mode === 'refuse_reason' };
  }
  if (mode !== 'refuse' && mode !== 'refuse_reason') return null;
  if (advice === null) return 'unknown';
  const m = advice.minimum;
  return m !== null && (m.below === true || m.reason === 'other_currency') ? { asksReason: mode === 'refuse_reason' } : null;
}

/** The send comes up where another button stood («Speichern», «Bestellung senden»): the second press of a double click is not a word about it. */
const SETTLE_MS = 600;

export interface SendActsProps {
  stop: StopState;
  onSend: (anyway?: SendAnyway) => void;
  /** Opens the draft to add something. */
  onEdit: () => void;
  /** In the panel under a row: small, and no act leads there. */
  inPanel?: boolean;
}

export function SendActs({ stop, onSend, onEdit, inPanel = false }: SendActsProps) {
  const t = useT();
  const [reason, setReason] = useState('');
  const stopped = stop !== null && stop !== 'unknown';
  const since = useRef(0);
  useLayoutEffect(() => {
    since.current = Date.now();
  }, [stopped]);
  const settled = (): boolean => Date.now() - since.current >= SETTLE_MS;
  const act = inPanel ? 'btn btn--secondary btn--sm' : 'btn btn--primary';
  if (stop === null || stop === 'unknown') {
    return (
      <button type="button" className={act} disabled={stop === 'unknown'} title={stop === 'unknown' ? t('po.minimum.reading') : undefined} onClick={() => { if (settled()) onSend(); }}>
        {t('po.action.send')}
      </button>
    );
  }
  const missing = stop.asksReason && reason.trim() === '';
  return (
    <>
      {stop.asksReason && (
        <div className="po-send__reason">
          <Field label={t('po.d236.field.reason')} size="full">
            <input className="field" type="text" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
        </div>
      )}
      <button type="button" className={inPanel ? 'btn btn--secondary btn--sm' : 'btn btn--secondary'} onClick={onEdit}>
        {t('po.minimum.add')}
      </button>
      <button
        type="button"
        className={act}
        disabled={missing}
        title={missing ? t('po.minimum.reasonMissing') : undefined}
        onClick={() => {
          if (settled()) onSend({ belowMinimum: true, ...(stop.asksReason ? { overrideReason: reason.trim() } : {}) });
        }}
      >
        {t('po.minimum.sendAnyway')}
      </button>
    </>
  );
}

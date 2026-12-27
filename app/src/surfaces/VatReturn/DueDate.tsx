/**
 * The period's due date in the head (r-due-date, r-due-extend, r-interest-hint; round 4, D272).
 *
 * The date in force leads: the recorded ESTV extension of the FILING when there is one, otherwise the statutory
 * date (`vat_periods.filingDueDate`, derived when read). Its state is one glyph (warn when overdue), and on hover the
 * one fact the owner asked for: from when default interest runs (always the statutory date, Art. 87 MWSTG).
 *
 * The extension ("Change it where you see it", DESIGN.md): the calendar icon beside the date opens a popover BELOW
 * it with ONE date field and the statutory date as one line. It saves on change through `vat_due_extend`, closes,
 * and shows a toast with Rückgängig; clearing the field removes the extension. No Speichern, no edit mode and no
 * reason field (D204, round 4). Without `vat_file` or on a filed period there is no icon. TILL files nothing: this
 * records what the ESTV granted.
 */

import { useEffect, useRef, useState } from 'react';

import { useT, formatDate } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { FloatingCard } from '../../components/FloatingCard';
import { Tooltip } from '../../components/Tooltip';
import { IconButton } from '../../components/IconButton';
import { DateField } from '../../components/DateField';
import { refusalText } from '../../components/states';
import { CalendarGlyph } from '../../components/icons';
import { WarnGlyph } from './glyphs';
import { dueRelation } from './StateWord';
import type { VatPeriod } from './model';

export interface DueDateProps {
  workspaceId: string;
  period: VatPeriod;
  canExtend: boolean;
  onChanged: () => void;
  /** The one-line head beside the open panel: the date and its glyph only. */
  compact?: boolean;
}

const TOAST_MS = 8000;

let keySeq = 0;
const newKey = (label: string) => `vat_due_extend:${label}:${Date.now().toString(36)}-${(keySeq += 1)}`;

export function DueDate({ workspaceId, period, canExtend, onChanged, compact = false }: DueDateProps) {
  const t = useT();
  const client = useClient();
  const current = period.extension?.extendedUntil ?? null;
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ words: string; undo: (() => void) | null } | null>(null);
  const pending = useRef(false);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const iconRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (toast === null) return undefined;
    const id = window.setTimeout(() => setToast(null), TOAST_MS);
    return () => window.clearTimeout(id);
  }, [toast]);

  useEffect(() => {
    if (!open) return undefined;
    const onDocument = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      // The field's own calendar is portaled to the body: a click in it belongs to this popover.
      if (target.closest('.date-calendar') !== null) return;
      // The popover is in the overlay layer, outside the wrapper in the DOM: a press inside it is not outside.
      if (wrapRef.current !== null && !wrapRef.current.contains(target) && popRef.current?.contains(target) !== true) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setOpen(false);
    };
    document.addEventListener('mousedown', onDocument);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocument);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // The popover hangs below the icon; wherever the pane is narrower, the shared hook moves it back inside.

  // A filed period waits for nothing any more, except the payment the card still asks about («Bezahlt?», pick C of 23.12.2026).
  if (period.statutoryDueDate === null || (period.filed && period.payment?.asks !== true)) return null;
  const statutory = period.statutoryDueDate;
  // An extension is one of the filing: what is left to pay was due on the statutory day.
  const inForce = period.filed ? statutory : (period.filingDueDate ?? current ?? statutory);
  const hint = !period.filed && current !== null && current > statutory
    ? t('vat.return.due.extendedHint', { date: formatDate(statutory) })
    : t('vat.return.due.interest', { date: formatDate(period.interestFrom ?? statutory) });
  const overdue = !period.filed && period.dueState === 'overdue';
  const editable = canExtend && !period.filed && !compact;

  /** One write: a date sets or changes the extension, null removes it. Returns true when it landed. */
  const send = async (until: string | null): Promise<boolean> => {
    if (pending.current) return false;
    pending.current = true;
    setError(null);
    const { body } = await client.call('vat_due_extend', {
      workspaceId,
      period: period.label,
      ...(until === null ? { remove: true } : { extendedUntil: until }),
      idempotencyKey: newKey(period.label),
    });
    pending.current = false;
    if (isErr(body)) {
      const code = (body as { error?: unknown }).error;
      setError(code === 'extension_not_later' || code === 'period_filed' ? code : 'failed');
      return false;
    }
    onChanged();
    return true;
  };

  const change = async (next: string | null) => {
    if (next === current) return;
    if (next !== null && next <= statutory) {
      setError('extension_not_later');
      return;
    }
    if (next === null && current === null) return;
    const before = current;
    if (await send(next)) {
      setOpen(false);
      setToast({
        words: next === null ? t('vat.return.due.removed', { date: formatDate(statutory) }) : t('vat.return.due.savedUntil', { date: formatDate(next) }),
        undo: () => void send(before).then(() => setToast(null)),
      });
    }
  };

  return (
    <span ref={wrapRef} className={overdue ? 'vr-due vr-due--overdue' : 'vr-due'} data-due-state={period.dueState ?? 'none'}>
      <Tooltip content={hint}>
        <span className="vr-due-date" tabIndex={0}>
          {overdue ? <WarnGlyph className="vr-due-glyph" aria-hidden="true" /> : <CalendarGlyph className="vr-due-glyph" size={16} />}
          {compact
            ? formatDate(inForce)
            : current !== null && current > statutory
              ? t('vat.return.due.shifted', { date: formatDate(statutory), until: formatDate(inForce) })
              : t('vat.return.due.on', { date: formatDate(statutory) })}
        </span>
      </Tooltip>
      {!compact && !period.filed && <span className="vr-due-rel">{dueRelation(t, inForce)}</span>}
      {editable && (
        <span ref={iconRef} className="vr-due-more">
        <IconButton
          icon="calendar"
          small
          name={t('vat.return.due.extendLabel', { period: period.label })}
          context={t('vat.return.due.statutory', { date: formatDate(statutory) })}
          aria-expanded={open}
          aria-haspopup="dialog"
          onClick={() => {
            setError(null);
            setOpen((o) => !o);
          }}
        />
        </span>
      )}
      <FloatingCard open={open} anchorRef={iconRef} cardRef={popRef} align="start" follow onDismiss={() => setOpen(false)} className="vr-due-pop panel" role="group" aria-label={t('vat.return.due.extendLabel', { period: period.label })}>
          <label className="vr-due-pop-field">
            <span>{t('vat.return.due.until')}</span>
            <DateField
              className="vr-due-field"
              value={current}
              onChange={(next) => void change(next)}
              ariaLabel={t('vat.return.due.until')}
              min={statutory}
              invalid={error === 'extension_not_later'}
            />
          </label>
          <span className="vr-due-statutory">{t('vat.return.due.statutory', { date: formatDate(statutory) })}</span>
          {error !== null && (
            <span className="vr-due-error" role="alert">
              {refusalText(t, error, { own: 'vat.return.due.error', fallback: 'vat.return.due.error.failed' })}
            </span>
          )}
      </FloatingCard>
      {toast !== null && (
        <span className="vr-due-toast" role="status">
          {toast.words}
          {toast.undo !== null && (
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => toast.undo?.()}>
              {t('vat.return.due.undo')}
            </button>
          )}
        </span>
      )}
    </span>
  );
}

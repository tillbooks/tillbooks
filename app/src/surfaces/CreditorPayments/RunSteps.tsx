/**
 * US-A18.26, «A step of the run» (the owner's pick of 25.12.2026): an opened run shows its steps, each with its own act: the
 * file, the advice to the suppliers whose credit was set off, and paid. A run without set-offs has no advice step; a run its
 * credits settled whole has no file and no payment. TILL sends nothing: a person copies the text and states that it went out.
 */
import { useEffect, useState, type ReactNode } from 'react';

import { CopyButton } from '../../components/CopyButton';
import { IconButton } from '../../components/IconButton';
import { MailGlyph } from '../../components/icons/marks';
import { ClockGlyph, StatusSuccessGlyph, VOCABULARY } from '../../components/icons';
import { ErrorBanner, refusalText } from '../../components/states';
import { Tooltip } from '../../components/Tooltip';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useMemberNames } from '../../lib/useMemberNames';
import { bookDayOf } from '../../lib/bookDay';
import { useT, formatDate, formatMoney } from '../../i18n';
import { batchCurrency, tellSuppliers, type BatchView } from './model';
import { parseAdvices, type Advice } from './Remittance';

const Done = VOCABULARY.done.glyph;

/** `done` is green, `wait` is amber (a person has something to do), `later` waits for the step before it. */
export type StepState = 'done' | 'wait' | 'later';

export function RunStep({ name, state, mail = false, date, dateTip, tools, children }: { name: string; state: StepState; mail?: boolean; date?: string | null; dateTip?: string; tools?: ReactNode; children?: ReactNode }) {
  const Glyph = state === 'done' ? StatusSuccessGlyph : mail ? MailGlyph : ClockGlyph;
  const day = date == null ? null : <span className="pay-cp-dim t-num pay-cp-step-day">{formatDate(date)}</span>;
  return (
    <li className="pay-cp-step" data-state={state}>
      <div className="pay-cp-step-head">
        <Glyph size={16} className="pay-cp-step-glyph" />
        <span className="pay-cp-step-name">{name}</span>
        {dateTip === undefined || day === null ? (
          day
        ) : (
          <Tooltip content={dateTip}>
            <span tabIndex={0}>{day}</span>
          </Tooltip>
        )}
        <span className="pay-cp-step-tools">{tools}</span>
      </div>
      {children !== undefined && children !== null && children !== false && <div className="pay-cp-step-body">{children}</div>}
    </li>
  );
}

/** One line per supplier with what was set off, the text behind the name, and the one act: it went out, or it did not. */
export function AdviceStep({ workspaceId, run, ready, disabled, why, onTell }: { workspaceId: string; run: BatchView; ready: boolean; disabled: boolean; why: string; onTell: (sent: boolean) => void }) {
  const t = useT();
  const client = useClient();
  const names = useMemberNames();
  const [advices, setAdvices] = useState<Advice[]>([]);
  const [failure, setFailure] = useState<Err | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const suppliers = tellSuppliers(run);
  const currency = batchCurrency(run) ?? '';
  // What the texts are made of: a set-off taken back since changes them.
  const stand = suppliers.map((s) => `${s.vendorId} ${s.amountMinor}`).join('|');

  useEffect(() => {
    if (!ready) return undefined;
    let live = true;
    void client.call('payment_batch_remittance', { workspaceId, batchId: run.id }).then((response) => {
      if (!live) return;
      setFailure(isErr(response.body) ? response.body : null);
      setAdvices(isErr(response.body) ? [] : (parseAdvices(response.body) ?? []));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, run.id, run.status, ready, stand]);

  const sentAt = run.advice?.sentAt ?? null;
  const told = run.advice != null && !run.advice.toSend;
  const day = sentAt === null ? null : bookDayOf(sentAt);
  return (
    <RunStep
      name={t('pay.steps.advice')}
      mail
      state={told ? 'done' : ready ? 'wait' : 'later'}
      date={told ? day : null}
      {...(told && day !== null ? { dateTip: t('pay.advice.toldBy', { date: formatDate(day), who: run.advice?.sentBy == null ? '' : names.resolve(run.advice.sentBy).label }).replace(/, $/, '') } : {})}
      tools={
        told && (
          <IconButton icon="undo" small name={t('pay.advice.reopen')} context={disabled ? why : ''} disabled={disabled} onClick={() => onTell(false)} />
        )
      }
    >
      {ready && (
        <>
          <ul className="pay-cp-advice" aria-label={t('pay.steps.advice')}>
            {suppliers.map((s) => {
              const advice = advices.find((a) => a.vendorId === s.vendorId);
              const shown = open === s.vendorId && advice !== undefined;
              return (
                <li key={s.vendorId}>
                  {told ? <Done size={16} className="pay-cp-told" /> : <MailGlyph size={16} className="pay-cp-dim" />}
                  <button type="button" className="pay-cp-advice-name" aria-expanded={shown} disabled={advice === undefined} onClick={() => setOpen(shown ? null : s.vendorId)}>
                    {s.vendorName}
                  </button>
                  <span className="t-money">{formatMoney(s.amountMinor, currency)}</span>
                  {advice === undefined ? <span /> : <CopyButton icon value={advice.text} label={t('pay.remittance.copy')} context={s.vendorName} />}
                  {shown && <p className="pay-cp-advice-text">{advice.text}</p>}
                </li>
              );
            })}
          </ul>
          {failure !== null && <ErrorBanner error={failure} message={refusalText(t, failure, { fallbackText: t('pay.error.unmapped', { code: failure.error }) })} />}
          {!told && (
            <button type="button" className="btn btn--secondary" disabled={disabled} title={disabled ? why : undefined} onClick={() => onTell(true)}>
              {t('pay.advice.sent')}
            </button>
          )}
        </>
      )}
    </RunStep>
  );
}

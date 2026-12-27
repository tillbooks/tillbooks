/**
 * US-A07.18 (`vat-freq`): how often the ESTV lets this company file. A row says what is in force and what comes next; its
 * dialog records what was granted. TILL refuses only what would leave a day without a return, or in two of them
 * (`src/core/vat/filingRhythm.ts`): the engine names the days a rhythm can start on, and the change that takes one back exactly.
 */
import { useCallback, useId, useState, type ReactNode } from 'react';

import { CAP, useCan } from '../../lib/capabilities';
import { isErr, type Err, type TillClient } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { bookToday } from '../../lib/bookDay';
import { formatDate, useT } from '../../i18n';
import { Field } from '../../components/Field';
import { IconButton } from '../../components/IconButton';
import { Modal } from '../../components/Modal';
import { Select } from '../../components/Select';
import { Tooltip } from '../../components/Tooltip';
import { ErrorBanner } from '../../components/states';
import { AlertGlyph } from '../../components/states/glyphs';
import { refusalText } from '../../components/states/refusalText';
import { firstInvalidOrField } from '../../components/useFocusTrap';
import { periodTitle } from '../../lib/vatPeriodLabel';
import { DecisionToast, type ToastState } from '../Agent/DecisionToast';
import { idemKey, readConfig, type Filing, type FilingRhythm as Rhythm, type VatMethod } from './model';
import { taxedByFlatRate } from '../../../../src/core/vat/flatRate.js';

interface Change {
  rhythm: Rhythm;
  validFrom: string;
  /** The recorded change whose place this one takes. */
  replaces?: string;
}

/** The filed period a `period_filed` names, as the Studio writes it. */
const filedPeriodOf = (error: Err): string => periodTitle(String((error as unknown as { period?: string }).period ?? ''));

/** Monthly is no Saldo return (eCH-0217 Kap. 7.3), so it is not offered there. */
function rhythmsOf(method: VatMethod): Rhythm[] {
  return taxedByFlatRate(method) ? ['statutory', 'annual'] : ['statutory', 'monthly', 'annual'];
}

/** The method names the rhythm of the law. A monthly grant says nothing under Saldo, which files its halves (as in the engine). */
function useRhythmName(method: VatMethod): (rhythm: Rhythm) => string {
  const t = useT();
  return (rhythm) => t(`vat.rhythm.${taxedByFlatRate(method) && rhythm !== 'annual' ? 'halfYearly' : rhythm}`);
}

/** `method` is the stored one, `initial` what the page read; after its own save the row reads again. */
export function FilingRhythm({ workspaceId, method, initial, info }: { workspaceId: string; method: VatMethod; initial: Filing; info: ReactNode }) {
  const t = useT();
  const client = useClient();
  const mayChange = useCan(CAP.manageVatConfig);
  const [filing, setFiling] = useState<Filing>(initial);
  const [open, setOpen] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);
  const closeToast = useCallback(() => setToast(null), []);
  const name = useRhythmName(method);

  const record = (change: Change) => client.call('vat_filing_rhythm_set', { workspaceId, ...change, idempotencyKey: idemKey('vat-rhythm') });

  const read = async () => {
    const resp = await client.call('vat_config', { workspaceId });
    if (!isErr(resp.body)) setFiling(readConfig(resp.body).filing);
  };

  const words = (change: { rhythm: Rhythm; validFrom: string }) => t('vat.rhythm.from', { rhythm: name(change.rhythm), date: formatDate(change.validFrom) });

  const say = (made: Change, back: Change | null) =>
    setToast((last) => ({
      id: (last?.id ?? 0) + 1,
      tone: 'success',
      message: words(made),
      ...(back === null ? {} : { undo: { label: t('vat.code.paper.undo'), run: () => void undo(back) } }),
    }));

  async function undo(back: Change) {
    const resp = await record(back);
    if (isErr(resp.body)) {
      const message = resp.body.error === 'period_filed' ? t('vat.rhythm.stays', { period: filedPeriodOf(resp.body) }) : refusalText(t, resp.body);
      setToast((last) => ({ id: (last?.id ?? 0) + 1, tone: 'warn', message }));
      return;
    }
    await read();
    say(back, null);
  }

  return (
    <div className="vat-choice">
      <div className="vat-choice-head">
        <span className="vat-choice-label">{t('vat.rhythm.label')}</span>
        {info}
      </div>
      <p className="vat-rhythm">
        <span>{name(filing.now.rhythm)}</span>
        {filing.coming.map((change) => (
          <span key={change.validFrom} className="vat-rhythm-next">{`· ${words(change)}`}</span>
        ))}
        {mayChange && <IconButton icon="edit" small context={t('vat.rhythm.label')} onClick={() => setOpen(true)} />}
      </p>
      {open && (
        <RhythmDialog
          method={method}
          filing={filing}
          onClose={() => setOpen(false)}
          record={record}
          onSaved={(made, back) => {
            setOpen(false);
            say(made, back);
            void read();
          }}
        />
      )}
      <DecisionToast toast={toast} onDone={closeToast} />
    </div>
  );
}

function RhythmDialog({ method, filing, record, onClose, onSaved }: { method: VatMethod; filing: Filing; record: (change: Change) => ReturnType<TillClient['call']>; onClose: () => void; onSaved: (made: Change, back: Change | null) => void }) {
  const t = useT();
  const id = useId();
  const name = useRhythmName(method);
  const today = bookToday();
  // The first day that is still ahead is the likely one; what was granted earlier stands above it in the list.
  const ahead = (rhythm: Rhythm): string => {
    const days = filing.starts[rhythm];
    return days.find((d) => d > today) ?? days[days.length - 1] ?? '';
  };
  const [next] = filing.coming;
  const known = next?.rhythm ?? filing.now.rhythm;
  const shown = rhythmsOf(method).includes(known) ? known : 'statutory';
  const [rhythm, setRhythm] = useState<Rhythm>(shown);
  const [day, setDay] = useState(next?.validFrom ?? ahead(shown));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Err | null>(null);

  const days = filing.starts[rhythm];
  const wrongDay = error?.error === 'period_filed';
  // What already stands is nothing to save.
  const stands =
    next === undefined
      ? rhythm === filing.now.rhythm && (filing.now.validFrom === null || day >= filing.now.validFrom)
      : rhythm === next.rhythm && day === next.validFrom;

  async function save() {
    setBusy(true);
    setError(null);
    const change: Change = { rhythm, validFrom: day, ...(next === undefined ? {} : { replaces: next.validFrom }) };
    const resp = await record(change);
    setBusy(false);
    if (isErr(resp.body)) setError(resp.body);
    else if ((resp.body as unknown as { changed?: boolean }).changed === false) onClose();
    else onSaved(change, (resp.body as unknown as { undo?: Change | null }).undo ?? null);
  }

  return (
    <Modal
      open
      title={t('vat.rhythm.label')}
      onClose={onClose}
      closeLabel={t('vat.rateChange.close')}
      initialFocus={firstInvalidOrField}
      footer={
        <>
          <button type="button" className="btn btn--secondary" disabled={busy} onClick={onClose}>
            {t('vat.cancel')}
          </button>
          <Tooltip content={t('vat.rhythm.stands')} suppressed={!stands}>
            <button type="button" className="btn btn--primary vat-rhythm-save" disabled={busy || day === ''} aria-disabled={stands || undefined} onClick={() => (stands ? undefined : void save())}>
              {t('vat.save')}
            </button>
          </Tooltip>
        </>
      }
    >
      <div className="form-line">
        <Field size="short" label={t('vat.rhythm.granted')} id={`${id}-rhythm`}>
          <Select
            id={`${id}-rhythm`}
            value={rhythm}
            options={rhythmsOf(method).map((value) => ({ value, label: name(value) }))}
            onChange={(value) => {
              const chosen = value as Rhythm;
              setError(null);
              setRhythm(chosen);
              if (!filing.starts[chosen].includes(day)) setDay(ahead(chosen));
            }}
          />
        </Field>
        <Field size="date" label={t('vat.rhythm.day')} id={`${id}-day`} {...(wrongDay ? { error: <><AlertGlyph className="vat-glyph vat-glyph-error" size={16} />{t('vat.rhythm.filed', { period: filedPeriodOf(error) })}</> } : {})}>
          <Select
            id={`${id}-day`}
            value={day}
            invalid={wrongDay}
            options={days.map((value) => ({ value, label: formatDate(value) }))}
            onChange={(value) => {
              setError(null);
              setDay(value);
            }}
          />
        </Field>
      </div>
      {error !== null && !wrongDay && <ErrorBanner error={error} />}
    </Modal>
  );
}

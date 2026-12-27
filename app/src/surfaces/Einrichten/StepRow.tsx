/**
 * One step of the Einrichten page (owner pick, option A): one glyph (a plain check when done or on TILL's default,
 * a ring when open, a dash when not possible yet), its name and the value a person reads ("30 Tage"), what an open
 * step makes possible ("→ QR-Rechnung stellen +1"), then its tools: the info icon when TILL cannot do it yet, the
 * open-page icon, and one menu. Every icon names itself on hover (IconButton).
 *
 * A click opens it in place: its inline fields (address, IBAN, legal form and UID, the bank account), its one act
 * (a backup), or the link to its page. An agent's question on the step opens it by itself: the robot, the question,
 * "Später", and the field to answer it. B7 is the MWST question, asked on the row itself with an inline "wählen",
 * never preselected (D257). Nothing here decides what is done: after a write the page reads `setup_status` again.
 *
 * Brass only where something books or issues: no button here does, so every button is secondary.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';

import { useI18n } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr, type Err, type RestResponse } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { IconButton } from '../../components/IconButton';
import { OverflowMenu, type OverflowMenuItem } from '../../components/OverflowMenu';
import { Select } from '../../components/Select';
import { ErrorBanner } from '../../components/states';
import { AlertGlyph } from '../../components/states/glyphs';
import { AgentMarkGlyph as RobotGlyph, DashGlyph, DoneCheckGlyph, OpenRingGlyph } from '../../components/icons';
import { bookOf, valuesOfAddress, type Book } from '../Setup/profile/addressDraft';
import { AddressPair } from '../Setup/profile/AddressPair';
import { countries } from '../Setup/profile/countries';
import { MoneyAccountPicker } from './MoneyAccountPicker';
import { say, unlockCue, valueWords, type AskedView, type OutcomeView, type QuestionView, type StepView } from './model';

const LEGAL_FORMS = ['einzelfirma', 'gmbh', 'ag', 'genossenschaft', 'verein', 'stiftung'] as const;

/** One glyph per meaning: done and default share the check, the value says which. */
export function StateGlyph({ state }: { state: StepView['state'] }) {
  const { t } = useI18n();
  const kind = state === 'done' || state === 'default' ? 'ok' : state === 'open' ? 'open' : 'off';
  return (
    <span className={`ein-glyph ein-glyph--${kind}`} role="img" aria-label={t(`einrichten.state.${state}`)} title={t(`einrichten.state.${state}`)}>
      {kind === 'ok' ? <DoneCheckGlyph size={16} /> : kind === 'open' ? <OpenRingGlyph size={16} /> : <DashGlyph size={16} />}
    </span>
  );
}

export interface StepRowProps {
  readonly step: StepView;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly outcomes: readonly OutcomeView[];
  readonly asked: readonly AskedView[];
  /** The MWST question (B7 only): asked on the row itself. */
  readonly vatQuestion?: QuestionView | undefined;
  readonly onSkip: (skip: boolean) => void;
  readonly onChanged: () => void;
  /** Extra words after the name. */
  readonly aside?: ReactNode;
}

export function StepRow({ step, open, onToggle, outcomes, asked, vatQuestion, onSkip, onChanged, aside }: StepRowProps) {
  const { t, locale } = useI18n();
  const navigate = useNavigate();
  const [later, setLater] = useState(false);
  const question = step.state === 'open' ? asked[0] : undefined;
  const live = step.state !== 'unavailable' && step.state !== 'locked';
  const label = say(step.label, locale);
  const value = valueWords(step, t);
  const cue = unlockCue(step, outcomes);
  const isVat = step.id === 'B7' && vatQuestion !== undefined;
  const panelOpen = !isVat && (open || (question !== undefined && !later));

  const items: OverflowMenuItem[] = [];
  if (step.skipped) items.push({ key: 'unskip', label: t('einrichten.menu.unskip'), onSelect: () => onSkip(false) });
  else if (step.state === 'open' || step.state === 'default') items.push({ key: 'skip', label: t('einrichten.menu.skip'), onSelect: () => onSkip(true) });

  const name = isVat ? say(vatQuestion.label, locale) : label;

  return (
    <li className="ein-step" data-step={step.id} data-state={step.state} data-open={panelOpen ? 'true' : undefined}>
      <div className="ein-step-row">
        <StateGlyph state={step.state} />
        {isVat ? (
          <span className="ein-step-go ein-step-go--static">
            <span className="ein-step-label">{name}</span>
          </span>
        ) : (
          <button
            type="button"
            className="ein-step-go"
            aria-expanded={panelOpen}
            onClick={() => {
              if (question !== undefined && panelOpen && !open) setLater(true);
              else onToggle();
            }}
            disabled={!live}
          >
            <span className="ein-step-label">{label}</span>
            {value !== '' ? <span className="ein-step-value" title={value}>{value}</span> : null}
            {aside}
          </button>
        )}
        {cue !== null ? (
          <span className="ein-step-cue" title={t('einrichten.cue.tip')}>
            <span aria-hidden="true">{'→'}</span> {say(cue.first.label, locale)}
            {cue.more > 0 ? ` +${cue.more}` : ''}
          </span>
        ) : null}
        <span className="ein-step-tools">
          {isVat ? <VatAnswer question={vatQuestion} onChanged={onChanged} /> : null}
          {step.note !== null ? <IconButton icon="info" small context={say(step.note, locale)} /> : null}
          {step.how.route !== null && live && !isVat ? (
            <IconButton icon="open" small context={label} onClick={() => navigate(step.how.route!)} />
          ) : null}
          {items.length > 0 ? <OverflowMenu label={t('einrichten.menu.label', { step: name })} items={items} /> : <span className="ein-step-menu-slot" />}
        </span>
      </div>
      {panelOpen ? <StepPanel step={step} question={question} onLater={() => { setLater(true); if (open) onToggle(); }} onChanged={onChanged} /> : null}
    </li>
  );
}

function StepPanel({ step, question, onLater, onChanged }: { step: StepView; question: AskedView | undefined; onLater: () => void; onChanged: () => void }) {
  const { t, locale } = useI18n();
  const navigate = useNavigate();
  return (
    <div className="ein-step-panel">
      {question !== undefined ? (
        <div className="ein-step-question">
          <span className="ein-robot" role="img" aria-label={t('einrichten.asked.tip')} title={t('einrichten.asked.tip')}>
            <RobotGlyph size={16} />
          </span>
          <p className="ein-step-question-text">{question.title}</p>
          <button type="button" className="btn btn--secondary btn--sm" onClick={onLater}>
            {t('einrichten.later')}
          </button>
        </div>
      ) : null}
      {step.state === 'locked' ? null : step.state === 'unavailable' ? (
        step.note !== null ? <p className="ein-step-note">{say(step.note, locale)}</p> : null
      ) : step.kind === 'fields' ? (
        <StepFields step={step} onChanged={onChanged} />
      ) : step.kind === 'act' ? (
        <StepAct step={step} onChanged={onChanged} />
      ) : step.how.route !== null ? (
        <button type="button" className="btn btn--secondary btn--sm ein-step-link" onClick={() => navigate(step.how.route!)}>
          {t('einrichten.menu.open')}
        </button>
      ) : null}
    </div>
  );
}

function useWrite() {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Err | null>(null);
  /** The answer; a refusal is shown too. */
  const run = async (verb: string, input: Record<string, unknown>): Promise<RestResponse['body']> => {
    if (workspaceId === null) return { ok: false, error: 'unknown_workspace' };
    setBusy(true);
    setError(null);
    const { body } = await client.call(verb, { workspaceId, ...input });
    setBusy(false);
    if (isErr(body)) {
      setError(body);
    }
    return body;
  };
  return { busy, error, run };
}

/** The inline fields of F2, F3, V4 and Z1, prefilled with what the books hold. */
/** What a QR bill asks of an address; an empty country is Switzerland. */
const ADDRESS_PARTS = ['street', 'zip', 'town'];

function StepFields({ step, onChanged }: { step: StepView; onChanged: () => void }) {
  const { t, locale } = useI18n();
  const { busy, error, run } = useWrite();
  const fields = step.fields;
  const [values, setValues] = useState<Record<string, string>>(() => ({ ...step.values }));
  const [seen, setSeen] = useState(step.addressVersion);
  /** Somebody stored another address meanwhile: theirs, until one of the two is chosen. */
  const [moved, setMoved] = useState<{ book: Book; since: number } | null>(null);
  const abroad = !['', 'CH'].includes(step.values.country ?? '');
  const set = (field: string, value: string) => setValues((v) => ({ ...v, [field]: value }));
  /** Save was pressed on a Bankkonto without its account: the field says so, the engine is not asked. */
  const [accountMissing, setAccountMissing] = useState(false);
  // The proposed account arrives (or moves on after a save) with the next read; what a person picked stays.
  useEffect(() => {
    const proposed = step.values.ledgerAccountId ?? '';
    if (proposed !== '') setValues((v) => ((v.ledgerAccountId ?? '') === '' ? { ...v, ledgerAccountId: proposed } : v));
  }, [step]);

  /** The parts of the address that stood empty at the last press. */
  const [lacks, setLacks] = useState<string[]>([]);
  const save = async (against: string | undefined) => {
    if (step.id === 'Z1' && (values.ledgerAccountId ?? '') === '') {
      setAccountMissing(true);
      return undefined;
    }
    const empty = step.id === 'F2' ? ADDRESS_PARTS.filter((f) => (values[f] ?? '').trim() === '') : [];
    setLacks(empty);
    if (empty.length > 0) return undefined;
    const answer = await run(...callOf(step.id, values, against));
    if (answer.ok) {
      if (typeof answer.addressVersion === 'string') setSeen(answer.addressVersion);
      setMoved(null);
      // Every save of this step registers one more Bankkonto, so the form is empty for the next one.
      if (step.id === 'Z1') setValues({});
      return onChanged();
    }
    if (answer.error === 'address_changed_since') setMoved((was) => ({ book: bookOf(answer.current), since: (was?.since ?? 0) + 1 }));
    return undefined;
  };
  const leaveTheirs = (book: Book) => {
    setValues((v) => ({ ...v, ...book.values }));
    setSeen(book.version);
    setMoved(null);
    setLacks([]);
    onChanged();
  };

  return (
    <form className="ein-fields" onSubmit={(e) => {
        e.preventDefault();
        if (moved === null && !busy) void save(seen);
      }}>
      {fields.map((f) => {
        const id = `ein-${step.id}-${f.field}`;
        return (
          <div key={f.field} className={`ein-field ein-field--${f.field}`}>
            <label htmlFor={id}>{say(f.label, locale)}</label>
            {f.field === 'ledgerAccountId' ? (
              <MoneyAccountPicker
                id={id}
                value={values.ledgerAccountId ?? ''}
                missing={accountMissing}
                onChange={(v) => {
                  set('ledgerAccountId', v);
                  if (v !== '') setAccountMissing(false);
                }}
              />
            ) : f.field === 'legalForm' ? (
              <Select
                noActiveWhileEmpty
                id={id}
                value={values.legalForm ?? ''}
                onChange={(v) => set('legalForm', v)}
                placeholder={t('einrichten.field.choose')}
                options={LEGAL_FORMS.map((v) => ({ value: v, label: t(`einrichten.legalForm.${v}`) }))}
              />
            ) : (
              <input id={id} className="field" type="text" autoComplete="off" value={values[f.field] ?? ''} onChange={(ev) => set(f.field, ev.target.value)} />
            )}
          </div>
        );
      })}
      {step.id === 'F2' && abroad && (
        <div className="ein-field ein-field--country">
          <label htmlFor={`ein-${step.id}-country`}>{t('company.field.country')}</label>
          <Select id={`ein-${step.id}-country`} value={values.country || 'CH'} onChange={(v) => set('country', v)} options={countries(values.country || 'CH', locale)} />
        </div>
      )}
      {moved === null ? (
        <button type="submit" className="btn btn--secondary btn--sm" disabled={busy}>
          {t('einrichten.save')}
        </button>
      ) : (
        <AddressPair
          book={moved.book}
          mine={{ ...valuesOfAddress(values as never), country: values.country || 'CH' }}
          since={moved.since}
          busy={busy}
          onMine={() => void save(moved.book.version)}
          onTheirs={() => leaveTheirs(moved.book)}
        />
      )}
      {lacks.length > 0 && (
        <span role="alert" className="cprof-said">
          <AlertGlyph size={16} className="cprof-warn" />
          <span>{t('company.why.addressIncomplete', { parts: lacks.map((f) => t(`company.field.${f}`)).join(', ') })}</span>
        </span>
      )}
      {lacks.length > 0 || error === null || error.error === 'address_changed_since' ? null : <ErrorBanner error={error} />}
    </form>
  );
}

function newKey(prefix: string): string {
  try {
    return `${prefix}-${crypto.randomUUID()}`;
  } catch {
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
}

/** The step's own verb and its input. */
function callOf(stepId: string, v: Record<string, string>, seen: string | undefined): [string, Record<string, unknown>] {
  const trim = (s: string | undefined) => (s ?? '').trim();
  switch (stepId) {
    case 'F2':
      return ['set_creditor_profile', { address: { street: trim(v.street), buildingNo: trim(v.buildingNo), zip: trim(v.zip), town: trim(v.town), country: trim(v.country) || 'CH' }, ...(seen === undefined ? {} : { seen }) }];
    case 'F3':
      return ['update_company_profile', { ...(trim(v.legalForm) !== '' ? { legalForm: trim(v.legalForm) } : {}), ...(trim(v.uid) !== '' ? { uid: trim(v.uid) } : {}) }];
    case 'V4':
      return ['set_creditor_profile', { iban: trim(v.iban) }];
    case 'Z1':
      return ['create_bank_account', { name: trim(v.name), iban: trim(v.iban), ...(v.ledgerAccountId ? { ledgerAccountId: v.ledgerAccountId } : {}), idempotencyKey: newKey('setup-z1') }];
    default:
      return ['setup_status', {}];
  }
}

/** S1: the one act, a backup now. */
function StepAct({ step, onChanged }: { step: StepView; onChanged: () => void }) {
  const { t } = useI18n();
  const { busy, error, run } = useWrite();
  const act = async () => {
    if (step.how.verb === null) return;
    if ((await run(step.how.verb, { idempotencyKey: newKey('setup-act') })).ok) onChanged();
  };
  return (
    <div className="ein-act">
      <button type="button" className="btn btn--secondary btn--sm" disabled={busy} onClick={() => void act()}>
        {t(`einrichten.act.${step.id}`)}
      </button>
      {error !== null ? <ErrorBanner error={error} /> : null}
    </div>
  );
}

/** B7: the MWST question, answered by a person on the row; "wählen" until then, never preselected (D257). */
export function VatAnswer({ question, onChanged }: { question: QuestionView; onChanged: () => void }) {
  const { t, locale } = useI18n();
  const { busy, error, run } = useWrite();
  const answer = async (value: string) => {
    const answered = value === 'unanswered'
      ? await run('settings_reset', { key: question.key, idempotencyKey: newKey('setup-vat') })
      : await run('settings_set', { key: question.key, value, idempotencyKey: newKey('setup-vat') });
    if (answered.ok) onChanged();
  };
  return (
    <span className="ein-vat" data-state={question.state}>
      <Select
        noActiveWhileEmpty
        className="ein-pill"
        ariaLabel={say(question.label, locale)}
        value={question.value === 'unanswered' ? '' : question.value}
        placeholder={t('einrichten.question.choose')}
        disabled={busy}
        popMinWidth={180}
        onChange={(v) => void answer(v)}
        options={question.answers.map((a) => ({ value: a.value, label: say(a.label, locale) }))}
      />
      {error !== null ? <ErrorBanner error={error} /> : null}
    </span>
  );
}

export { newKey };

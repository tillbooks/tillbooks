/**
 * "Dein Betrieb" (owner pick, option A): one compact row per business question, the question left and a pill
 * right (the shared `Select`; a list answer a `MultiSelect`). An open question reads "wählen" in a dashed pill; an
 * answer the agent proposed shows its value with the robot, dashed, until a person confirms it in the proposal row
 * above. The first row says what kind of business the book is (its Betriebsart, read back from the areas); a blank
 * book, whose areas nobody chose, reads "wählen" there, and the pill lists the Betriebsarten and applies the person's
 * pick in place, the way Anlegen does (`config_standards`, `config_diff`, `config_apply`; hub judge r4). An answer
 * is a workspace setting (D172), written with `settings_set`; "Offen lassen" resets it. TILL's own guess for an
 * open question is only a marked option, never a chosen value. MWST is not here: it is the last row of Buchhaltung.
 */
import { useState } from 'react';

import { useI18n } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { MultiSelect, Select, type SelectOption } from '../../components/Select';
import { ErrorBanner } from '../../components/states';
import { AreaIcon } from './AreaIcon';
import { AgentMarkGlyph as RobotGlyph } from '../../components/icons';
import { answerWords, say, announceSetupChanged, type ProposalView, type QuestionView } from './model';
import { newKey } from './StepRow';
import { applyBetriebsart } from '../FirstRun/FirstRun';
import { BETRIEBSART_DEFS, type Betriebsart } from '../../../../src/core/settings/bookAreas.js';

const OPEN = '__open';

export function BusinessCard({
  questions,
  proposals,
  betriebsart,
  betriebsartChosen = true,
  onChanged,
}: {
  questions: readonly QuestionView[];
  proposals: readonly ProposalView[];
  betriebsart: string | null;
  /** False on a blank book: nobody chose its areas, so the defaults are no Betriebsart and the row asks. */
  betriebsartChosen?: boolean;
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const shown = questions.filter((q) => q.shown && q.agent !== 'person_only');
  // A blank book's Betriebsart row reads "wählen" like the others, so it counts as open too (hub judge r5).
  const open = shown.filter((q) => q.state === 'open' && !proposals.some((p) => p.key === q.key)).length + (betriebsartChosen ? 0 : 1);
  return (
    <section className="ein-card ein-business" aria-labelledby="ein-business-title">
      <header className="ein-card-head">
        <span className="ein-card-icon" aria-hidden="true">
          <AreaIcon area="firma" />
        </span>
        <h2 id="ein-business-title" className="ein-card-title">
          {t('einrichten.business.title')}
        </h2>
        {open > 0 ? <span className="ein-card-count">{t('einrichten.business.open', { n: open })}</span> : null}
      </header>
      <ul className="ein-questions">
        {betriebsartChosen ? (
          <li className="ein-question" data-key="betriebsart" data-state="answered">
            <span className="ein-question-label">{t('einrichten.business.kind')}</span>
            <span className="ein-question-fixed">{t(`einrichten.betriebsart.${betriebsart ?? 'custom'}`)}</span>
          </li>
        ) : (
          <KindRow onChanged={onChanged} />
        )}
        {shown.map((q) => (
          <QuestionRow key={q.key} q={q} proposal={proposals.find((p) => p.key === q.key)} onChanged={onChanged} />
        ))}
      </ul>
    </section>
  );
}

/** A blank book's "Was für ein Betrieb?": the Betriebsarten in the shared Select, a person's pick applied in place. */
function KindRow({ onChanged }: { onChanged: () => void }) {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const id = 'ein-q-betriebsart';
  const pick = async (value: string) => {
    if (workspaceId === null || value === '') return;
    setBusy(true);
    setFailed(false);
    const ok = await applyBetriebsart(client, workspaceId, value as Betriebsart, newKey('setup-kind'));
    setBusy(false);
    if (!ok) {
      setFailed(true);
      return;
    }
    announceSetupChanged();
    onChanged();
  };
  return (
    <li className="ein-question" data-key="betriebsart" data-state="open">
      <label className="ein-question-label" htmlFor={id}>
        {t('einrichten.business.kind')}
      </label>
      <Select
        noActiveWhileEmpty
        id={id}
        className="ein-pill"
        value=""
        placeholder={t('einrichten.question.choose')}
        disabled={busy}
        popMinWidth={220}
        options={BETRIEBSART_DEFS.map((b) => ({ value: b.id, label: t(`einrichten.betriebsart.${b.id}`) }))}
        onChange={(v) => void pick(v)}
      />
      {failed ? <p className="ein-question-error" role="alert">{t('einrichten.business.kindFailed')}</p> : null}
    </li>
  );
}

function QuestionRow({ q, proposal, onChanged }: { q: QuestionView; proposal: ProposalView | undefined; onChanged: () => void }) {
  const { t, locale } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [error, setError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);
  const id = `ein-q-${q.key.replace(/\W/g, '-')}`;

  const write = async (value: string | null) => {
    if (workspaceId === null) return;
    setBusy(true);
    setError(null);
    const { body } =
      value === null
        ? await client.call('settings_reset', { workspaceId, key: q.key, idempotencyKey: newKey('setup-q') })
        : await client.call('settings_set', { workspaceId, key: q.key, value, idempotencyKey: newKey('setup-q') });
    setBusy(false);
    if (isErr(body)) {
      setError(body);
      return;
    }
    announceSetupChanged();
    onChanged();
  };

  const suggestedHint = q.suggested === null ? undefined : t(`einrichten.question.suggested.${q.suggested.from}`);
  const options: SelectOption[] = q.answers.map((a) => ({
    value: a.value,
    label: say(a.label, locale),
    ...(q.suggested !== null && q.state === 'open' && splitList(q.suggested.value).includes(a.value) && suggestedHint !== undefined ? { hint: suggestedHint } : {}),
  }));
  const proposed = proposal !== undefined ? answerWords(q, proposal.value, locale, t('einrichten.question.none')) : null;
  const robot = proposed !== null ? (
    <span className="ein-robot" title={t('einrichten.proposal.tip')}>
      <RobotGlyph size={16} />
    </span>
  ) : undefined;
  const state = proposed !== null ? 'proposed' : q.state;

  let control;
  if (q.multi) {
    const values = q.value === 'none' ? ['none'] : splitList(q.value);
    const multiOptions: SelectOption[] = [...options, ...(q.none !== null ? [{ value: 'none', label: say(q.none, locale) }] : [])];
    control = (
      <MultiSelect
        noActiveWhileEmpty
        id={id}
        className="ein-pill"
        values={values}
        disabled={busy}
        options={multiOptions}
        popMinWidth={220}
        leading={robot}
        displayLabel={proposed ?? (values.length === 0 ? t('einrichten.question.choose') : answerWords(q, q.value, locale, t('einrichten.question.none')))}
        onChange={(next) => {
          // "None of these" stands alone: ticking it clears the others, ticking another clears it.
          const hadNone = values.includes('none');
          const list = next.includes('none') && !hadNone ? ['none'] : next.filter((v) => v !== 'none');
          void write(list.length === 0 ? null : list.join(','));
        }}
      />
    );
  } else {
    control = (
      <Select
        noActiveWhileEmpty
        id={id}
        className="ein-pill"
        value={q.value === 'unanswered' ? '' : q.value}
        placeholder={proposed ?? t('einrichten.question.choose')}
        disabled={busy}
        popMinWidth={220}
        leading={robot}
        {...(proposed !== null ? { displayLabel: proposed } : {})}
        options={[...(q.state === 'answered' ? [{ value: OPEN, label: t('einrichten.question.reset') }] : []), ...options]}
        onChange={(v) => void write(v === OPEN ? null : v)}
      />
    );
  }

  return (
    <li className="ein-question" data-key={q.key} data-state={state} data-child={q.parent !== null ? 'true' : undefined}>
      <label className="ein-question-label" htmlFor={id}>
        {say(q.label, locale)}
      </label>
      {control}
      {error !== null ? <ErrorBanner error={error} /> : null}
    </li>
  );
}

function splitList(value: string): string[] {
  if (value === '' || value === 'unanswered' || value === 'none') return [];
  return value.split(',').filter((v) => v !== '');
}

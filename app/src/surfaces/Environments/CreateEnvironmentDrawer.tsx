/**
 * Create-environment drawer (D126 finding #4, surface inventory 7.1). Names a new environment and its
 * data policy, then follows the engine's P8 shape: the first submit gets the PLAN (`env_create`
 * unconfirmed, changes nothing) and shows exactly what would be created; the confirm executes it with
 * an idempotency key. `policy=copy` is Phase B, so it is shown, disabled, and points at the Refresh
 * action on an existing environment (finding #8: a copy never silently resolves to a raw default).
 */
import { Field } from '../../components/Field';
import { useId, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { useWorkspaceId } from '../../app/workspace';
import { isErr } from '../../lib/client';
import { useT } from '../../i18n';
import { HelpHint } from '../../components/HelpHint';
import { DetailDrawer } from '../../components/DetailDrawer';
import { useKept, useKeptForm } from '../../lib/useKeptForm';
import { envErrorText } from './errors';
import { envName, type DataPolicy } from './model';

interface CreatePlan {
  name: string;
  policy: string;
  codeChannel: string;
  dbPath: string;
  seed: string | null;
}

export function CreateEnvironmentDrawer({
  existingNames,
  onClose,
  onDone,
}: {
  existingNames: readonly string[];
  onClose: () => void;
  onDone: (name: string) => void;
}) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const nameId = useId();

  const kept = useKeptForm(workspaceId, 'environments.environment.new', { onAct: () => setError(null) });
  const [name, setName] = useKept(kept, 'name', '');
  const [keptPolicy, setPolicy] = useKept<DataPolicy>(kept, 'policy', 'synthetic');
  // A draft kept from the time «Kopie» could be chosen here opens on the default, not on a form nobody can send.
  const policy: DataPolicy = keptPolicy === 'copy' ? 'synthetic' : keptPolicy;
  const [seed, setSeed] = useKept(kept, 'seed', '');
  const [codeChannel, setCodeChannel] = useKept(kept, 'codeChannel', '');
  const [runtime, setRuntime] = useKept<'local' | 'served'>(kept, 'runtime', 'local');
  const [plan, setPlan] = useState<CreatePlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const trimmed = name.trim();
  const collision = existingNames.includes(trimmed);
  const nameValid = trimmed.length > 0 && !/[\\/]/.test(trimmed) && trimmed !== '.' && trimmed !== '..';
  const canSubmit = nameValid && !collision && !busy && workspaceId !== null;

  function baseInput() {
    return {
      workspaceId,
      name: trimmed,
      policy,
      ...(policy === 'synthetic' && seed.trim() !== '' ? { seed: seed.trim() } : {}),
      ...(codeChannel.trim() !== '' ? { codeChannel: codeChannel.trim() } : {}),
      runtimeTarget: runtime,
    };
  }

  async function stage() {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    const { body } = await client.call('env_create', baseInput());
    setBusy(false);
    if (isErr(body)) {
      setError(envErrorText(t, body));
      return;
    }
    const p = (body as unknown as { plan?: CreatePlan }).plan;
    if (p !== undefined) setPlan(p);
  }

  async function confirm() {
    setBusy(true);
    setError(null);
    const { body } = await client.call('env_create', { idempotencyKey: kept.key(), ...baseInput(), confirmed: true });
    setBusy(false);
    if (isErr(body)) {
      setError(envErrorText(t, body));
      setPlan(null);
      return;
    }
    onDone(trimmed);
  }

  return (
    <DetailDrawer
      open
      title={t('env.create_dialog.title')}
      closeLabel={t('env.create_dialog.cancel')}
      onClose={onClose}
      {...(plan === null ? { kept } : {})}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            {t('env.create_dialog.cancel')}
          </button>
          {plan === null ? (
            <button type="button" className="btn btn--primary" onClick={() => void stage()} disabled={!canSubmit}>
              {t('env.create_dialog.submit')}
            </button>
          ) : (
            <button type="button" className="btn btn--primary" onClick={() => void confirm()} disabled={busy}>
              {t('env.create_dialog.confirm')}
            </button>
          )}
        </>
      }
    >
      {error !== null && (
        <p className="env-dialog-error" role="alert">
          {error}
        </p>
      )}

      {plan === null ? (
        <div className="env-form form-stack">
          <Field
            label={t('env.create_dialog.name.label')}
            info={`${t('env.create_dialog.lead')} ${t('env.create_dialog.name.hint')}`}
            error={collision ? t('env.error.environment_exists', { name: envName(t, trimmed) }) : undefined}
          >
            <input
              id={nameId}
              className="field"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('env.create_dialog.name.placeholder')}
              autoComplete="off"
            />
          </Field>

          <fieldset className="env-field">
            <legend className="env-field-label">{t('env.create_dialog.policy.label')}</legend>
            <label className="env-radio">
              <input type="radio" name="policy" checked={policy === 'synthetic'} onChange={() => setPolicy('synthetic')} />
              {t('env.create_dialog.policy.synthetic')}
            </label>
            <label className="env-radio">
              <input type="radio" name="policy" checked={policy === 'live'} onChange={() => setPolicy('live')} />
              {t('env.create_dialog.policy.live')}
            </label>
            <div className="env-radio env-radio--disabled">
              <input type="radio" name="policy" disabled aria-label={t('env.create_dialog.policy.copy')} />
              <span>{t('env.create_dialog.policy.copy')}</span>
              <HelpHint label={t('env.create_dialog.policy.copy')} title={t('env.create_dialog.policy.copy')} body={t('env.create_dialog.policy.copyNote')} />
            </div>
          </fieldset>

          {policy === 'synthetic' && (
            <Field label={t('env.create_dialog.seed.label')} info={t('env.create_dialog.seed.hint')}>
              <input className="field" value={seed} onChange={(e) => setSeed(e.target.value)} placeholder="seeblick" autoComplete="off" />
            </Field>
          )}

          <Field label={t('env.create_dialog.codeChannel.label')} info={t('env.create_dialog.codeChannel.hint')}>
            <input className="field" value={codeChannel} onChange={(e) => setCodeChannel(e.target.value)} placeholder={trimmed || 'develop'} autoComplete="off" />
          </Field>

          <fieldset className="env-field">
            <legend className="env-field-label">{t('env.create_dialog.runtime.label')}</legend>
            <label className="env-radio">
              <input type="radio" name="runtime" checked={runtime === 'local'} onChange={() => setRuntime('local')} />
              {t('env.create_dialog.runtime.local')}
            </label>
            <label className="env-radio">
              <input type="radio" name="runtime" checked={runtime === 'served'} onChange={() => setRuntime('served')} />
              {t('env.create_dialog.runtime.served')}
            </label>
          </fieldset>
        </div>
      ) : (
        <dl className="env-plan">
          <h3 className="env-plan-title">{t('env.create_dialog.planTitle')}</h3>
          <div className="env-plan-row">
            <dt>{t('env.create_dialog.plan.name')}</dt>
            <dd>{plan.name}</dd>
          </div>
          <div className="env-plan-row">
            <dt>{t('env.create_dialog.plan.policy')}</dt>
            <dd>{t(`env.create_dialog.policy.${plan.policy}`)}</dd>
          </div>
          {plan.seed !== null && (
            <div className="env-plan-row">
              <dt>{t('env.create_dialog.plan.seed')}</dt>
              <dd>{plan.seed}</dd>
            </div>
          )}
          <div className="env-plan-row">
            <dt>{t('env.create_dialog.plan.codeChannel')}</dt>
            <dd>{plan.codeChannel}</dd>
          </div>
          <div className="env-plan-row">
            <dt>{t('env.create_dialog.plan.dbPath')}</dt>
            <dd className="env-mono">{plan.dbPath}</dd>
          </div>
        </dl>
      )}
    </DetailDrawer>
  );
}

export default CreateEnvironmentDrawer;

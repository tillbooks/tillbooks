/**
 * What a restore does with the agent's rights, in the gear of the Sicherungen (the owner's pick C of 24.12.2026): the company's
 * setting `access.restore_agent_powers`, its three answers in the engine's own words. Stored at the press. Only who may change it
 * finds it here; the engine refuses an agent in any case.
 */
import { useId, useState } from 'react';

import { VOCABULARY } from '../../components/icons';
import { useI18n } from '../../i18n';
import { useCan } from '../../lib/capabilities';
import { isErr, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { textOf, type Locale, type SettingEntryView } from '../../lib/settings-index';

export const RIGHTS_RULE = 'access.restore_agent_powers';
const CheckMark = VOCABULARY.done.glyph;

export function RightsRule({ workspaceId, entry, onStored, onRefused }: { workspaceId: string; entry: SettingEntryView | undefined; onStored: () => void; onRefused: (error: Err) => void }) {
  const { t, locale } = useI18n();
  const client = useClient();
  const may = useCan(entry?.owningCapability ?? '');
  const headId = useId();
  // The press shows at once; the answer of the engine then stands in the shared catalog.
  const [chosen, setChosen] = useState<string | null>(null);
  if (entry === undefined || entry.schema.type !== 'enum' || !may) return null;
  const value = chosen ?? String(entry.value);

  const store = async (next: string) => {
    if (next === value || chosen !== null) return;
    setChosen(next);
    const { body } = await client.call('settings_set', { workspaceId, key: RIGHTS_RULE, value: next, idempotencyKey: crypto.randomUUID() });
    setChosen(null);
    if (isErr(body)) onRefused(body);
    else onStored();
  };
  return (
    <div className="bkp-rule" role="radiogroup" aria-labelledby={headId}>
      <span className="bkp-rule-head" id={headId}>
        {t('backups.gearRights')}
      </span>
      {entry.schema.values.map((v) => (
        // Every answer is a stop of its own: arrows that choose would store each one they pass.
        <button key={v} type="button" role="radio" aria-checked={v === value} className="btn btn--ghost btn--sm btn--menu bkp-rule-row" onClick={() => void store(v)}>
          <span>{textOf(entry.presentation.valueLabels?.[v], locale as Locale) || v}</span>
          {v === value && <CheckMark size={16} />}
        </button>
      ))}
    </div>
  );
}

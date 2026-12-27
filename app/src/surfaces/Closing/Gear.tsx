/** The page's own settings (G22 §11.5), behind the gear: what the list shows, and how many days a step has. */
import { useEffect, useState } from 'react';

import { PageViewMenu } from '../../components/PageViewMenu';
import { Segmented } from '../../components/Segmented';
import { useT } from '../../i18n';
import { CAP, useCan } from '../../lib/capabilities';
import { isErr } from '../../lib/client';
import { useClient } from '../../lib/client-context';

const DAYS = [5, 10, 15, 20];

/** A setting of the company, read once and written at once; a refused write goes back to what stands. */
function useCompanySetting<T extends string | number>(workspaceId: string, key: string, onChanged: () => void): [T | null, (next: T) => void] {
  const client = useClient();
  const [value, setValue] = useState<T | null>(null);
  useEffect(() => {
    let live = true;
    void client.call('settings_get', { workspaceId, key }).then(({ body }) => {
      const read = isErr(body) ? null : (body as { setting?: { value?: unknown } }).setting?.value;
      if (live && (typeof read === 'number' || typeof read === 'string')) setValue(read as T);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, key]);
  const save = async (next: T) => {
    const before = value;
    setValue(next);
    const { body } = await client.call('settings_set', { workspaceId, key, value: next, idempotencyKey: crypto.randomUUID() });
    if (isErr(body)) setValue(before);
    else onChanged();
  };
  return [value, (next) => void save(next)];
}

interface CompanyChoiceProps {
  workspaceId: string;
  onChanged: () => void;
}

function DueDays({ workspaceId, onChanged }: CompanyChoiceProps) {
  const t = useT();
  const canManage = useCan(CAP.manageSettings);
  const [days, save] = useCompanySetting<number>(workspaceId, 'closing.due_days', onChanged);
  if (typeof days !== 'number') return null;
  const options = [...new Set([...DAYS, days])].sort((a, b) => a - b);
  return (
    <div className="page-view__choice" data-setting="closing.due_days">
      <span className="page-view__label" id="clo-due-days">
        {t('closing.gear.dueDays')}
      </span>
      <Segmented labelledBy="clo-due-days" value={String(days)} options={options.map((d) => ({ value: String(d), label: String(d) }))} disabled={!canManage} onChange={(v) => save(Number(v))} />
    </div>
  );
}

function EmptyAccounts({ workspaceId, onChanged }: CompanyChoiceProps) {
  const t = useT();
  const canManage = useCan(CAP.manageSettings);
  const [empty, save] = useCompanySetting<string>(workspaceId, 'closing.empty_bank_accounts', onChanged);
  if (empty !== 'hide' && empty !== 'show') return null;
  return (
    <div className="page-view__choice" data-setting="closing.empty_bank_accounts">
      <span className="page-view__label" id="clo-empty-accounts">
        {t('closing.gear.emptyAccounts')}
      </span>
      <Segmented labelledBy="clo-empty-accounts" value={empty} options={[{ value: 'hide', label: t('closing.gear.off') }, { value: 'show', label: t('closing.gear.on') }]} disabled={!canManage} onChange={save} />
    </div>
  );
}

export function ClosingGear({ workspaceId, onChanged }: CompanyChoiceProps) {
  const company = (
    <>
      <DueDays workspaceId={workspaceId} onChanged={onChanged} />
      <EmptyAccounts workspaceId={workspaceId} onChanged={onChanged} />
    </>
  );
  return <PageViewMenu keys={['closing.bank_check_layout', 'closing.done_steps', 'closing.show_who']} allHref="/my-settings?area=closing" small={false} lead={company} />;
}

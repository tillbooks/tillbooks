/**
 * A46 K2, Einstellungen › Gruppe (`/konzern-einstellungen`): the group's own keys, one control per choice, on their
 * own screen (DESIGN.md, settings never under the content they configure). Each change is `group_setting_set`, a
 * person-only write behind `group.managers`; the engine refuses an agent seat and a person without the right, and the
 * banner says so. The depth (US-A46.1) leads: below a level the pages that need it do not exist.
 */
import { useCallback, useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied } from '../../components/states';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { useKonzernSeat, DEPTHS } from './useKonzernSeat';
import './Konzern.css';

/** The enumerated group keys this screen sets, with their values in the registry's order (`groupSettings.ts`). */
const KEYS: readonly { key: string; values: readonly string[] }[] = [
  { key: 'group.depth', values: DEPTHS },
  { key: 'group.chart_source', values: ['parent', 'member', 'own'] },
  { key: 'group.fx_shared_rates', values: ['off', 'on'] },
  { key: 'group.agent_managers', values: ['refuse', 'allow'] },
];
const FX_KINDS = ['closing', 'average', 'historical', 'budget'] as const;

const wordKey = (key: string): string => key.replace('group.', '').replace(/_/g, '');

export function KonzernSettings() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const seatRead = useKonzernSeat(workspaceId);
  // Off is a value of the first key on this screen, so a switched-off group opens it too.
  const groupId = seatRead.seat?.groupId ?? seatRead.groupOff?.groupId ?? null;
  const [settings, setSettings] = useState<Record<string, string> | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (groupId === null) return;
    let live = true;
    void client.call('group_get', { groupId }).then((res) => {
      if (!live) return;
      if (isErr(res.body)) {
        setError(res.body);
        return;
      }
      setSettings((res.body as { settings?: Record<string, string> }).settings ?? {});
    });
    return () => {
      live = false;
    };
  }, [client, groupId, tick]);

  const save = useCallback(
    async (key: string, value: string) => {
      if (groupId === null) return;
      const res = await client.call('group_setting_set', { groupId, key, value, idempotencyKey: crypto.randomUUID() });
      if (isErr(res.body)) {
        setError(res.body);
        return;
      }
      setError(null);
      setTick((n) => n + 1);
    },
    [client, groupId],
  );

  if (workspaceId === null) return <NoWorkspaceState body={t('konzern.noWorkspace')} />;
  const header = <SurfaceHeader title={t('konzern.settingsTitle')} help={<SurfaceHelp surface="KonzernSettings" />} />;
  if (seatRead.seat !== null && groupId === null) return <PermissionDenied title={t('konzern.settingsTitle')} />;
  // Refused or failed, the page does not know whether this company is in a group, and must not say it is in none.
  if (seatRead.error !== null) {
    return (
      <div className="konzern">
        {header}
        <ErrorBanner error={seatRead.error} context="read" onRetry={seatRead.reload} />
      </div>
    );
  }
  if (!seatRead.loading && groupId === null) {
    return (
      <div className="konzern">
        {header}
        <EmptyState title={t('konzern.noGroup')} hint="" action={{ label: t('konzern.toSettings'), to: '/settings' }} />
      </div>
    );
  }
  // The settings themselves refused or unread: no fields that look empty, the state in their place.
  if (settings === null && error !== null) {
    return (
      <div className="konzern">
        {header}
        <ErrorBanner error={error} context="read" onRetry={() => { setError(null); setTick((n) => n + 1); }} />
      </div>
    );
  }
  // Switched off, the seat says whether this person may set the group's keys; without the right they are read.
  const readOnly = settings === null || seatRead.groupOff?.canSwitchOn === false;
  const kinds = new Set((settings?.['group.fx_rate_types'] ?? '').split(',').filter((k) => k !== ''));
  return (
    <div className="konzern">
      {header}
      {error !== null && <ErrorBanner error={error} />}
      <div className="form-stack konzern-settings">
        {KEYS.map(({ key, values }) => (
          <Field key={key} label={t(`konzern.key.${wordKey(key)}`)}>
            <Select
              id={`konzern-${wordKey(key)}`}
              value={settings?.[key] ?? ''}
              disabled={readOnly}
              onChange={(v) => void save(key, v)}
              options={values.map((v) => ({ value: v, label: t(`konzern.value.${wordKey(key)}.${v}`) }))}
              ariaLabel={t(`konzern.key.${wordKey(key)}`)}
            />
          </Field>
        ))}
        <Field label={t('konzern.key.fxratetypes')}>
          <Select
            id="konzern-fxratetypes"
            value=""
            disabled={readOnly}
            onChange={() => undefined}
            multiple={{
              values: [...kinds],
              onChange: (next) => {
                if (next.length > 0) void save('group.fx_rate_types', FX_KINDS.filter((k) => next.includes(k)).join(','));
              },
            }}
            options={FX_KINDS.map((k) => ({ value: k, label: t(`konzern.value.fxratetypes.${k}`) }))}
            ariaLabel={t('konzern.key.fxratetypes')}
          />
        </Field>
      </div>
    </div>
  );
}

export default KonzernSettings;

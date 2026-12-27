/**
 * A46 K2 (US-A46.1): the Konzern row on Einstellungen › Bereiche, the group's depth (aus, Gruppensicht, Intercompany,
 * Konsolidierung) set with `group_setting_set`. The row exists only in a company of a group, for a reader the group
 * names (`ic_vat_map_list` answers the group id only to a holder of `group.view`, §4.1d), and while the group is switched
 * off for the person who may switch it on, else nobody could; a book outside a group, and a
 * reader without the right, see nothing here (D278). The engine decides the write (`group.managers`, person only) and a
 * refusal is said under the row.
 */
import { useCallback, useEffect, useId, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { SettingGroup, SettingRow } from '../../components/SettingRow';
import { SettingChoice } from '../../components/SettingChoice';
import { refusalText } from '../../components/states';
import { DEPTHS, useKonzernSeat } from './useKonzernSeat';

type Depth = (typeof DEPTHS)[number];

export function KonzernDepthRow() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { seat, groupOff } = useKonzernSeat(workspaceId);
  const groupId = seat?.groupId ?? (groupOff?.canSwitchOn === true ? groupOff.groupId : null);
  const labelId = useId();
  const [depth, setDepth] = useState<Depth | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (groupId === null) return;
    let live = true;
    void client.call('group_get', { groupId }).then((res) => {
      if (!live || isErr(res.body)) return;
      const value = (res.body as { settings?: Record<string, string> }).settings?.['group.depth'];
      setDepth((DEPTHS as readonly string[]).includes(value ?? '') ? (value as Depth) : 'off');
    });
    return () => {
      live = false;
    };
  }, [client, groupId, tick]);

  const save = useCallback(
    async (value: Depth) => {
      if (groupId === null) return;
      const res = await client.call('group_setting_set', { groupId, key: 'group.depth', value, idempotencyKey: crypto.randomUUID() });
      setError(isErr(res.body) ? res.body : null);
      setTick((n) => n + 1);
    },
    [client, groupId],
  );

  if (groupId === null) return null;
  return (
    <SettingGroup title={t('nav.konzern')} dataKey="konzern">
      <SettingRow
        label={t('konzern.key.depth')}
        labelId={labelId}
        dataKey="group.depth"
        changed={depth !== null && depth !== 'off'}
        status={
          error === null ? undefined : (
            <p className="status-line status-error" role="alert">
              {refusalText(t, error)}
            </p>
          )
        }
      >
        <SettingChoice<Depth>
          labelledBy={labelId}
          label={t('konzern.key.depth')}
          disabled={depth === null}
          value={depth ?? 'off'}
          options={DEPTHS.map((d) => ({ value: d, label: t(`konzern.value.depth.${d}`) }))}
          onChange={(v) => void save(v)}
        />
      </SettingRow>
    </SettingGroup>
  );
}

export default KonzernDepthRow;

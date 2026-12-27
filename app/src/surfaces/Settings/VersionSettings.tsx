/**
 * EINSTELLUNGEN › VERSIONEN (the owner's pick of 26.12.2026, as on the options page): three rows, each one control.
 *
 *  - «Korrekturen selbst installieren» (`releases.repair_install`): on the page a switch; his answer on how the repair
 *    installs was «other options must be a setting», so the row carries the three values in the shared `Select`: at a
 *    quiet moment (default), at the next start, never. Its name and its hint are the page's.
 *  - «Warnungen zeigen» (`releases.warnings`): off takes the line and the warning sign away.
 *  - «Ein Klick auf die Warnung» (`releases.warning_click`, the person's own): opens under it, its own page, the agent.
 *
 * The two company settings are a person's to change (`humanOnly` in the engine) and ask the right to change settings; the
 * third is every person's own. Every other setting of the versions stays where it was, under Einstellungen › Allgemein.
 */
import { useCallback, useEffect, useId, useState } from 'react';

import { useWorkspaceId } from '../../app/workspace';
import { Select } from '../../components/Select';
import { SettingChoice } from '../../components/SettingChoice';
import { SettingRow } from '../../components/SettingRow';
import { NoWorkspaceState } from '../../components/states';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { rereadUpdate } from '../../components/UpdateNotice.store';
import { VERSION_SETTINGS_PATH, warningClickOf, type WarningClick } from '../../components/warningModel';
import { useI18n } from '../../i18n';
import { CAP, useCan } from '../../lib/capabilities';
import { useClient } from '../../lib/client-context';
import { usePref } from '../../lib/prefs';
import { SettingSwitch } from './SettingControl';
import './Settings.css';

export { VERSION_SETTINGS_PATH };

const INSTALL_KEY = 'releases.repair_install';
const SHOW_KEY = 'releases.warnings';
const INSTALL_VALUES = ['quiet', 'next_start', 'off'] as const;
const CLICK_VALUES: readonly WarningClick[] = ['under', 'page', 'agent'];
type InstallValue = (typeof INSTALL_VALUES)[number];

export function VersionSettings() {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const may = useCan(CAP.manageSettings);
  const [install, setInstall] = useState<InstallValue>('quiet');
  const [show, setShow] = useState(true);
  const [clickPref, setClick] = usePref<string>('releases.warning_click');
  const [installId, showId, clickId] = [useId(), useId(), useId()];

  const read = useCallback(async () => {
    if (workspaceId === null) return;
    const value = async (key: string): Promise<unknown> => {
      try {
        const answer = await client.call('settings_get', { workspaceId, key });
        return answer.body.ok ? (answer.body as unknown as { setting?: { value?: unknown } }).setting?.value : undefined;
      } catch {
        return undefined;
      }
    };
    const [mode, shown] = await Promise.all([value(INSTALL_KEY), value(SHOW_KEY)]);
    if (mode === 'quiet' || mode === 'next_start' || mode === 'off') setInstall(mode);
    if (shown === 'on' || shown === 'off') setShow(shown === 'on');
  }, [client, workspaceId]);
  useEffect(() => {
    void read();
  }, [read]);

  /** Write one setting, then show what the book says now: a refused write changes nothing on the screen. */
  const write = async (key: string, value: string) => {
    if (workspaceId === null) return;
    try {
      await client.call('settings_set', { workspaceId, key, value, reason: t('releases.warning.settings.reason'), idempotencyKey: `${key}-${crypto.randomUUID()}` });
    } catch {
      // The read below puts the control back.
    }
    await read();
    await rereadUpdate().catch(() => undefined);
  };

  if (workspaceId === null) return <NoWorkspaceState />;

  return (
    <section className="surface" data-testid="version-settings-page">
      <SurfaceHeader title={t('releases.warning.settings.title')} back={false} />
      <div className="version-settings">
        <SettingRow label={t('releases.warning.settings.install')} info={t('releases.warning.settings.installHint')} labelId={installId} dataKey={INSTALL_KEY}>
          <Select
            value={install}
            onChange={(next) => void write(INSTALL_KEY, next)}
            options={INSTALL_VALUES.map((value) => ({ value, label: t(`releases.warning.settings.installValue.${value}`) }))}
            ariaLabel={t('releases.warning.settings.install')}
            disabled={!may}
            fitLongest
          />
        </SettingRow>
        <SettingRow label={t('releases.warning.settings.show')} info={t('releases.warning.settings.showHint')} inline labelId={showId} dataKey={SHOW_KEY}>
          <SettingSwitch on={show} labelledBy={showId} disabled={!may} onToggle={() => void write(SHOW_KEY, show ? 'off' : 'on')} />
        </SettingRow>
        <SettingRow label={t('releases.warning.settings.click')} labelId={clickId} dataKey="releases.warning_click">
          <SettingChoice
            options={CLICK_VALUES.map((value) => ({ value, label: t(`releases.warning.settings.clickValue.${value}`) }))}
            value={warningClickOf(clickPref)}
            onChange={(next) => void setClick(next)}
            labelledBy={clickId}
            label={t('releases.warning.settings.click')}
          />
        </SettingRow>
      </div>
    </section>
  );
}

export default VersionSettings;

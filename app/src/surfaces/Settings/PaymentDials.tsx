/**
 * US-A21.6 and US-A14.12 (D233, row match-studio and pay-threshold-ui): the two payment settings that live in
 * their own verbs rather than in the settings registry, given their place on Einstellungen › Bank (CLAUDE.md:
 * settings get their own screen, 04 U7: a verb without its Studio place is a defect).
 *
 *  - "QR-Zahlungen automatisch verbuchen": A21's dial (`qr_match_config.auto_apply`, default off), written by
 *    `set_qr_auto_apply`. It applies only live `high` scores with an exact amount (A21 reconcile note 5) and
 *    is a person's switch (the verb is on the automation denylist).
 *  - "Ausbuchung mit einem Klick bis": the one-click write-off threshold (default CHF 1.00, D38 P4), written by
 *    `set_write_off_threshold`.
 *
 * Both are read from `list_unmatched_incoming`, which answers the dial and the threshold together. A change
 * saves at once; a refusal puts the value back and says why under the row. Without the verb's right (the dial:
 * `manage_settings` and `pay`; the threshold: `pay`) the control is shown disabled with a padlock (D204).
 */
import { useCallback, useEffect, useId, useState } from 'react';

import { useI18n } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { useWorkspaceId } from '../../app/workspace';
import { isErr, type Err } from '../../lib/client';
import { useCapabilities } from '../../lib/capabilities';
import { SettingGroup, SettingRow } from '../../components/SettingRow';
import { Segmented } from '../../components/Segmented';
import { Tooltip } from '../../components/Tooltip';
import { LockGlyph } from '../../components/states/glyphs';
import { refusalText } from '../../components/states';
import { minorToInput, parseAmountToMinor } from '../Payments/amount';

let seq = 0;
const freshKey = (verb: string) => `${verb}-${Date.now().toString(36)}-${(seq += 1)}`;

interface Dials {
  autoApply: boolean;
  thresholdMinor: number;
}

export function PaymentDials() {
  const workspaceId = useWorkspaceId();
  const { t } = useI18n();
  const client = useClient();
  const { can } = useCapabilities();
  // The verbs' own A24 gates: the dial needs `manage_settings` and `pay`, the threshold `pay`.
  const dialAllowed = can('manage_settings') && can('pay');
  const thresholdAllowed = can('pay');
  const dialLabel = useId();
  const thresholdLabel = useId();
  const [dials, setDials] = useState<Dials | null>(null);
  const [threshold, setThreshold] = useState('');
  const [error, setError] = useState<{ row: 'dial' | 'threshold'; err: Err } | null>(null);

  const load = useCallback(async () => {
    if (workspaceId === null) return;
    const { body } = await client.call('list_unmatched_incoming', { workspaceId, status: 'open' });
    if (isErr(body)) return;
    const b = body as { autoApply?: unknown; writeOffThresholdMinor?: unknown };
    const next = { autoApply: b.autoApply === true, thresholdMinor: typeof b.writeOffThresholdMinor === 'number' ? b.writeOffThresholdMinor : 100 };
    setDials(next);
    setThreshold(minorToInput(next.thresholdMinor));
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const setDial = async (on: boolean) => {
    if (dials === null || workspaceId === null) return;
    setError(null);
    setDials({ ...dials, autoApply: on });
    const { body } = await client.call('set_qr_auto_apply', { workspaceId, autoApply: on, idempotencyKey: freshKey('qr-dial') });
    if (isErr(body)) {
      setError({ row: 'dial', err: body });
      setDials({ ...dials });
    }
  };

  const saveThreshold = async () => {
    if (dials === null || workspaceId === null) return;
    const minor = parseAmountToMinor(threshold);
    if (minor === null || minor === dials.thresholdMinor) {
      setThreshold(minorToInput(dials.thresholdMinor));
      return;
    }
    setError(null);
    const { body } = await client.call('set_write_off_threshold', { workspaceId, thresholdMinor: minor, idempotencyKey: freshKey('wo-threshold') });
    if (isErr(body)) {
      setError({ row: 'threshold', err: body });
      setThreshold(minorToInput(dials.thresholdMinor));
      return;
    }
    setDials({ ...dials, thresholdMinor: minor });
  };

  const lock = (allowed: boolean) => allowed ? undefined : (
    <Tooltip content={t('settingsHub.lock.noRight')}>
      <span className="settings-lock" tabIndex={0} aria-label={t('settingsHub.lock.noRight')}>
        <LockGlyph size={14} />
      </span>
    </Tooltip>
  );
  const status = (row: 'dial' | 'threshold') =>
    error !== null && error.row === row ? (
      <p className="status-line status-error" role="alert">
        {refusalText(t, error.err, { own: 'settingsHub.refusal' })}
      </p>
    ) : undefined;

  return (
    <SettingGroup title={t('settingsHub.paymentDials.title')} dataKey="payment-dials">
      <SettingRow
        label={t('settingsHub.paymentDials.qrAutoApply')}
        labelId={dialLabel}
        dataKey="qr_match_config.auto_apply"
        description={<span className="settings-tip-line">{t('settingsHub.paymentDials.qrAutoApplyTip')}</span>}
        changed={dials?.autoApply === true}
        mark={lock(dialAllowed)}
        status={status('dial')}
      >
        <Segmented<'on' | 'off'>
          labelledBy={dialLabel}
          disabled={!dialAllowed || dials === null}
          value={dials?.autoApply === true ? 'on' : 'off'}
          options={[
            { value: 'off', label: t('settingsHub.paymentDials.off') },
            { value: 'on', label: t('settingsHub.paymentDials.on') },
          ]}
          onChange={(v) => void setDial(v === 'on')}
        />
      </SettingRow>
      <SettingRow
        label={t('settingsHub.paymentDials.threshold')}
        labelId={thresholdLabel}
        dataKey="payments.write_off_threshold"
        description={<span className="settings-tip-line">{t('settingsHub.paymentDials.thresholdTip')}</span>}
        changed={dials !== null && dials.thresholdMinor !== 100}
        mark={lock(thresholdAllowed)}
        status={status('threshold')}
      >
        <input
          className="field"
          inputMode="decimal"
          aria-labelledby={thresholdLabel}
          disabled={!thresholdAllowed || dials === null}
          value={threshold}
          onChange={(event) => setThreshold(event.target.value)}
          onBlur={() => void saveThreshold()}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void saveThreshold();
          }}
        />
      </SettingRow>
    </SettingGroup>
  );
}

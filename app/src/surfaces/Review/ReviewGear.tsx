/**
 * The page's gear (A25 §11): what happens after an approval (this person) and what TILL looks for (the company, so the
 * switches stand only for a person who may change settings). A switch applies at once; «Zurück auf Standard» brings
 * both back.
 */
import { useId, useState } from 'react';

import { PageViewMenu } from '../../components/PageViewMenu';
import { ResetGlyph } from '../../components/icons';
import { useI18n } from '../../i18n';
import { CAP, useCan } from '../../lib/capabilities';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { usePrefsStore } from '../../lib/prefs';
import { SettingSwitch } from '../Settings/SettingControl';
import { ACCOUNT_NAMES_KEY, ACCOUNT_NAMES_THERE } from './accountNames';
import { REVIEW_CHECKS, type ReviewCheck, type ReviewStatus } from './model';
import { wholeAmount } from './words';

/** `journal.account_names` is the Journal's and holds here too: it is chosen here, and put back there. */
const VIEW_KEYS = ['review.view', 'review.after_approve', 'review.row_acts', 'review.vat_column'] as const;

export function ReviewGear({ workspaceId, currency, layout, status, onChecks, onFailed }: {
  workspaceId: string;
  currency: string;
  /** The view on the screen: only what changes it is offered. */
  layout: string;
  /** Null while the read is out: the gear then holds the person's choice alone. */
  status: Pick<ReviewStatus, 'checks' | 'roundFromMinor'> | null;
  /** A check was switched: read the list again. */
  onChecks: () => Promise<void>;
  onFailed: () => void;
}) {
  const { t } = useI18n();
  const client = useClient();
  const store = usePrefsStore();
  const canSet = useCan(CAP.manageSettings);
  const headId = useId();
  const [busy, setBusy] = useState(false);

  const set = async (wanted: readonly ReviewCheck[], value: boolean) => {
    setBusy(true);
    let failed = false;
    for (const check of wanted) {
      const { body } = await client.call('settings_set', { workspaceId, key: `review.check_${check}`, value, idempotencyKey: crypto.randomUUID() });
      failed ||= isErr(body);
    }
    if (failed) onFailed();
    await onChecks();
    setBusy(false);
  };

  return (
    <PageViewMenu
      keys={layout === 'one_by_one' ? VIEW_KEYS.slice(0, 1) : ACCOUNT_NAMES_THERE ? [...VIEW_KEYS, ACCOUNT_NAMES_KEY] : VIEW_KEYS}
      allHref="/my-settings?area=review"
      reset={false}
      lead={
        canSet && status !== null ? (
          <div className="rv-gear" role="group" aria-labelledby={headId}>
            <span className="rv-gear-head" id={headId}>{t('review.gear.checks')}</span>
            {REVIEW_CHECKS.map((check) => {
              const label = check === 'round' ? t('review.gear.round', { amount: `${currency} ${wholeAmount(status.roundFromMinor)}` }) : t(`review.reason.${check}`);
              return (
                <span key={check} className="rv-gear-row">
                  <span aria-hidden="true">{label}</span>
                  <SettingSwitch on={status.checks[check]} label={label} disabled={busy} onToggle={() => void set([check], !status.checks[check])} />
                </span>
              );
            })}
          </div>
        ) : undefined
      }
      extra={() => (
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          disabled={busy}
          onClick={() => {
            for (const key of VIEW_KEYS) void store?.reset(key);
            const off = canSet && status !== null ? REVIEW_CHECKS.filter((c) => !status.checks[c]) : [];
            if (off.length > 0) void set(off, true);
          }}
        >
          <ResetGlyph size={16} />
          {t('review.gear.reset')}
        </button>
      )}
    />
  );
}

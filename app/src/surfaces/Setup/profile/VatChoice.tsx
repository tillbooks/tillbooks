/**
 * The first answer about VAT (A05 US-A05.1), while the book has no method: it registers the company, so it has its own
 * button and is no value that a field stores on leaving. The net tax rate needs its approved rates, which `/vat` asks for.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import { useWorkspaceId } from '../../../app/workspace';
import { Select } from '../../../components/Select';
import { AlertGlyph, LockGlyph } from '../../../components/states/glyphs';
import { useT } from '../../../i18n';
import { CAP, useCan } from '../../../lib/capabilities';
import { isErr } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import { useSetting } from '../../../lib/useSetting';
import { taxedByFlatRate } from '../../../../../src/core/vat/flatRate.js';

const CHOICES = ['effektiv', 'saldo', 'none'] as const;
type Choice = (typeof CHOICES)[number];

export function VatChoice({ labelId, onSet }: { labelId: string; onSet: () => void }) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId() as string;
  const allowed = useCan(CAP.manageVatConfig);
  const preset = useSetting(allowed ? workspaceId : null, 'vat.setup_preselect');
  const [picked, setPicked] = useState<Choice | null>(null);
  const [timing, setTiming] = useState<'soll' | 'ist'>('soll');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  /** The method is stored and only its tax codes are still missing: the next click seeds them alone. */
  const [seedOnly, setSeedOnly] = useState(false);
  useEffect(() => {
    setPicked(null);
    setFailed(false);
    setSeedOnly(false);
  }, [workspaceId]);

  const choice: Choice = picked ?? (preset === 'effektiv' ? 'effektiv' : 'none');
  const set = async () => {
    if (busy || taxedByFlatRate(choice)) return;
    setBusy(true);
    setFailed(false);
    const liable = choice !== 'none';
    let ok = seedOnly;
    if (!ok) {
      const { body } = await client.call('vat_configure', { workspaceId, method: choice, timing: liable ? timing : 'soll', registered: liable, idempotencyKey: `profile-vat-${workspaceId}-${choice}-${timing}` });
      ok = !isErr(body);
      if (ok && liable) setSeedOnly(true);
    }
    if (ok && liable) {
      const { body } = await client.call('vat_seed_defaults', { workspaceId, idempotencyKey: `profile-vat-seed-${workspaceId}` });
      ok = !isErr(body);
    }
    setBusy(false);
    if (ok) onSet();
    else setFailed(true);
  };

  return (
    <div className="cprof-row" data-row="vatMethod" role="group" aria-labelledby={labelId}>
      <span className="cprof-key" id={labelId}>
        {t('company.row.vatMethod')}
      </span>
      <div className={`cprof-value${allowed ? ' is-ask' : ''}`}>
        {allowed ? (
          <>
            <Select value={choice} ariaLabel={t('company.vatMethod.label')} disabled={seedOnly} options={CHOICES.map((c) => ({ value: c, label: t(`company.vatChoice.${c}`) }))} onChange={(v) => setPicked(v as Choice)} />
            {choice === 'effektiv' && (
              <Select value={timing} ariaLabel={t('company.vatTiming.label')} disabled={seedOnly} options={(['soll', 'ist'] as const).map((x) => ({ value: x, label: t(`company.vatTiming.${x}`) }))} onChange={(v) => setTiming(v as 'soll' | 'ist')} />
            )}
            {taxedByFlatRate(choice) ? (
              <Link className="btn btn--secondary" to="/vat">
                {t('company.firstHour.vatSetUp')}
              </Link>
            ) : (
              <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => void set()}>
                {t('company.vatSetNow')}
              </button>
            )}
          </>
        ) : (
          <>
            <span className="cprof-fact cprof-dim">{t('company.state.off')}</span>
            <LockGlyph size={16} />
          </>
        )}
      </div>
      {failed && (
        <span className="cprof-why" role="alert">
          <AlertGlyph size={16} className="cprof-bad" />
          <span>{t('company.err.vatFailed')}</span>
        </span>
      )}
    </div>
  );
}

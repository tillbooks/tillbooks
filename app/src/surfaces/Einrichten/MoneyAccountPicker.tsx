/**
 * The account of the chart a new Bankkonto links to, on the Einrichten step: the same picker, the same accounts and the
 * same words as the Bankkonten drawer (`moneyAccounts`, `bank.ledgerAccount.*`), so the two never offer different ones.
 * A chart without any money account says so here, before a save, with the way to the Kontenplan.
 */
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import { useI18n } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { Select } from '../../components/Select';
import { ErrorBanner, Skeleton } from '../../components/states';
import { moneyAccounts, parseChart, type ChartAccount } from '../BankAccounts/model';

export function MoneyAccountPicker({ id, value, missing, onChange }: { id: string; value: string; missing: boolean; onChange: (accountId: string) => void }) {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [options, setOptions] = useState<ChartAccount[] | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    if (workspaceId === null) return;
    setFailed(false);
    const [chart, money] = await Promise.all([client.call('list_accounts', { workspaceId }), client.call('list_money_accounts', { workspaceId })]);
    const parsed = isErr(chart.body) ? null : parseChart(chart.body);
    if (parsed === null) {
      setFailed(true);
      return;
    }
    setOptions(moneyAccounts(parsed, !isErr(money.body) && money.body.rule === 'any_asset' ? 'any_asset' : 'registered'));
  }, [client, workspaceId]);
  useEffect(() => void load(), [load]);

  if (failed) return <ErrorBanner message={t('bank.error.chart')} onRetry={() => void load()} />;
  if (options === null) return <Skeleton rows={1} />;
  if (options.length === 0) {
    return (
      <div role="status">
        <p className="ein-step-note">{t('bank.empty.noAssetAccounts.text')}</p>
        <Link className="btn btn--secondary btn--sm" to="/accounts">
          {t('bank.empty.noAssetAccounts.action')}
        </Link>
      </div>
    );
  }
  return (
    <>
      <Select
        id={id}
        value={value}
        onChange={onChange}
        options={[{ value: '', label: t('bank.ledgerAccount.choose') }, ...options.map((a) => ({ value: a.id, label: `${a.number} ${a.name}` }))]}
        invalid={missing}
        describedBy={missing ? `${id}-error` : undefined}
        ariaLabel={t('bank.ledgerAccount.label')}
      />
      {missing ? (
        <p id={`${id}-error`} className="field-error" role="alert">
          {t('bank.error.needsLedgerAccount')}
        </p>
      ) : null}
    </>
  );
}

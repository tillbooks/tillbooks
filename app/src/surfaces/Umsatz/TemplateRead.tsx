/**
 * One source's booking template for somebody who may read the books and not book (the Pendenz «Rest auf altem
 * Durchlaufkonto» leads here): the clearing account, what is left on the old one, and the kinds, as text.
 */
import { useCallback, useEffect, useState } from 'react';

import { useI18n } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { ErrorBanner, Skeleton } from '../../components/states';
import { SettingGroup, SettingRow } from '../../components/SettingRow';
import { ClearingDays } from '../BankAccounts/ClearingDays';
import { SETTLEMENT_KINDS, draftOf, type AccountDto, type TemplateDto } from '../BankAccounts/SettlementTemplateEditor';
import { capital } from './Offen';

interface Stored {
  system: string;
  processor: string;
  template: TemplateDto;
}

export function TemplateRead({ workspaceId, source }: { workspaceId: string; source: string }) {
  const { t } = useI18n();
  const client = useClient();
  const [read, setRead] = useState<{ stored: Stored | null; accounts: AccountDto[] } | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const load = useCallback(async () => {
    setError(null);
    const [templates, accounts] = await Promise.all([client.call('get_settlement_template', { workspaceId }), client.call('list_accounts', { workspaceId })]);
    if (isErr(templates.body)) return setError(templates.body);
    if (isErr(accounts.body)) return setError(accounts.body);
    const all = (templates.body as unknown as { templates?: Stored[] }).templates ?? [];
    setRead({
      stored: all.find((x) => `${x.system}|${x.processor}`.toLowerCase() === source.toLowerCase()) ?? null,
      accounts: (accounts.body as unknown as { accounts?: AccountDto[] }).accounts ?? [],
    });
  }, [client, workspaceId, source]);
  useEffect(() => {
    void load();
  }, [load]);

  if (error !== null) return <ErrorBanner context="read" error={error} onRetry={() => void load()} />;
  if (read === null) return <Skeleton rows={6} />;
  const { stored, accounts } = read;
  if (stored === null) return <p className="settings-none umsatz-rules-none">{t('umsatz.rules.noTemplate')}</p>;
  const nameOf = (accountId: string): string => {
    const account = accounts.find((a) => a.id === accountId);
    return account === undefined ? '' : `${account.number} ${account.name}`;
  };
  const draft = draftOf(stored.template);
  return (
    <div className="umsatz-rules settings-topics settings-groups">
      <SettingGroup title={t('umsatz.rules.templates')}>
        <SettingRow
          dataKey={`source:${source}`}
          label={<b className="umsatz-rules-read">{`${capital(stored.system)} · ${capital(stored.processor)}`}</b>}
          status={
            <div className="settlement-template settlement-template--live settlement-template--read">
              <div className="settlement-template-clearing">
                <span>{t('settlementTemplate.clearing')}</span>
                <span>{nameOf(draft.clearingAccountId)}</span>
              </div>
              <ClearingDays
                workspaceId={workspaceId}
                system={stored.system}
                processor={stored.processor}
                numberOf={(accountId) => accounts.find((a) => a.id === accountId)?.number ?? accountId}
                version={0}
                busy={false}
                mayBook={false}
                onTake={() => undefined}
              />
              <table className="settlement-template-kinds">
                <caption className="visually-hidden">{t('settlementTemplate.kinds')}</caption>
                <thead>
                  <tr>
                    {(['kind', 'action', 'account', 'taxCode'] as const).map((c) => (
                      <th key={c} scope="col">
                        {t(`settlementTemplate.col.${c}`)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {SETTLEMENT_KINDS.map((k) => {
                    const d = draft.kinds[k];
                    return (
                      <tr key={k}>
                        <th scope="row">{t(`settlementTemplate.kind.${k}`)}</th>
                        <td>{t(`settlementTemplate.action.${d.action}`)}</td>
                        <td>{d.action === 'book' ? nameOf(d.accountId) : ''}</td>
                        <td>{d.action === 'book' && d.taxCode !== '-' ? d.taxCode : ''}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          }
        >
          {null}
        </SettingRow>
      </SettingGroup>
    </div>
  );
}

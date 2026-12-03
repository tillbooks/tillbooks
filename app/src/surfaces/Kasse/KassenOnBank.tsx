/**
 * D243 R01 ka-use-register-cash: the Kassen on the Bankkonten screen, beside the bank accounts, without an IBAN and
 * read-only (setting a Kasse up is the Kassen tab's, R06). One row per live Kasse: name, ledger account, currency.
 * The open glyph leads to `/kasse?tab=kassen`. Shown only to a reader of the Kasse (`cash.read`); a refused or failed
 * read shows nothing here, since the Bankkonten screen is not the place to explain the Kasse.
 */
import { useEffect, useId, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useT } from '../../i18n';
import { CAP, useCan } from '../../lib/capabilities';
import { IconButton } from '../../components/IconButton';

interface KasseRow {
  id: string;
  name: string;
  currency: string;
  ledgerAccountNumber: string;
  ledgerAccountName?: string;
  isDefault?: boolean;
  archived?: boolean;
}

export function KassenOnBank({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const client = useClient();
  const navigate = useNavigate();
  const canRead = useCan(CAP.cashRead);
  const id = useId();
  const [rows, setRows] = useState<KasseRow[]>([]);

  useEffect(() => {
    if (!canRead) return;
    let live = true;
    void (async () => {
      const res = await client.call('list_cash_registers', { workspaceId });
      if (!live || isErr(res.body)) return;
      const list = ((res.body as { registers?: KasseRow[] }).registers ?? []).filter((r) => r.archived !== true);
      setRows(list);
    })();
    return () => {
      live = false;
    };
  }, [client, workspaceId, canRead]);

  if (!canRead || rows.length === 0) return null;
  return (
    <section className="bank-settlement" aria-labelledby={`${id}-title`} data-testid="bank-kassen">
      <div className="bank-settlement-head">
        <h2 id={`${id}-title`} className="bank-settlement-title">
          {t('kasse.onBank.title')}
        </h2>
        <IconButton icon="open" small name={t('kasse.onBank.open')} context={t('kasse.onBank.title')} onClick={() => navigate('/kasse?tab=kassen')} />
      </div>
      <ul className="bank-settlement-list">
        {rows.map((r) => (
          <li key={r.id} className="bank-settlement-row">
            <span className="bank-settlement-name">{r.name}</span>
            <span className="bank-settlement-url">
              {r.ledgerAccountNumber}
              {r.ledgerAccountName !== undefined && r.ledgerAccountName !== '' ? ` ${r.ledgerAccountName}` : ''}
            </span>
            <span className="bank-settlement-url">{r.currency}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default KassenOnBank;

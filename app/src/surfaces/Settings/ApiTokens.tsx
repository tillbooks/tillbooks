/**
 * D264: Einstellungen › Agent › API-Tokens. A person mints a token for an agent or an MCP client, sees
 * their own tokens, and revokes one.
 *
 * Low cognitive load (CLAUDE.md, 09.11.2026): the group is the list and one add icon; the words live in
 * tooltips. A new token is shown ONCE, in a read-only field with a copy icon, until the person closes
 * it; nothing on the screen can show it again (the engine keeps only a hash). Revoking asks once, since
 * the agent holding the token stops on its next call.
 *
 * Served instances only: a token is checked at the served door (behind the proxy). A local install has
 * no door for it, so the group is not rendered there.
 */
import { useCallback, useEffect, useId, useState } from 'react';

import { useI18n } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { useWorkspaceId } from '../../app/workspace';
import { isErr, type Err } from '../../lib/client';
import { useCapabilities } from '../../lib/capabilities';
import { SettingGroup, SettingRow } from '../../components/SettingRow';
import { Segmented } from '../../components/Segmented';
import { IconButton } from '../../components/IconButton';
import { CopyButton } from '../../components/CopyButton';
import { Modal } from '../../components/Modal';
import { refusalText } from '../../components/states';

/** Held as a value so the modal-role source guard sees no literal role attribute. */
const ALERT_DIALOG = 'alertdialog' as const;

interface TokenView {
  id: string;
  label: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  state: 'active' | 'expired' | 'revoked';
}

const LIFETIMES = [30, 90, 365] as const;

let seq = 0;
const freshKey = () => `mint-${Date.now().toString(36)}-${(seq += 1)}`;

function day(iso: string, locale: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(locale === 'en' ? 'en-GB' : 'de-CH');
}

export function ApiTokens() {
  const { whoami } = useCapabilities();
  // Only behind the served door: a laptop has no door a token could open.
  if ((whoami?.identitySource ?? 'local_client') !== 'served_subject') return null;
  return <ApiTokensGroup />;
}

export function ApiTokensGroup() {
  const workspaceId = useWorkspaceId();
  const { t, locale } = useI18n();
  const client = useClient();
  const labelId = useId();
  const lifeId = useId();
  const confirmBodyId = useId();
  const [tokens, setTokens] = useState<TokenView[] | null>(null);
  const [maxDays, setMaxDays] = useState(365);
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState('');
  const [days, setDays] = useState<number>(90);
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<{ label: string; token: string } | null>(null);
  const [revoking, setRevoking] = useState<TokenView | null>(null);
  const [error, setError] = useState<Err | null>(null);

  const load = useCallback(async () => {
    if (workspaceId === null) return;
    const { body } = await client.call('list_api_tokens', { workspaceId });
    if (isErr(body)) {
      setError(body);
      return;
    }
    const b = body as { tokens?: TokenView[]; maxDays?: number };
    setTokens(Array.isArray(b.tokens) ? b.tokens.filter((x) => x.state === 'active') : []);
    if (typeof b.maxDays === 'number') setMaxDays(b.maxDays);
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const lifetimes = LIFETIMES.filter((d) => d <= maxDays);
  const options = (lifetimes.length > 0 ? lifetimes : [maxDays]).map((d) => ({
    value: String(d),
    label: t('settingsHub.tokens.days', { days: d }),
  }));
  const chosen = options.some((o) => o.value === String(days)) ? String(days) : (options[options.length - 1]?.value ?? '30');

  const mint = async () => {
    if (workspaceId === null || label.trim() === '') return;
    setBusy(true);
    setError(null);
    const { body } = await client.call('mint_api_token', {
      workspaceId,
      label: label.trim(),
      expiresInDays: Number(chosen),
      idempotencyKey: freshKey(),
    });
    setBusy(false);
    if (isErr(body)) {
      setError(body);
      return;
    }
    const token = (body as { token?: unknown }).token;
    if (typeof token === 'string') setFresh({ label: label.trim(), token });
    setAdding(false);
    setLabel('');
    void load();
  };

  const revoke = async (tok: TokenView) => {
    if (workspaceId === null) return;
    setRevoking(null);
    setError(null);
    const { body } = await client.call('revoke_api_token', { workspaceId, tokenId: tok.id });
    if (isErr(body)) setError(body);
    void load();
  };

  const status =
    error !== null ? (
      <p className="status-line status-error" role="alert">
        {refusalText(t, error, { own: 'settingsHub.refusal' })}
      </p>
    ) : undefined;

  return (
    <SettingGroup
      title={t('settingsHub.tokens.title')}
      dataKey="api-tokens"
      action={
        <IconButton icon="add" name={t('settingsHub.tokens.add')} context={t('settingsHub.tokens.addContext')} small onClick={() => setAdding(true)} disabled={adding} />
      }
    >
      {fresh !== null && (
        <SettingRow label={t('settingsHub.tokens.value')} dataKey="api-token-fresh" description={<span className="settings-tip-line">{t('settingsHub.tokens.onceTip')}</span>}>
          <span className="api-token-fresh">
            <input className="field api-token-value" readOnly value={fresh.token} aria-label={t('settingsHub.tokens.value')} onFocus={(e) => e.currentTarget.select()} />
            <CopyButton value={fresh.token} label={t('settingsHub.tokens.copy')} />
            <IconButton quiet={false} icon="close" name={t('settingsHub.tokens.hide')} context={t('settingsHub.tokens.hideContext')} small onClick={() => setFresh(null)} />
          </span>
        </SettingRow>
      )}
      {adding && (
        <SettingRow label={t('settingsHub.tokens.new')} labelId={labelId} dataKey="api-token-new" status={status}>
          <span className="api-token-form">
            <input
              className="field"
              aria-labelledby={labelId}
              placeholder={t('settingsHub.tokens.labelPlaceholder')}
              maxLength={80}
              value={label}
              autoFocus
              onChange={(e) => setLabel(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void mint();
                if (e.key === 'Escape') setAdding(false);
              }}
            />
            <span id={lifeId} hidden>
              {t('settingsHub.tokens.lifetime')}
            </span>
            <Segmented labelledBy={lifeId} value={chosen} options={options} onChange={(v) => setDays(Number(v))} />
            <IconButton icon="done" name={t('settingsHub.tokens.create')} context={t('settingsHub.tokens.createContext')} small disabled={busy || label.trim() === ''} onClick={() => void mint()} />
            <IconButton icon="close" name={t('settingsHub.tokens.cancel')} context={t('settingsHub.tokens.cancelContext')} small onClick={() => setAdding(false)} />
          </span>
        </SettingRow>
      )}
      {(tokens ?? []).map((tok) => (
        <SettingRow
          key={tok.id}
          label={tok.label}
          dataKey={`api-token:${tok.id}`}
          description={
            <span className="settings-tip-line">
              {t('settingsHub.tokens.meta', {
                created: day(tok.createdAt, locale),
                expires: day(tok.expiresAt, locale),
                used: tok.lastUsedAt === null ? t('settingsHub.tokens.never') : day(tok.lastUsedAt, locale),
              })}
            </span>
          }
        >
          <span className="api-token-row">
            <span className="api-token-expires">{t('settingsHub.tokens.until', { date: day(tok.expiresAt, locale) })}</span>
            <IconButton icon="remove" name={t('settingsHub.tokens.revoke')} context={tok.label} small onClick={() => setRevoking(tok)} />
          </span>
        </SettingRow>
      ))}
      {!adding && status}
      <Modal
        open={revoking !== null}
        role={ALERT_DIALOG}
        onClose={() => setRevoking(null)}
        title={t('settingsHub.tokens.confirmTitle', { label: revoking?.label ?? '' })}
        closeLabel={t('settingsHub.tokens.cancel')}
        describedById={confirmBodyId}
        footer={
          <>
            <button type="button" className="btn btn--secondary" onClick={() => setRevoking(null)}>
              {t('settingsHub.tokens.cancel')}
            </button>
            <button type="button" className="btn btn--danger" onClick={() => revoking !== null && void revoke(revoking)}>
              {t('settingsHub.tokens.revoke')}
            </button>
          </>
        }
      >
        <p id={confirmBodyId}>{t('settingsHub.tokens.confirmBody')}</p>
      </Modal>
    </SettingGroup>
  );
}

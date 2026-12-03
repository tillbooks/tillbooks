/**
 * D236 ek-ch-margin (D02 US-D02.80, MWSTG Art. 24a): the item page's margin-scheme flag, an Einkauf-owned block the
 * Artikel page mounts with one line. Shown only while the workspace setting `purchasing.margin_scheme` is on (off by
 * default): until then the flag is never read and cannot be set, so the block renders nothing.
 *
 * One flag icon, pressed while the item is a Sammlerstück, its words on hover. It writes through
 * `item_set_margin_scheme` (needs `post`, with its own key); the engine re-checks the setting (`setting_off`).
 * The flag itself is read from `get_item` (`marginScheme`). A refusal shows its own words.
 */
import { useCallback, useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useT } from '../../i18n';
import { useCan, CAP } from '../../lib/capabilities';
import { IconButton } from '../../components/IconButton';
import { ErrorBanner } from '../../components/states';
import './ItemMarginScheme.css';

export const MARGIN_SCHEME_KEY = 'purchasing.margin_scheme';

export function ItemMarginScheme({ workspaceId, itemId }: { workspaceId: string; itemId: string }) {
  const t = useT();
  const client = useClient();
  const canPost = useCan(CAP.post);
  const [settingOn, setSettingOn] = useState(false);
  const [flagged, setFlagged] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Err | null>(null);

  const load = useCallback(async () => {
    const [setting, item] = await Promise.all([
      client.call('settings_get', { workspaceId, key: MARGIN_SCHEME_KEY }),
      client.call('get_item', { workspaceId, itemId }),
    ]);
    const row = isErr(setting.body) ? undefined : (setting.body as { setting?: { key?: unknown; value?: unknown } }).setting;
    setSettingOn(row?.key === MARGIN_SCHEME_KEY && row.value === true);
    setFlagged(isErr(item.body) ? null : (item.body as { marginScheme?: unknown }).marginScheme === true);
  }, [client, workspaceId, itemId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!settingOn || flagged === null) return null;

  const toggle = async () => {
    setBusy(true);
    setError(null);
    const res = await client.call('item_set_margin_scheme', { workspaceId, itemId, marginScheme: !flagged, idempotencyKey: crypto.randomUUID() });
    setBusy(false);
    if (isErr(res.body)) {
      setError(res.body);
      return;
    }
    setFlagged((res.body as { marginScheme?: unknown }).marginScheme === true);
  };

  return (
    <section className="item-margin" aria-label={t('item.marginScheme.title')} data-testid="item-margin-scheme">
      <IconButton
        icon="flag"
        small
        name={flagged ? t('item.marginScheme.turnOff') : t('item.marginScheme.turnOn')}
        context={flagged ? t('item.marginScheme.on') : t('item.marginScheme.off')}
        aria-pressed={flagged}
        disabled={busy || !canPost}
        onClick={() => void toggle()}
      />
      {error !== null && <ErrorBanner error={error} />}
    </section>
  );
}

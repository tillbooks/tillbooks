/**
 * D236 ek-ch-margin (D02 US-D02.80, MWSTG Art. 24a): the item page's margin-scheme flag, an Einkauf-owned block the
 * Artikel page mounts with one line. Shown only while the workspace setting `purchasing.margin_scheme` is on (off by
 * default): until then the flag is never read and cannot be set, so the block renders nothing.
 *
 * One flag icon, pressed while the item is a Sammlerstück, its words on hover. It writes through
 * `item_set_margin_scheme` (needs `post`, with its own key); the engine re-checks the setting (`setting_off`).
 * The flag itself is read from `get_item` (`marginScheme`). A refusal shows its own words.
 */
import { useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { RECORD } from '../../lib/desk';
import { useBeside, useDesk, useDeskRead } from '../../lib/useDesk';
import { useT } from '../../i18n';
import { useCan, CAP } from '../../lib/capabilities';
import { IconButton } from '../../components/IconButton';
import { ErrorBanner, refusalText } from '../../components/states';
import './ItemMarginScheme.css';

export const MARGIN_SCHEME_KEY = 'purchasing.margin_scheme';

/** Read for the version of the item's desk; the switch goes over it, whichever page holds this block. */
export function ItemMarginScheme({ workspaceId, itemId }: { workspaceId: string; itemId: string }) {
  const t = useT();
  const client = useClient();
  const canPost = useCan(CAP.post);
  const desk = useDesk('item', itemId, workspaceId);
  const beside = useBeside(desk);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Err | null>(null);
  // What cannot be read again stays, its refusal beside it.
  const { value, error: stale, again } = useDeskRead(desk, JSON.stringify([MARGIN_SCHEME_KEY, itemId]), async () => {
    const [setting, item] = await Promise.all([client.call('settings_get', { workspaceId, key: MARGIN_SCHEME_KEY }), client.call('get_item', { workspaceId, itemId })]);
    if (isErr(setting.body)) return setting.body;
    if (isErr(item.body)) return item.body;
    const row = (setting.body as { setting?: { key?: unknown; value?: unknown } }).setting;
    return { on: row?.key === MARGIN_SCHEME_KEY && row.value === true, flagged: (item.body as { marginScheme?: unknown }).marginScheme === true };
  });

  if (value === null || !value.on) return null;
  const { flagged } = value;

  const toggle = async () => {
    setBusy(true);
    setError(null);
    const end = await beside({
      name: t('item.marginScheme.title'),
      why: (e) => refusalText(t, e),
      order: RECORD,
      act: async ({ key, send }) => {
        const res = await send('item_set_margin_scheme', { itemId, marginScheme: !flagged, idempotencyKey: key });
        return isErr(res as Err) ? { refused: res as Err } : { done: null };
      },
    });
    setBusy(false);
    if ('refused' in end) setError(end.refused);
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
      {error !== null ? <ErrorBanner error={error} /> : stale !== null && <ErrorBanner error={stale} context="read" onRetry={again} />}
    </section>
  );
}

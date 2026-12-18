/**
 * The /bank header's fetch marks (owner, 15.12.2026): per EBICS bank, ONE icon that says when the bank
 * was last fetched and whether that worked, beside "Kontoauszug holen". Icon only: the bank glyph and the
 * status dot; the words (last fetch, nothing new, next run, a refusal and its remedy) open on hover or
 * focus. It is the Übersicht band's own mark (`BankMark`, `lampOf`), so the two places never disagree.
 *
 * One read, the same `dashboard_tile` for `bank_inbox` the band makes. It reads again when the page's own
 * fetch ends (`fetchBusy` drops), on focus, and every minute while visible. A failed read shows nothing:
 * the mark is a status, it never blocks the inbox.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useT } from '../../i18n';
import { bookToday } from '../../lib/bookDay';
import { ATTENTION_REFRESH_MS } from '../Attention/attentionSummary';
import { BankMark, lampOf, parseBankBand, type BankBandTile } from '../Uebersicht/BankBand';
import '../Uebersicht/BankBand.css';

export function FetchMarks({ workspaceId, fetchBusy }: { workspaceId: string | null; fetchBusy: boolean }) {
  const t = useT();
  const client = useClient();
  const [tile, setTile] = useState<BankBandTile | null>(null);
  const live = useRef(true);

  const load = useCallback(async () => {
    if (workspaceId === null) return;
    const today = bookToday();
    const res = await client.call('dashboard_tile', { workspaceId, tile: 'bank_inbox', from: today, to: today });
    if (!live.current) return;
    setTile(isErr(res.body) ? null : parseBankBand(res.body));
  }, [client, workspaceId]);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  // The first read, and a read after the page's own fetch ends.
  useEffect(() => {
    if (!fetchBusy) void load();
  }, [load, fetchBusy]);

  useEffect(() => {
    if (workspaceId === null) return undefined;
    const quiet = (): void => {
      if (document.visibilityState !== 'hidden') void load();
    };
    const timer = window.setInterval(quiet, ATTENTION_REFRESH_MS);
    window.addEventListener('focus', quiet);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', quiet);
    };
  }, [load, workspaceId]);

  if (tile === null) return null;
  const channels = tile.channels.filter((c) => c.state !== 'retired');
  if (channels.length === 0) return null;
  const accountName = (id: string) => tile.accounts.find((a) => a.bankAccountId === id)?.name ?? '';
  return (
    <span className="bank-fetch-marks" data-testid="bank-fetch-marks">
      {channels.map((c) => (
        <BankMark
          key={c.connectionId}
          iconOnly
          lamp={lampOf(t, c, { busy: fetchBusy && c.state === 'active', pressError: null, autoAvailable: tile.autoAvailable !== false })}
          bank={c.bankName ?? t('dashboard.bankBand.bankFallback')}
          accountName={accountName}
        />
      ))}
    </span>
  );
}

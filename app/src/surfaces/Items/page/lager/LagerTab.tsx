/**
 * The tab «Lager» of the item page (slice P3, D324; frame: docs/ux/artikel-lager-einkauf-frame.md). The main object is the
 * stock line; one card below shows what the open figure is made of. The part takes an item id and nothing of the shell:
 * the shell may hand it which figure is open (`sel`, `onSel`), alone it keeps that itself and starts on «Am Lager».
 */
import { useCallback, useMemo, useState, type ReactNode } from 'react';

import { useWorkspaceId } from '../../../../app/workspace';
import { ErrorBanner, PermissionDenied, Skeleton, useSkeletonHold } from '../../../../components/states';
import { VOCABULARY } from '../../../../components/icons';
import { useT } from '../../../../i18n';
import { CAP, useCan } from '../../../../lib/capabilities';
import { InRoom, useItemRoom } from '../parts/ItemRoom';
import { unitWord } from '../parts/qty';
import { StockLine } from '../parts/StockLine';
import { LagerContext, type LagerContextValue } from './context';
import { BlockedCard, FreeCard, InboundCard, ReservedCard } from './FigureCards';
import { binsOf, type Bin, type LagerDoor } from './model';
import { MovesCard } from './MovesCard';
import { PlacesCard } from './PlacesCard';
import { useLager } from './useLager';
import '../parts/card.css';
import './LagerTab.css';

const HistoryGlyph = VOCABULARY.history.glyph;

const CARDS: Record<LagerDoor, () => ReactNode> = {
  on_hand: () => <PlacesCard />,
  blocked: () => <BlockedCard />,
  reserved: () => <ReservedCard />,
  free: () => <FreeCard />,
  inbound: () => <InboundCard />,
  moves: () => <MovesCard />,
};

export interface LagerTabProps {
  itemId: string;
  sel?: LagerDoor;
  onSel?: (door: LagerDoor) => void;
}

/** One page per item. */
export function LagerTab(props: LagerTabProps) {
  return (
    <InRoom id={props.itemId}>
      <Page key={`${useWorkspaceId()}:${props.itemId}`} {...props} />
    </InRoom>
  );
}

function Page({ itemId, sel, onSel }: LagerTabProps) {
  const t = useT();
  const canWrite = useCan(CAP.manageMasterData);
  const { value: data, reading: loading, error, again } = useLager(itemId);
  const [own, setOwn] = useState<LagerDoor>('on_hand');
  const { card } = useItemRoom();
  const door = sel ?? own;
  const open = useCallback(
    (next: LagerDoor) => {
      setOwn(next);
      onSel?.(next);
    },
    [onSel],
  );
  const ahead = useCallback(
    (bin: Bin) => (data?.ahead ?? []).reduce((n, m) => (m.locationId === bin.locationId && (bin.serialId === null ? m.lotId === bin.lotId : m.serialId === bin.serialId) ? n + m.qty : n), 0),
    [data],
  );
  const value = useMemo<LagerContextValue | null>(
    () => (data === null ? null : { itemId, data, bins: binsOf(data.stock, data.lots, data.serials, data.locations, data.known), unit: unitWord(t, data.stock.unit), canWrite, open, ahead }),
    [itemId, data, canWrite, open, ahead, t],
  );
  const waiting = useSkeletonHold(loading && data === null);

  if (error !== null && data === null) {
    if (error.error === 'permission_denied') return <PermissionDenied />;
    // A service or a set has no stock of its own: that is a fact about the item, not a failure.
    if (error.error === 'item_not_stockable') return <p className="ip-empty">{t('itemLager.empty.notStocked')}</p>;
    return <ErrorBanner error={error} context="read" onRetry={again} />;
  }
  if (value === null || waiting) return <Skeleton rows={6} />;
  const { stock } = value.data;
  return (
    <LagerContext.Provider value={value}>
      <div className="lager-tab">
        {error === null ? null : <ErrorBanner error={error} context="read" onRetry={again} />}
        <div className="lager-tab__line">
          <StockLine stock={stock} warehouses={value.data.warehouses} locations={value.data.locations} sel={door} onOpen={open} />
          <button type="button" className="btn btn--ghost btn--sm lager-tab__moves" aria-pressed={door === 'moves'} onClick={() => open('moves')}>
            <HistoryGlyph size={16} />
            {t('itemLager.figure.moves')}
          </button>
        </div>
        <section ref={card} tabIndex={-1} className="ip-card" aria-label={t(`itemLager.figure.${door}`)} aria-busy={loading}>
          {door === 'on_hand' && value.bins.length === 0 ? <p className="ip-empty">{t('itemLager.empty.on_hand')}</p> : CARDS[door]()}
        </section>
      </div>
    </LagerContext.Provider>
  );
}

export default LagerTab;

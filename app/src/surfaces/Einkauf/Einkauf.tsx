/**
 * UI pass 25.11.2026, area 6: THE EINKAUF PAGE, the owner's pick A "Liste mit Zeile"
 * (`docs/planning/artifacts/ui-pass-2511/areas/einkauf.js`). One page with five tabs: Anforderungen, Bestellungen,
 * Wareneingänge, Bezugskosten, Abgleich. The tab IS the route (`/requisitions`, `/purchasing`, `/goods-receipts`,
 * `/landed-costs`, `/three-way-match`), so the menu, every old link and a bookmark land on the right tab.
 *
 *  - Each tab mounts the existing surface embedded, so every verb, refusal and test of theirs holds unchanged. This
 *    page owns the title, the help and the ONE page gear.
 *  - The gear carries «Seite zeigen als» (`purchasing.page_layout`, person, D172): `list` (A, the default) opens an
 *    order under its row; `split` (C) shows the list and the chosen order side by side. Then the tab's own columns.
 *  - The tabs count what waits: requisitions to approve, open orders, match exceptions. A refused read leaves the
 *    count off, never a zero that is not true.
 */
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { useT } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { usePref } from '../../lib/prefs';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Tabs } from '../../components/Tabs';
import { PageViewMenu } from '../../components/PageViewMenu';
import { ListColumnChips } from '../../components/PrefChips';
import { Purchasing } from '../Purchasing/Purchasing';
import { Requisitions } from '../Requisitions';
import { GoodsReceipt } from '../GoodsReceipt';
import { LandedCosts } from '../LandedCosts';
import { ThreeWayMatch } from '../ThreeWayMatch';
import {
  GR_LIST_COLUMNS,
  GR_LIST_COLUMNS_DEFAULT,
  PO_LIST_COLUMNS,
  PO_LIST_COLUMNS_DEFAULT,
  REQ_LIST_COLUMNS,
  REQ_LIST_COLUMNS_DEFAULT,
} from '../../../../src/core/customization/prefDefs/purchasing.js';
import './Einkauf.css';

export type EinkaufTab = 'req' | 'po' | 'gr' | 'lc' | 'match';

export const EINKAUF_TAB_ORDER: readonly EinkaufTab[] = ['req', 'po', 'gr', 'lc', 'match'];

export const EINKAUF_TAB_ROUTES: Record<EinkaufTab, string> = {
  req: '/requisitions',
  po: '/purchasing',
  gr: '/goods-receipts',
  lc: '/landed-costs',
  match: '/three-way-match',
};

export const PAGE_LAYOUT_KEY = 'purchasing.page_layout';

/** The stored layout as one of the two built values; anything else reads as the default list. */
export function pageLayoutOf(stored: unknown): 'list' | 'split' {
  return stored === 'split' ? 'split' : 'list';
}

interface Counts {
  req: number | null;
  po: number | null;
  match: number | null;
}

function listOf(body: Parameters<typeof isErr>[0], key: string): unknown[] | null {
  if (isErr(body) || body === null || typeof body !== 'object') return null;
  const list = (body as Record<string, unknown>)[key];
  return Array.isArray(list) ? list : null;
}

function useCounts(tab: EinkaufTab): Counts {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [counts, setCounts] = useState<Counts>({ req: null, po: null, match: null });
  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    const count = async (verb: string, key: string, keep: (row: Record<string, unknown>) => boolean): Promise<number | null> => {
      try {
        const res = await client.call(verb, { workspaceId });
        const list = listOf(res.body, key);
        return list === null ? null : list.filter((r) => r !== null && typeof r === 'object' && keep(r as Record<string, unknown>)).length;
      } catch {
        return null;
      }
    };
    void Promise.all([
      count('requisition_list', 'requisitions', (r) => r.status === 'pending_approval'),
      count('po_list', 'pos', (r) => r.status === 'draft' || r.status === 'sent'),
      count('match_three_way_exceptions', 'exceptions', () => true),
    ]).then(([req, po, match]) => {
      if (live) setCounts({ req, po, match });
    });
    return () => {
      live = false;
    };
    // The tab is a dependency on purpose: a change in one tab (an order sent, a match saved) shows in the counts.
  }, [client, workspaceId, tab]);
  return counts;
}

function TabColumns({ tab }: { tab: EinkaufTab }) {
  const t = useT();
  if (tab === 'po')
    return <ListColumnChips prefKey="purchasing.columns" all={PO_LIST_COLUMNS} defaults={PO_LIST_COLUMNS_DEFAULT} label={t('po.d.gear.columns')} labelOf={(c) => t(`po.d.column.${c}`)} />;
  if (tab === 'req')
    return (
      <ListColumnChips
        prefKey="requisitions.columns"
        all={REQ_LIST_COLUMNS}
        defaults={REQ_LIST_COLUMNS_DEFAULT}
        label={t('requisitions.list.columns')}
        labelOf={(c) => t(`requisitions.col.${c}`)}
      />
    );
  if (tab === 'gr')
    return (
      <ListColumnChips
        prefKey="goods_receipts.columns"
        all={GR_LIST_COLUMNS}
        defaults={GR_LIST_COLUMNS_DEFAULT}
        label={t('goodsReceipt.list.columns')}
        labelOf={(c) => t(`goodsReceipt.list.column.${c}`)}
      />
    );
  return null;
}

const COLUMN_KEYS: Partial<Record<EinkaufTab, string>> = { po: 'purchasing.columns', req: 'requisitions.columns', gr: 'goods_receipts.columns' };

/** `tab` is set by the route; `/purchasing`, the page's own route, opens the orders. */
export function Einkauf({ tab = 'po' }: { tab?: EinkaufTab } = {}) {
  const t = useT();
  const navigate = useNavigate();
  const counts = useCounts(tab);
  const [stored] = usePref<string>(PAGE_LAYOUT_KEY);
  const layout = pageLayoutOf(stored);
  const columnsKey = COLUMN_KEYS[tab];

  const label = (id: EinkaufTab) => {
    const n = id === 'req' ? counts.req : id === 'po' ? counts.po : id === 'match' ? counts.match : null;
    return n === null || n === 0 ? t(`einkauf.tab.${id}`) : `${t(`einkauf.tab.${id}`)} ${n}`;
  };

  return (
    <section className="einkauf" aria-labelledby="einkauf-title" data-layout={layout}>
      <SurfaceHeader
        title={t('einkauf.title')}
        titleId="einkauf-title"
        help={<SurfaceHelp surface="Einkauf" />}
        actions={
          <PageViewMenu
            keys={columnsKey === undefined ? [PAGE_LAYOUT_KEY] : [PAGE_LAYOUT_KEY, columnsKey]}
            allHref="/my-settings?area=purchasing"
            lead={<TabColumns tab={tab} />}
          />
        }
      />
      <Tabs label={t('einkauf.tabs')} activeId={tab} onChange={(id) => navigate(EINKAUF_TAB_ROUTES[id as EinkaufTab])} tabs={EINKAUF_TAB_ORDER.map((id) => ({ id, label: label(id) }))}>
        <div className="einkauf__panel">
          {tab === 'req' ? (
            <Requisitions embedded />
          ) : tab === 'po' ? (
            <Purchasing embedded layout={layout} />
          ) : tab === 'gr' ? (
            <GoodsReceipt embedded />
          ) : tab === 'lc' ? (
            <LandedCosts embedded />
          ) : (
            <ThreeWayMatch embedded />
          )}
        </div>
      </Tabs>
    </section>
  );
}

export default Einkauf;

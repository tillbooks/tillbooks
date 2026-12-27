/**
 * The gear of Kreditoren: the view, for oneself, and for whoever may change the company's settings also what everybody starts
 * with; then the choices of the view on screen. A person's own choice wins over the start.
 */
import { useId, useState } from 'react';

import { useT } from '../../i18n';
import { isErr } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { CAP, useCan } from '../../lib/capabilities';
import { usePref, usePrefsCatalog } from '../../lib/prefs';
import { PageViewMenu } from '../../components/PageViewMenu';
import { Segmented } from '../../components/Segmented';
import { PAYABLES_LAYOUT_COMPANY_KEY, PAYABLES_PAGE_LAYOUTS } from '../../../../src/core/customization/prefDefs/payables.js';

export type BillsLayout = (typeof PAYABLES_PAGE_LAYOUTS)[number];
const KEY = 'payables.page_layout';

const KEYS: Record<BillsLayout, readonly string[]> = {
  jobs: [KEY, 'payables.row_open', 'payables.pay_horizon_days', 'payables.aging'],
  list: [KEY, 'payables.row_open', 'payables.columns', 'payables.aging'],
  side: [KEY, 'payables.aging'],
};

/** The two choices of an opened row as lines: offered only while it is lines. */
const LINE_KEYS = ['payables.row_acts', 'payables.row_states'];

export function BillsGear({ workspaceId, layout }: { workspaceId: string; layout: BillsLayout }) {
  const [rowOpen] = usePref<string>('payables.row_open');
  const keys = layout === 'list' && rowOpen === 'lines' ? KEYS.list.flatMap((key) => (key === 'payables.row_open' ? [key, ...LINE_KEYS] : [key])) : KEYS[layout];
  const t = useT();
  const mayStart = useCan(CAP.manageSettings);
  return <PageViewMenu keys={keys} labels={{ 'payables.row_acts': t('bills.act.gearActs'), 'payables.row_states': t('bills.act.gearStates') }} allHref="/my-settings?area=payables" {...(mayStart ? { lead: <CompanyStart workspaceId={workspaceId} /> } : {})} />;
}

/** What everybody starts with who has not chosen: a setting of the company, stored at once like every choice here. */
function CompanyStart({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const client = useClient();
  const { prefs, reload } = usePrefsCatalog();
  const labelId = useId();
  const [chosen, setChosen] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const start = chosen ?? String(prefs?.find((p) => p.key === KEY)?.default ?? PAYABLES_PAGE_LAYOUTS[0]);
  const store = async (value: string) => {
    setChosen(value);
    setFailed(false);
    const response = await client.call('settings_set', { workspaceId, key: PAYABLES_LAYOUT_COMPANY_KEY, value, idempotencyKey: `payables-start-${crypto.randomUUID()}` });
    if (isErr(response.body)) setFailed(true);
    await reload();
    setChosen(null);
  };
  return (
    <div className="page-view__choice">
      <span className="page-view__label" id={labelId}>{t('bills.work.start')}</span>
      <span>
        <Segmented labelledBy={labelId} value={start as BillsLayout} options={PAYABLES_PAGE_LAYOUTS.map((value) => ({ value, label: t(`bills.work.layout.${value}`) }))} onChange={(value) => void store(value)} />
        {failed && <span role="alert" className="bills-gear-failed">{t('bills.work.startFailed')}</span>}
      </span>
    </div>
  );
}

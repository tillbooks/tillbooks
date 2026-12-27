/**
 * The gear of Offene Posten (the owner's answer of 22.12.2026): which of the three views, for oneself, and for whoever may
 * change the company's settings also what everybody starts with. A person's own choice wins over that start.
 *
 * The fourth view of the setting, the OP-Liste with its key date, stands in Meine Einstellungen; its gear leads back here.
 */
import { useId, useState } from 'react';

import { useT } from '../../i18n';
import { isErr } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { CAP, useCan } from '../../lib/capabilities';
import { usePref, usePrefsCatalog } from '../../lib/prefs';
import { PageViewMenu } from '../../components/PageViewMenu';
import { Segmented } from '../../components/Segmented';

export const LAYOUTS = ['worklist', 'timeline', 'account'] as const;
export type Layout = (typeof LAYOUTS)[number];
const KEY = 'open_items.page_layout';

/** What belongs to the view on screen. */
const KEYS: Record<Layout | 'ledger', readonly string[]> = {
  ledger: ['open_items.pay_in_row'],
  worklist: ['open_items.aging_view', 'open_items.pay_in_row'],
  timeline: ['open_items.timeline_span', 'open_items.pay_in_row'],
  account: ['open_items.after_post', 'open_items.pay_in_row'],
};

export function ViewGear({ workspaceId, layout, onLayout }: { workspaceId: string; layout: Layout | 'ledger'; onLayout: () => void }) {
  const t = useT();
  const [, setLayout] = usePref<string>(KEY);
  const mayStart = useCan(CAP.manageSettings);
  const labelId = useId();
  const options = LAYOUTS.map((value) => ({ value, label: t(`openItems.view.${value}`) }));
  return (
    <PageViewMenu
      keys={KEYS[layout]}
      allHref="/my-settings?area=open_items"
      head={
        <>
          <div className="page-view__choice">
            <span className="page-view__label" id={labelId}>{t('openItems.view.layout')}</span>
            <Segmented
              labelledBy={labelId}
              value={layout as Layout}
              options={options}
              onChange={(next) => {
                onLayout();
                void setLayout(next);
              }}
            />
          </div>
          {mayStart && <CompanyStart workspaceId={workspaceId} options={options} />}
        </>
      }
    />
  );
}

/** What everybody starts with who has not chosen: a setting of the company, stored at once like every choice here. */
function CompanyStart({ workspaceId, options }: { workspaceId: string; options: readonly { value: Layout; label: string }[] }) {
  const t = useT();
  const client = useClient();
  const { prefs, reload } = usePrefsCatalog();
  const labelId = useId();
  const [chosen, setChosen] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const start = chosen ?? String(prefs?.find((p) => p.key === KEY)?.default ?? '');
  const store = async (value: string) => {
    setChosen(value);
    setFailed(false);
    const response = await client.call('settings_set', { workspaceId, key: 'open_items.company.page_layout', value, idempotencyKey: `open-items-start-${crypto.randomUUID()}` });
    if (isErr(response.body)) setFailed(true);
    await reload();
    setChosen(null);
  };
  return (
    <div className="page-view__choice">
      <span className="page-view__label" id={labelId}>{t('openItems.view.start')}</span>
      <span>
        <Segmented labelledBy={labelId} value={start as Layout} options={options} onChange={(value) => void store(value)} />
        {failed && <span role="alert" className="oi-gear-failed">{t('openItems.view.startFailed')}</span>}
      </span>
    </div>
  );
}

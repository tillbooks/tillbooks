/**
 * D243, cluster R: THE KASSE PAGE at `/kasse`, to the owner's layout pick of 25.11.2026.
 *
 *  - A "Reiter mit Zeile" (the default): five tabs, Kassenbuch, Kassensturz, Tagesumsatz, Verkauf and Kassen, each
 *    a list whose row opens below itself. The Kassenbuch has the entry in one line on top.
 *  - C "Kassenbuch als Auszug": the Kassen as tiles over one running statement, day by day (`Statement`). The
 *    Kassensturz, the Tagesumsatz, the Verkauf and the Kassen open in place from it.
 *
 * Which one shows is a person's view, `cash.page_layout`, set in the page gear («Seite zeigen als») beside
 * `cash.closed_days`. The register, the month and the filters live in ONE read (`useCashBook`) held here, so they
 * stay put across a layout switch and the header's download reads the very book on screen.
 *
 * Deep links keep working in both layouts: `?tab=kassensturz` (a Pendenz), `?tab=kassen` (the Bankkonten panel).
 */
import { useEffect, useState, type ReactNode } from 'react';

import { usePageParams } from '../../lib/addressState';
import { useI18n } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { usePref } from '../../lib/prefs';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Tabs } from '../../components/Tabs';
import { IconButton } from '../../components/IconButton';
import { PageViewMenu } from '../../components/PageViewMenu';
import { EmptyState, PermissionDenied, isRightRefusal } from '../../components/states';
import { CAP, useCan, useCapabilities } from '../../lib/capabilities';
import { Kassenbuch } from './Kassenbuch/Kassenbuch';
import { useCashBook, type CashBookState } from './Kassenbuch/useCashBook';
import { bookCsv, downloadText, periodRange } from './Kassenbuch/model';
import { BookBar, type BarExtra } from './Kassenbuch/BookBar';
import { Statement } from './Statement/Statement';
import { Kassensturz } from './Kassensturz/Kassensturz';
import { Tagesumsatz } from './Tagesumsatz/Tagesumsatz';
import { Verkauf } from './Verkauf/Verkauf';
import { Kassen } from './Kassen/Kassen';
import { useWorkspaceId } from '../../app/workspace';
import './Kasse.css';

type TabId = 'kassenbuch' | 'kassensturz' | 'tagesumsatz' | 'verkauf' | 'kassen';

interface KasseTab {
  readonly id: TabId;
  /** The message key of the tab's word. */
  readonly labelKey: string;
}

/** The tabs of layout A, left to right. */
export const TABS: readonly KasseTab[] = [
  { id: 'kassenbuch', labelKey: 'kasse.tab.kassenbuch' },
  { id: 'kassensturz', labelKey: 'kasse.tab.kassensturz' },
  { id: 'tagesumsatz', labelKey: 'kasse.tab.tagesumsatz' },
  { id: 'verkauf', labelKey: 'kasse.tab.verkauf' },
  { id: 'kassen', labelKey: 'kasse.tab.kassen' },
];

/** R06 takes the workspace id as a prop, and the balances the page already read. */
function KassenTab({ balances, lastCounts }: { balances: Record<string, number>; lastCounts: CashBookState['lastCounts'] }) {
  const workspaceId = useWorkspaceId();
  return workspaceId === null ? null : <Kassen workspaceId={workspaceId} balances={balances} lastCounts={lastCounts} />;
}

/** `pos.enabled`, the workspace's counter sale (R04). Off by default; null while it is read. */
function usePosEnabled(): boolean | null {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    void client.call('settings_get', { workspaceId, key: 'pos.enabled' }).then((res) => {
      if (!live) return;
      // An unreadable setting leaves the tab to say so itself (the counter sale answers module_off).
      setOn(isErr(res.body) ? true : (res.body as { setting?: { value?: unknown } }).setting?.value === 'on');
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);
  return on;
}

/** The counter sale, or its way to be switched on (the R04 default is off). */
function VerkaufPart({ posEnabled }: { posEnabled: boolean | null }) {
  const { t } = useI18n();
  if (posEnabled === false) {
    return <EmptyState title={t('kasse.pos.off.title')} hint={t('kasse.pos.off.hint')} action={{ label: t('kasse.pos.off.action'), to: '/settings/verkauf?focus=pos.enabled' }} />;
  }
  return posEnabled === null ? null : <Verkauf />;
}

/**
 * Every tab reads the ONE chosen Kasse and month of the page (`useCashBook`): the Kassensturz and the Tagesumsatz
 * carry the same toolbar as the Kassenbuch (the pick), so switching tabs never drops the Kasse.
 */
function partOf(id: TabId, posEnabled: boolean | null, cash: CashBookState, hideClosed: boolean, withBar: boolean): ReactNode {
  if (id === 'kassenbuch') return <Kassenbuch cash={cash} hideClosed={hideClosed} />;
  const reg = cash.registers.find((r) => r.id === cash.registerId);
  if (id === 'kassensturz') {
    return (
      <div className="kasse-tabpart">
        <Kassensturz
          key={cash.registerId}
          {...(withBar ? { bar: (act: ReactNode) => <BookBar cash={cash} withRegister withSearch={false} withPeriod={false} act={act} /> } : {})}
          registerId={cash.registerId}
          hideClosed={hideClosed}
          accountNames={cash.accountNames}
          {...(reg !== undefined ? { currency: reg.currency } : {})}
          {...(reg?.floatMinor !== undefined ? { floatMinor: reg.floatMinor } : {})}
          {...(reg !== undefined ? { cashAccount: { number: reg.ledgerAccountNumber, ...(reg.ledgerAccountName !== undefined ? { name: reg.ledgerAccountName } : {}) } } : {})}
        />
      </div>
    );
  }
  if (id === 'tagesumsatz') {
    const { from, to } = periodRange(cash.period);
    return (
      <div className="kasse-tabpart">
        <Tagesumsatz
          registerId={cash.registerId}
          from={from}
          to={to}
          {...(withBar ? { bar: (act: ReactNode, more: readonly BarExtra[]) => <BookBar cash={cash} withRegister withSearch={false} act={act} more={more} /> } : {})}
        />
      </div>
    );
  }
  if (id === 'verkauf') return <VerkaufPart posEnabled={posEnabled} />;
  return <KassenTab balances={cash.balances} lastCounts={cash.lastCounts} />;
}

/** What the engine answers without the right; the padlock names it before the first read is back. */
const NO_CASH_READ: Err = { ok: false, error: 'permission_denied', capability: CAP.cashRead };

export function Kasse() {
  const { t } = useI18n();
  const [layout] = usePref<string>('cash.page_layout');
  const [closedDays] = usePref<string>('cash.closed_days');
  const hideClosed = closedDays === 'hide';
  const cash = useCashBook();
  const posEnabled = usePosEnabled();

  // The active tab (A) or the part opened from the statement (C) lives in the URL (`?tab=`), so a Pendenz's deep
  // link (`/kasse?tab=kassensturz`) and the Bankkonten panel's link (`?tab=kassen`) open what they name.
  const [params, setParams] = usePageParams();
  const named = TABS.find((x) => x.id === params.get('tab'))?.id;
  const setTab = (id: TabId | null): void => {
    const next = new URLSearchParams(params);
    if (id === null) next.delete('tab');
    else next.set('tab', id);
    setParams(next, { replace: true });
  };

  // Every read of this page takes `cash.read`. Without it nothing here can work (not the book, not the entry line that
  // picks its Grund from a read), so the page is the shared padlock and names the right, as «Bankzeilen» does. The
  // engine's own refusal counts too: `useCan` stays open while the person's rights are not known yet.
  const canRead = useCan(CAP.cashRead);
  // Who may sell but not see the cash (a role of the company's own) keeps the counter sale, the one part that needs no
  // read; only once the rights are known, for `useCan` answers yes until then.
  const { whoami } = useCapabilities();
  const canSell = useCan(CAP.cashEnter) && whoami !== null;
  if (!canRead && canSell && posEnabled !== false) {
    return (
      <section className="kasse">
        <SurfaceHeader title={t('kasse.title')} help={<SurfaceHelp surface="Kasse" />} />
        <VerkaufPart posEnabled={posEnabled} />
      </section>
    );
  }
  if (!canRead || isRightRefusal(cash.error)) {
    return (
      <section className="kasse">
        <SurfaceHeader title={t('kasse.title')} help={<SurfaceHelp surface="Kasse" />} />
        <PermissionDenied refusal={isRightRefusal(cash.error) && cash.error !== null ? cash.error : NO_CASH_READ} />
      </section>
    );
  }

  const statement = layout === 'statement';
  const tab: TabId = named ?? 'kassenbuch';
  const showsBook = statement ? named === undefined || named === 'kassenbuch' : tab === 'kassenbuch';

  const download = () => {
    if (cash.book === null) return;
    const head = ['col.date', 'col.beleg', 'col.text', 'col.reason', 'col.party', 'col.in', 'col.out', 'col.balance'].map((k) => t(`kasse.book.${k}`));
    downloadText(`${t('kasse.book.fileName')}-${cash.book.register.name}-${cash.period}.csv`.replace(/\s+/g, '-'), 'text/csv;charset=utf-8', `﻿${bookCsv(cash.book, head)}`);
  };

  const actions = (
    <>
      {showsBook ? <IconButton icon="download" name={t('kasse.download')} context={t('kasse.downloadContext')} onClick={download} disabled={cash.book === null} /> : null}
      <PageViewMenu keys={['cash.page_layout', 'cash.book_columns', 'cash.closed_days']} allHref="/my-settings?area=cash" />
    </>
  );

  // No subtitle: the chosen Kasse already stands in the bar's picker (A) and on its tile (C); a second line naming
  // it again is load, and at phone width the shared header drew it 44px past the edge.
  const header = <SurfaceHeader title={t('kasse.title')} help={<SurfaceHelp surface="Kasse" />} actions={actions} />;

  if (statement) {
    const part = named !== undefined && named !== 'kassenbuch' ? named : null;
    return (
      <section className="kasse">
        {header}
        {part !== null ? (
          <section className="kasse-part" aria-label={t(`kasse.tab.${part}`)}>
            <div className="kasse-part__head">
              <h2 className="kasse-part__title">{t(`kasse.tab.${part}`)}</h2>
              <IconButton icon="close" context={t(`kasse.tab.${part}`)} onClick={() => setTab(null)} />
            </div>
            {partOf(part, posEnabled, cash, hideClosed, false)}
          </section>
        ) : (
          <>
            {posEnabled === true ? (
              <div className="kasse-part__shortcuts">
                <button type="button" className="btn btn--secondary btn--sm" onClick={() => setTab('verkauf')}>
                  {t('kasse.tab.verkauf')}
                </button>
              </div>
            ) : null}
            <Statement cash={cash} hideClosed={hideClosed} onPart={(p) => setTab(p === 'count' ? 'kassensturz' : 'tagesumsatz')} onRegisters={() => setTab('kassen')} />
          </>
        )}
      </section>
    );
  }

  const counted = (id: TabId): string => {
    const word = t(TABS.find((x) => x.id === id)?.labelKey ?? '');
    const n = id === 'kassenbuch' ? cash.book?.rows.length : id === 'kassensturz' ? cash.unconfirmedDays.size || undefined : id === 'kassen' ? cash.registers.length || undefined : undefined;
    return n === undefined ? word : `${word} ${n}`;
  };

  return (
    <section className="kasse">
      {header}
      <Tabs label={t('kasse.tabs')} activeId={tab} onChange={(id) => setTab(id as TabId)} tabs={TABS.map((x) => ({ id: x.id, label: counted(x.id) }))}>
        {partOf(tab, posEnabled, cash, hideClosed, true)}
      </Tabs>
    </section>
  );
}

export default Kasse;

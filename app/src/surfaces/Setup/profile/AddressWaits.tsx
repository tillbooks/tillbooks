/**
 * An address or a refused field that is not stored is said on whatever page is open, until it is stored or put aside. It stands in the root of
 * the Studio, since the page that sent it may be gone. Closing the window asks first (iOS does not).
 */
import { useEffect, useLayoutEffect, useState, useSyncExternalStore, type CSSProperties } from 'react';

import { AlertGlyph } from '../../../components/states/glyphs';
import { useI18n } from '../../../i18n';
import { useAddressStore } from './addressStore';
import { useFieldStore } from './fieldStore';
import '../../../components/workspace/workspace.css';
import './profile.css';

/** The middle and the width of the page beside the menu, while the line is there; before it is measured, of the window. */
function useContent(shown: boolean): CSSProperties | undefined {
  const [at, setAt] = useState<CSSProperties>();
  useLayoutEffect(() => {
    const main = document.querySelector('main');
    if (!shown || main === null || typeof ResizeObserver === 'undefined') return undefined;
    const read = () => {
      const { left, width } = main.getBoundingClientRect();
      if (width > 0) setAt({ insetInlineStart: left + width / 2, maxWidth: width - 24 });
    };
    read();
    const seen = new ResizeObserver(read);
    seen.observe(main);
    return () => seen.disconnect();
  }, [shown]);
  return at;
}

export function AddressWaits({ onOpen }: { onOpen: (path: string) => void }) {
  const { t, locale } = useI18n();
  const store = useAddressStore();
  const fields = useFieldStore();
  const [address] = useSyncExternalStore(store.subscribe, store.waiting);
  const others = useSyncExternalStore(fields.subscribe, fields.waiting);
  const workspaceId = address?.workspaceId ?? others[0]?.workspaceId;
  const refused = others.find((w) => w.workspaceId === workspaceId)?.fields ?? [];
  useEffect(() => {
    const ask = (e: BeforeUnloadEvent) => {
      if (store.anyOpen() || fields.anyOpen()) e.preventDefault();
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [store, fields]);
  const place = useContent(workspaceId !== undefined);
  if (workspaceId === undefined) return null;
  const waiting = [...(address === undefined ? [] : ['address']), ...refused];
  const what = new Intl.ListFormat(locale, { type: 'conjunction' }).format(waiting.map((f) => t(`company.field.${f}`)));
  const ask = waiting.map((f) => (f === 'address' ? 'address=1' : `field=${f}`)).join('&');
  return (
    <div className="wsp-toast cprof-foot" role="alert" style={place}>
      <AlertGlyph size={16} />
      <span>{t('company.foot.waits', { what, company: store.nameOf(workspaceId) })}</span>
      <button type="button" className="btn btn--ghost btn--sm" onClick={() => onOpen(`/w/${workspaceId}/setup?${ask}`)}>
        {t('company.foot.open')}
      </button>
    </div>
  );
}

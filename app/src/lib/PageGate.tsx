/**
 * THE FRAME AROUND ONE ROUTED PAGE, for the two moments a person's rights change what the page shows (ui87 A5).
 *
 * 1. BEFORE THE RIGHTS ARE KNOWN a page that opens on the first readable tab (`PAGE_TABS`) cannot know its tab, so it is
 *    the skeleton: no tab stands there for a moment and jumps. A `whoami` that fails ends the wait too, with every tab
 *    open as everywhere while the rights are unknown. Every other page draws at once.
 * 2. AFTER A RIGHT WAS GIVEN (`CapabilitiesProvider` reads again when the person comes back to the window, opens a page or
 *    changes a role) a padlock on the page may be untrue: the page is mounted anew and reads again, on the tab she had
 *    chosen. Only when the right the padlock names is the new one, or the padlock names none; and never over something
 *    she typed on the page, which would be lost.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { Skeleton } from '../components/states';
import { useWorkspaceId } from '../app/workspace';
import { useCapabilities } from './capabilities';
import { PAGES_WITH_LANDING } from './page-access';
import { PageGateContext, type PageGateValue } from './page-gate';

export function PageGate({ navId, children }: { navId: string; children: ReactNode }) {
  const workspaceId = useWorkspaceId();
  const { whoami, status } = useCapabilities();
  const [round, setRound] = useState(0);
  const padlocks = useRef(new Set<{ right: string | null }>());
  const chosen = useRef(new Map<string, string>());
  const before = useRef<ReadonlyMap<string, string>>(new Map());
  const typed = useRef(false);
  // Another page: nothing remembered of the last one reaches it.
  const page = useRef(navId);
  if (page.current !== navId) {
    page.current = navId;
    chosen.current = new Map();
    before.current = new Map();
    typed.current = false;
  }

  const gate = useMemo<PageGateValue>(
    () => ({
      padlock: (right) => {
        const one = { right };
        padlocks.current.add(one);
        return () => void padlocks.current.delete(one);
      },
      chosenBefore: (page) => before.current.get(page),
      choose: (page, tab) => void chosen.current.set(page, tab),
    }),
    [],
  );

  useEffect(() => {
    const onInput = (event: Event): void => {
      const field = event.target;
      if (!(field instanceof HTMLInputElement && field.type === 'search')) typed.current = true;
    };
    document.addEventListener('input', onInput, true);
    return () => document.removeEventListener('input', onInput, true);
  }, []);

  // The rights this page was last drawn with. Null until they are known: the first answer gives nobody a new right.
  const held = useRef<ReadonlySet<string> | null>(null);
  const rights = whoami?.capabilities;
  useEffect(() => {
    if (!Array.isArray(rights)) return;
    const last = held.current;
    held.current = new Set(rights);
    if (last === null || typed.current) return;
    const given = rights.filter((right) => !last.has(right));
    if (given.length === 0 || ![...padlocks.current].some(({ right }) => right === null || given.includes(right))) return;
    before.current = new Map(chosen.current);
    setRound((n) => n + 1);
  }, [rights]);

  if (workspaceId !== null && status === 'loading' && PAGES_WITH_LANDING.has(navId)) return <Skeleton rows={6} />;
  return (
    <PageGateContext.Provider value={gate} key={round}>
      {children}
    </PageGateContext.Provider>
  );
}

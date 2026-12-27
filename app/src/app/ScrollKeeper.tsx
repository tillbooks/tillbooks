/**
 * «Zurück» comes back to the same place: the scroll position of <main> is remembered for each step of the history and
 * put back once the page is long enough again. `nav.back_place` («Beim Zurückgehen») turns it off. A page opened anew
 * starts at its top. Renders nothing.
 */
import { useEffect, useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';

import { usePref } from '../lib/prefs';

/** How long a page may take to grow back to its length. */
const PATIENCE_MS = 5000;
/** How long the page must stand still before the place counts as reached: what loads late above it pushes it on. */
const QUIET_MS = 600;
/** What a person does to scroll by hand: from then on the place is theirs. */
const BY_HAND = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

export function ScrollKeeper() {
  const { key, pathname, search, hash, state } = useLocation();
  // The browser's Back, or the page header's: that one is a new step, so its place is found by the address.
  const address = `${pathname}${search}`;
  const returned = (state as { returned?: unknown } | null)?.returned === true;
  const type = useNavigationType();
  const [backPlace] = usePref<string>('nav.back_place');
  const places = useRef(new Map<string, number>());
  const at = useRef({ key, pathname, address });
  const wanted = useRef<number | null>(null);
  // Read when the step is taken: a preference that arrives later moves nothing.
  const same = useRef(true);
  same.current = backPlace !== 'top';

  useEffect(() => {
    const main = document.getElementById('main-content');
    if (main === null) return undefined;
    const remember = (): void => {
      if (wanted.current !== null) return;
      places.current.set(at.current.key, main.scrollTop);
      places.current.set(at.current.address, main.scrollTop);
    };
    main.addEventListener('scroll', remember, { passive: true });
    return () => main.removeEventListener('scroll', remember);
  }, []);

  useLayoutEffect(() => {
    const main = document.getElementById('main-content');
    const before = at.current;
    at.current = { key, pathname, address };
    if (main === null || before.key === key) return undefined;
    if (type !== 'POP' && !(returned && before.pathname !== pathname)) {
      // The same page with another address (a period, an opened row) stays where it stands.
      if (before.pathname === pathname) {
        places.current.set(key, main.scrollTop);
        places.current.set(address, main.scrollTop);
      } else if (hash === '') main.scrollTop = 0;
      return undefined;
    }
    const goal = same.current ? (places.current.get(type === 'POP' ? key : address) ?? 0) : 0;
    if (goal === 0) {
      if (before.pathname !== pathname) main.scrollTop = 0;
      return undefined;
    }
    wanted.current = goal;
    // A step back to here again finds it, also when nobody scrolls in between.
    const keep = (top: number): void => {
      places.current.set(key, top);
      places.current.set(address, top);
    };
    keep(goal);
    let frame = 0;
    const until = performance.now() + PATIENCE_MS;
    let length = -1;
    let since = performance.now();
    const stop = (): void => {
      if (wanted.current === null) return;
      wanted.current = null;
      window.cancelAnimationFrame(frame);
      for (const event of BY_HAND) window.removeEventListener(event, stop, true);
    };
    const reach = (): void => {
      const now = performance.now();
      if (Math.abs(main.scrollTop - goal) >= 1 || main.scrollHeight !== length) since = now;
      length = main.scrollHeight;
      main.scrollTop = goal;
      if (now > until || (now - since > QUIET_MS && Math.abs(main.scrollTop - goal) < 1)) {
        stop();
        keep(main.scrollTop);
      } else frame = window.requestAnimationFrame(reach);
    };
    for (const event of BY_HAND) window.addEventListener(event, stop, { capture: true, passive: true });
    reach();
    return stop;
  }, [key, pathname, address, returned, hash, type]);
  return null;
}

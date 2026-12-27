/**
 * Tabs: the one WAI-ARIA tablist for the Studio (D118 B2), and the only home of `role="tab"` (K-11,
 * D137).
 *
 * The three shipped tab strips disagreed: the ContactDrawer had the full roving-tabindex model, the
 * Journal and Payments strips had `role="tab"` but no arrow keys and no `aria-controls`, and the
 * Items strip used `aria-pressed` toggle buttons instead of tabs. This settles it on the APG tablist:
 * roving tabindex (one Tab stop), arrow keys with wraparound, Home/End, `aria-selected`, and each tab
 * wired to its panel by `aria-controls` / `aria-labelledby`.
 *
 * WHICH OF THE THREE "ONE OF N" PRIMITIVES (K-11):
 *   - `Tabs` switches between views OF ONE RECORD OR SURFACE (Adresse / Kontakte / Notizen; Laufend /
 *     Archiv). The selected tab is the tinted pill, the one accent spend on the strip.
 *   - `Segmented` picks one of 2 to 5 sibling VALUES that shape the same view (Monat / Jahr, Liste /
 *     Board). A neutral raise, never the accent. Six or more values are a `Select`.
 *   - `FilterChips` toggles any number of FACETS on and off.
 *
 * Two panel models:
 *   - One panel per tab (`TabItem.panel`): every panel stays mounted with the inactive ones `hidden`,
 *     so `aria-controls` always resolves and a form inside a panel keeps its state when the user tabs
 *     away and back. Activation is AUTOMATIC (selection follows focus), as the APG recommends for
 *     cheap panels.
 *   - One shared panel (`children`): the caller renders the active view itself, as the Journal does
 *     with its live and archive faces. The panel is labelled by the active tab and only the active
 *     tab points at it, so no tab ever controls a panel that another tab names.
 *
 * `orientation="vertical"` is the left-hand list (article categories, report lists): the same
 * contract with `aria-orientation`, the pills stacked in a column beside the panel.
 *
 * THE PANEL IS NO TAB STOP OF ITS OWN (D197, owner 12.11.2026). A panel whose content holds something
 * focusable is not in the tab order: Tab from the strip lands on that first control, as the APG allows
 * ("when the tabpanel does not contain any focusable elements or the first element with content is not
 * focusable", only then the panel takes `tabindex="0"`). A panel with nothing focusable keeps its stop so
 * a keyboard user can still reach and scroll it, and no panel draws a frame when focused: the owner found
 * the ring around a whole surface's panel noise. The check is live (a panel whose rows load later drops
 * its stop as they arrive).
 *
 * Controlled: the caller owns `activeId` and switches on `onChange`.
 */
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';

import { follow } from './workspace/follow';
import './Tabs.css';

export interface TabItem {
  /** Stable identifier; the React key and the base of the tab/panel element ids. */
  id: string;
  /** The tab label, already translated by the caller. */
  label: string;
  /** How many records the tab holds, dim beside its label; 0 or undefined shows nothing. */
  count?: number;
  /**
   * The panel content shown when this tab is active. Omit it on every tab and pass `children` to
   * `Tabs` instead when the caller renders the active view itself.
   */
  panel?: ReactNode;
}

export type TabsOrientation = 'horizontal' | 'vertical';

export interface TabsProps {
  tabs: TabItem[];
  /** The active tab id, owned by the caller. */
  activeId: string;
  /** Called with the id of the tab the user moved to. */
  onChange: (id: string) => void;
  /** The accessible name for the tablist. */
  label: string;
  /** A row of tabs over the panel (default), or a column beside it. */
  orientation?: TabsOrientation;
  /** `line` (D324, a record's own tabs): quiet words, the open one marked by a line in ink. */
  look?: 'pill' | 'line';
  /** D324: a tab may be moved, dragged or with `Alt` and arrows; answered by how many places, at the drop. */
  onMove?: (id: string, by: number) => void;
  /**
   * At the end of the strip: the menu that shows and hides tabs. Given as a function, no word is ever cut: a tab without
   * room for its whole word leaves the strip, and the function gets those ids and offers them.
   */
  end?: ReactNode | ((noRoom: readonly string[]) => ReactNode);
  /**
   * The shared panel: the active view, rendered by the caller. When given, the per-tab `panel`
   * content is ignored and this is the one `tabpanel`, labelled by the active tab.
   */
  children?: ReactNode;
}

/** What counts as a focusable descendant: the panel needs no stop of its own while one exists. */
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

/**
 * One `tabpanel`: a tab stop only while it holds nothing focusable (D197), never a focus frame. The stop is
 * set on the DOM node directly, not through React state: the panel's content changes long after its own
 * render (rows load), and a state update from the observer would re-render every tab surface for nothing.
 */
function TabPanel({ id, labelledBy, hidden, children }: { id: string; labelledBy: string; hidden?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return undefined;
    const check = () => {
      const needsStop = el.querySelector(FOCUSABLE) === null;
      if (needsStop && el.getAttribute('tabindex') !== '0') el.setAttribute('tabindex', '0');
      else if (!needsStop && el.hasAttribute('tabindex')) el.removeAttribute('tabindex');
    };
    check();
    if (typeof MutationObserver === 'undefined') return undefined;
    // The panel's own `tabindex` (set here) is no reason to look again: only its content's changes are.
    const observer = new MutationObserver((records) => {
      if (records.some((r) => !(r.type === 'attributes' && r.target === el))) check();
    });
    observer.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'tabindex', 'href', 'hidden'] });
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={ref} role="tabpanel" id={id} aria-labelledby={labelledBy} hidden={hidden} className="tabs-panel">
      {children}
    </div>
  );
}

export function Tabs({
  tabs,
  activeId,
  onChange,
  label,
  orientation = 'horizontal',
  look = 'pill',
  onMove,
  end,
  children,
}: TabsProps) {
  const base = useId();
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const shared = children !== undefined;

  const tabId = (id: string) => `${base}-tab-${id}`;
  const panelId = (id: string) => (shared ? `${base}-panel` : `${base}-panel-${id}`);
  // One Tab stop even when `activeId` names no tab (a stale id): the first tab takes it.
  const stopId = tabs.some((tab) => tab.id === activeId) ? activeId : tabs[0]?.id;

  // In a strip too short for all tabs the open one stays in view: opened by its address, or once the page got narrower.
  useLayoutEffect(() => {
    const tab = stopId === undefined ? null : (tabRefs.current[stopId] ?? null);
    const strip = tab?.parentElement ?? null;
    if (tab === null || strip === null) return undefined;
    const show = () => {
      const [t, s] = [tab.getBoundingClientRect(), strip.getBoundingClientRect()];
      if (t.left < s.left) strip.scrollLeft -= s.left - t.left;
      else if (t.right > s.right) strip.scrollLeft += t.right - s.right;
    };
    show();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(show);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [stopId]);

  // Whole words or none: from the left what fits, the open tab always. One that left keeps its width to be measured by.
  const [noRoom, setNoRoom] = useState<readonly string[]>([]);
  const listRef = useRef<HTMLDivElement | null>(null);
  const whole = typeof end === 'function';
  const words = tabs.map((tab) => `${tab.id}:${tab.label}`).join('|');
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!whole || list === null) return undefined;
    const fit = () => {
      const style = getComputedStyle(list);
      const gap = parseFloat(style.columnGap) || 0;
      const room = list.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
      const wide = (id: string) => (tabRefs.current[id]?.getBoundingClientRect().width ?? 0) + gap;
      const ids = tabs.map((tab) => tab.id);
      let left = room + gap;
      let out: string[] = [];
      if (room > 0 && ids.reduce((sum, id) => sum + wide(id), 0) > left) {
        if (stopId !== undefined) left -= wide(stopId);
        const rest = ids.filter((id) => id !== stopId);
        const first = rest.findIndex((id) => (left -= wide(id)) < 0);
        out = first < 0 ? [] : rest.slice(first);
      }
      setNoRoom((was) => (was.join('|') === out.join('|') ? was : out));
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(fit);
    observer.observe(list);
    // The words get their width when the typeface has come.
    for (const tab of tabs) {
      const node = tabRefs.current[tab.id];
      if (node) observer.observe(node);
    }
    return () => observer.disconnect();
    // `words` stands for `tabs`, which most callers build anew on each render.
  }, [whole, words, stopId]);
  const inStrip = tabs.filter((tab) => !whole || !noRoom.includes(tab.id));

  const move = (currentIndex: number, delta: number) => {
    const count = inStrip.length;
    if (count === 0) return;
    const nextIndex = (currentIndex + delta + count) % count;
    const next = inStrip[nextIndex];
    if (next === undefined) return;
    onChange(next.id);
    tabRefs.current[next.id]?.focus();
  };

  // ---- a tab in the hand (D324): the others make room as it passes their middle
  const [held, setHeld] = useState<{ id: string; at: number } | null>(null);
  const drawn = [...tabs];
  if (held !== null) {
    const from = drawn.findIndex((tab) => tab.id === held.id);
    if (from >= 0) drawn.splice(held.at, 0, ...drawn.splice(from, 1));
  }
  const onHold = (event: ReactPointerEvent, id: string) => {
    if (onMove === undefined || event.button !== 0 || event.pointerType === 'touch') return;
    const from = tabs.findIndex((tab) => tab.id === id);
    const others = inStrip.filter((tab) => tab.id !== id);
    const own = inStrip.findIndex((tab) => tab.id === id);
    let at = from;
    follow(event, {
      move: (e) => {
        const passed = others.filter((tab) => {
          const q = tabRefs.current[tab.id]?.getBoundingClientRect();
          return q !== undefined && q.left + q.width / 2 < e.clientX;
        }).length;
        // The open tab can stand before some that have no room: behind the same neighbours it has not moved.
        at = passed === own ? from : passed === 0 ? 0 : tabs.filter((tab) => tab.id !== id).indexOf(others[passed - 1]!) + 1;
        setHeld({ id, at });
      },
      end: (took) => {
        setHeld(null);
        if (took && at !== from) onMove(id, at - from);
      },
    });
  };

  const onKeyDown = (event: KeyboardEvent, index: number, seat: number) => {
    const step = event.altKey ? { ArrowRight: 1, ArrowLeft: -1 }[event.key] : undefined;
    if (onMove !== undefined && step !== undefined) {
      event.preventDefault();
      const id = tabs[index]!.id;
      onMove(id, step);
      window.requestAnimationFrame(() => tabRefs.current[id]?.focus());
      return;
    }
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        event.preventDefault();
        move(seat, 1);
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        event.preventDefault();
        move(seat, -1);
        break;
      case 'Home':
        event.preventDefault();
        move(-1, 1); // wraps to index 0
        break;
      case 'End':
        event.preventDefault();
        move(0, -1); // wraps to the last
        break;
      default:
        break;
    }
  };

  const strip = (
    <div
      ref={listRef}
      className="tabs-list"
      role="tablist"
      aria-label={label}
      aria-orientation={orientation === 'vertical' ? 'vertical' : undefined}
    >
      {drawn.map((tab) => {
        const index = tabs.indexOf(tab);
        const out = !inStrip.includes(tab);
        const selected = tab.id === activeId;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={tabId(tab.id)}
            aria-selected={selected}
            aria-controls={!shared || selected ? panelId(tab.id) : undefined}
            tabIndex={tab.id === stopId ? 0 : -1}
            className={`tabs-tab${selected ? ' tabs-tab--active' : ''}${held?.id === tab.id ? ' is-held' : ''}${out ? ' is-out' : ''}`}
            ref={(node) => {
              tabRefs.current[tab.id] = node;
            }}
            onClick={() => onChange(tab.id)}
            onPointerDown={onMove === undefined ? undefined : (event) => onHold(event, tab.id)}
            onKeyDown={(event) => onKeyDown(event, index, inStrip.indexOf(tab))}
          >
            {tab.label}
            {tab.count !== undefined && tab.count > 0 && (
              <>
                {' '}
                <span className="tabs-count">{tab.count}</span>
              </>
            )}
          </button>
        );
      })}
    </div>
  );

  return (
    <div className={orientation === 'vertical' ? 'tabs tabs--vertical' : look === 'line' ? 'tabs tabs--line' : 'tabs'}>
      {end === undefined ? (
        strip
      ) : (
        <div className="tabs-row">
          {strip}
          {typeof end === 'function' ? end(noRoom) : end}
        </div>
      )}
      {shared ? (
        <TabPanel id={panelId(activeId)} labelledBy={tabId(activeId)}>
          {children}
        </TabPanel>
      ) : (
        tabs.map((tab) => {
          const selected = tab.id === activeId;
          return (
            <TabPanel key={tab.id} id={panelId(tab.id)} labelledBy={tabId(tab.id)} hidden={!selected}>
              {tab.panel}
            </TabPanel>
          );
        })
      )}
    </div>
  );
}

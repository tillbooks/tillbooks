/**
 * OverflowMenu: the one per-row overflow control (D15/C2).
 *
 * A dense list row used to carry every action inline, so a full KMU chart of accounts showed
 * roughly a hundred rows times three controls, and a destructive action sat one stray click from
 * the pointer. D15/C2 moves the secondary and destructive actions one level down: the primary row
 * action stays directly reachable, everything else lives behind a single quiet trigger, and the
 * destructive item is coloured only once the menu is open.
 *
 * The keyboard model is the WAI-ARIA Authoring Practices menu button pattern, not an invention:
 *   - Enter or Space opens the menu and puts focus on the FIRST item.
 *   - ArrowDown opens at the first item, ArrowUp opens at the LAST one.
 *   - ArrowDown / ArrowUp move between items and wrap at both ends.
 *   - Home / End jump to the first / last item.
 *   - A letter moves to the next item that starts with it, so a long list needs no search field of its own.
 *   - Escape closes the menu and returns focus TO THE TRIGGER. Losing the focus position to the
 *     body is the classic bug in this pattern, so it is asserted in the tests.
 *   - Tab closes the menu and lets the browser move on naturally.
 *   - A pointer press outside closes the menu without stealing focus back, because the user has
 *     already said where they want to be.
 *
 * Focus is ROVING: exactly one item is tabbable at a time and the rest carry `tabindex="-1"`, so
 * the menu is one tab stop rather than N. Disabled items stay focusable, per the APG, so a
 * keyboard user can discover that an action exists and is currently unavailable.
 *
 * Destructive items belong LAST. The component does not reorder them, it renders what the caller
 * passes, so ordering is the caller's contract and the surfaces are tested for it. When a destructive
 * item follows ordinary ones, a separator sits between the two piles (K-21, D137), so "Löschen" is
 * never one slip of the arrow key below "Bearbeiten" without a visible break.
 *
 * `quiet` makes the trigger a ghost (K-21): a list with one overflow per row would otherwise draw a
 * bordered box on every line.
 */
import { Fragment, useCallback, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type ReactElement, type ReactNode } from 'react';

import { MoreGlyph, VOCABULARY, type VocabularyIcon } from './icons';
import { Overlay } from './Overlay';
import { LockGlyph } from './states/glyphs';
import { Tooltip } from './Tooltip';
import { UNPLACED, useAnchoredPlacement } from '../lib/useAnchoredPlacement';
import { useKeepInView } from '../lib/useKeepInView';
import './OverflowMenu.css';

export interface OverflowMenuItem {
  /** Stable identity for the item, used as the React key and in tests. */
  key: string;
  /** The visible, already-localised label. There is no glyph-only item: every row reads as words. */
  label: string;
  /** A fact beside the item's name (what is free of it), on a line of its own in the dim ink; such a name may wrap too. */
  detail?: string;
  /**
   * A small glyph BESIDE the label (D180), never instead of it: decorative, so it is hidden from
   * assistive tech and the label stays the item's name.
   */
  glyph?: ReactNode;
  /**
   * D180: a choice among siblings (the bank item's size). Set on every item of the group, it renders
   * as `menuitemradio` with `aria-checked`, and the chosen one carries a check beside its words, so
   * the state is never colour alone. Omitted: a plain `menuitem`.
   */
  checked?: boolean;
  /**
   * A choice of its own beside the group's one (the ticks Export and verwalten beside a role's word): a `menuitemcheckbox`,
   * `mixed` while only a part of it is on. Never together with `checked`.
   */
  tick?: boolean | 'mixed';
  /** D324: `checked` is a switch of its own, not one of a group (which tabs show): `menuitemcheckbox`. */
  toggle?: boolean;
  /** D324: the menu stays open after the act, for one that is repeated (wider, wider) or a list of switches. */
  stay?: boolean;
  /** D324: a hairline above this item. */
  rule?: boolean;
  onSelect: () => void;
  /** Renders the item in the danger variant. Destructive items are passed last by the caller. */
  danger?: boolean;
  disabled?: boolean;
  /** Why it cannot be done now: the item stays in its place, off, with a padlock, and says this on hover and focus. */
  cause?: string | undefined;
  /**
   * D187 (the filter menu): items that share a `group` sit under one quiet heading, shown once above the
   * first of them. The heading is presentational; the item's accessible name gains it ("Status: Offen").
   */
  group?: string;
  /** A short fact at the end of the line, in the dim ink (how many rows a view shows). Part of the item's name. */
  end?: string;
  /** A small sign right after the words (a shared view's two people), and what it says: part of the item's name. */
  sign?: { glyph: ReactNode; name: string };
  /** The group's heading says that something is wrong (two rights that must not meet): in the warning ink. */
  groupTone?: 'warn';
}

export interface OverflowMenuProps {
  /**
   * The accessible name of the TRIGGER, for example "Actions for account 1020". A bare glyph with
   * no name is unusable with a screen reader and indistinguishable from the ninety-nine identical
   * triggers above and below it, so the name carries the row's identity.
   */
  label: string;
  items: OverflowMenuItem[];
  /** Disables the trigger outright, for a row whose actions are all unavailable. */
  disabled?: boolean;
  /**
   * A borderless ghost trigger (the default since D187: a box around three dots is load, not
   * meaning). `quiet={false}` keeps the bordered secondary button where a menu stands alone.
   */
  quiet?: boolean;
  /**
   * D177: a menu whose trigger is another glyph of the closed vocabulary (the bank row's Ignorieren,
   * which opens its five reasons). Its name is the tooltip's first line, `tooltip` the second; the
   * trigger's accessible name stays `label`.
   */
  icon?: VocabularyIcon;
  /** The tooltip's second line for an `icon` trigger; for a word trigger that is a count, what it counts. */
  tooltip?: string;
  /** An extra class on the menu's root (a surface's reveal rules). */
  className?: string;
  /**
   * D187: a WORD trigger instead of a glyph (a filter chip, "+ Filter"). The words are the visible name,
   * so no tooltip is added; `label` stays the accessible name. The menu then opens under the trigger's
   * leading edge.
   */
  triggerLabel?: ReactNode;
  /** The class of a word trigger (default: a small ghost button). */
  triggerClassName?: string;
  /** D261: the trigger's tab stop inside a roving-tabindex widget (a menu tree row): -1 keeps it out of the Tab order. */
  triggerTabIndex?: number;
  /** One quiet line over the items: what the menu is about, where a grid opens the same menu in every cell. */
  heading?: string | undefined;
  /** The edge the menu shares with its trigger (default: the start of words, the end of a glyph). */
  align?: 'start' | 'end';
  /** D261: dense rows (32px, the D116 floor) under a fine pointer; a touch screen keeps the 44px target. */
  dense?: boolean;
  /**
   * US-G00.17: a word trigger that is also something else, a tab of a row (`role`, `aria-selected`, `id`, `data-*`). What the
   * menu itself says of its trigger stays.
   */
  triggerProps?: Pick<ButtonHTMLAttributes<HTMLButtonElement>, 'role' | 'id' | 'aria-selected' | 'aria-controls'> & Record<`data-${string}`, string | undefined>;
  /** On a phone: a sheet from the bottom, above the tab bar, instead of a list at the trigger. */
  sheet?: boolean;
  /** Items as high as the rows of the list the menu stands in (36px) and in the plain weight. */
  rows?: boolean;
  /** The trigger's ancestor the menu opens under (a selector), when the words it belongs to stand before the trigger. */
  anchor?: string;
  /**
   * A long list under a button at the end of its content («Recht hinzufügen»): the menu opens BELOW its trigger and never above.
   * Where the window ends too soon, the page scrolls first (room is made under the trigger while the menu is open); the list is
   * as high as the room under the trigger and scrolls inside. A later scroll of the page closes it, like every menu.
   */
  below?: boolean;
  /** The look of a drawn value menu: words in the regular weight, the check at the END of the chosen entry. */
  plain?: boolean;
}

/** The check beside the chosen item of a radio group: the vocabulary's own (Fertig), drawn once. */
const CheckMark = VOCABULARY.done.glyph;
/** The check's slot keeps its width when empty, so the words of a group line up. */
const CHECK_SLOT: CSSProperties = { display: 'inline-flex', width: 16, flex: '0 0 auto' };
/** `below`: the height a long list gets at least under its trigger, and the air kept to the window's edge. */
const BELOW_ROOM = 320;
const BELOW_EDGE = 8;

/** An item that is off says why, as every act that is off does. */
function Cause({ text, children }: { text: string | undefined; children: ReactElement }) {
  return text === undefined ? children : <Tooltip content={text}>{children}</Tooltip>;
}

/** What scrolls `el`: the nearest ancestor that scrolls on the block axis, or the page. */
function scrollerOf(el: HTMLElement): Element | null {
  for (let node = el.parentElement; node !== null && node !== document.body && node !== document.documentElement; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) return node;
  }
  return document.scrollingElement;
}

export function OverflowMenu({ label, items, disabled = false, quiet = true, icon, tooltip, className, triggerLabel, triggerClassName, triggerTabIndex, align, dense = false, heading, triggerProps, anchor, sheet = false, rows = false, below = false, plain = false }: OverflowMenuProps) {
  const worded = triggerLabel !== undefined;
  const [open, setOpen] = useState(false);
  /** Index of the item currently holding focus. -1 while the menu is closed. */
  const [activeIndex, setActiveIndex] = useState(-1);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const anchorRef = useRef<Element | null>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const menuId = useId();
  const ownId = useId();
  const triggerId = triggerProps?.id ?? ownId;
  const nameId = useId();

  const openAt = useCallback(
    (index: number) => {
      if (disabled || items.length === 0) return;
      setOpen(true);
      setActiveIndex(index < 0 ? items.length - 1 : index);
    },
    [disabled, items.length],
  );

  /** Close and hand focus back to the trigger. Every keyboard exit uses this. */
  const closeAndRefocus = useCallback(() => {
    setOpen(false);
    setActiveIndex(-1);
    triggerRef.current?.focus();
  }, []);

  /** Close without moving focus, for a pointer press that already landed somewhere else. */
  const closeQuietly = useCallback(() => {
    setOpen(false);
    setActiveIndex(-1);
  }, []);

  // The list always renders in the overlay layer (a portal on `document.body`), fixed to the trigger: below
  // it, or above it when the viewport has no room below. A scroll or a resize closes it rather than leaving
  // it hanging where the trigger was. It is never in flow: a clipping container would cut it.
  // The sheet of a phone hangs from no trigger, so a scroll behind it leaves it open.
  const place = useAnchoredPlacement(open && !sheet, { anchorRef: anchor === undefined ? triggerRef : anchorRef, floatingRef: listRef, estimate: items.length * (dense ? 34 : 46) + 16, align: align ?? (worded ? 'start' : 'end'), onDismiss: closeQuietly, ...(below === true ? { below: true } : {}) });
  // `below` keeps its own side: the shared net would flip a long list above its trigger.
  useKeepInView(listRef, open && place !== null && !sheet && !below, triggerRef);

  // `below`: the room made under the trigger goes when the menu closes.
  const roomRef = useRef<{ root: HTMLElement; was: string } | null>(null);
  useEffect(() => {
    if (open) return undefined;
    const made = roomRef.current;
    if (made !== null) made.root.style.marginBottom = made.was;
    roomRef.current = null;
    return undefined;
  }, [open]);
  useEffect(
    () => () => {
      if (roomRef.current !== null) roomRef.current.root.style.marginBottom = roomRef.current.was;
    },
    [],
  );
  /**
   * Opens the menu. `below`: where the window ends too soon under the trigger, room is made there first and the page scrolls to
   * it; the menu opens once that scroll is over, since a scroll closes a menu like every other.
   */
  const openFrom = (index: number) => {
    const root = rootRef.current;
    const from = triggerRef.current;
    if (!below || sheet || disabled || items.length === 0 || root === null || from === null || roomRef.current !== null) return openAt(index);
    const want = Math.min(items.length * 48 + 16, BELOW_ROOM);
    const need = Math.ceil(want - (window.innerHeight - from.getBoundingClientRect().bottom - 4 - BELOW_EDGE));
    if (need <= 0) return openAt(index);
    roomRef.current = { root, was: root.style.marginBottom };
    root.style.marginBottom = `${need}px`;
    const scroller = scrollerOf(root);
    if (typeof scroller?.scrollBy === 'function') scroller.scrollBy({ top: need, behavior: 'instant' });
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => openAt(index)));
  };
  const top = below && place !== null && typeof place.top === 'number' ? place.top : null;
  const placed: CSSProperties | null = top === null ? place : { ...place, maxHeight: Math.max(0, window.innerHeight - top - BELOW_EDGE), overflowY: 'auto' };

  // Roving focus: whenever the active index changes while open, move real DOM focus to match.
  useEffect(() => {
    if (!open || activeIndex < 0) return;
    itemRefs.current[activeIndex]?.focus();
  }, [open, activeIndex]);

  // A pointer press outside the menu closes it. `mousedown` rather than `click`, so the menu is
  // gone before the click lands on whatever was underneath it.
  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: MouseEvent) {
      const root = rootRef.current;
      const target = event.target as Node;
      // The list is in the overlay layer, outside the root in the DOM: a press inside it is still inside the menu.
      if (listRef.current?.contains(target) === true) return;
      if (root !== null && !root.contains(target)) closeQuietly();
    }
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, [open, closeQuietly]);

  // A menu of choices opens on the one that is chosen, so Enter twice changes nothing (APG).
  const start = Math.max(0, items.findIndex((i) => i.checked === true));

  function onTriggerKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      openFrom(start);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      openFrom(items.length - 1);
    }
    // Enter and Space are left to the browser: they fire `click`, which opens at the chosen or the first item.
  }

  function onMenuKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        setActiveIndex((i) => (i + 1) % items.length);
        break;
      case 'ArrowUp':
        event.preventDefault();
        setActiveIndex((i) => (i - 1 + items.length) % items.length);
        break;
      case 'Home':
        event.preventDefault();
        setActiveIndex(0);
        break;
      case 'End':
        event.preventDefault();
        setActiveIndex(items.length - 1);
        break;
      case 'Escape':
        event.preventDefault();
        closeAndRefocus();
        break;
      case 'Tab':
        // Do NOT preventDefault: the menu closes and the browser moves focus onward as usual.
        closeQuietly();
        break;
      default:
        if (event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) {
          const letter = event.key.toLocaleLowerCase();
          const order = items.map((_, i) => (activeIndex + 1 + i) % items.length);
          const next = order.find((i) => items[i]?.label.toLocaleLowerCase().startsWith(letter) === true);
          if (next !== undefined) setActiveIndex(next);
        }
        break;
    }
  }

  function selectItem(item: OverflowMenuItem) {
    if (item.disabled === true || item.cause !== undefined) return;
    if (item.stay === true) {
      item.onSelect();
      return;
    }
    // Focus returns to the trigger BEFORE the action runs, so an action that opens a dialog
    // inherits a sane return point once that dialog closes.
    closeAndRefocus();
    item.onSelect();
  }

  const Glyph = icon === undefined ? MoreGlyph : VOCABULARY[icon].glyph;
  const trigger = (
    <button
      {...triggerProps}
      type="button"
      id={triggerId}
      ref={(node) => {
        triggerRef.current = node;
        anchorRef.current = anchor === undefined ? node : (node?.closest(anchor) ?? node);
      }}
      className={
        worded
          ? `${triggerClassName ?? 'btn btn--ghost btn--sm'} overflow-menu-trigger overflow-menu-trigger--words`
          : `btn ${quiet ? 'btn--ghost' : 'btn--secondary'} btn--icon overflow-menu-trigger`
      }
      aria-label={label}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-controls={open ? menuId : triggerProps?.['aria-controls']}
      disabled={disabled || items.length === 0}
      data-icon={icon}
      tabIndex={triggerTabIndex}
      onClick={() => (open ? closeQuietly() : openFrom(start))}
      onKeyDown={onTriggerKeyDown}
    >
      {worded ? (
        triggerLabel
      ) : (
        <span aria-hidden="true" className="overflow-menu-glyph">
          <Glyph size={16} />
        </span>
      )}
    </button>
  );

  const menuList = (
        <div
          className={['overflow-menu-list', 'overflow-menu-list--portal', worded ? 'overflow-menu-list--start' : '', dense ? 'overflow-menu-list--dense' : '', below ? 'overflow-menu-list--below' : '', plain ? 'overflow-menu-list--plain' : '', rows ? 'overflow-menu-list--rows' : '', sheet ? 'overflow-menu-list--sheet' : ''].filter(Boolean).join(' ')}
          id={menuId}
          ref={listRef}
          style={sheet ? undefined : (placed ?? UNPLACED)}
          role="menu"
          aria-labelledby={triggerId}
          onKeyDown={onMenuKeyDown}
        >
          {heading !== undefined && (
            <div className="overflow-menu-heading" aria-hidden="true">
              {heading}
            </div>
          )}
          {items.map((item, index) => (
            <Fragment key={item.key}>
              {index > 0 && (item.rule === true || (item.danger === true && items[index - 1]?.danger !== true)) && (
                <div role="separator" className="overflow-menu-separator" />
              )}
              {item.group !== undefined && items[index - 1]?.group !== item.group && (
                <div className={item.groupTone === 'warn' ? 'overflow-menu-group overflow-menu-group--warn' : 'overflow-menu-group'} aria-hidden="true">
                  {item.group}
                </div>
              )}
              <Cause text={item.cause}>
                <button
                  type="button"
                  role={item.tick !== undefined || (item.checked !== undefined && item.toggle === true) ? 'menuitemcheckbox' : item.checked === undefined ? 'menuitem' : 'menuitemradio'}
                  aria-checked={item.tick ?? item.checked}
                  aria-label={
                    item.group === undefined && item.end === undefined && item.sign === undefined
                      ? undefined
                      : `${item.group === undefined ? '' : `${item.group}: `}${[item.label, item.detail, item.end, item.sign?.name].filter((part) => part !== undefined).join(', ')}`
                  }
                  ref={(node) => {
                    itemRefs.current[index] = node;
                  }}
                  className={`btn btn--sm btn--menu ${item.danger === true ? 'btn--danger' : 'btn--secondary'}${item.detail === undefined ? '' : ' btn--menu-two'}`}
                  tabIndex={index === activeIndex ? 0 : -1}
                  aria-disabled={item.disabled === true || item.cause !== undefined ? true : undefined}
                  onClick={() => selectItem(item)}
                  onFocus={() => setActiveIndex(index)}
                >
                  {item.cause !== undefined && <LockGlyph size={14} />}
                  {item.tick !== undefined ? (
                    <span aria-hidden="true" className="overflow-menu-box" data-on={item.tick === true ? '' : undefined} data-mixed={item.tick === 'mixed' ? '' : undefined}>
                      {item.tick === true ? <CheckMark size={16} /> : null}
                    </span>
                  ) : item.checked !== undefined && !plain ? (
                    <span aria-hidden="true" className="overflow-menu-check" style={CHECK_SLOT}>
                      {item.checked ? <CheckMark size={16} /> : null}
                    </span>
                  ) : null}
                  {item.glyph !== undefined ? (
                    <span aria-hidden="true" className="overflow-menu-item-glyph">
                      {item.glyph}
                    </span>
                  ) : null}
                  {item.end === undefined && item.sign === undefined && item.detail === undefined ? (
                    item.label
                  ) : (
                    <>
                      <span className="overflow-menu-words">
                        {item.label}
                        {item.detail !== undefined && (
                          <>
                            {' '}
                            <span className="overflow-menu-detail">{item.detail}</span>
                          </>
                        )}
                      </span>
                      {item.sign !== undefined && (
                        <span aria-hidden="true" className="overflow-menu-sign">
                          {item.sign.glyph}
                        </span>
                      )}
                      {item.end !== undefined && <span className="overflow-menu-end t-num">{item.end}</span>}
                    </>
                  )}
                  {plain && item.checked !== undefined && item.tick === undefined ? (
                    <span aria-hidden="true" className="overflow-menu-check overflow-menu-check--end" style={CHECK_SLOT}>
                      {item.checked ? <CheckMark size={16} /> : null}
                    </span>
                  ) : null}
                </button>
              </Cause>
            </Fragment>
          ))}
        </div>
  );

  if (worded) {
    return (
      <div className={className === undefined ? 'overflow-menu' : `overflow-menu ${className}`} ref={rootRef}>
        {tooltip === undefined ? trigger : <Tooltip suppressed={open} descriptionId={nameId} content={<span id={nameId}>{tooltip}</span>}>{trigger}</Tooltip>}
        {open && <Overlay>{menuList}</Overlay>}
      </div>
    );
  }

  return (
    <div className={className === undefined ? 'overflow-menu' : `overflow-menu ${className}`} ref={rootRef}>
      {/* Three dots are known everywhere and show no words on hover (owner, 24.12.2026: "remove unnecessary tooltips"; it
          replaces D187's bubble on every one). Their label is the accessible name as before. Any other glyph that opens a
          menu (a download, a plus) still says what it opens. */}
      {/* D187 critic nit: the trigger's accessible name is already `label`, so the bubble describes it by
          its glyph's name only ("Mehr"); pointing at the whole bubble read the label a second time. */}
      <Tooltip
        suppressed={open}
        quiet={icon === undefined || icon === 'more'}
        descriptionId={nameId}
        content={
          <>
            <span className="tooltip-name" id={nameId}>
              {(icon === undefined ? VOCABULARY.more : VOCABULARY[icon]).name}
            </span>
            <span className="tooltip-context">{tooltip ?? label}</span>
          </>
        }
      >
        {trigger}
      </Tooltip>

      {open && <Overlay>{menuList}</Overlay>}
    </div>
  );
}

export default OverflowMenu;

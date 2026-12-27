/**
 * The guard that stops a popup being cut off by the edge of the window or the pane, for good.
 *
 * THE DEFECT THIS EXISTS FOR. The MWST period menu was `position: absolute; right: 0` from a trigger that
 * had since moved to the left of the header, so its left half hung past the main pane and was clipped
 * under the sidebar. A popup placed by CSS alone has no check against the room it has, and each popup
 * that was hand-placed this way failed the same way the day its trigger moved or the window narrowed.
 * Fixing the one rule would have fixed one popup. Listing the popups in an audit does not stop the next
 * one (enumeration alone has failed in this repo before). This suite is the chokepoint instead: it reads
 * the Studio's own CSS and TSX from disk and refuses a popup that is not accounted for.
 *
 * THE RULE. Every CSS rule that makes a popup (see `isPopupRule`) must be a key in `REGISTRY`, and the
 * entry says HOW it is kept in view:
 *   hook      `useKeepInView(...)` (lib/useKeepInView.ts) is called in the named file(s), on a ref that
 *             lands on this class. The hook shifts the popup back inside the visible box, caps it and
 *             flips it, so a fixed CSS side cannot cut it off.
 *   self      A shared primitive that measures the trigger and the viewport itself, on both axes, and flips
 *             (the tooltip bubble, the help popover). The real-browser probe
 *             `.claude/ui-tests/flows/popups-in-view.cjs` proves each one at three window sizes.
 *   viewport  Fixed to a corner or an edge of the window with a max-width, no anchor: a toast. It is
 *             always inside the window by construction and says so.
 *   not-popup The rule is not a popup (a dragged item, a sticky bar, a button) and says why.
 * A new hand-rolled popup therefore fails here until it uses the hook (or says why it needs none). The
 * same goes for a stale entry: an entry whose rule is gone, or whose file no longer calls the hook,
 * fails rather than rotting into a false assurance.
 *
 * THE SHARED OVERLAY LAYER (brand/DESIGN.md "One overlay layer", 15.12.2026). A component that renders its
 * panel through `<FloatingCard>` is kept in view by FloatingCard itself, which calls `useAnchoredPlacement`
 * and then `useKeepInView` on the card. So a `hook` entry is satisfied by calling the hook OR by rendering a
 * FloatingCard, and a separate test proves FloatingCard still calls the hook, so this cannot rot into a
 * false assurance. `components/Overlay.tsx` is only the portal host (it places nothing); every file that
 * renders `<Overlay>` is held to the same rule as a file that calls `createPortal`.
 *
 * A second scan covers the popups that never appear in a stylesheet because a component places them
 * with inline style (the portaled listbox, the date calendar): a `.tsx` that calls `createPortal` must
 * call `useKeepInView` or be named below with the reason it fills the window.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_SRC = dirname(fileURLToPath(import.meta.url));

type How =
  | { how: 'hook'; files: string[] }
  | { how: 'self'; files: string[]; why: string }
  | { how: 'viewport'; why: string }
  | { how: 'not-popup'; why: string };

/** Keyed by the selector exactly as the rule writes it (whitespace collapsed). */
const REGISTRY: Record<string, How> = {
  // The hand-placed (position: absolute, a fixed side) popups: the defect class itself.
  '.vr-picker-pop': { how: 'hook', files: ['surfaces/VatReturn/PeriodPicker.tsx'] },
  '.vr-step-card': { how: 'hook', files: ['surfaces/VatReturn/JourneyStrip.tsx'] },
  '.vr-due-pop': { how: 'hook', files: ['surfaces/VatReturn/DueDate.tsx'] },
  '.ws-switcher-pop': { how: 'hook', files: ['components/WorkspaceSwitcher.tsx', 'app/RailStatusMenu.tsx'] },
  '.hints-card': { how: 'hook', files: ['components/HintsChip.tsx'] },
  '.bank-info__card': { how: 'hook', files: ['surfaces/Bank/InfoCard.tsx'] },
  '.bank-period-toggle__card': { how: 'hook', files: ['surfaces/Bank/ListControls.tsx'] },
  '.rv-pop': { how: 'hook', files: ['surfaces/Review/Pop.tsx'] },
  '.journal-archive-purge': { how: 'hook', files: ['surfaces/Journal/ArchiveTab.tsx'] },
  '.rail-identity-details': { how: 'hook', files: ['app/identity.tsx'] },
  '.combobox__list': { how: 'hook', files: ['components/AccountCombobox.tsx', 'surfaces/Documents/ItemPicker.tsx'] },
  '.beleg-sug': { how: 'hook', files: ['surfaces/Documents/page/LastLine.tsx'] },
  '.rail-flyout': { how: 'hook', files: ['app/IconRail.tsx'] },
  '.bz-rc-peek': { how: 'hook', files: ['components/Buchungszeile/ReceiptMark.tsx'] },
  // The shared primitives that place from the trigger rect: the same hook is their net on both axes.
  '.overflow-menu-list': { how: 'hook', files: ['components/OverflowMenu.tsx'] },
  '.overflow-menu-list--portal': { how: 'hook', files: ['components/OverflowMenu.tsx', 'surfaces/Bank/MenuButton.tsx', 'components/PageViewMenu.tsx', 'components/HeaderFilter/HeaderFilter.tsx'] },
  '.select-pop': { how: 'hook', files: ['components/Select.tsx'] },
  '.date-calendar': { how: 'hook', files: ['components/DateCalendar.tsx'] },
  '.help-popover': { how: 'self', files: ['components/HelpHint.tsx'], why: 'measured against the trigger, flips and caps its height in its own layout effect' },
  '.tooltip': { how: 'self', files: ['components/Tooltip.tsx'], why: 'flips above or below the trigger and nudges itself back inside the window' },
  '.tooltip--portal': { how: 'self', files: ['components/Tooltip.tsx'], why: 'fixed to the trigger, flipped to the side that has room, clamped on the left edge' },
  '.help-popover--lifted': { how: 'self', files: ['components/HelpHint.tsx'], why: 'the same measured panel, moved to the overlay layer when a neighbour would cover it (lib/popupVisible.ts)' },
  // Fixed to the window, no anchor.
  '.rv-toast': { how: 'viewport', why: 'fixed to the bottom centre with a max-width of the viewport minus its margins' },
  '.rail-undo-toast': { how: 'viewport', why: 'fixed to the bottom-right corner with a max-width of the viewport minus its margins' },
  '.whatsnew-toast': { how: 'viewport', why: 'fixed to a window edge, width capped by the viewport' },
  '.vtoast-region': { how: 'viewport', why: 'fixed to the window centre line, width capped by the viewport' },
  '.rail-locked-tip': { how: 'viewport', why: 'fixed at a constant offset from the window corner; one short line, pointer-events none' },
  // Not popups.
  '.umsatz-q__hint': { how: 'not-popup', why: 'the (i) button in the corner of a question card; its text opens in HelpHint' },
  '.agent-dock': { how: 'viewport', why: 'the agent\'s panel, the full height at the edge of the window; the whole window on a phone' },
  '.warn-wrap': { how: 'not-popup', why: 'the warnings line over the page, a strip from edge to edge of the page column; its panel hangs from it in the same width' },
  '.rail-hamburger': { how: 'not-popup', why: 'the phone rail trigger button, pinned in the pane corner, not a panel' },
  '.uebersicht-overlay': { how: 'not-popup', why: 'the dragged Übersicht item, placed by the drag overlay on a transform' },
  '.rail': { how: 'not-popup', why: 'the navigation rail itself, a column of the page frame' },
  '.rail--floating': { how: 'not-popup', why: 'the rail while it floats over the page on a narrow window; it is the frame, not a panel' },
  '.skip-link': { how: 'not-popup', why: 'the skip link, visible on focus only, pinned to the window corner' },
  '.uebersicht-grip': { how: 'not-popup', why: 'a drag handle laid over its own tile' },
  '.uebersicht-tools': { how: 'not-popup', why: 'the tile tool strip laid over its own tile' },
  '.rail-edit-add-glyph': { how: 'not-popup', why: 'an icon laid over its own button' },
  '.bank-col-resize': { how: 'not-popup', why: 'the column resize handle on its own header cell' },
  '.beleg-edge': { how: 'not-popup', why: 'the column resize handle on its own header cell of the invoice page' },
  '.rp-toast': { how: 'viewport', why: 'fixed to the bottom centre of the window, width capped by the viewport' },
  '.ip-done': { how: 'viewport', why: 'fixed to the bottom centre of the window, width capped by the viewport' },
  '.beleg-toast-place': { how: 'viewport', why: 'fixed to the bottom centre of the window, width capped by the viewport' },
  '.jl-toast': { how: 'viewport', why: 'fixed to the window corner, width capped by the viewport' },
  '.settings-toast': { how: 'viewport', why: 'fixed to the window corner, width capped by the viewport' },
  '.wsp-outline': { how: 'not-popup', why: 'the outline of the size a card is being pulled to, drawn on the card itself' },
  '.wsp-box.is-held': { how: 'not-popup', why: 'a workspace box in the hand, under the pointer until it is let go' },
  '.wsp-carried > *': { how: 'not-popup', why: 'the line and the name that follow the pointer while a card is moved' },
  '.att-dock': { how: 'not-popup', why: 'a sticky action bar in the scroll area, never leaves its container' },
};

/** Kept in view: the hook itself, or the shared FloatingCard, which calls it (proven below). */
const KEEPS_IN_VIEW = /\buseKeepInView\(|<FloatingCard\b/;

/** The overlay tiers that make a popup (a modal's scrim and a drawer use `--t-z-overlay` and fill the window). */
const POPUP_Z = /z-index:\s*(?:calc\()?var\(--t-z-(menu|popover|listbox|rail|notice)\)/;
const POSITIONED = /position:\s*(absolute|fixed)/;
const LITERAL_Z = /z-index:\s*([1-9]\d*)\s*;/;
/** A selector that names a panel by its role, positioned off its trigger. */
const POPUP_NAME = /(-pop|-popover|__card|-flyout|-dropdown|__list|-menu|-menu-list)$/;

interface Rule {
  file: string;
  selector: string;
  body: string;
}

function cssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      out.push(...cssFiles(full));
    } else if (entry.name.endsWith('.css')) out.push(full);
  }
  return out;
}

function tsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      out.push(...tsxFiles(full));
    } else if (entry.name.endsWith('.tsx') && !/\.(test|probe|stories)\./.test(entry.name)) out.push(full);
  }
  return out;
}

/** Flat rules (media-query bodies included), comments blanked so a comment never counts as a declaration. */
function rulesOf(file: string): Rule[] {
  const text = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  const rules: Rule[] = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const selector = m[1]!.trim().replace(/\s+/g, ' ');
    if (selector.startsWith('@')) continue;
    rules.push({ file: relative(APP_SRC, file), selector, body: m[2]! });
  }
  return rules;
}

/** One selector of a list; pseudo-elements and descendants of a popup are not popups of their own. */
function isPopupRule(selector: string, body: string): boolean {
  if (selector.includes('::') || / [>+~]? ?[.#a-z[]/i.test(selector) || /:(not|is|where|has)\(/.test(selector)) return false;
  if (POPUP_Z.test(body)) return true;
  if (!POSITIONED.test(body)) return false;
  if (LITERAL_Z.test(body)) return true;
  const last = /\.([a-z0-9_-]+)$/i.exec(selector);
  return last !== null && POPUP_NAME.test(last[1]!);
}

const allRules = cssFiles(APP_SRC).flatMap(rulesOf);
const popupRules = allRules.flatMap((r) =>
  r.selector
    .split(',')
    .map((s) => s.trim())
    .filter((s) => isPopupRule(s, r.body))
    .map((s) => ({ ...r, selector: s })),
);

describe('popup convention: every popup is kept in view', () => {
  it('finds the popups at all (the scan is not vacuous)', () => {
    expect(popupRules.length).toBeGreaterThan(15);
    const found = new Set(popupRules.map((r) => r.selector));
    for (const known of ['.vr-picker-pop', '.hints-card', '.overflow-menu-list', '.select-pop', '.bank-period-toggle__card']) {
      expect(found.has(known), `the scan no longer sees ${known}`).toBe(true);
    }
  });

  it('every popup rule is registered with how it is kept in view', () => {
    const missing = [...new Set(popupRules.filter((r) => REGISTRY[r.selector] === undefined).map((r) => `${r.selector}  (${r.file})`))];
    expect(
      missing,
      'A popup rule is not in REGISTRY. A popup positioned by CSS alone (position: absolute with a fixed side) is cut off ' +
        'the day its trigger moves or the window narrows: call useKeepInView(ref, open) from lib/useKeepInView.ts on it and ' +
        'register it as { how: "hook", files: [...] }. A toast fixed to the window or a non-popup is registered with its reason.',
    ).toEqual([]);
  });

  it('no registry entry is stale: its rule still exists', () => {
    const found = new Set(popupRules.map((r) => r.selector));
    const stale = Object.keys(REGISTRY).filter((k) => !found.has(k));
    expect(stale, 'the rule is gone or no longer a popup rule: delete the entry').toEqual([]);
  });

  it('every hook entry really calls the hook, in a file that renders the class', () => {
    const bad: string[] = [];
    for (const [selector, entry] of Object.entries(REGISTRY)) {
      if (entry.how !== 'hook') continue;
      const cls = selector.replace(/^\./, '');
      let renders = false;
      for (const file of entry.files) {
        const text = readFileSync(join(APP_SRC, file), 'utf8');
        if (!KEEPS_IN_VIEW.test(text)) bad.push(`${selector}: ${file} neither calls useKeepInView nor renders a FloatingCard`);
        // The class reaches the DOM from this file, or from the shared primitive named beside it.
        if (text.includes(cls)) renders = true;
      }
      const cssText = [...new Set(popupRules.filter((r) => r.selector === selector).map((r) => r.file))];
      if (!renders && !entry.files.some((f) => cssText.some((c) => dirname(c) === dirname(f)))) {
        bad.push(`${selector}: none of ${entry.files.join(', ')} renders the class`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('the shared FloatingCard keeps its card in view itself (what lets a FloatingCard user count as a hook user)', () => {
    const text = readFileSync(join(APP_SRC, 'components/FloatingCard.tsx'), 'utf8');
    expect(text).toMatch(/\buseAnchoredPlacement\(/);
    expect(text).toMatch(/\buseKeepInView\(/);
  });

  it('the non-hook entries carry a reason', () => {
    for (const [selector, entry] of Object.entries(REGISTRY)) {
      if (entry.how === 'hook') continue;
      expect(entry.why.length, selector).toBeGreaterThan(15);
      if (entry.how === 'self') {
        for (const file of entry.files) {
          expect(readFileSync(join(APP_SRC, file), 'utf8'), `${selector}: ${file} must measure the trigger itself`).toMatch(/getBoundingClientRect\(/);
        }
      }
    }
  });

  it('a component that portals a fixed popup calls the hook (the inline-styled popups no stylesheet names)', () => {
    // Modal-like layers fill the window and are not popups; each is named, with the reason.
    const MODALS: Record<string, string> = {
      'app/ShortcutSheet.tsx': 'a modal sheet over a scrim',
      'components/FeedbackDialog.tsx': 'a modal dialog over a scrim',
      'components/WhatsNew.tsx': 'a notice slotted into the header or a modal, not an anchored panel',
      'surfaces/Agent/VorschlagDetail.tsx': 'a drawer over a scrim',
      'surfaces/Recurring/Recurring.tsx': 'the search, the rare acts and the main act slotted into the page head',
      'surfaces/VatReturn/Settlement.tsx': 'the button of step 6 slotted into the acts of the head card, not a panel',
      'surfaces/VatReturn/PeriodPage.tsx': 'the panel docked beside the page, slotted into its frame, not anchored',
      'surfaces/StockRepeats/StockRepeats.tsx': 'the view tools and the main act slotted into the head of the page «Wiederkehrend»',
      'surfaces/Bills/BillLines.tsx': 'the parts of a bill in the shared drawer over a scrim',
      'surfaces/Search/SearchPalette.tsx': 'the command palette, a modal',
      'surfaces/Documents/page/Toast.tsx': 'the toast of the invoice page: registered through `.beleg-toast-place` above',
      'surfaces/Documents/page/useMove.tsx': 'the line that shows where a dragged row lands and its name at the pointer: pointer-events none, gone on release',
      'surfaces/Closing/BankBalances.tsx': 'the docked panel beside the list, slotted into the page like the other steps of the year close',
      'components/UndoToast.tsx': 'the toast with «Rückgängig»: registered through `.rail-undo-toast` above',
      'components/Tooltip.tsx': 'the portaled bubble: registered through `.tooltip--portal` above',
      'components/HelpHint.tsx': 'the lifted help panel: the same measured panel, registered through `.help-popover--lifted` above',
    };
    const bad: string[] = [];
    for (const file of tsxFiles(APP_SRC)) {
      const rel = relative(APP_SRC, file);
      const text = readFileSync(file, 'utf8');
      // The portal host itself places nothing: what it hosts is held to this rule in the file that renders it.
      if (rel === 'components/Overlay.tsx') continue;
      if (!/createPortal\(|<Overlay\b/.test(text)) continue;
      if (KEEPS_IN_VIEW.test(text)) continue;
      if (MODALS[rel] !== undefined) continue;
      bad.push(rel);
    }
    expect(bad, 'a file portals a panel (createPortal or <Overlay>) and never calls useKeepInView nor renders a FloatingCard: use one, or name the file in MODALS with why it fills the window').toEqual([]);
  });
});

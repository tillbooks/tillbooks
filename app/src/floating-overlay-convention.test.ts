/**
 * The guard that keeps every floating surface in the overlay layer.
 *
 * THE DEFECT THIS EXISTS FOR. The Bank page's "Mehr" menu opened inside its header and showed one row:
 * the list rendered in flow, so the header's `overflow` clipped it. Twenty-one more popups had the same
 * shape (hover cards, pickers, a workspace switcher), each right until some ancestor gained an `overflow`
 * or a stacking context. Fixing them one by one decays with the next popup, so this suite reads the source
 * and refuses the shape.
 *
 * THE RULE (brand/DESIGN.md, "One overlay layer"). A floating surface (menu, list, popover, card, tooltip)
 * renders in the overlay layer: a portal on `document.body`, fixed to its trigger, never inside the
 * container that opens it. In code that means `createPortal(`, `<Overlay`, `<FloatingCard`, or one of the
 * shared components that do it (`Select`, `Tooltip`, `OverflowMenu`, `MenuButton`, which a caller USES and
 * so never renders a floating role itself).
 *
 * WHAT IS CAUGHT (any `app/src/**` `.tsx`, tests excluded, comments stripped):
 *   R  the file renders `role="menu"`, `role="listbox"` or `role="tooltip"`
 *   C  the file names a `*__card`, `*-popover` or `*-menu-list` class whose own CSS rule says
 *      `position: absolute|fixed` (a floating class)
 * A file caught by either arm must contain `createPortal(`, `<Overlay` or `<FloatingCard`, or be listed in
 * `IN_FLOW` below with a one-line reason. An entry that is no longer needed fails here rather than rotting.
 *
 * Reading source as text is the house pattern (`loading-state-convention.test.ts`): importing a component
 * would run it, parsing it is what lets one test make a claim about every other file.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_SRC = dirname(fileURLToPath(import.meta.url));

/** Files that render a floating role or class but are genuinely NOT floating. One line of reason each. */
const IN_FLOW: Record<string, string> = {
  'surfaces/BankAccounts/EbicsChannelPanel.tsx': 'the bank picker listbox is an in-flow list inside the channel form (no position), it pushes the form down',
  'surfaces/Kasse/Verkauf/Verkauf.tsx': 'the item matches listbox is an in-flow result list under the search field on the till, not a popup',
  'surfaces/Documents/page/LastLine.tsx': 'the hits of the invoice\'s last line are an in-flow list under its field, inside the table card (no position), they push the totals down',
};

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\w'"`])\/\/.*$/gm, '$1');
}

const files = walk(APP_SRC);
const tsx = files.filter((f) => f.endsWith('.tsx') && !/\.test\.tsx$/.test(f));
const css = files.filter((f) => f.endsWith('.css'));

/** Every class that is the LAST compound of a rule with `position: absolute|fixed` (pseudo-elements excluded). */
function floatingClasses(): Set<string> {
  const found = new Set<string>();
  for (const f of css) {
    const text = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const m of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/position:\s*(absolute|fixed)/.test(m[2] ?? '')) continue;
      for (const selector of (m[1] ?? '').split(',')) {
        const last = selector.trim().split(/[\s>+~]+/).pop() ?? '';
        if (last.includes('::') || /:(before|after)/.test(last)) continue;
        for (const c of last.matchAll(/\.([\w-]+)/g)) found.add(c[1] ?? '');
      }
    }
  }
  return found;
}

const ROLE = /(?<![\[\w-])role=(?:"|\{\s*['"])(menu|listbox|tooltip)\b/;
const CLASS_TOKEN = /[\w-]+(?:__card|-popover|-menu-list)\b/g;
const PORTALLED = /createPortal\(|<Overlay\b|<FloatingCard\b/;

const FLOATING = floatingClasses();

interface Hit {
  file: string;
  why: string;
}

const hits: Hit[] = [];
for (const f of tsx) {
  const rel = relative(APP_SRC, f);
  const src = stripComments(readFileSync(f, 'utf8'));
  const role = ROLE.exec(src);
  const cls = [...src.matchAll(CLASS_TOKEN)].map((m) => m[0]).find((c) => FLOATING.has(c));
  if (role) hits.push({ file: rel, why: `renders role="${role[1]}"` });
  else if (cls) hits.push({ file: rel, why: `uses the floating class .${cls} (position: absolute|fixed)` });
}

describe('every floating surface renders in the overlay layer (brand/DESIGN.md, "One overlay layer")', () => {
  it('scans a real tree (a vacuous scan would pass forever)', () => {
    expect(tsx.length).toBeGreaterThan(100);
    expect(hits.length).toBeGreaterThan(10);
    expect(FLOATING.size).toBeGreaterThan(10);
  });

  it('a file that renders a menu, listbox, tooltip or a floating card class goes through the overlay layer', () => {
    const bad = hits
      .filter((h) => !(h.file in IN_FLOW))
      .filter((h) => !PORTALLED.test(stripComments(readFileSync(join(APP_SRC, h.file), 'utf8'))))
      .map((h) => `${h.file}: ${h.why} without createPortal( / <Overlay / <FloatingCard. Render it through components/FloatingCard (or Overlay), or list it in IN_FLOW with a reason.`);
    expect(bad).toEqual([]);
  });

  it('every IN_FLOW entry still exists, still needs the exemption, and has a reason', () => {
    const stale: string[] = [];
    for (const [file, reason] of Object.entries(IN_FLOW)) {
      if (reason.trim().length < 20) stale.push(`${file}: the reason is empty`);
      const hit = hits.find((h) => h.file === file);
      if (hit === undefined) stale.push(`${file}: no longer renders a floating role or class, remove the entry`);
      else if (PORTALLED.test(stripComments(readFileSync(join(APP_SRC, file), 'utf8')))) stale.push(`${file}: now uses the overlay layer, remove the entry`);
    }
    expect(stale).toEqual([]);
  });
});

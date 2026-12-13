/**
 * The guard that keeps the buttons of one dialog footer the same height.
 *
 * THE DEFECT THIS EXISTS FOR (owner, 12.12.2026, on "Abrechnung als eingereicht markieren?"): the
 * cancel button was `btn btn--secondary btn--sm` (32px) beside a confirm button without `btn--sm`
 * (the control height, 36px), so the two sat side by side at different heights. Thirteen footers
 * carried the same pair. Fixing the thirteen does not stop the fourteenth, so this suite reads every
 * `footer={...}` in the Studio from disk and refuses a footer that mixes the two sizes.
 *
 * THE RULE. Within one `footer={...}` expression, either every `.btn` carries `btn--sm` or none does.
 * An icon-only button (`btn--icon`) is not part of the rule: it is square by its own class.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_SRC = dirname(fileURLToPath(import.meta.url));

function tsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...tsxFiles(full));
    else if (entry.name.endsWith('.tsx') && !entry.name.includes('.test.')) out.push(full);
  }
  return out;
}

/** Every `footer={ ... }` expression of a source, with the line it starts on. */
export function footerBlocks(source: string): { line: number; text: string }[] {
  const blocks: { line: number; text: string }[] = [];
  const open = /\bfooter=\{/g;
  let match: RegExpExecArray | null;
  while ((match = open.exec(source)) !== null) {
    let i = match.index + match[0].length;
    let depth = 1;
    while (i < source.length && depth > 0) {
      const c = source[i];
      if (c === '{') depth += 1;
      else if (c === '}') depth -= 1;
      i += 1;
    }
    blocks.push({ line: source.slice(0, match.index).split('\n').length, text: source.slice(match.index + match[0].length, i - 1) });
  }
  return blocks;
}

/** The class strings in a block that make a text button (`btn`, not `btn--icon`). */
export function buttonClasses(block: string): string[] {
  const found: string[] = [];
  const quoted = /["'`]([^"'`\n]*)["'`]/g;
  let match: RegExpExecArray | null;
  while ((match = quoted.exec(block)) !== null) {
    const words = (match[1] ?? '').split(/\s+/);
    if (words.includes('btn') && !words.includes('btn--icon')) found.push(match[1] ?? '');
  }
  return found;
}

export function mixesSizes(block: string): boolean {
  const classes = buttonClasses(block);
  if (classes.length < 2) return false;
  const small = classes.filter((c) => c.split(/\s+/).includes('btn--sm')).length;
  return small > 0 && small < classes.length;
}

describe('one button height per dialog footer', () => {
  it('the scan bites: a cancel in btn--sm beside a full-height confirm is a mixed footer', () => {
    const bad = `<Modal footer={<><button className="btn btn--secondary btn--sm">a</button><button className="btn btn--danger">b</button></>} />`;
    const good = `<Modal footer={<><button className="btn btn--secondary">a</button><button className="btn btn--danger">b</button></>} />`;
    const allSmall = `<Modal footer={<><button className="btn btn--secondary btn--sm">a</button><button className={\`btn btn--danger btn--sm\`}>b</button></>} />`;
    expect(footerBlocks(bad).map((b) => mixesSizes(b.text))).toEqual([true]);
    expect(footerBlocks(good).map((b) => mixesSizes(b.text))).toEqual([false]);
    expect(footerBlocks(allSmall).map((b) => mixesSizes(b.text))).toEqual([false]);
  });

  it('no footer in the Studio mixes btn--sm with full-height buttons', () => {
    const files = tsxFiles(APP_SRC);
    const offenders: string[] = [];
    let footers = 0;
    for (const file of files) {
      for (const block of footerBlocks(readFileSync(file, 'utf8'))) {
        footers += 1;
        if (mixesSizes(block.text)) offenders.push(`${relative(APP_SRC, file)}:${block.line}`);
      }
    }
    // The scan must have found the footers at all: an empty walk would pass for the wrong reason.
    expect(footers).toBeGreaterThan(20);
    expect(offenders).toEqual([]);
  });
});

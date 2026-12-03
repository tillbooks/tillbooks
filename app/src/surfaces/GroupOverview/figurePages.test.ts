/**
 * The mirror guard for `figurePages.ts`: the pages the Studio lays out as figure tiles before the read
 * answers are exactly the pages `area_figures` defines a figure for (`AREA_FIGURE_DEFS` in
 * `src/core/dashboards/areaFigures.ts`). Read from DISK as text, the `Periods/audit-vocabulary.test.ts`
 * way: the engine module reaches the database and cannot be imported here.
 *
 * The extractor is proved non-vacuous on every run: it must find every area, and a page the engine
 * names must show up under the right area.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { FIGURE_PAGES } from './figurePages';

const SOURCE = join(dirname(fileURLToPath(import.meta.url)), '../../../../src/core/dashboards/areaFigures.ts');

/** The navIds of one `const NAME: readonly FigureDef[] = [ ... ];` block, in source order. */
function pagesOf(source: string, constName: string): string[] {
  const start = source.indexOf(`const ${constName}: readonly FigureDef[] = [`);
  if (start < 0) throw new Error(`no figure block ${constName} in areaFigures.ts`);
  const end = source.indexOf('\n];', start);
  const block = source.slice(start, end);
  const ids: string[] = [];
  const pattern = /navId: '([a-z0-9-]+)'|(?:queueFigure|countFigure|pipelineFigure|nbvFigure)\('([a-z0-9-]+)'/g;
  for (const m of block.matchAll(pattern)) ids.push((m[1] ?? m[2]) as string);
  return ids;
}

/** The engine's area-to-figures table, `AREA_FIGURE_DEFS`, read as `area: CONST` pairs. */
function engineTable(source: string): Record<string, string[]> {
  const start = source.indexOf('export const AREA_FIGURE_DEFS');
  const end = source.indexOf('};', start);
  const table = source.slice(start, end);
  const out: Record<string, string[]> = {};
  for (const m of table.matchAll(/^\s+'?([a-z-]+)'?: (\[\]|[A-Z_]+),$/gm)) {
    const area = m[1] as string;
    out[area] = m[2] === '[]' ? [] : pagesOf(source, m[2] as string);
  }
  return out;
}

describe('figurePages mirrors the area figures of the engine (D211)', () => {
  const source = readFileSync(SOURCE, 'utf8');
  const engine = engineTable(source);

  it('reads the engine table (non-vacuous: every area, and a known page under its area)', () => {
    expect(Object.keys(engine).length).toBeGreaterThanOrEqual(9);
    expect(engine.purchasing).toContain('bills');
    expect(engine.accounting).toContain('mwst');
  });

  it('names the same areas and, per area, the same pages', () => {
    expect(Object.keys(FIGURE_PAGES).sort()).toEqual(Object.keys(engine).sort());
    for (const [area, pages] of Object.entries(engine)) {
      expect([...(FIGURE_PAGES[area] ?? [])].sort(), area).toEqual([...pages].sort());
    }
  });
});

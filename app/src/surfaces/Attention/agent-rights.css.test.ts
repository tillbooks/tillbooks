/**
 * The drawn look of the agent's rights that jsdom cannot see (the owner's pick C of 24.12.2026), read from the style sheets: the opened
 * line ends where the page's title and head end, a right that is on says what it may do in the full ink, and a two-line entry of the
 * add menu grows with its words instead of being pressed to one height.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = (path: string): string => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
/** The declarations of the first rule whose selector list is exactly `selector`. */
const rule = (sheet: string, selector: string): string => {
  const at = sheet.indexOf(`\n${selector} {`);
  expect(at, selector).toBeGreaterThanOrEqual(0);
  return sheet.slice(at, sheet.indexOf('}', at));
};

describe('the look of the agent rights', () => {
  it('the opened line is flush with the page: no pull to the left or right', () => {
    const open = rule(css('./Attention.css'), '.att-rights[data-open]');
    expect(open).toMatch(/margin: 0 0 8px;/);
    expect(open).not.toMatch(/margin:[^;]*-\d/);
  });

  it('a right that is on or changed says what it may do in the full ink; what the backup had stays dim', () => {
    const sheet = css('../../components/AgentRights/AgentRights.css');
    expect(rule(sheet, '.ar-row[data-set] .ar-what')).toMatch(/color: var\(--t-text\);/);
    expect(rule(sheet, '.ar-what')).toMatch(/color: var\(--t-text-dim\);/);
    expect(rule(sheet, '.ar-then')).toMatch(/color: var\(--t-text-dim\);/);
  });

  it('in a menu that opens below, an entry keeps its own height and a two-line one grows', () => {
    const sheet = css('../../components/OverflowMenu.css');
    expect(rule(sheet, '.overflow-menu-list--below .btn--menu')).toMatch(/flex: none;/);
    const two = rule(sheet, '.overflow-menu-list--below .btn--menu-two');
    expect(two).toMatch(/height: auto;/);
    expect(two).toMatch(/min-height: 44px;/);
    expect(rule(sheet, '.overflow-menu-list--plain .btn--menu')).toMatch(/font-weight: 400;/);
  });
});

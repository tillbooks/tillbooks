/**
 * THE GEAR NEVER HAS A TOOLTIP (owner, 24.12.2026: "the gear icon should never have a tooltip"; S18).
 *
 * Two halves. The shared `IconButton` draws the gear and opens no bubble for it, whatever a page passes: hover, keyboard
 * focus and a long press are tried. And no page goes around it: a gear glyph inside a `Tooltip` or under a native `title`
 * is found in the source, with a planted one as proof that the scan bites.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

import { IconButton } from './components/IconButton';
import { OverflowMenu } from './components/OverflowMenu';
import { LONG_PRESS_MS } from './components/Tooltip';
import { CornerGrip } from './components/workspace/CornerGrip';

const SRC = resolve(__dirname);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [path] : [];
  });
}

/** The lines on which a gear glyph stands inside a `Tooltip` or an element with a native `title`. */
export function gearsWithTooltip(text: string, name = 'x.tsx'): number[] {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  // The gear by its own name, and by every name a file gives to `VOCABULARY.settings.glyph`.
  const gears = new Set(['SettingsGlyph', 'VOCABULARY.settings.glyph']);
  for (const m of text.matchAll(/(\w+)\s*=\s*VOCABULARY(?:\.settings|\['settings'\])\.glyph/g)) gears.add(m[1] as string);
  const lines: number[] = [];
  const has = (node: ts.JsxOpeningLikeElement, attribute: string) => node.attributes.properties.some((p) => ts.isJsxAttribute(p) && p.name.getText(file) === attribute);
  const isGear = (node: ts.JsxOpeningLikeElement) => {
    const tag = node.tagName.getText(file);
    if (gears.has(tag)) return true;
    return tag === 'IconButton' && node.attributes.properties.some((p) => ts.isJsxAttribute(p) && p.name.getText(file) === 'icon' && /['"]settings['"]/.test(p.initializer?.getText(file) ?? ''));
  };
  const walk = (node: ts.Node, covered: boolean) => {
    let below = covered;
    const open = ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : null;
    if (open !== null) {
      const tag = open.tagName.getText(file);
      if (isGear(open) && (covered || has(open, 'title'))) lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
      if (tag === 'Tooltip' || (/^[a-z]/.test(tag) && has(open, 'title'))) below = true;
    }
    node.forEachChild((child) => walk(child, below));
  };
  walk(file, false);
  return lines;
}

describe('the gear never has a tooltip', () => {
  it('opens no bubble on hover, on keyboard focus or on a long press, and keeps its name and description', async () => {
    const user = userEvent.setup();
    const { container } = render(<IconButton icon="settings" name="Ansicht anpassen" context="Für diese Seite" />);
    const gear = screen.getByRole('button', { name: 'Ansicht anpassen' });
    expect(gear).toHaveAccessibleDescription('Für diese Seite');
    const none = () => expect(container.ownerDocument.querySelector('[role="tooltip"], .is-open, [title]')).toBeNull();
    none();
    await user.hover(gear);
    none();
    await user.unhover(gear);
    await user.tab();
    expect(gear).toHaveFocus();
    none();
    vi.useFakeTimers();
    try {
      fireEvent.pointerDown(gear, { pointerType: 'touch', clientX: 5, clientY: 5 });
      act(() => void vi.advanceTimersByTime(LONG_PRESS_MS + 50));
      none();
    } finally {
      vi.useRealTimers();
    }
  });

  it('the corner that sizes a box has none either, and keeps its name and its arrow keys (owner, 24.12.2026)', async () => {
    const user = userEvent.setup();
    const onStep = vi.fn();
    const { container } = render(<CornerGrip name="Grösse ändern" context="Ziehen oder Pfeiltasten" onPull={() => undefined} onStep={onStep} />);
    const corner = screen.getByRole('button', { name: 'Grösse ändern' });
    expect(corner).toHaveAccessibleDescription('Ziehen oder Pfeiltasten');
    await user.hover(corner);
    await user.tab();
    expect(corner).toHaveFocus();
    expect(container.ownerDocument.querySelector('[role="tooltip"], [title]')).toBeNull();
    await user.keyboard('{ArrowRight}');
    expect(onStep).toHaveBeenCalledWith(1, 0);
  });

  it('no page draws a corner of its own with a bubble', () => {
    const bare = sources(SRC).flatMap((path) =>
      [...readFileSync(path, 'utf8').matchAll(/<IconButton\b(?:[^>]|=>)*?icon="resize"(?:[^>]|=>)*?\/>/g)].filter((m) => /onPointerDown/.test(m[0]) && !/\bquiet\b/.test(m[0])).map(() => path.slice(SRC.length + 1)),
    );
    expect(bare).toEqual([]);
  });

  it('a glyph that is not the gear still opens its bubble (the probe can fail)', async () => {
    const user = userEvent.setup();
    render(<IconButton icon="split" context="Auf mehrere Konten" />);
    await user.hover(screen.getByRole('button', { name: 'Aufteilen' }));
    expect(screen.getByRole('tooltip')).toHaveClass('is-open');
  });

  it('the scan finds a planted gear with a tooltip', () => {
    expect(gearsWithTooltip('const a = <Tooltip content="x"><button><SettingsGlyph /></button></Tooltip>;')).toEqual([1]);
    expect(gearsWithTooltip('const Gear = VOCABULARY.settings.glyph;\nconst a = <button title="x"><Gear /></button>;')).toEqual([2]);
    expect(gearsWithTooltip('const a = <Tooltip content="x"><span><IconButton icon="settings" context="" /></span></Tooltip>;')).toEqual([1]);
    expect(gearsWithTooltip('const a = <Tooltip content="x"><i /></Tooltip>; const b = <IconButton icon="settings" context="" />;')).toEqual([]);
  });

  it('no page puts one around a gear', () => {
    const found = sources(SRC).flatMap((path) => gearsWithTooltip(readFileSync(path, 'utf8'), path).map((line) => `${path.slice(SRC.length + 1)}:${line}`));
    expect(found).toEqual([]);
  });
});

/** Owner, 24.12.2026: "remove unnecessary tooltips". The census: docs/planning/lane-rulings/studio-calm.md. */
describe('what everybody knows has no tooltip', () => {
  const bubble = () => document.querySelector('[role="tooltip"], [title]');

  it.each(['close', 'search', 'previous', 'next'] as const)('%s: no bubble, its name and description are read', async (icon) => {
    const user = userEvent.setup();
    render(<IconButton icon={icon} name="Worte" context="Wofür" />);
    const button = screen.getByRole('button', { name: 'Worte' });
    expect(button).toHaveAccessibleDescription('Wofür');
    await user.hover(button);
    await user.tab();
    expect(button).toHaveFocus();
    expect(bubble()).toBeNull();
  });

  it('a cross that takes something away keeps its words', async () => {
    const user = userEvent.setup();
    render(<IconButton icon="close" name="Entfernen" context="Umsatz pro Monat" quiet={false} />);
    await user.hover(screen.getByRole('button', { name: 'Entfernen' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Entfernen');
  });

  it('the three dots have none, a menu behind another glyph keeps its words', async () => {
    const user = userEvent.setup();
    const items = [{ key: 'a', label: 'Kopieren', onSelect: () => undefined }];
    const dots = render(<OverflowMenu label="Weitere Aktionen" tooltip="Mehr" items={items} />);
    await user.hover(screen.getByRole('button', { name: 'Weitere Aktionen' }));
    expect(bubble()).toBeNull();
    dots.unmount();
    render(<OverflowMenu label="Agent" tooltip="Den Agenten fragen" icon="agent" items={items} />);
    await user.hover(screen.getByRole('button', { name: 'Agent' }));
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Den Agenten fragen');
  });
});

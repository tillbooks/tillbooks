// Class j (26.11.2026): on the phone the page title, its back link and its subtitle sit under the hamburger's 44px
// indent. A part that spans the row must take the row LESS that indent: the subtitle took 100% plus 44px and hung
// 28px past the 390px edge, so every phone page with a subtitle scrolled sideways (found on Kasse).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../../app/src/styles/global.css', import.meta.url), 'utf8');

test('every indented full-row part of the phone header takes the row less the 44px indent', () => {
  const indented = /:is\(\.surface-header-back, \.surface-header-title, \.surface-header-subtitle\)\s*\{\s*margin-left: 44px;/;
  assert.match(css, indented, 'the back link, title and subtitle share the 44px indent');
  const basis = /:is\(\.surface-header-back, \.surface-header-subtitle\)\s*\{\s*flex-basis: calc\(100% - 44px\);/;
  assert.match(css, basis, 'the back link and the subtitle (the full-row parts) take calc(100% - 44px)');
});

// Hub judge r2 (02.12.2026): with the phone bar (the default) the hamburger is hidden, so the indent goes too, and the
// full-row parts take the whole row again. Both resets travel together, or the subtitle hangs 44px short or long.
test('with the phone bar the title starts on the page edge and the full-row parts take the whole row', () => {
  assert.match(css, /\.frame--phone-bar > main[^{]*:is\(\.surface-header-back, \.surface-header-title, \.surface-header-subtitle\)\s*\{\s*margin-left: 0;/);
  assert.match(css, /\.frame--phone-bar > main[^{]*:is\(\.surface-header-back, \.surface-header-subtitle\)\s*\{\s*flex-basis: 100%;/);
});

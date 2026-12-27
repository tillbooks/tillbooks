/**
 * SettingRow and SettingGroup under the D214 rules (the owner, 20.11.2026): every settings page uses the full
 * width, the reset and the history glyphs sit beside the control and never beside or over the label, and a
 * self-explanatory row takes no hover effect. Asserted on the markup and on the shared stylesheet, so a page
 * that adopts the row cannot lose them.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';

import userEvent from '@testing-library/user-event';

import { I18nProvider } from '../i18n';
import { SettingGroup, SettingRow } from './SettingRow';

// Comments out, so a rule's selector is only its selector.
const css = readFileSync(resolve(process.cwd(), 'src/components/SettingRow.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** The declarations of every rule whose selector list matches `selector` exactly. */
function rules(selector: RegExp): string[] {
  const out: string[] = [];
  for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    if ((m[1] ?? '').split(',').some((s) => selector.test(s.trim()))) out.push(m[2] ?? '');
  }
  return out;
}

describe('SettingRow, the D214 rules', () => {
  it('a group carries no reading-width cap: every settings page uses the full width', () => {
    expect(rules(/^\.setting-group$/).join('\n')).not.toMatch(/max-width/);
  });

  it('a row has no hover tint: no background under the pointer on the row itself', () => {
    expect(rules(/^\.setting-row:hover$/).join('\n')).not.toMatch(/background/);
    expect(css).not.toMatch(/\.setting-row:hover\s*\{[^}]*background/);
  });

  it('a choice in a row keeps its ink under the pointer (no hover effect over a self-explanatory item)', () => {
    expect(rules(/^\.setting-row \.segmented-option:hover$/).join('\n')).toMatch(/color:\s*var\(--t-text-dim\)/);
  });

  it('the reset and the extra tools render inside the control column, before the control; the name holds no button', () => {
    render(
      <I18nProvider>
        <SettingGroup title="Darstellung">
          <SettingRow
            label="Farbschema"
            description="Hell oder dunkel."
            reset={{ defaultLabel: 'Wie das System', onReset: () => undefined }}
            tools={<button type="button">Änderungen</button>}
          >
            <input aria-label="Wert" />
          </SettingRow>
        </SettingGroup>
      </I18nProvider>,
    );
    const row = screen.getByRole('group', { name: 'Farbschema' });
    const name = row.querySelector('.setting-row-name') as HTMLElement;
    const control = row.querySelector('.setting-row-control') as HTMLElement;
    expect(within(name).queryByRole('button')).toBeNull();
    const buttons = within(control).getAllByRole('button');
    expect(buttons.map((b) => b.getAttribute('aria-label') ?? b.textContent)).toEqual(['Auf Standard zurück', 'Änderungen']);
    const field = within(control).getByRole('textbox', { name: 'Wert' });
    for (const b of buttons) expect(b.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('what a control publishes stands behind the (?), and a screen reader hears it with the row (S15)', async () => {
    render(
      <I18nProvider>
        <SettingRow label="Publizieren" explain="syncOff">
          <input aria-label="Wert" />
        </SettingRow>
      </I18nProvider>,
    );
    const row = screen.getByRole('group', { name: 'Publizieren' });
    expect(row).toHaveAccessibleDescription(/^Publizieren ist aus\. TILL publiziert keinen Ledger-Stream/);
    expect(screen.getByText(/^Publizieren ist aus\. TILL publiziert keinen/)).toHaveClass('visually-hidden');
    await userEvent.setup().click(within(row).getByRole('button', { name: 'Hilfe zu Publizieren' }));
    expect(screen.getAllByText(/^Publizieren ist aus\. TILL publiziert keinen/).some((el) => !el.classList.contains('visually-hidden'))).toBe(true);
  });

  it('what the click deletes stays in view, with no (?) in front of it, and is read out with the row', () => {
    render(
      <I18nProvider>
        <SettingRow label="Aufzeichnen" warning="Beim Ausschalten wird es gelöscht.">
          <input aria-label="Wert" />
        </SettingRow>
      </I18nProvider>,
    );
    const row = screen.getByRole('group', { name: 'Aufzeichnen' });
    expect(row).toHaveAccessibleDescription('Beim Ausschalten wird es gelöscht.');
    expect(within(row).getByText('Beim Ausschalten wird es gelöscht.').closest('.visually-hidden')).toBeNull();
    expect(within(row).queryByRole('button')).toBeNull();
  });

  it('a row with nothing to reset and no tools draws no empty glyph strip', () => {
    render(
      <I18nProvider>
        <SettingRow label="Dichte">
          <input aria-label="Wert" />
        </SettingRow>
      </I18nProvider>,
    );
    expect(document.querySelector('.setting-row-tools')?.childElementCount).toBe(0);
    expect(css).toMatch(/\.setting-row-tools:empty\s*\{[^}]*display:\s*none/);
  });
});

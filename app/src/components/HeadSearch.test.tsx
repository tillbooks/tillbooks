/**
 * overview-3: the search of a page in its head. The magnifier opens a field, Escape clears it first and closes it empty,
 * leaving it empty closes it, and `/` is a dialog's own key while one is open. On a narrow head the field takes the
 * place of the title. SYNTHETIC BY CONSTRUCTION.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { I18nProvider } from '../i18n';
import { HeadSearch } from './HeadSearch';

function Page({ dialog = false }: { dialog?: boolean }) {
  const [value, setValue] = useState('');
  return (
    <I18nProvider>
      <HeadSearch value={value} onChange={setValue} label="In Verkauf suchen" />
      <button type="button">Danach</button>
      {dialog && <div role="dialog" aria-modal="true" aria-label="Muster" />}
    </I18nProvider>
  );
}
const field = () => screen.queryByRole('searchbox');

describe('HeadSearch', () => {
  it('Escape with text clears the field and keeps it open, a second Escape closes it', async () => {
    render(<Page />);
    await userEvent.click(screen.getByRole('button', { name: 'In Verkauf suchen' }));
    await userEvent.keyboard('Offer');
    expect(field()).toHaveValue('Offer');
    await userEvent.keyboard('{Escape}');
    expect(field()).toHaveValue('');
    expect(field()).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(field()).toBeNull();
  });

  it('keeps the head as tall as it stood while the field is open, and lets it go again', async () => {
    const { container } = render(<div className="surface-header"><Page /></div>);
    const head = container.querySelector<HTMLElement>('.surface-header')!;
    Object.defineProperty(head, 'offsetHeight', { value: 92, configurable: true });
    await userEvent.click(screen.getByRole('button', { name: 'In Verkauf suchen' }));
    expect(head.style.getPropertyValue('--head-rest-height')).toBe('92px');
    // `/` on the open field measures nothing: it would keep a height the open head has.
    Object.defineProperty(head, 'offsetHeight', { value: 56, configurable: true });
    await userEvent.click(screen.getByRole('button', { name: 'Danach' }));
    expect(head.style.getPropertyValue('--head-rest-height')).toBe('');
  });

  it('leaving the empty field closes it, leaving a search keeps it', async () => {
    render(<Page />);
    await userEvent.keyboard('/');
    expect(field()).toHaveFocus();
    await userEvent.tab();
    expect(field()).toBeNull();
    await userEvent.keyboard('/');
    await userEvent.keyboard('Offer');
    await userEvent.click(screen.getByRole('button', { name: 'Danach' }));
    expect(field()).toHaveValue('Offer');
  });

  it('`/` stays with an open dialog', async () => {
    const view = render(<Page dialog />);
    await userEvent.keyboard('/');
    expect(field()).toBeNull();
    view.rerender(<Page />);
    await userEvent.keyboard('/');
    expect(field()).not.toBeNull();
  });

  it('on a narrow head the open field takes the place of the title: the rule names both, the title keeps its height', () => {
    const css = readFileSync(join(process.cwd(), 'src/components/HeadSearch.css'), 'utf8');
    const narrow = css.slice(css.indexOf('@media (max-width: 767px)'));
    expect(narrow).toMatch(/\.surface-header:has\(\.head-search__field\) \.surface-header-title \{[^}]*flex: 0 0 1px;[^}]*overflow: hidden;/);
    expect(narrow).toMatch(/\.surface-header:has\(\.head-search__field\) > \.surface-header-actions \{[^}]*flex-wrap: nowrap;/);
    expect(narrow).not.toMatch(/surface-header-title[^{]*\{[^}]*display: none/);
    // The phone head's own minimum is the stronger rule: without the measured height in it, a two-row head still collapsed.
    const global = readFileSync(join(process.cwd(), 'src/styles/global.css'), 'utf8');
    expect(global).toContain('min-height: max(48px, var(--head-rest-height, 0px));');
    expect(global).not.toMatch(/min-height: 48px;\s*padding-top: 0;/);
  });
});

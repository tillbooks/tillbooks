/**
 * The settings row's own rule: a choice whose words do not fit their segments is the shared dropdown, whichever
 * setting it is, and a wider row brings the segments back. jsdom has no layout, so the widths are given here.
 */
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../i18n';
import { SettingChoice } from './SettingChoice';
import { SettingRow } from './SettingRow';

let rowWidth = 380;
let resized: (() => void)[] = [];

beforeEach(() => {
  rowWidth = 380;
  resized = [];
  // Every segment gets its share of the row; a letter takes 8px.
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains('segmented-option')) return rowWidth / (this.closest('.segmented')?.querySelectorAll('.segmented-option').length ?? 1);
    return this.classList.contains('setting-row') ? rowWidth : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('segmented-option') ? (this.textContent ?? '').length * 8 : 0;
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resized.push(callback);
      }
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const choice = (labels: readonly string[], onChange = vi.fn()) => (
  <I18nProvider>
    <SettingRow label="Eine Wahl" labelId="n">
      <SettingChoice options={labels.map((label, i) => ({ value: `v${i}`, label }))} value="v0" onChange={onChange} labelledBy="n" label="Eine Wahl" />
    </SettingRow>
  </I18nProvider>
);
const LONG = ['Nur ein feiner Rand', 'Ein Rand mit Hof', 'Ein heller Grund', 'Gar nichts davon'];

describe('SettingChoice', () => {
  it('keeps the segments while every word fits', () => {
    render(choice(['Hell', 'Dunkel', 'System']));
    expect(screen.getAllByRole('radio')).toHaveLength(3);
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('is the dropdown as soon as one word does not fit, with the same choices', async () => {
    const onChange = vi.fn();
    render(choice(LONG, onChange));
    expect(screen.queryByRole('radio')).toBeNull();
    const field = screen.getByRole('combobox', { name: 'Eine Wahl' });
    expect(field).toHaveTextContent('Nur ein feiner Rand');
    await userEvent.click(field);
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(LONG);
    await userEvent.click(screen.getByRole('option', { name: 'Ein heller Grund' }));
    expect(onChange).toHaveBeenCalledWith('v2');
  });

  it('decides again for other words (the other language) and for a wider row', () => {
    const { rerender } = render(choice(LONG));
    expect(screen.getByRole('combobox')).toBeInTheDocument();
    rerender(choice(['A', 'B', 'C', 'D']));
    expect(screen.getAllByRole('radio')).toHaveLength(4);
    rerender(choice(LONG));
    expect(screen.getByRole('combobox')).toBeInTheDocument();
    rowWidth = 900;
    act(() => resized.forEach((callback) => callback()));
    expect(screen.getAllByRole('radio')).toHaveLength(4);
  });

  it('six choices are always the dropdown', () => {
    rowWidth = 5000;
    render(choice(['a', 'b', 'c', 'd', 'e', 'f']));
    expect(screen.getByRole('combobox')).toBeInTheDocument();
  });
});

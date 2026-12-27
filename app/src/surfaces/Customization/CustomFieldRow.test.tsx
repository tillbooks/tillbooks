/**
 * K0 critic M3: "retired, not lost" holds in the Studio too. A select option a define retired while a record still
 * holds it stays in THAT record's control, marked retired, so the record shows its value and an edit of another
 * choice sends it back. A record that does not hold it is never offered it. Synthetic values only.
 */
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { I18nProvider } from '../../i18n';
import { CustomFieldRow, type FieldDefDto } from './CustomFieldRow';
import de from './messages.de-CH.json';

const def = (type: 'select' | 'multiselect'): FieldDefDto => ({
  fieldDefId: 'fd_1',
  entityKind: 'contact',
  key: 'segment',
  labelI18n: { 'de-CH': 'Segment', en: 'Segment' },
  type,
  options: ['Gold', 'Silber'],
  retiredOptions: ['Alt'],
  required: false,
  defaultValue: null,
  sort: 0,
  archived: false,
  draft: false,
});

const row = (type: 'select' | 'multiselect', value: unknown, onChange = vi.fn()) =>
  render(
    <I18nProvider>
      <CustomFieldRow def={def(type)} value={value} locale="de-CH" onChange={onChange} />
    </I18nProvider>,
  );

describe('CustomFieldRow keeps a retired option the record holds', () => {
  it('multiselect: the held retired value is listed, selected and marked; ticking another choice keeps it', async () => {
    const onChange = vi.fn();
    row('multiselect', ['Gold', 'Alt'], onChange);
    await userEvent.click(screen.getByRole('combobox', { name: 'Segment' }));
    const retired = screen.getByRole('option', { name: /Alt/ });
    expect(retired).toHaveAttribute('aria-selected', 'true');
    expect(retired).toHaveTextContent(de.customization.fields.retiredOption);
    await userEvent.click(screen.getByRole('option', { name: 'Silber' }));
    expect(onChange).toHaveBeenLastCalledWith(['Gold', 'Silber', 'Alt']);
  });

  it('multiselect: a record that does not hold the retired option is never offered it', async () => {
    row('multiselect', ['Gold']);
    await userEvent.click(screen.getByRole('combobox', { name: 'Segment' }));
    expect(screen.getAllByRole('option').map((o) => o.textContent?.trim())).toEqual(['Gold', 'Silber']);
  });

  it('select: the held retired value shows on the trigger, not an empty control', async () => {
    row('select', 'Alt');
    const trigger = screen.getByRole('combobox', { name: 'Segment' });
    expect(trigger).toHaveTextContent('Alt');
    await userEvent.click(trigger);
    expect(screen.getByRole('option', { name: /Alt/ })).toHaveAttribute('aria-selected', 'true');
  });

  it('select: the held option says it can no longer be chosen, and the list has no empty line', async () => {
    const onChange = vi.fn();
    row('select', 'Alt', onChange);
    await userEvent.click(screen.getByRole('combobox', { name: 'Segment' }));
    expect(screen.getByRole('option', { name: /Alt/ })).toHaveTextContent('nicht mehr wählbar');
    const words = screen.getAllByRole('option').map((o) => o.textContent?.trim() ?? '');
    expect(words).not.toContain('');
    expect(words[0]).toBe('Gold');
    // The value of an optional field can still be taken out, by a line that says so.
    await userEvent.click(screen.getByRole('option', { name: 'Keine Angabe' }));
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it('select: a required field offers its options only', async () => {
    render(
      <I18nProvider>
        <CustomFieldRow def={{ ...def('select'), required: true }} value="Gold" locale="de-CH" onChange={vi.fn()} />
      </I18nProvider>,
    );
    await userEvent.click(screen.getByRole('combobox', { name: 'Segment' }));
    expect(screen.getAllByRole('option').map((o) => o.textContent?.trim())).toEqual(['Gold', 'Silber']);
  });

  it('select: another record sees only the live options', async () => {
    row('select', 'Gold');
    await userEvent.click(screen.getByRole('combobox', { name: 'Segment' }));
    expect(screen.queryByRole('option', { name: /Alt/ })).toBeNull();
  });
});

describe('a number is stored as it was typed, key by key', () => {
  const Host = ({ type, start, onValue }: { type: string; start: number | null; onValue: (v: unknown) => void }) => {
    const [value, setValue] = useState<unknown>(start);
    const def: FieldDefDto = { fieldDefId: 'cfd_1', entityKind: 'item', key: 'x', labelI18n: { 'de-CH': 'Betrag' }, type, options: null, required: false, defaultValue: null, sort: 0, archived: false, draft: false };
    return (
      <I18nProvider>
        <CustomFieldRow def={def} value={value} locale="de-CH" onChange={(v) => { setValue(v); onValue(v); }} />
        <button type="button" onClick={() => setValue(500)}>von aussen</button>
      </I18nProvider>
    );
  };

  it.each([
    ['money', null, '77', 7700, 77],
    ['money', null, '12.35', 1235, 12.35],
    ['money', null, '1200.05', 120005, 1200.05],
    ['money', 4500, '7', 700, 7],
    ['number', null, '1.05', 1.05, 1.05],
    ['number', null, '77', 77, 77],
  ])('%s, from %s, typed %s', async (type, start, typed, stored, shown) => {
    const onValue = vi.fn();
    render(<Host type={type} start={start} onValue={onValue} />);
    const input = screen.getByRole('spinbutton');
    await userEvent.clear(input);
    await userEvent.type(input, typed);
    expect(onValue).toHaveBeenLastCalledWith(stored);
    expect(input).toHaveValue(shown);
    await userEvent.tab();
    expect(input).toHaveDisplayValue(type === 'money' ? (stored / 100).toFixed(2) : String(stored));
  });

  it('cleared is null, and a value set from outside replaces what was typed', async () => {
    const onValue = vi.fn();
    render(<Host type="money" start={4500} onValue={onValue} />);
    const input = screen.getByRole('spinbutton');
    await userEvent.clear(input);
    expect(onValue).toHaveBeenLastCalledWith(null);
    expect(input).toHaveValue(null);
    await userEvent.type(input, '9');
    await userEvent.click(screen.getByRole('button', { name: 'von aussen' }));
    expect(input).toHaveDisplayValue('5.00');
  });
});

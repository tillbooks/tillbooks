/**
 * D195: the shared DateField. Text in the person's format in, ISO out; an empty field shows its placeholder,
 * never today; an unreadable date is kept as typed and marked, never guessed; the calendar is the browser's own.
 */
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { I18nProvider, resetFormatPrefs, setFormatPrefs, type Locale } from '../i18n';
import { DateField } from './DateField';
import { Field } from './Field';

function field(props: Partial<Parameters<typeof DateField>[0]> = {}) {
  const onChange = vi.fn<(iso: string | null) => void>();
  const view = render(
    <I18nProvider initialLocale="de-CH">
      <DateField value={null} onChange={onChange} ariaLabel="Von" {...props} />
    </I18nProvider>,
  );
  return { onChange, view, input: screen.getByRole('textbox', { name: 'Von' }) as HTMLInputElement };
}

describe('DateField (D195)', () => {
  it('empty: the placeholder of the format, never today', () => {
    const { input } = field();
    expect(input.value).toBe('');
    expect(input).toHaveAttribute('placeholder', 'TT.MM.JJJJ');
  });

  it('shows the value in the chosen format and hands a typed date on as ISO', async () => {
    const { input, onChange } = field({ value: '2026-09-01' });
    expect(input.value).toBe('01.09.2026');
    await userEvent.clear(input);
    await userEvent.type(input, '12.11.2026{Enter}');
    expect(onChange).toHaveBeenLastCalledWith('2026-11-12');
  });

  it('iso and us read and write their own shape', async () => {
    const iso = field({ value: '2026-09-01', format: 'iso', ariaLabel: 'Von' });
    expect(iso.input.value).toBe('2026-09-01');
    iso.view.unmount();
    const us = field({ format: 'us' });
    expect(us.input).toHaveAttribute('placeholder', 'MM/TT/JJJJ');
    await userEvent.type(us.input, '9/1/2026');
    fireEvent.blur(us.input);
    expect(us.onChange).toHaveBeenLastCalledWith('2026-09-01');
  });

  it('an unreadable date stays as typed, marked invalid with the format in words; nothing is sent', async () => {
    const { input, onChange } = field();
    await userEvent.type(input, '31.02.2026');
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
    expect(input.value).toBe('31.02.2026');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAccessibleDescription('Datum als TT.MM.JJJJ');
  });

  it('emptied: no date', async () => {
    const { input, onChange } = field({ value: '2026-09-01' });
    await userEvent.clear(input);
    fireEvent.blur(input);
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it('the calendar: Alt+ArrowDown and the glyph open the browser picker on the hidden date field, whose pick is the value', async () => {
    // D216 W7: the browser's picker is the `native` value of `appearance.calendar`.
    const { input, onChange, view } = field({ calendar: 'native' });
    const native = view.container.querySelector('input[type="date"]') as HTMLInputElement & { showPicker?: () => void };
    const showPicker = vi.fn();
    native.showPicker = showPicker;
    input.focus();
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}');
    expect(showPicker).toHaveBeenCalledTimes(1);
    await userEvent.click(view.container.querySelector('.date-field__glyph') as HTMLElement);
    expect(showPicker).toHaveBeenCalledTimes(2);
    // The press took the focus from the text: the field still has it, so a list does not draw it elsewhere meanwhile.
    expect(document.activeElement).toBe(native);
    fireEvent.change(native, { target: { value: '2026-10-07' } });
    expect(onChange).toHaveBeenLastCalledWith('2026-10-07');
    // The hidden field is out of the tab order and out of the accessibility tree.
    expect(native).toHaveAttribute('tabindex', '-1');
    expect(native).toHaveAttribute('aria-hidden', 'true');
  });

  it('D216 W7: the Studio calendar opens below the field on Alt+ArrowDown, the keys move the day, Enter picks in Swiss format', async () => {
    const { input, onChange } = field({ value: '2026-11-20' });
    expect(input).toHaveAttribute('aria-haspopup', 'dialog');
    input.focus();
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}');
    const dialog = screen.getByRole('dialog', { name: 'Kalender' });
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    // The chosen day holds the focus; Monday leads the week.
    expect(document.activeElement).toHaveAttribute('data-day', '2026-11-20');
    expect(dialog.querySelectorAll('[role="columnheader"]')[0]?.textContent).toBe('Mo');
    expect(screen.getByText('November 2026')).toBeInTheDocument();
    await userEvent.keyboard('{ArrowRight}');
    expect(document.activeElement).toHaveAttribute('data-day', '2026-11-21');
    await userEvent.keyboard('{ArrowDown}');
    expect(document.activeElement).toHaveAttribute('data-day', '2026-11-28');
    await userEvent.keyboard('{PageDown}');
    expect(document.activeElement).toHaveAttribute('data-day', '2026-12-28');
    expect(screen.getByText('Dezember 2026')).toBeInTheDocument();
    await userEvent.keyboard('{Home}');
    expect(document.activeElement).toHaveAttribute('data-day', '2026-12-28');
    await userEvent.keyboard('{End}');
    expect(document.activeElement).toHaveAttribute('data-day', '2027-01-03');
    await userEvent.keyboard('{Enter}');
    expect(onChange).toHaveBeenLastCalledWith('2027-01-03');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(input).toHaveValue('03.01.2027');
    expect(input).toHaveFocus();
  });

  it('a click on the month’s name keeps the focus in the calendar', async () => {
    const { input } = field({ value: '2037-05-12' });
    input.focus();
    await userEvent.keyboard('{Alt>}{ArrowDown}{/Alt}');
    const calendar = screen.getByRole('dialog');
    await userEvent.click(calendar.querySelector('.date-calendar__month') as HTMLElement);
    expect(calendar.contains(document.activeElement)).toBe(true);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it('D216 W7: Escape closes without a pick; a day outside min and max cannot be chosen; the glyph opens it too', async () => {
    const { input, onChange, view } = field({ value: '2026-11-20', min: '2026-11-10', max: '2026-11-25' });
    await userEvent.click(view.container.querySelector('.date-field__glyph') as HTMLElement);
    const dialog = screen.getByRole('dialog', { name: 'Kalender' });
    const early = dialog.querySelector('button[data-day="2026-11-09"]') as HTMLButtonElement;
    expect(early).toBeDisabled();
    expect(dialog.querySelector('button[data-day="2026-11-26"]')).toBeDisabled();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    expect(input).toHaveFocus();
  });
});

/** A posting form as the pages build it: a day that starts filled, a button that hands on what the state holds. */
function PostingForm({ start = '2026-06-15', post, heard, plain = false }: { start?: string; post: (day: string) => void; heard?: (day: string) => void; plain?: boolean }) {
  const [day, setDay] = useState(start);
  const fields = (
    <>
      <Field label="Datum">
        <DateField
          draft
          value={day || null}
          onChange={(iso) => {
            setDay(iso ?? '');
            heard?.(iso ?? '');
          }}
        />
      </Field>
      <button type={plain ? 'button' : 'submit'} disabled={day === ''} onClick={plain ? () => post(day) : undefined}>
        Buchen
      </button>
    </>
  );
  return plain ? (
    <div>{fields}</div>
  ) : (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        post(day);
      }}
    >
      {fields}
    </form>
  );
}

const LANGUAGES: readonly Locale[] = ['de-CH', 'en'];

describe('DateField in a posting form (draft)', () => {
  afterEach(() => resetFormatPrefs());

  function form(props: Partial<Parameters<typeof PostingForm>[0]> = {}, locale: Locale = 'de-CH') {
    const post = vi.fn<(day: string) => void>();
    const heard = vi.fn<(day: string) => void>();
    render(
      <I18nProvider initialLocale={locale}>
        <PostingForm post={post} heard={heard} {...props} />
      </I18nProvider>,
    );
    return { post, heard, input: screen.getByRole('textbox', { name: 'Datum' }) as HTMLInputElement, book: screen.getByRole('button', { name: 'Buchen' }) };
  }

  for (const locale of LANGUAGES) {
    for (const [typed, day] of [
      ['29.02.2028', '2028-02-29'],
      ['31.12.2026', '2026-12-31'],
      ['1.1.2027', '2027-01-01'],
    ] as const) {
      it(`${locale}: ${typed} is booked as ${day}, by Enter and by the button`, async () => {
        const { post, input, book } = form({}, locale);
        await userEvent.clear(input);
        await userEvent.type(input, `${typed}{Enter}`);
        expect(post.mock.calls).toEqual([[day]]);
        await userEvent.clear(input);
        await userEvent.type(input, typed);
        await userEvent.click(book);
        expect(post.mock.calls).toEqual([[day], [day]]);
      });
    }

    for (const typed of ['29.02.2026', '31.11.2026', '31.12.26', '31.12.', '12/31/2026']) {
      for (const plain of [false, true]) {
        it(`${locale}: ${typed} books nothing, not the day before it either (${plain ? 'button' : 'form'})`, async () => {
          const { post, heard, input, book } = form({ plain }, locale);
          await userEvent.clear(input);
          await userEvent.type(input, `${typed}{Enter}`);
          await userEvent.click(book);
          expect(post).not.toHaveBeenCalled();
          expect(book).toBeDisabled();
          expect(heard.mock.calls).toEqual([['']]);
          expect(input.value).toBe(typed);
          expect(input).toHaveAttribute('aria-invalid', 'true');
        });
      }
    }
  }

  it('an impossible day typed over a stored one takes the stored one back: nothing is booked on the old day', async () => {
    const { post, heard, input, book } = form();
    const start = input.value;
    expect(start).not.toBe('');
    fireEvent.change(input, { target: { value: '31.02.2027' } });
    await userEvent.type(input, '{Enter}');
    await userEvent.click(book);
    expect(post).not.toHaveBeenCalled();
    expect(heard.mock.calls.at(-1)).toEqual(['']);
  });

  it('hands a day on once, when it is whole: no half day on the way', async () => {
    const { heard, input } = form();
    await userEvent.clear(input);
    await userEvent.type(input, '31.12.2026');
    expect(heard.mock.calls).toEqual([[''], ['2026-12-31']]);
    fireEvent.blur(input);
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it('the button is ready before the field is left', async () => {
    const { input, book } = form({ start: '' });
    expect(book).toBeDisabled();
    await userEvent.type(input, '31.12.2026');
    expect(book).toBeEnabled();
  });

  it('emptied: none; and the text comes back with a day the page sets', async () => {
    const { heard, input } = form();
    await userEvent.clear(input);
    expect(heard.mock.calls).toEqual([['']]);
    fireEvent.blur(input);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('a typed day outside min and max holds the form back and says the bound', () => {
    const at = (value: string) => (
      <I18nProvider initialLocale="de-CH">
        <DateField draft ariaLabel="Datum" value={value} min="2026-01-01" max="2026-12-31" onChange={() => {}} />
      </I18nProvider>
    );
    const says = (value: string) => {
      const view = render(at(value));
      const said = (screen.getByRole('textbox', { name: 'Datum' }) as HTMLInputElement).validationMessage;
      view.unmount();
      return said;
    };
    expect([says('2025-12-31'), says('2026-12-31'), says('2027-01-01')]).toEqual(['Frühestens am 01.01.2026', '', 'Spätestens am 31.12.2026']);
  });

  it('a pasted ISO day is read in every format, year first is not cut short', async () => {
    const { heard, input } = form();
    await userEvent.clear(input);
    await userEvent.paste('2026-12-31');
    expect(heard).toHaveBeenLastCalledWith('2026-12-31');
    fireEvent.blur(input);
    expect(input.value).toBe('31.12.2026');
    await userEvent.clear(input);
    await userEvent.type(input, '2027-01-31');
    expect(heard.mock.calls.map(([day]) => day)).not.toContain('2027-01-03');
    expect(heard).toHaveBeenLastCalledWith('2027-01-31');
  });

  it('month first where the person chose it: 02/29/2028 is the leap day, 31/12/2026 is none', async () => {
    setFormatPrefs({ dateFormat: 'us' });
    const { post, input } = form({}, 'en');
    await userEvent.clear(input);
    await userEvent.type(input, '02/29/2028{Enter}');
    expect(post).toHaveBeenLastCalledWith('2028-02-29');
    await userEvent.clear(input);
    await userEvent.type(input, '31/12/2026{Enter}');
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('says the hint and the error of its Field', () => {
    render(
      <I18nProvider initialLocale="de-CH">
        <Field label="Datum" hint="Letzter Tag" error="Vor dem Beginn">
          <DateField draft value="2026-12-31" onChange={() => {}} />
        </Field>
      </I18nProvider>,
    );
    const input = screen.getByRole('textbox', { name: 'Datum' });
    expect(input).toHaveAccessibleDescription('Letzter Tag Vor dem Beginn');
    expect(input).toHaveAttribute('aria-invalid', 'true');
  });
});

describe('DateField on a page that loads (no draft)', () => {
  it('hears nothing while a day is typed, and once when the field is left', async () => {
    const { input, onChange } = field({ value: '2026-09-01' });
    await userEvent.clear(input);
    await userEvent.type(input, '31.12.2026');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.blur(input);
    expect(onChange.mock.calls).toEqual([['2026-12-31']]);
  });
});

describe('DateField that stores when it is left', () => {
  const at = (value: string, onChange: (iso: string | null) => void, required = false) => (
    <I18nProvider initialLocale="de-CH">
      <DateField value={value} onChange={onChange} ariaLabel="Von" storesOnLeave required={required} />
    </I18nProvider>
  );
  it('keeps what is being typed when another value comes, and hands it on when it is left', async () => {
    const onChange = vi.fn<(iso: string | null) => void>();
    const { rerender } = render(at('2026-09-01', onChange));
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Von' });
    await userEvent.clear(input);
    await userEvent.type(input, '15.0');
    rerender(at('2027-08-31', onChange));
    expect(input.value).toBe('15.0');
    await userEvent.type(input, '5.2027');
    await userEvent.tab();
    expect(onChange.mock.calls).toEqual([['2027-05-15']]);
    // Left, it follows again.
    rerender(at('2027-10-01', onChange));
    expect(input.value).toBe('01.10.2027');
  });

  it('Escape shows the value that came meanwhile', async () => {
    const onChange = vi.fn<(iso: string | null) => void>();
    const { rerender } = render(at('2026-09-01', onChange));
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Von' });
    await userEvent.type(input, '5');
    rerender(at('2027-08-31', onChange));
    await userEvent.keyboard('{Escape}');
    expect(input.value).toBe('31.08.2027');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('emptied, a required day comes back and an optional one is none', async () => {
    const onChange = vi.fn<(iso: string | null) => void>();
    const { rerender } = render(at('2026-09-01', onChange, true));
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Von' });
    await userEvent.clear(input);
    await userEvent.tab();
    expect(input.value).toBe('01.09.2026');
    expect(onChange).not.toHaveBeenCalled();
    rerender(at('2026-09-01', onChange));
    await userEvent.clear(input);
    await userEvent.tab();
    expect(onChange.mock.calls).toEqual([[null]]);
  });
});

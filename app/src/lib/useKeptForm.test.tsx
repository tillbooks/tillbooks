/** D315 point 4: a half-typed form outlives the page, and only saving or discarding it empties it. */
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { I18nProvider } from '../i18n';
import { KeptMark } from '../components/KeptMark';
import { keptName, mendKept, readKept } from './keptStore';
import { TillClient, type RestResponse } from './client';
import { forgetPerson } from './person';
import { useKept, useKeptDay, useKeptForm } from './useKeptForm';
import { storedIn } from './test-support';

let chosen: 'browser' | 'window' | 'ask' = 'browser';
vi.mock('./prefs', () => ({ usePref: () => [chosen, () => undefined, {}] }));

afterEach(() => {
  chosen = 'browser';
  localStorage.clear();
  sessionStorage.clear();
});

const stores = new TillClient(() => Promise.resolve({ status: 200, body: { ok: true } }));

interface Line { key: string; text: string; qty: string }

function Form({ ws = 'ws_1', on = true, sensitive = false, seedCurrency = false }: { ws?: string; on?: boolean; sensitive?: boolean; seedCurrency?: boolean }) {
  const kept = useKeptForm(ws, 'demo.new', { on, sensitive });
  const [name, setName] = useKept(kept, 'name', '');
  const [currency, setCurrency, seed] = useKept(kept, 'currency', 'CHF');
  const [lines, setLines] = useKept<Line[]>(kept, 'lines', [{ key: 'l1', text: '', qty: '1' }], { revive: (held) => held.map((l, i) => ({ ...l, key: `neu${i}` })) });
  return (
    <div {...kept.mark} data-testid="form">
      <KeptMark form={kept} />
      <input aria-label="Name" value={name} onChange={(e) => setName(e.target.value)} />
      <input aria-label="Währung" value={currency} onChange={(e) => setCurrency(e.target.value)} />
      {lines.map((l, i) => (
        <input key={l.key} data-key={l.key} aria-label={`Position ${i + 1}`} value={l.text} onChange={(e) => setLines((all) => all.map((x) => (x.key === l.key ? { ...x, text: e.target.value } : x)))} />
      ))}
      <button onClick={() => setLines((all) => [...all, { key: 'l2', text: '', qty: '1' }])}>Position</button>
      <span data-testid="key">{kept.key()}</span>
      <button onClick={() => void stores.call('x', { idempotencyKey: kept.key() })}>Speichern</button>
      {seedCurrency && <button onClick={() => seed('EUR')}>Vorgabe</button>}
    </div>
  );
}

const show = (el: ReactElement, where: typeof chosen = 'browser') => {
  chosen = where;
  return render(<I18nProvider>{el}</I18nProvider>);
};
const name = () => screen.getByLabelText('Name');
const discard = () => screen.queryByRole('button', { name: 'Eingaben verwerfen' });

describe('a kept form', () => {
  it('is filled again after the page changed, lines included, each with its own key', async () => {
    const first = show(<Form />);
    await userEvent.type(name(), 'Muster');
    await userEvent.type(screen.getByLabelText('Position 1'), 'Kaffee');
    await userEvent.click(screen.getByText('Position'));
    await userEvent.type(screen.getByLabelText('Position 2'), 'Tasse');
    expect(discard()).toBeNull();
    first.unmount();
    show(<Form />);
    expect(name()).toHaveValue('Muster');
    expect(screen.getByLabelText('Position 1')).toHaveValue('Kaffee');
    expect(screen.getByLabelText('Position 2')).toHaveValue('Tasse');
    expect(new Set([...document.querySelectorAll('[data-key]')].map((e) => e.getAttribute('data-key'))).size).toBe(2);
  });

  it('is empty after saving, and after «Eingaben verwerfen»', async () => {
    let page = show(<Form />);
    await userEvent.type(name(), 'Muster');
    await userEvent.click(screen.getByText('Speichern'));
    page.unmount();
    page = show(<Form />);
    expect(name()).toHaveValue('');
    expect(discard()).toBeNull();
    await userEvent.type(name(), 'Zweiter');
    page.unmount();
    page = show(<Form />);
    await userEvent.click(discard()!);
    expect(name()).toHaveValue('');
    page.unmount();
    show(<Form />);
    expect(name()).toHaveValue('');
  });

  it('keeps the key of its act with the entry, and takes a new one after saving', async () => {
    let page = show(<Form />);
    await userEvent.type(name(), 'Muster');
    const act = screen.getByTestId('key').textContent;
    page.unmount();
    page = show(<Form />);
    expect(screen.getByTestId('key').textContent).toBe(act);
    await userEvent.click(screen.getByText('Speichern'));
    page.unmount();
    show(<Form />);
    expect(screen.getByTestId('key').textContent).not.toBe(act);
  });

  it('an answer about the first company\'s entry judges it by its own day, not by the one the form shows by then', async () => {
    let answer: (r: RestResponse) => void = () => undefined;
    const slow = new TillClient(() => new Promise((r) => { answer = r; }));
    function Dated({ ws, day }: { ws: string; day: string }) {
      const kept = useKeptForm(ws, 'dated.new');
      const [text, setText] = useKept(kept, 'text', '');
      const [shown] = useKeptDay(kept, 'day', day);
      return <><input aria-label="Name" value={text} onChange={(e) => setText(e.target.value)} /><span>{shown}</span><button onClick={() => void slow.call('x', { idempotencyKey: kept.key() })}>Speichern</button></>;
    }
    const under = (ws: string, day: string) => <I18nProvider><Dated ws={ws} day={day} /></I18nProvider>;
    const page = render(under('ws_1', '2026-07-01'));
    await userEvent.type(name(), 'Muster');
    await userEvent.click(screen.getByText('Speichern'));
    page.rerender(under('ws_2', '2026-01-02'));
    await act(async () => answer({ status: 200, body: { ok: true } }));
    expect(readKept(keptName('user_test', 'ws_1', 'dated.new'))).toBeNull();
  });

  it('«Rückgängig» brings back what was let go, its lines and its key, until something new is typed', async () => {
    const page = show(<Form />);
    await userEvent.type(name(), 'Muster');
    await userEvent.type(screen.getByLabelText('Position 1'), 'Kaffee');
    const act = screen.getByTestId('key').textContent;
    page.unmount();
    show(<Form />);
    const undo = () => screen.queryByRole('button', { name: 'Rückgängig' });
    await userEvent.click(discard() as HTMLElement);
    expect(name()).toHaveValue('');
    expect(JSON.stringify(storedIn(localStorage))).not.toMatch(/Muster|Kaffee/);
    expect(undo()).toHaveFocus();
    await userEvent.click(undo() as HTMLElement);
    expect(name()).toHaveValue('Muster');
    expect(screen.getByLabelText('Position 1')).toHaveValue('Kaffee');
    expect(screen.getByTestId('key').textContent).toBe(act);
    expect(readKept(keptName('user_test', 'ws_1', 'demo.new'))?.key).toBe(act);
    expect(undo()).toBeNull();
    expect(discard()).toHaveFocus();
    await userEvent.click(discard() as HTMLElement);
    await userEvent.type(name(), 'K');
    expect(undo()).toBeNull();
  });

  it('a field that stands because it holds something stays while it is typed again, until the entry is let go', async () => {
    function Rare() {
      const kept = useKeptForm('ws_1', 'rare.new');
      const [figure, setFigure] = useKept(kept, 'figure', '');
      return (
        <>
          <KeptMark form={kept} />
          <button onClick={() => setFigure('5000')}>Füllen</button>
          {kept.stands('figure', figure !== '') && <input aria-label="Wert" value={figure} onChange={(e) => setFigure(e.target.value)} />}
        </>
      );
    }
    const first = show(<Rare />);
    expect(screen.queryByLabelText('Wert')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Füllen' }));
    first.unmount();
    show(<Rare />);
    await userEvent.clear(screen.getByLabelText('Wert'));
    expect(screen.getByLabelText('Wert')).toHaveFocus();
    await userEvent.type(screen.getByLabelText('Wert'), '700');
    expect(screen.getByLabelText('Wert')).toHaveValue('700');
    await userEvent.click(discard()!);
    expect(screen.queryByLabelText('Wert')).toBeNull();
  });

  it('never shows the entry of one company in another', async () => {
    const page = show(<Form />);
    await userEvent.type(name(), 'Muster');
    page.unmount();
    show(<Form ws="ws_2" />);
    expect(name()).toHaveValue('');
  });

  it('shows the other company\'s entry when the company changes under a standing page', async () => {
    const page = show(<Form ws="ws_2" />);
    await userEvent.type(name(), 'Keller');
    page.unmount();
    const under = (ws: string) => <I18nProvider><Form ws={ws} /></I18nProvider>;
    const standing = render(under('ws_1'));
    await userEvent.type(name(), 'Muster');
    standing.rerender(under('ws_2'));
    expect(name()).toHaveValue('Keller');
    standing.rerender(under('ws_1'));
    expect(name()).toHaveValue('Muster');
  });

  it('keeps nothing of a value the page filled in, and never lets it replace an entry', async () => {
    let page = show(<Form seedCurrency />);
    await userEvent.click(screen.getByText('Vorgabe'));
    expect(screen.getByLabelText('Währung')).toHaveValue('EUR');
    expect(localStorage.length).toBe(0);
    await userEvent.clear(screen.getByLabelText('Währung'));
    await userEvent.type(screen.getByLabelText('Währung'), 'USD');
    page.unmount();
    page = show(<Form seedCurrency />);
    await userEvent.click(screen.getByText('Vorgabe'));
    expect(screen.getByLabelText('Währung')).toHaveValue('USD');
  });

  it('puts personal data no further than the window, and nothing anywhere when the person wants to be asked', async () => {
    let page = show(<Form sensitive />);
    await userEvent.type(name(), 'Muster');
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(1);
    page.unmount();
    sessionStorage.clear();
    page = show(<Form />, 'window');
    await userEvent.type(name(), 'Muster');
    expect([localStorage.length, sessionStorage.length]).toEqual([0, 1]);
    page.unmount();
    sessionStorage.clear();
    show(<Form />, 'ask');
    await userEvent.type(name(), 'Muster');
    expect([localStorage.length, sessionStorage.length]).toEqual([0, 0]);
    expect(screen.getByTestId('form')).not.toHaveAttribute('data-kept');
  });

  it('leaves a form that edits a stored record alone', async () => {
    const page = show(<Form on={false} />);
    await userEvent.type(name(), 'Muster');
    page.unmount();
    show(<Form on={false} />);
    expect(name()).toHaveValue('');
  });
});

describe('an older draft', () => {
  it('takes the start value for a field it does not know, and is dropped where it does not fit', () => {
    expect(mendKept([{ text: '', unit: 'Stk' }], [{ text: 'Kaffee' }, 7])).toEqual([{ text: 'Kaffee', unit: 'Stk' }]);
    expect(mendKept({ a: '', n: 1 }, { a: 'x', n: 'zwei' })).toEqual({ a: 'x', n: 1 });
    expect(mendKept('', 5)).toBeUndefined();
    expect(mendKept<string | null>(null, 'x')).toBe('x');
  });
  it('is read as nothing when the browser holds something else under its name', () => {
    const own = keptName('user_test', 'ws_1', 'demo.new');
    for (const raw of ['{"v":1,"fields":[', '{"v":1,"fields":{"name":"x"}}', '7', '{"v":2,"key":"","fields":{},"beside":{}}']) {
      localStorage.setItem(own, raw);
      expect(readKept(own)).toBeNull();
    }
  });
});

describe('the save of a kept entry', () => {
  let today = '2026-12-31';
  let answers: ((r: RestResponse) => void)[] = [];
  const sent: Record<string, unknown>[] = [];
  const client = new TillClient((_action, input) => {
    sent.push(input);
    return new Promise((r) => answers.push(r));
  });
  const ok: RestResponse = { status: 200, body: { ok: true } };
  const lost: RestResponse = { status: 0, body: { ok: false, error: 'transport_error' } };
  const refused: RestResponse = { status: 200, body: { ok: false, error: 'period_locked' } };

  function Booking() {
    const kept = useKeptForm('ws_1', 'demo.booking');
    const [text, setText] = useKept(kept, 'text', '');
    const [day, setDay, seedDay] = useKeptDay(kept, 'day', () => today);
    return (
      <div {...kept.mark}>
        <KeptMark form={kept} />
        <button onClick={() => seedDay(today)}>Öffnen</button>
        <input aria-label="Text" value={text} onChange={(e) => setText(e.target.value)} />
        <input aria-label="Tag" value={day} onChange={(e) => setDay(e.target.value)} />
        <button onClick={() => void client.call('post_entry', { text, day, idempotencyKey: kept.key() })}>Buchen</button>
      </div>
    );
  }
  const open = () => render(<I18nProvider><Booking /></I18nProvider>);
  const post = () => userEvent.click(screen.getByText('Buchen'));
  const answer = (r: RestResponse) => act(async () => { answers.shift()?.(r); await new Promise((x) => setTimeout(x, 0)); });
  afterEach(() => { today = '2026-12-31'; answers = []; sent.length = 0; });

  it('without an answer it is the same act tomorrow, on the day it was typed for', async () => {
    const first = open();
    await userEvent.type(screen.getByLabelText('Text'), 'Miete');
    await post();
    await answer(lost);
    first.unmount();
    today = '2027-01-01';
    open();
    expect(screen.getByLabelText('Tag')).toHaveValue('2026-12-31');
    await post();
    expect(sent[1]).toEqual(sent[0]);
  });

  it('keeps the day beside an entry, never on its own', async () => {
    const first = open();
    await userEvent.type(screen.getByLabelText('Text'), 'M');
    await userEvent.clear(screen.getByLabelText('Text'));
    first.unmount();
    today = '2027-01-01';
    open();
    expect(screen.getByLabelText('Tag')).toHaveValue('2027-01-01');
  });

  it('refused, the next try is a new act; not while an earlier one is still without an answer', async () => {
    open();
    await userEvent.type(screen.getByLabelText('Text'), 'Miete');
    await post();
    await answer(refused);
    await post();
    expect(sent[1].idempotencyKey).not.toBe(sent[0].idempotencyKey);
    await answer(lost);
    await post();
    await answer(refused);
    await post();
    expect(sent[2].idempotencyKey).toBe(sent[1].idempotencyKey);
    expect(sent[3].idempotencyKey).toBe(sent[1].idempotencyKey);
  });

  it('a 403 that is not the engine\'s own is no refusal: the engine may have booked behind it', async () => {
    open();
    await userEvent.type(screen.getByLabelText('Text'), 'Miete');
    await post();
    await answer({ status: 403, body: { ok: false, error: 'blocked_by_proxy' } });
    await post();
    expect(sent[1].idempotencyKey).toBe(sent[0].idempotencyKey);
  });

  it('a refusal that says it had already written keeps the act: sent again it books once', async () => {
    open();
    await userEvent.type(screen.getByLabelText('Text'), 'Miete');
    for (const extra of [{ error: 'store_busy' }, { error: 'unexpected_error' }, { error: 'schema_newer_than_runtime', completed: true }]) {
      await post();
      await answer({ status: 422, body: { ok: false, partial: true, ...extra } });
    }
    await post();
    expect(new Set(sent.map((s) => s.idempotencyKey)).size).toBe(1);
  });

  it('without an answer the day stands still, also on a page left open over night', async () => {
    open();
    await userEvent.type(screen.getByLabelText('Text'), 'Miete');
    await post();
    await answer(lost);
    today = '2027-01-01';
    await userEvent.click(screen.getByText('Öffnen'));
    await post();
    expect(sent[1]).toEqual(sent[0]);
    // Stored, the form begins anew: the day is today again.
    await answer(ok);
    expect(screen.getByLabelText('Text')).toHaveValue('');
    expect(screen.getByLabelText('Tag')).toHaveValue('2027-01-01');
  });

  it('says it may be in the books when it is found again without an answer, and only then', async () => {
    const first = open();
    await userEvent.type(screen.getByLabelText('Text'), 'Miete');
    first.unmount();
    const second = open();
    expect(discard()).not.toBeNull();
    expect(screen.queryByText('Schon gespeichert?')).toBeNull();
    await post();
    await answer(lost);
    second.unmount();
    open();
    expect(screen.getByText('Schon gespeichert?')).toBeInTheDocument();
    today = '2027-01-01';
    await userEvent.click(discard() as HTMLElement);
    expect(screen.queryByText('Schon gespeichert?')).toBeNull();
    expect(screen.getByLabelText('Tag')).toHaveValue('2027-01-01');
  });

  it('stored after the page was left, it never comes back, also not in the form opened meanwhile', async () => {
    const first = open();
    await userEvent.type(screen.getByLabelText('Text'), 'Miete');
    await post();
    first.unmount();
    const second = open();
    expect(screen.getByLabelText('Text')).toHaveValue('Miete');
    await answer(ok);
    await vi.waitFor(() => expect(screen.getByLabelText('Text')).toHaveValue(''));
    second.unmount();
    open();
    expect(screen.getByLabelText('Text')).toHaveValue('');
  });

  it('changed while the save was out: what was typed stays, says so, and carries the same key until the person calls it new', async () => {
    open();
    await userEvent.type(screen.getByLabelText('Text'), 'Miete');
    await post();
    await userEvent.type(screen.getByLabelText('Text'), ' Mai');
    await answer(ok);
    expect(screen.getByLabelText('Text')).toHaveValue('Miete Mai');
    expect(screen.getByText('Schon gespeichert?')).toBeInTheDocument();
    await post();
    await answer({ status: 422, body: { ok: false, error: 'idempotency_key_conflict' } });
    expect(sent[1].idempotencyKey).toBe(sent[0].idempotencyKey);
    await userEvent.click(screen.getByRole('button', { name: 'Neuer Eintrag' }));
    expect(screen.queryByText('Schon gespeichert?')).toBeNull();
    expect(screen.getByLabelText('Text')).toHaveValue('Miete Mai');
    await post();
    expect(sent[2].idempotencyKey).not.toBe(sent[0].idempotencyKey);
  });

  it('under «ask» nothing half typed is kept, but a save in doubt is still there after a change of page', async () => {
    chosen = 'ask';
    const first = open();
    await userEvent.type(screen.getByLabelText('Text'), 'Miete');
    first.unmount();
    const second = open();
    expect(screen.getByLabelText('Text')).toHaveValue('');
    await userEvent.type(screen.getByLabelText('Text'), 'Strom');
    await post();
    await answer(lost);
    second.unmount();
    const third = open();
    expect(screen.getByLabelText('Text')).toHaveValue('Strom');
    expect(screen.getByText('Schon gespeichert?')).toBeInTheDocument();
    third.unmount();
  });

  it('filled in by a link, half typed it is not kept, a save in doubt is, for that link alone', async () => {
    const at = (to: string | undefined) => {
      const { result, unmount } = renderHook(() => {
        const kept = useKeptForm('ws_1', 'demo.link', { prefill: { to } });
        const [text, setText] = useKept(kept, 'text', to ?? '');
        return { kept, text, setText };
      });
      return { form: () => result.current, unmount };
    };
    const first = at('a');
    act(() => first.form().setText('Miete'));
    first.unmount();
    const second = at('a');
    expect(second.form().text).toBe('a');
    act(() => second.form().setText('Strom'));
    await act(async () => void (await new TillClient(() => Promise.resolve(lost)).call('x', { idempotencyKey: second.form().kept.key() })));
    second.unmount();
    for (const [to, text, doubt] of [['b', 'b', null], [undefined, '', null], ['a', 'Strom', 'open']] as const) {
      const one = at(to);
      expect([one.form().text, one.form().kept.doubt]).toEqual([text, doubt]);
      one.unmount();
    }
  });

  it('for a person nobody named it keeps nothing', async () => {
    forgetPerson();
    const first = open();
    await userEvent.type(screen.getByLabelText('Text'), 'Miete');
    expect([localStorage.length, sessionStorage.length]).toEqual([0, 0]);
    first.unmount();
    open();
    expect(screen.getByLabelText('Text')).toHaveValue('');
  });
});

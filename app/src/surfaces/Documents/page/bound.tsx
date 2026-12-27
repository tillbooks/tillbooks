/**
 * The controls of the page: the only place that draws one a person can type into or choose with, and the only one that
 * hands an entry to the store (`everyControl.test.ts` holds every other file to it). So every control has its place
 * (`at`), its name in words and one way to be stored, refused and let go, whoever puts it on the page.
 *
 * A text is the person's from the first key on. A choice shows what was chosen last, on its way or stored, so it can be
 * taken back like any other; one the engine refused is said beside it and in the list, and what is stored stands there.
 */
import { useCallback, useEffect, useState, type ChangeEvent, type FocusEvent, type KeyboardEvent, type ReactNode, type Ref } from 'react';

import { DateField } from '../../../components/DateField';
import { Segmented } from '../../../components/Segmented';
import { Select, type SelectOption } from '../../../components/Select';
import { formatDateAs, formatPrefsNow, parseDateAs, useT } from '../../../i18n';
import { TaxCodePicker, type TaxCodePickerProps } from '../../Vat/TaxCodePicker';
import { CustomerPicker, type CustomerPickerProps } from './CustomerPicker';
import type { Name, ToOps, When } from './draftStore';
import type { EditOp } from './draftTypes';
import { readAmount, readQuantity } from './figures';
import { usePage } from './pageContext';
import { GrowText, Ib, type GrowTextProps, type IbProps } from './parts';
import { isStillIn, typedAt, wantedAt, whyId } from './useDraft';

/** Where a control stands: its key in the store, and its name as the person reads it. */
interface Place {
  at: string;
  name: Name;
  /** The position of its line. */
  n?: number;
  /** Not to be changed here, whoever asks. */
  still?: boolean;
}
/** `value`: what a choice stands on once it is stored; undefined where its control shows something else. */
interface Picked<T> {
  value?: T;
  held?: T;
}
interface Typed extends Place {
  /** What the engine holds. */
  stored: string;
  /** What stands in the field without an entry, where that says more than what is stored (a day that follows another). */
  shown?: string;
  /** Null: another verb stores it, with the press it was typed for. */
  ops: ToOps | null;
  when?: When;
  /** What `stored` is as a choice, and any other text: Escape says it once more while something else is on its way. */
  held?: unknown;
  valueOf?: (text: string) => unknown;
}

const label = ({ name, n = 0 }: Place): string => (typeof name === 'string' ? name : name(n));

function useTyped(p: Typed) {
  const { at, name, stored, shown = stored, ops, when = 'rest', still = false, held, valueOf } = p;
  const { draft, locked } = usePage();
  const { store, state } = draft;
  const entry = state.entries[at];
  const own = entry !== undefined && entry.when !== 'choice';
  const open = typedAt(draft, at) !== null;
  const off = locked || still;
  const leave = useCallback(() => store.leave(at), [store, at]);
  // A field that goes away with its card or its line was left, whether the browser says so or not.
  useEffect(() => leave, [leave]);
  const why = entry?.why ?? null;
  return {
    open,
    off,
    leave,
    onText: (text: string) => store.type(at, text, ops, when, { name, stored }),
    back: open ? () => store.takeBack(at, ops?.(stored) ?? [], name, shown, held, valueOf) : undefined,
    bound: {
      value: own ? entry.text : shown,
      // Nothing can be changed: a text that is not stored stays readable then, and can be copied.
      disabled: off && !open,
      readOnly: off,
      'data-field': at,
      'aria-label': label(p),
      'aria-invalid': (own && why !== null && why !== 'press') || undefined,
      'aria-describedby': why === null ? undefined : whyId(at),
      onFocus: () => store.enter(at, shown),
      onBlur: (e: FocusEvent<HTMLElement>) => void (!isStillIn(e) && leave()),
    },
  };
}

/** Enter in a single line field moves on instead of submitting anything. */
const onEnter = (act: (() => void) | undefined) => (e: KeyboardEvent) => {
  if (act === undefined || e.key !== 'Enter' || e.nativeEvent.isComposing) return;
  e.preventDefault();
  act();
};

export interface TextFieldProps extends Typed {
  className?: string;
  placeholder?: string;
  /** The words of a screen reader, where they say more than the name. */
  says?: string;
  inputMode?: 'decimal' | 'text';
  maxLength?: number;
  autoComplete?: string;
  autoFocus?: boolean;
  /** What is typed as it is taken: a currency in capitals. */
  clean?: (text: string) => string;
  invalid?: boolean;
  onEnter?: () => void;
  onEntered?: () => void;
  onLeft?: () => void;
  inputRef?: Ref<HTMLInputElement>;
  id?: string;
}
export function TextField(p: TextFieldProps) {
  const f = useTyped(p);
  return (
    <input
      type="text"
      id={p.id}
      ref={p.inputRef}
      inputMode={p.inputMode}
      maxLength={p.maxLength}
      autoComplete={p.autoComplete}
      autoFocus={p.autoFocus}
      className={p.className ?? 'beleg-f'}
      placeholder={p.placeholder}
      {...f.bound}
      aria-label={p.says ?? label(p)}
      aria-invalid={f.bound['aria-invalid'] ?? (p.invalid || undefined)}
      onChange={(e: ChangeEvent<HTMLInputElement>) => f.onText(p.clean?.(e.target.value) ?? e.target.value)}
      onFocus={() => {
        f.bound.onFocus();
        p.onEntered?.();
      }}
      onBlur={(e) => {
        f.bound.onBlur(e);
        if (!isStillIn(e)) p.onLeft?.();
      }}
      onKeyDown={onEnter(p.onEnter)}
    />
  );
}

export interface NumberFieldProps extends Omit<TextFieldProps, 'ops' | 'inputMode'> {
  of: 'quantity' | 'amount';
  /** Nothing in it means something, too: a price that is still open. */
  empty?: () => EditOp[];
  ops: (value: number) => EditOp[];
}
export function NumberField({ of, empty, ops, className, ...rest }: NumberFieldProps) {
  const read: ToOps = (text) => {
    if (text.trim() === '' && empty !== undefined) return empty();
    const value = (of === 'quantity' ? readQuantity : readAmount)(text);
    return value === null ? null : ops(value);
  };
  return <TextField {...rest} className={`beleg-f is-right t-num${className ?? ''}`} inputMode="decimal" ops={read} />;
}

/** A text as tall as its words. */
export function LongText({ fold = false, open = true, onOpen = () => undefined, placeholder, end, ...place }: Typed & Partial<Pick<GrowTextProps, 'fold' | 'open' | 'onOpen' | 'end'>> & { placeholder?: string }) {
  const f = useTyped(place);
  return <GrowText {...f.bound} onText={f.onText} placeholder={placeholder} fold={fold} open={open} onOpen={onOpen} end={end} />;
}

const kept = () => undefined;
/** A day in the person's own format, stored when it is left. `follows`: the day that counts while none is stated. */
export function DayField({ day, follows = null, min, ops, placeholder, says, ...place }: Omit<Typed, 'stored' | 'shown' | 'ops' | 'when'> & { day: string | null; follows?: string | null; min?: string | null; ops: (iso: string | null) => EditOp[]; placeholder?: string; says?: string }) {
  const { dateFormat } = formatPrefsNow();
  const text = (iso: string | null) => (iso === null ? '' : formatDateAs(iso, dateFormat));
  const { draft } = usePage();
  const on = wantedAt(draft, place.at, day) ?? follows;
  const f = useTyped({
    ...place,
    stored: text(day),
    shown: text(on),
    held: day,
    valueOf: (typed) => (typed.trim() === '' ? null : parseDateAs(typed, dateFormat)),
    when: 'left',
    ops: (typed) => {
      if (typed.trim() === '') return ops(null);
      const iso = parseDateAs(typed, dateFormat);
      return iso === null ? null : ops(iso);
    },
  });
  const { value, disabled, onFocus, onBlur, 'aria-invalid': bad, 'aria-describedby': said } = f.bound;
  return (
    <DateField
      value={on}
      min={min}
      ariaLabel={says ?? label(place)}
      placeholder={placeholder}
      disabled={disabled}
      invalid={bad}
      describedBy={said}
      typed={{ text: value, name: place.at, readOnly: f.off, onText: f.onText, onFocus, onBlur, onDone: f.leave, onBack: f.back }}
      onChange={kept}
    />
  );
}

/**
 * `words`: what was chosen, as the list says it if the engine refuses. The stored value chosen again takes an entry back.
 * `on`: what the control stands on now, the choice that is on its way included.
 */
function usePick<T>({ at, name, still = false }: Place, held: T) {
  const { draft, locked } = usePage();
  return { off: locked || still, on: wantedAt(draft, at, held), pick: (value: T | undefined, ops: EditOp[], words: string) => void draft.store.choose(at, ops, name, words, { value, same: value !== undefined && value === held }) };
}

/** A frame the page can lead to, around a control that brings its own elements. */
const At = ({ at, children }: { at: string; children: ReactNode }) => (
  <span className="beleg-at" data-at={at}>
    {children}
  </span>
);

/** `held`: what the engine holds, where the control shows something else (a currency that is just being typed). */
export function PickOne({ value, held = value, options, ops, as = 'list', onOther, ...rest }: Place & { value: string; held?: string; options: readonly SelectOption[]; ops: (value: string) => EditOp[] | null; as?: 'list' | 'row'; onOther?: (value: string) => boolean; className?: string; displayLabel?: string; popMinWidth?: number; onOpenChange?: (open: boolean) => void }) {
  const { off, on, pick } = usePick(rest, held);
  // Another value than the stored one shows only while the stored one stands behind it (a code just being typed).
  const shown = on === held ? value : on;
  const { className, displayLabel, popMinWidth, onOpenChange } = rest;
  const chosen = (v: string) => {
    if (onOther?.(v) === true) return;
    const acts = ops(v);
    if (v === held || acts !== null) pick(v, acts ?? [], options.find((o) => o.value === v)?.label ?? v);
  };
  return (
    <At at={rest.at}>
      {as === 'row' ? (
        <Segmented label={label(rest)} value={shown} disabled={off} options={options} onChange={chosen} />
      ) : (
        <Select className={className} value={shown} displayLabel={shown === value ? displayLabel : undefined} ariaLabel={label(rest)} disabled={off} options={options} popMinWidth={popMinWidth} onOpenChange={onOpenChange} onChange={chosen} />
      )}
    </At>
  );
}

export function PickVatCode({ value, ops, says, ...rest }: Place & Omit<TaxCodePickerProps, 'onChange' | 'ariaLabel' | 'disabled'> & { ops: (code: string | null) => EditOp[]; says: string }) {
  const { off, on, pick } = usePick<string>(rest, value);
  const { at, name: _, n: __, still: ___, ...own } = rest;
  return (
    <At at={at}>
      <TaxCodePicker {...own} value={on} ariaLabel={says} disabled={off} onChange={(code) => pick(code, ops(code === '' ? null : code), code)} />
    </At>
  );
}

export function PickCustomer({ value, ops, ...rest }: Omit<Place, 'n'> & Omit<CustomerPickerProps, 'onPick' | 'disabled' | 'during' | 'turn'> & { ops: (contactId: string) => EditOp[] }) {
  const { draft } = usePage();
  const { off, on, pick } = usePick<string | null>(rest, value);
  const { at, name: _, still: __, ...own } = rest;
  return (
    <At at={at}>
      <CustomerPicker {...own} value={on} onPick={(id, words) => pick(id, ops(id), words)} turn={() => draft.store.turn(at)} during={(work) => draft.store.during(work)} disabled={off} />
    </At>
  );
}

/** One of several in a card, or an act beside a value: a press that is stored as a choice. */
export function PickButton<T>({ value, held, words, ops, onDone, children, ...rest }: Place & Picked<T> & { words: string; ops: () => EditOp[]; onDone?: () => void; children: ReactNode }) {
  const { off, on, pick } = usePick(rest, held);
  return (
    <button
      type="button"
      className="beleg-o"
      aria-pressed={on === value}
      disabled={off}
      onClick={() => {
        pick(value, ops(), words);
        onDone?.();
      }}
    >
      {children}
    </button>
  );
}
export function PickIcon<T>({ value, held, words, says, tip, pressed, ops, children, ...rest }: Place & Picked<T> & { words: string; says: string; tip?: string; pressed?: boolean; ops: () => EditOp[]; children: ReactNode }) {
  const { off, pick } = usePick(rest, held);
  return (
    <Ib name={says} tip={tip} data-field={rest.at} aria-pressed={pressed} disabled={off} onClick={() => pick(value, ops(), words)}>
      {children}
    </Ib>
  );
}

/** Words the field `at` can take with one press instead of being typed (an article's own); said with the way back. */
export function PickWords({ words, says, tip, said, ops, children, ...rest }: Place & { words: string; says: string; tip: string; said: string; ops: (text: string) => EditOp[]; children: ReactNode }) {
  const t = useT();
  const { draft, locked, toasts, undo, focusField } = usePage();
  const { at, name, still = false } = rest;
  return (
    <Ib
      name={says}
      tip={tip}
      className="beleg-end"
      disabled={locked || still}
      onClick={() => {
        void draft.store.choose(at, ops(words), name, words, { value: words })?.then((done) => done.ok && toasts.show({ text: said, acts: [{ label: t('beleg.undo'), run: () => undo(done.told.revisionId ?? undefined) }] }));
        focusField(at);
      }}
    >
      {children}
    </Ib>
  );
}

export function PickSwitch({ held, ops, words, ...rest }: Place & { held: boolean; ops: (on: boolean) => EditOp[]; words: string }) {
  const { off, on, pick } = usePick(rest, held);
  return (
    <label className="beleg-option">
      <input type="checkbox" data-field={rest.at} checked={on} disabled={off} onChange={(e) => pick(e.target.checked, ops(e.target.checked), words)} />
      {words}
    </label>
  );
}

/** The currency: the list, and the field of a code that is not on it, which stays as long as it holds an entry. */
export function PickCurrency({ value, options, otherWord, codeName, ops, ...rest }: Place & { value: string; options: readonly string[]; otherWord: string; codeName: string; ops: (code: string) => EditOp[] }) {
  const t = useT();
  const { draft, focusField } = usePage();
  const [asked, setAsked] = useState(false);
  const typing = asked || typedAt(draft, rest.at) !== null;
  const OTHER = '__other__';
  return (
    <>
      <div className="beleg-fl is-cur">
        <span aria-hidden="true">{t('document.editor.currency')}</span>
        <PickOne
          {...rest}
          value={typing ? OTHER : value}
          held={value}
          popMinWidth={120}
          options={[...options.map((code) => ({ value: code, label: code })), { value: OTHER, label: otherWord }]}
          ops={ops}
          onOther={(v) => {
            setAsked(v === OTHER);
            if (v === OTHER) focusField(rest.at);
            return v === OTHER;
          }}
        />
      </div>
      {typing && (
        <label className="beleg-fl is-code">
          <span>{codeName}</span>
          <TextField {...rest} says={codeName} stored="" maxLength={3} clean={(text) => text.toUpperCase().replace(/[^A-Z]/g, '')} ops={(text) => (/^[A-Z]{3}$/.test(text) ? ops(text) : null)} onEntered={() => setAsked(true)} onLeft={() => setAsked(false)} />
        </label>
      )}
    </>
  );
}

/** A named act on the document that is no entry (a line taken out): done at once, with the way back in the toast. */
export function ActIcon({ ops, say, then, ...rest }: Omit<IbProps, 'onClick'> & { ops: () => EditOp[]; say: string; then?: () => void }) {
  const { act } = usePage();
  return (
    <Ib
      {...rest}
      onClick={() => {
        void act(ops(), say);
        then?.();
      }}
    />
  );
}

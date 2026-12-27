/**
 * D00 US-D00.71: `items.number.ranges`, the ranges new items take their number from, by name and by the number each gives
 * next. The engine keeps one text (`*=A-####,service=D-###@100`); a person sees "Alle Artikel  A-0014".
 *
 *  - one line per range: what it is for, and its next number. A line opens its three fields (prefix, digits, next number);
 *    each saves on Enter or on leaving it, like every setting;
 *  - the plus asks what a new range is for (a kind or a category that has none yet) and opens it;
 *  - the last range stays: the switch «Automatische Artikelnummern» is what turns numbering off.
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';

import { IconButton } from '../../components/IconButton';
import { Select, type SelectGroup } from '../../components/Select';
import { ChevronRightGlyph } from '../../components/icons';
import { useWorkspaceId } from '../../app/workspace';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useT } from '../../i18n';
import {
  ITEM_NUMBER_MAX_DIGITS,
  ITEM_NUMBER_MAX_PREFIX,
  ITEM_NUMBER_MAX_START,
  ITEM_NUMBER_PREFIX,
  itemNumberRangesText,
  itemNumberTarget,
  parseItemNumberRanges,
  type ItemNumberRange,
} from '../../../../src/core/sales/itemNumberRanges.js';

export const ITEM_NUMBER_RANGES_SETTING = 'items.number.ranges';

type Translate = (key: string, params?: Record<string, string>) => string;
interface Category { id: string; name: string; parentId?: string | null }
interface Read { auto: boolean; ranges: { prefix: string; nextNumber: string; categoryName?: string | null }[] }

const rangesOf = (value: unknown): ItemNumberRange[] => {
  const ranges = parseItemNumberRanges(value);
  return Array.isArray(ranges) ? ranges : [];
};

/** Beside another range, the one for every item is for the others: it says so. */
function forWords(range: ItemNumberRange, t: Translate, categories: readonly Category[], alone: boolean): string {
  if (range.for === 'all') return t(alone ? 'settingsHub.itemNumbers.all' : 'settingsHub.itemNumbers.rest');
  if (range.for === 'kind') return t(`settingsHub.itemNumbers.${range.kind}`);
  return categories.find((c) => c.id === range.categoryId)?.name ?? t('settingsHub.itemNumbers.category');
}

/** The order in which an item asks: its category, its kind, then the range for the others. A list reads in it. */
const RANK = { category: 0, kind: 1, all: 2 } as const;
const inOrder = (ranges: readonly ItemNumberRange[]): ItemNumberRange[] => [...ranges].sort((a, b) => RANK[a.for] - RANK[b.for]);

/** The ranges in words, for the history and the way back to the default: "Alle Artikel A-0001". */
export function itemNumberRangeWords(value: unknown, t: Translate): string {
  return inOrder(rangesOf(value))
    .map((r, _i, all) => `${forWords(r, t, [], all.length === 1)} ${r.prefix}${String(r.start ?? 1).padStart(r.digits, '0')}`)
    .join(', ');
}

/**
 * A field that saves on Enter or on leaving it, and goes back to what holds when it does not fit. What was sent stays in the
 * field until `answer` (the engine's read of what is stored; null while a save is on its way) comes: then it shows what the
 * engine made of it. What the person typed since is never replaced. `onCommit` answers false when nothing was to change.
 */
function Typed({ label, value, answer, numeric, maxLength, disabled, fits, onCommit }: { label: string; value: string; answer: unknown; numeric?: boolean; maxLength?: number; disabled: boolean; fits: (v: string) => boolean; onCommit: (v: string) => boolean }) {
  const id = useId();
  const [draft, setDraft] = useState(value);
  const sent = useRef<string | null>(null);
  const shown = useRef(value);
  useEffect(() => {
    const was = shown.current;
    shown.current = value;
    setDraft((now) => (now === was ? value : now));
  }, [value]);
  useEffect(() => {
    const was = sent.current;
    if (answer === null || was === null) return;
    sent.current = null;
    setDraft((now) => (now === was ? value : now));
    // Only a new answer: `value` has its own effect above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [answer]);
  const commit = () => {
    if (draft === value) return;
    if (fits(draft) && onCommit(draft)) sent.current = draft;
    else setDraft(value);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') commit();
    if (e.key === 'Escape') setDraft(value);
  };
  return (
    <span className="settings-range-field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className={numeric ? 'field t-num' : 'field'}
        inputMode={numeric ? 'numeric' : undefined}
        maxLength={maxLength}
        value={draft}
        disabled={disabled}
        aria-invalid={!fits(draft) || undefined}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => (draft === sent.current ? undefined : commit())}
        onKeyDown={onKeyDown}
      />
    </span>
  );
}

const wholeUpTo = (max: number) => (v: string): boolean => /^[0-9]+$/.test(v) && Number(v) >= 1 && Number(v) <= max;

/** `value` is what the person chose, `stored` what the engine holds, `version` its last change: a read answers for the stored text. */
export function ItemNumberRanges({ value, stored, version, label, disabled, onChange }: { value: string; stored: string; version: unknown; label: string; disabled: boolean; onChange: (next: string) => void }) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const base = useId();
  const [read, setRead] = useState<(Read & { of: string }) | null>(null);
  const holds = `${String(version)} ${stored}`;
  const [categories, setCategories] = useState<Category[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    void client.call('item_number_ranges', { workspaceId }).then(({ body }) => {
      if (live && !isErr(body) && Array.isArray((body as unknown as Partial<Read>).ranges)) setRead({ ...(body as unknown as Read), of: holds });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, holds]);
  const settled = value === stored && read?.of === holds ? read : null;
  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    void client.call('item_categories_list', { workspaceId }).then(({ body }) => {
      if (live && !isErr(body)) setCategories((body as { categories?: Category[] }).categories ?? []);
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId]);

  const ranges = useMemo(() => rangesOf(value), [value]);
  const save = (next: readonly ItemNumberRange[]): boolean => {
    const text = itemNumberRangesText(inOrder(next));
    if (text === value) return false;
    onChange(text);
    return true;
  };
  const taken = new Set(ranges.map(itemNumberTarget));
  // Kinds and categories apart: a category may be called what a kind is called.
  const free: SelectGroup[] = [
    {
      label: t('settingsHub.itemNumbers.kind'),
      options: [
        { value: '*', label: t('settingsHub.itemNumbers.all') },
        { value: 'product', label: t('settingsHub.itemNumbers.product') },
        { value: 'service', label: t('settingsHub.itemNumbers.service') },
      ],
    },
    { label: t('settingsHub.itemNumbers.category'), options: categories.map((c) => ({ value: `category:${c.id}`, label: c.name })) },
  ]
    .map((g) => ({ ...g, options: g.options.filter((o) => !taken.has(o.value)) }))
    .filter((g) => g.options.length > 0);

  return (
    <div className="settings-ranges">
      {inOrder(ranges).map((range) => {
        const i = ranges.indexOf(range);
        const target = itemNumberTarget(range);
        const shown = open === target;
        // The engine answers in the order of the text; an answer from before the last change is not shown.
        const answered = read?.ranges.length === ranges.length && read.ranges[i]?.prefix === range.prefix ? (read.ranges[i] ?? null) : null;
        const words = range.for === 'category' && answered?.categoryName === null ? t('settingsHub.itemNumbers.gone') : forWords(range, t, categories, ranges.length === 1);
        const now = answered?.nextNumber ?? null;
        const put = (patch: Partial<Pick<ItemNumberRange, 'prefix' | 'digits' | 'start'>>) => save(ranges.map((r) => (r === range ? { ...r, ...patch } : r)));
        return (
          <div className="settings-range" key={target}>
            <button type="button" className="settings-range-line" aria-expanded={shown} aria-controls={`${base}-${i}`} onClick={() => setOpen(shown ? null : target)}>
              <ChevronRightGlyph size={14} />
              <span className="settings-range-for">
                {words}
                {range.for !== 'all' && <span className="settings-range-by">{t(`settingsHub.itemNumbers.${range.for}`)}</span>}
              </span>
              <span className="t-num">{now ?? ''}</span>
            </button>
            {shown && (
              <div className="settings-range-fields" id={`${base}-${i}`}>
                <Typed label={t('settingsHub.itemNumbers.prefix')} value={range.prefix} answer={settled} maxLength={ITEM_NUMBER_MAX_PREFIX} disabled={disabled} fits={(v) => ITEM_NUMBER_PREFIX.test(v)} onCommit={(prefix) => put({ prefix })} />
                <Typed label={t('settingsHub.itemNumbers.digits')} value={String(range.digits)} answer={settled} numeric maxLength={1} disabled={disabled} fits={wholeUpTo(ITEM_NUMBER_MAX_DIGITS)} onCommit={(v) => put({ digits: Number(v) })} />
                <Typed
                  label={t('settingsHub.itemNumbers.next')}
                  value={now === null ? '' : String(Number(now.slice(range.prefix.length)))}
                  answer={settled}
                  numeric
                  disabled={disabled || now === null}
                  fits={wholeUpTo(ITEM_NUMBER_MAX_START)}
                  onCommit={(v) => put({ start: Number(v) })}
                />
                {!disabled && ranges.length > 1 && (
                  <IconButton
                    icon="remove"
                    small
                    name={t('settingsHub.itemNumbers.remove')}
                    context={words}
                    onClick={() => {
                      setOpen(null);
                      save(ranges.filter((r) => r !== range));
                    }}
                  />
                )}
              </div>
            )}
          </div>
        );
      })}
      {!disabled && adding && (
        <span className="settings-range-add">
          <Select
            value=""
            groups={free}
            placeholder={t('settingsHub.itemNumbers.for')}
            ariaLabel={t('settingsHub.itemNumbers.for')}
            noActiveWhileEmpty
            onChange={(target) => {
              const made = rangesOf(`${target}=####`);
              setAdding(false);
              setOpen(target);
              save([...ranges, ...made]);
            }}
          />
          <IconButton icon="close" small name={t('settingsHub.itemNumbers.cancel')} context={label} onClick={() => setAdding(false)} />
        </span>
      )}
      {!disabled && !adding && free.length > 0 && (
        <span className="settings-range-add">
          <IconButton icon="add" small name={t('settingsHub.itemNumbers.add')} context={label} onClick={() => setAdding(true)} />
        </span>
      )}
    </div>
  );
}

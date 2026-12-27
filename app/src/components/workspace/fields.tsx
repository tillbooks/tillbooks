/**
 * THE FIELDS OF A RECORD (S6): one drawer «Felder» with one search over all of them, and the place on the first page where the
 * chosen ones stand. A click on a field in the drawer pins it or takes it off; it can also be dragged to its place, to
 * another one, or off the page. The kit moves names; what a field shows and how it is changed is the page's.
 */
import { useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react';

import { useI18n } from '../../i18n';
import { ChevronRightGlyph, GripGlyph, PinGlyph, VOCABULARY } from '../icons';
import { follow } from './follow';
import './workspace.css';

export interface FieldDef {
  id: string;
  label: string;
  /** Other words it is found by. */
  words?: string;
  /** What it holds now, in words. */
  value?: string;
}

export interface FieldGroup {
  id: string;
  label: string;
  fields: readonly FieldDef[];
}

export interface FieldHand {
  held: { id: string; label: string; x: number; y: number; from: 'drawer' | 'place'; over: boolean; before: string | null } | null;
  hold: (event: ReactPointerEvent, field: { id: string; label: string }, from: 'drawer' | 'place') => void;
  place: RefObject<HTMLDivElement | null>;
}

/** A field in the hand: over the place a gap opens where it would stand; let go outside, one that stood there leaves. */
export function useFieldHand({ onPlace, onOff }: { onPlace: (id: string, before: string | null) => void; onOff: (id: string) => void }): FieldHand {
  const [held, setHeld] = useState<FieldHand['held']>(null);
  const place = useRef<HTMLDivElement | null>(null);
  const hold: FieldHand['hold'] = (event, { id, label }, from) => {
    if (event.button !== 0 || event.pointerType === 'touch') return;
    let over = false;
    let before: string | null = null;
    follow(event, {
      move: (e) => {
        const room = place.current?.getBoundingClientRect();
        over = room !== undefined && e.clientX >= room.left && e.clientX <= room.right && e.clientY >= room.top - 8 && e.clientY <= room.bottom + 8;
        before = null;
        if (over) {
          let near = Number.POSITIVE_INFINITY;
          for (const el of place.current!.querySelectorAll<HTMLElement>('[data-field]')) {
            if (el.dataset.field === id) continue;
            const q = el.getBoundingClientRect();
            const beside = e.clientY >= q.top - 8 && e.clientY <= q.bottom + 8 && e.clientX < q.left + q.width / 2;
            const above = e.clientY < q.top - 8;
            const far = beside ? q.left - e.clientX + q.width : above ? 1e4 + q.top + q.left / 1e4 : Number.POSITIVE_INFINITY;
            if (far < near) {
              near = far;
              before = el.dataset.field as string;
            }
          }
        }
        setHeld({ id, label, from, over, before, x: e.clientX + 10, y: e.clientY - 16 });
      },
      end: (took) => {
        setHeld(null);
        if (!took) return;
        if (over) onPlace(id, before);
        else if (from === 'place') onOff(id);
      },
    });
  };
  return { held, hold, place };
}

/** The name in the hand. */
export function FieldFlying({ hand }: { hand: FieldHand }) {
  if (hand.held === null) return null;
  return (
    <div className="wsp-carried" aria-hidden="true">
      <span className="wsp-carried__name" style={{ left: hand.held.x, top: hand.held.y }}>
        {hand.held.label}
      </span>
    </div>
  );
}

/** Where the pinned fields stand on the first page. */
export function FieldPlace({ fields, render, hand, onMove, label }: { fields: readonly FieldDef[]; render: (field: FieldDef) => ReactNode; hand: FieldHand; onMove: (id: string, by: 1 | -1) => void; label: string }) {
  const { held } = hand;
  const slot = <div key="slot" className="wsp-slot" aria-hidden="true" />;
  const open = held?.over === true;
  return (
    <div className={`wsp-fields${open ? ' is-over' : ''}`} ref={hand.place} role="group" aria-label={label}>
      {fields.flatMap((f) => [
        open && held.before === f.id ? slot : null,
        <div
          key={f.id}
          className={`wsp-field${held?.id === f.id ? ' is-held' : ''}`}
          data-field={f.id}
          onPointerDown={(e) => ((e.target as Element).closest('input, select, textarea, [role="combobox"], [role="listbox"]') === null ? hand.hold(e, f, 'place') : undefined)}
          onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
            const by = e.altKey ? ({ ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 } as const)[e.key as 'ArrowLeft'] : undefined;
            if (by === undefined) return;
            e.preventDefault();
            const at = document.activeElement as HTMLElement | null;
            onMove(f.id, by);
            window.requestAnimationFrame(() => at?.focus());
          }}
        >
          <span className="wsp-field__label">{f.label}</span>
          {render(f)}
        </div>,
      ])}
      {open && held.before === null ? slot : null}
    </div>
  );
}

const SHOWN = 60;

export interface FieldDrawerProps {
  groups: readonly FieldGroup[];
  pinned: readonly string[];
  onPin: (id: string, on: boolean) => void;
  hand: FieldHand;
  /** The boxes of the first page: a hidden one comes back here. */
  cards?: readonly { id: string; title: string; on: boolean }[];
  onCard?: (id: string, on: boolean) => void;
}

const plain = (s: string): string => s.toLocaleLowerCase('de-CH');

export function FieldDrawer({ groups, pinned, onPin, hand, cards = [], onCard }: FieldDrawerProps) {
  const { t } = useI18n();
  const base = useId();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const all = useMemo(() => groups.flatMap((g) => g.fields), [groups]);
  const Search = VOCABULARY.search.glyph;

  const row = (f: FieldDef) => {
    const on = pinned.includes(f.id);
    return (
      <button key={f.id} type="button" className="wsp-pick" aria-pressed={on} data-pick={f.id} onClick={() => onPin(f.id, !on)} onPointerDown={(e) => hand.hold(e, f, 'drawer')}>
        <span className="wsp-pick__grip" aria-hidden="true">
          <GripGlyph size={16} />
        </span>
        <span className="wsp-pick__pin" aria-hidden="true">
          <PinGlyph size={16} />
        </span>
        <span className="wsp-cut">{f.label}</span>
        <span className="wsp-pick__value wsp-cut">{f.value ?? ''}</span>
      </button>
    );
  };
  const cardRow = (c: { id: string; title: string; on: boolean }) => {
    const Eye = VOCABULARY[c.on ? 'show' : 'hide'].glyph;
    return (
      <button key={c.id} type="button" className="wsp-pick" aria-pressed={c.on} data-pick-card={c.id} onClick={() => onCard?.(c.id, !c.on)}>
        <span className="wsp-pick__grip" aria-hidden="true" />
        <span className="wsp-pick__pin" aria-hidden="true">
          <Eye size={16} />
        </span>
        <span className="wsp-cut">{c.title}</span>
      </button>
    );
  };

  const words = plain(query.trim());
  const hits = words === '' ? [] : all
    .flatMap((f) => {
      const label = plain(f.label);
      const rank = label.startsWith(words) ? 0 : label.includes(words) ? 1 : plain(f.words ?? '').includes(words) ? 2 : -1;
      return rank < 0 ? [] : [{ f, rank: rank * 2 + ((f.value ?? '') === '' ? 1 : 0) }];
    })
    .sort((a, b) => a.rank - b.rank || a.f.label.localeCompare(b.f.label, 'de-CH'));
  const cardHits = words === '' ? [] : cards.filter((c) => plain(c.title).includes(words));
  const first = pinned.flatMap((id) => all.find((f) => f.id === id) ?? []);

  const head = (id: string, label: string) => (
    <h3 className="wsp-picks__head" id={`${base}-${id}`}>
      {label}
    </h3>
  );
  return (
    <div className="wsp-picks">
      <label className="wsp-search">
        <Search size={16} />
        <input type="search" value={query} placeholder={t('arrange.fields.search')} aria-label={t('arrange.fields.search')} autoComplete="off" onChange={(e) => setQuery(e.target.value)} />
      </label>
      {words !== '' ? (
        <section aria-labelledby={`${base}-found`} aria-live="polite">
          {head('found', t(hits.length + cardHits.length === 0 ? 'arrange.fields.none' : 'arrange.fields.found'))}
          {cardHits.map(cardRow)}
          {hits.slice(0, SHOWN).map(({ f }) => row(f))}
          {hits.length > SHOWN ? <p className="wsp-picks__cut">{t('arrange.fields.cut', { shown: SHOWN, count: hits.length })}</p> : null}
        </section>
      ) : (
        <>
          <section aria-labelledby={`${base}-first`}>
            {head('first', t('arrange.fields.first'))}
            {first.map(row)}
          </section>
          {cards.length === 0 ? null : (
            <section aria-labelledby={`${base}-cards`}>
              {head('cards', t('arrange.fields.cards'))}
              {cards.map(cardRow)}
            </section>
          )}
          {groups.map((g) => {
            const on = open.has(g.id);
            return (
              <section key={g.id} aria-label={g.label}>
                <button
                  type="button"
                  className="wsp-picks__group"
                  aria-expanded={on}
                  onClick={() =>
                    setOpen((was) => {
                      const next = new Set(was);
                      if (!next.delete(g.id)) next.add(g.id);
                      return next;
                    })
                  }
                >
                  <span className="wsp-cut">{g.label}</span>
                  <span className="wsp-picks__turn" aria-hidden="true">
                    <ChevronRightGlyph size={16} />
                  </span>
                </button>
                {on ? g.fields.map(row) : null}
              </section>
            );
          })}
        </>
      )}
    </div>
  );
}

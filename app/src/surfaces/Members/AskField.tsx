/**
 * The question field in the page head (US-A24.89): one line that is a question, a need, or a search of the people list
 * (`askModel.ts` reads it). While it has the focus its list hangs below it and never covers it.
 *
 * A combobox by the ARIA pattern: the focus stays in the field, the arrows walk the list, Enter takes a line, Escape
 * closes the list first and empties the field next. A line that leaves the sentence open («Anna Keller soll …») goes into
 * the field and the list stays for the next word.
 */
import { useEffect, useId, useRef, useState } from 'react';

import { FloatingCard } from '../../components/FloatingCard';
import { IconButton } from '../../components/IconButton';
import { VOCABULARY } from '../../components/icons';
import { useT } from '../../i18n';
import type { AskLine } from './askModel';

const SearchGlyph = VOCABULARY.search.glyph;

export function AskField({
  value,
  onChange,
  lines,
  answered,
  beside,
}: {
  value: string;
  onChange: (value: string) => void;
  /** What the list offers for the line so far. */
  lines: readonly AskLine[];
  /** The line is whole and has its answer below. */
  answered: boolean;
  /** What stands at the end of a line: how many may, or whether this person may today. */
  beside: (line: AskLine) => string;
}) {
  const t = useT();
  const id = useId();
  const root = useRef<HTMLSpanElement | null>(null);
  const card = useRef<HTMLDivElement | null>(null);
  const input = useRef<HTMLInputElement | null>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const shown = open && lines.length > 0;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const at = event.target;
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return;
      if (at instanceof HTMLElement && (at.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(at.tagName))) return;
      if (document.querySelector('[aria-modal="true"]') !== null) return;
      event.preventDefault();
      input.current?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const take = (line: AskLine) => {
    onChange(line.text);
    setActive(-1);
    // «… soll » waits for its next word, so the list stays; a whole line has its answer below.
    setOpen(line.text.endsWith(' '));
    input.current?.focus();
  };

  const groups = (['who', 'someone'] as const).map((group) => ({ group, lines: lines.filter((l) => l.group === group) })).filter((g) => g.lines.length > 0);
  const inOrder = groups.flatMap((g) => g.lines);

  return (
    <span className="members-ask" role="search" ref={root}>
      <span className="filter-bar-search members-ask__field">
        <span className="filter-bar-search-glyph" aria-hidden="true">
          <SearchGlyph size={16} />
        </span>
        <input
          ref={input}
          type="text"
          role="combobox"
          className="field filter-bar-input"
          autoComplete="off"
          spellCheck={false}
          aria-label={t('members.ask.label')}
          aria-expanded={shown}
          aria-controls={shown ? `${id}-list` : undefined}
          aria-autocomplete="list"
          aria-activedescendant={shown && inOrder[active] !== undefined ? `${id}-${active}` : undefined}
          placeholder={t('members.ask.placeholder')}
          title={value === '' ? undefined : value}
          value={value}
          onFocus={() => {
            if (!answered) setOpen(true);
          }}
          onClick={() => {
            if (!answered) setOpen(true);
          }}
          onBlur={(e) => {
            // A long line shows its beginning again.
            e.currentTarget.scrollLeft = 0;
            if (card.current?.contains(e.relatedTarget as Node | null) !== true) setOpen(false);
          }}
          onChange={(e) => {
            onChange(e.target.value);
            setActive(-1);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              if (!shown) return setOpen(true);
              const n = inOrder.length;
              return setActive((a) => (e.key === 'ArrowDown' ? (a + 1) % n : (a <= 0 ? n : a) - 1));
            }
            if (e.key === 'Enter') {
              e.preventDefault();
              const line = shown ? (inOrder[active] ?? (inOrder.length === 1 ? inOrder[0] : undefined)) : undefined;
              if (line !== undefined) take(line);
              else if (answered) setOpen(false);
              return undefined;
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              if (shown) setOpen(false);
              else onChange('');
            }
            return undefined;
          }}
        />
        {value !== '' && (
          <span className="members-ask__clear">
            <IconButton
              icon="close"
              small
              name={t('members.ask.clear')}
              context=""
              placement="bottom"
              onClick={() => {
                onChange('');
                input.current?.focus();
              }}
            />
          </span>
        )}
      </span>
      <FloatingCard
        open={shown}
        anchorRef={root}
        cardRef={card}
        align="start"
        matchWidth
        follow
        estimate={360}
        onDismiss={() => setOpen(false)}
        id={`${id}-list`}
        role="listbox"
        aria-label={t('members.ask.label')}
        className="members-ask__list"
        // The focus stays in the field; a press on the list's own edge or bar must not take it.
        onMouseDown={(e) => e.preventDefault()}
      >
        {groups.map(({ group, lines: own }) => (
          <div key={group} role="group" aria-labelledby={`${id}-${group}`}>
            <div className="members-ask__group" id={`${id}-${group}`}>
              {group === 'someone' && own[0]?.item !== undefined && own[0].person !== undefined ? `${own[0].person.name} ${t('members.ask.should')}` : t(`members.ask.group.${group}`)}
            </div>
            {own.map((line) => {
              const at = inOrder.indexOf(line);
              const end = beside(line);
              return (
                <div
                  key={line.key}
                  id={`${id}-${at}`}
                  role="option"
                  aria-selected={at === active}
                  className="members-ask__line"
                  data-active={at === active ? '' : undefined}
                  onMouseMove={() => setActive(at)}
                  onClick={() => take(line)}
                >
                  <span>{line.label}</span>
                  {end !== '' && <span className="members-ask__beside">{end}</span>}
                </div>
              );
            })}
          </div>
        ))}
      </FloatingCard>
    </span>
  );
}

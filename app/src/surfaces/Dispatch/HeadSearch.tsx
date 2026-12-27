/**
 * The search of a list in its page head (DESIGN.md, Page anatomy 1, 18.12.2026): the magnifier in the head row, its word
 * on hover; a click or `/` opens it as a field in that same row, Escape on an empty field closes it, a live query keeps
 * it open. Versand and Serien use it.
 */
import { useEffect, useRef, useState } from 'react';

import { IconButton } from '../../components/IconButton';
import { VOCABULARY } from '../../components/icons';
import { takesTyping } from '../../lib/typing';
import './HeadSearch.css';

const SearchGlyph = VOCABULARY.search.glyph;

export function HeadSearch({ value, onChange, label }: { value: string; onChange: (value: string) => void; label: string }) {
  const [asked, setAsked] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const open = asked || value !== '';

  useEffect(() => {
    if (asked) inputRef.current?.focus();
  }, [asked]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || takesTyping(event.target)) return;
      // A dialog or drawer over the page keeps its own keys.
      if (document.querySelector('[aria-modal="true"]') !== null) return;
      event.preventDefault();
      setAsked(true);
      inputRef.current?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  return (
    <span className="head-search" role="search" aria-label={label} ref={rootRef}>
      {open ? (
        <span className="filter-bar-search head-search__field">
          <span className="filter-bar-search-glyph" aria-hidden="true">
            <SearchGlyph size={16} />
          </span>
          <input
            ref={inputRef}
            type="search"
            className="field filter-bar-input"
            aria-label={label}
            placeholder={label}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return;
              event.preventDefault();
              if (value !== '') onChange('');
              else {
                setAsked(false);
                // The field is gone after this, so the magnifier takes the focus back.
                window.setTimeout(() => rootRef.current?.querySelector('button')?.focus(), 0);
              }
            }}
            onBlur={() => {
              if (value === '') setAsked(false);
            }}
          />
        </span>
      ) : (
        <IconButton icon="search" small name={label} context="" placement="bottom" onClick={() => setAsked(true)} />
      )}
    </span>
  );
}

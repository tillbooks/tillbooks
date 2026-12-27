/**
 * The search of a page in its head (DESIGN.md, Page anatomy 1, 18.12.2026): the magnifier in the head row, its word
 * on hover; a click or `/` opens it as a field in that same row, Escape on an empty field closes it, a live query keeps
 * it open. The one shared component for every page head (first written for Versand and Serien). `small` fits a head
 * whose other icon buttons are small.
 */
import { useEffect, useRef, useState } from 'react';

import { IconButton } from './IconButton';
import { VOCABULARY } from './icons';
import './FilterBar.css';
import { takesTyping } from '../lib/typing';
import './HeadSearch.css';

const SearchGlyph = VOCABULARY.search.glyph;

export interface HeadSearchProps {
  value: string;
  onChange: (value: string) => void;
  /** What it searches: the hover word, the field's name and its placeholder. */
  label: string;
  small?: boolean;
}

export function HeadSearch({ value, onChange, label, small = false }: HeadSearchProps) {
  const [asked, setAsked] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const open = asked || value !== '';

  /** Open the field and keep the head as tall as it stood: on a phone it takes the title's row and may save one. */
  const ask = () => {
    const head = rootRef.current?.closest<HTMLElement>('.surface-header');
    if (head !== undefined && head !== null && rootRef.current?.querySelector('input') === null) head.style.setProperty('--head-rest-height', `${head.offsetHeight}px`);
    setAsked(true);
  };
  useEffect(() => {
    if (!open) rootRef.current?.closest<HTMLElement>('.surface-header')?.style.removeProperty('--head-rest-height');
  }, [open]);

  useEffect(() => {
    if (asked) inputRef.current?.focus();
  }, [asked]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || takesTyping(event.target)) return;
      // A dialog or drawer over the page keeps its own keys.
      if (document.querySelector('[aria-modal="true"]') !== null) return;
      event.preventDefault();
      ask();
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
        <IconButton icon="search" small={small} name={label} context="" placement="bottom" onClick={ask} />
      )}
    </span>
  );
}

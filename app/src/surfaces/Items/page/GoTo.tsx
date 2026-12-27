/** «Nummer oder Name»: to another item without the list. Arrows choose, `Enter` opens the first or the chosen one, `Escape` closes. */
import { useId, useRef, useState } from 'react';

import { useI18n } from '../../../i18n';
import { FloatingCard } from '../../../components/FloatingCard';
import { VOCABULARY } from '../../../components/icons';
import { matchesSearch, type Item } from '../model';

const SearchGlyph = VOCABULARY.search.glyph;
const SHOWN = 8;

export function GoTo({ items, onOpen }: { items: readonly Item[]; onOpen: (id: string) => void }) {
  const { t } = useI18n();
  const id = useId();
  const field = useRef<HTMLInputElement | null>(null);
  const place = useRef<HTMLSpanElement | null>(null);
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(0);
  const [open, setOpen] = useState(false);
  // A number that starts with what was typed comes first.
  const asked = query.trim().toLowerCase();
  const hits = asked === '' ? [] : items.filter((i) => matchesSearch(i, asked)).sort((a, b) => Number((b.sku ?? '').toLowerCase().startsWith(asked)) - Number((a.sku ?? '').toLowerCase().startsWith(asked)));
  const shown = hits.slice(0, SHOWN);
  const showing = open && asked !== '';
  const go = (item: Item | undefined) => {
    if (item === undefined) return;
    setQuery('');
    setOpen(false);
    field.current?.blur();
    onOpen(item.id);
  };
  return (
    <span ref={place} className="ipage-goto" role="search" aria-label={t('itemPage.goto')}>
      <span className="wsp-search">
        <SearchGlyph size={16} aria-hidden="true" />
        <input
          ref={field}
          role="combobox"
          aria-label={t('itemPage.goto')}
          aria-expanded={showing}
          aria-controls={`${id}-list`}
          aria-autocomplete="list"
          aria-activedescendant={showing && shown[at] !== undefined ? `${id}-${at}` : undefined}
          placeholder={t('itemPage.gotoHint')}
          autoComplete="off"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setAt(0);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              if (shown.length > 0) setAt((n) => (n + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length);
            } else if (e.key === 'Enter') {
              e.preventDefault();
              go(shown[at]);
            } else if (e.key === 'Escape' && query !== '') {
              e.preventDefault();
              e.stopPropagation();
              setQuery('');
            }
          }}
        />
      </span>
      <FloatingCard follow open={showing} anchorRef={place} align="start" className="ipage-goto__list" onDismiss={() => setOpen(false)}>
        {shown.length === 0 ? (
          <span className="ipage-goto__none" role="status">
            {t('itemPage.gotoNone')}
          </span>
        ) : (
          <ul role="listbox" id={`${id}-list`} aria-label={t('itemPage.goto')}>
            {shown.map((i, n) => (
              <li
                key={i.id}
                id={`${id}-${n}`}
                role="option"
                aria-selected={n === at}
                // The press would take the focus from the field, and with it the list.
                onMouseDown={(e) => e.preventDefault()}
                onMouseMove={() => setAt(n)}
                onClick={() => go(i)}
              >
                <span className="wsp-cut">{i.name}</span>
                {i.sku === null || i.sku === undefined ? null : <span className="ipage-goto__no">{i.sku}</span>}
              </li>
            ))}
          </ul>
        )}
      </FloatingCard>
    </span>
  );
}

/**
 * «Spalten» in a page's gear (D311, D293): every column of the list on this page with its box, in the order the list draws
 * them. A tick shows or hides a column, a drag on the grip (or Alt and an arrow key, or the line's own menu) moves
 * it; both act and save at once. The columns that name the row have no box: they always stay.
 *
 * In a list whose columns may leave for want of room («The size decides») each line has a pin: a pinned one never leaves. The name of
 * one that has no room now is dimmed and says so on hover.
 *
 * The gear draws it by itself for every list on screen (`columnLayout.ts` holds them), so a page passes nothing.
 */
import { useEffect, useId, useRef, type KeyboardEvent } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';

import { useT } from '../../i18n';
import { useMountedLists, useRoomless, type LayoutEntry, type MountedList } from '../../lib/columnLayout';
import { OverflowMenu } from '../OverflowMenu';
import { SortableList } from '../SortableList';
import { IconButton } from '../IconButton';
import { GripGlyph } from '../icons';
import { Tooltip } from '../Tooltip';
import './TableList.css';

function ColumnRow({ list, entry, roomless, before, after }: { list: MountedList; entry: LayoutEntry; roomless: boolean; before: string | null; after: string | null }) {
  const t = useT();
  const { setNodeRef, setActivatorNodeRef, listeners, transform, transition, isDragging } = useSortable({ id: entry.key });
  const { api } = list;
  const to = (over: string | null) => {
    if (over !== null) api.move(entry.key, over);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    to(event.key === 'ArrowUp' ? before : after);
  };
  const box = (
    <button
      type="button"
      className="hf-value"
      role="checkbox"
      aria-checked={entry.on}
      aria-disabled={entry.fixed ? true : undefined}
      aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
      onClick={() => {
        if (!entry.fixed) api.toggle(entry.key);
      }}
    >
      <span className={`hf-check${entry.on ? ' hf-check--in' : ''}`} aria-hidden="true" />
      <span className="hf-value__text">{entry.label}</span>
    </button>
  );
  return (
    <li ref={setNodeRef} className="table-columns__row" data-column={entry.key} data-dragging={isDragging ? '' : undefined} data-roomless={roomless ? '' : undefined} style={{ transform: CSS.Translate.toString(transform), transition }} onKeyDown={onKeyDown}>
      {/* The same element with room and without: it keeps the focus. */}
      <Tooltip content={roomless ? t('dataTable.noRoom') : null}>{box}</Tooltip>
      <OverflowMenu
        className="table-columns__move"
        label={t('dataTable.moveColumn', { column: entry.label })}
        items={[
          { key: 'up', label: t('nav.customise.moveUp'), onSelect: () => to(before), disabled: before === null },
          { key: 'down', label: t('nav.customise.moveDown'), onSelect: () => to(after), disabled: after === null },
        ]}
      />
      {entry.pinned !== undefined && entry.on && (
        <IconButton
          icon="pin"
          small
          quiet
          className="table-columns__pin"
          name={t('dataTable.pinColumn', { column: entry.label })}
          context={t(entry.locked === true ? 'dataTable.pinLocked' : 'dataTable.pinHint')}
          aria-pressed={entry.pinned}
          aria-disabled={entry.locked === true ? true : undefined}
          onClick={() => {
            if (entry.locked !== true) api.pin?.(entry.key, entry.pinned !== true);
          }}
        />
      )}
      <span ref={setActivatorNodeRef} className="table-columns__grip" aria-hidden="true" {...listeners}>
        <GripGlyph size={16} />
      </span>
    </li>
  );
}

function OneList({ list, named }: { list: MountedList; named: boolean }) {
  const t = useT();
  const labelId = useId();
  const { entries, move } = list.api;
  const roomless = useRoomless(list.api.id);
  const ref = useRef<HTMLElement | null>(null);
  // A move by key redraws the lines: the one that moved keeps the focus.
  const focused = useRef<string | null>(null);
  useEffect(() => {
    const key = focused.current;
    if (key === null) return;
    const row = ref.current?.querySelector<HTMLElement>(`[data-column="${quoted(key)}"]`);
    if (row !== undefined && row !== null && !row.contains(document.activeElement)) row.querySelector<HTMLElement>('[role="checkbox"]')?.focus();
  }, [entries]);
  const title = named && list.name !== '' ? t('dataTable.columnsOf', { list: list.name }) : t('dataTable.columns');
  return (
    <div className="page-view__choice table-columns" data-list={list.api.id} onFocus={(e) => (focused.current = (e.target as HTMLElement).closest('[data-column]')?.getAttribute('data-column') ?? null)} onBlur={(e) => {
        if (e.relatedTarget !== null) focused.current = null;
      }}>
      <span className="page-view__label" id={labelId}>
        {title}
      </span>
      <div role="group" aria-labelledby={labelId}>
        <SortableList ids={entries.map((e) => e.key)} onReorder={move} className="table-columns__list" listRef={ref}>
          {entries.map((entry, i) => (
            <ColumnRow key={entry.key} list={list} entry={entry} roomless={entry.on && roomless.has(entry.key)} before={entries[i - 1]?.key ?? null} after={entries[i + 1]?.key ?? null} />
          ))}
        </SortableList>
      </div>
    </div>
  );
}

const quoted = (key: string): string => key.replace(/["\\]/g, '\\$&');

/** The columns of every list on screen; nothing on a page without one. */
export function TableColumnsMenu() {
  const lists = useMountedLists().filter((l) => l.api.entries.length > 1);
  if (lists.length === 0) return null;
  return (
    <>
      {lists.map((list) => (
        <OneList key={list.api.id} list={list} named={lists.length > 1} />
      ))}
    </>
  );
}

/** The name of a view as a field, where the name stood (US-G00.17). Enter and leaving keep it, Escape does not (S23). */
import { useEffect, useRef, useState } from 'react';

import type { Err } from '../../lib/client';
import { MAX_VIEW_NAME, type NameProblem, type TableView } from './tableViews';

export function ViewNameField({
  view,
  label,
  className = 'field',
  wrongId,
  invalid,
  onEdit,
  onSave,
  onDone,
}: {
  view: TableView;
  label: string;
  className?: string;
  wrongId: string;
  invalid: boolean;
  onEdit?: () => void;
  onSave: (name: string, was: string) => Promise<NameProblem | Err | null>;
  onDone: (refocus: boolean) => void;
}) {
  const [name, setName] = useState(view.name);
  /** What stood there when the hand began, until somebody else's name was said. */
  const was = useRef(view.name);
  const latest = useRef(view.name);
  latest.current = view.name;
  const busy = useRef(false);
  const over = useRef(false);
  const field = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, []);
  /** Left empty or as it was: nothing to keep. */
  const nothing = name.trim() === view.name || name.trim() === '';
  const save = (refocus: boolean) => {
    if (busy.current || over.current) return;
    if (nothing && !(refocus && name.trim() === '')) {
      over.current = true;
      onDone(refocus);
      return;
    }
    busy.current = true;
    void onSave(name, was.current).then((answer) => {
      busy.current = false;
      if (answer === null) {
        over.current = true;
        onDone(refocus);
      } else if (typeof answer === 'object' && answer.error === 'view_changed_since') was.current = latest.current;
    });
  };
  // The panel around it closes without the field being left: the name is kept all the same.
  const leave = useRef(() => undefined as void);
  leave.current = () => {
    if (!busy.current && !over.current && !nothing) void onSave(name, was.current);
  };
  useEffect(() => () => leave.current(), []);
  return (
    <input
      ref={field}
      className={className}
      value={name}
      maxLength={MAX_VIEW_NAME}
      aria-label={label}
      aria-invalid={invalid || undefined}
      aria-describedby={invalid ? wrongId : undefined}
      autoComplete="off"
      onChange={(event) => {
        setName(event.target.value);
        onEdit?.();
      }}
      onBlur={() => save(false)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          save(true);
        } else if (event.key === 'Escape') {
          // Only the field closes, not the panel around it.
          event.preventDefault();
          event.stopPropagation();
          event.nativeEvent.stopImmediatePropagation();
          over.current = true;
          onDone(true);
        }
      }}
    />
  );
}

/**
 * The name of an own report, typed over where it stands (D315): stored when the field is left, Escape puts the stored
 * one back. A name that is empty stays visible with its reason, and the last valid one stays stored.
 */
import { useEffect, useRef, useState } from 'react';

import { useT } from '../../i18n';

export interface NameFieldProps {
  name: string;
  /** Start with the whole name selected: it was only proposed. */
  fresh: boolean;
  className: string;
  /** False when it was refused: the typed name then stays in the field. */
  onStore: (name: string) => Promise<boolean>;
  onLeft?: () => void;
}

export function NameField({ name, fresh, className, onStore, onLeft }: NameFieldProps) {
  const t = useT();
  const [typed, setTyped] = useState(name);
  const field = useRef<HTMLInputElement | null>(null);
  const empty = typed.trim() === '';
  /** What is in the field and what was last sent, for a field that goes away without being left (the browser's Back). */
  const now = useRef({ typed, name, sent: name, onStore });
  now.current = { typed, name, sent: now.current.sent, onStore };
  // A name from elsewhere (stored, undone) shows, unless something newer is being typed.
  const before = useRef(name);
  useEffect(() => {
    const field0 = now.current;
    if (field0.typed === before.current || field0.typed.trim() === field0.sent) setTyped(name);
    before.current = name;
    field0.sent = name;
  }, [name]);
  const send = (value: string): Promise<boolean> => {
    now.current.sent = value;
    return onStore(value);
  };
  useEffect(
    () => () => {
      const { typed: left, name: stored, sent, onStore: keep } = now.current;
      if (left.trim() !== '' && left.trim() !== stored && left.trim() !== sent) void keep(left.trim());
    },
    [],
  );
  useEffect(() => {
    if (!fresh) return;
    field.current?.focus({ preventScroll: true });
    field.current?.select();
  }, [fresh]);
  return (
    <>
      <input
        ref={field}
        className={className}
        aria-label={t('reports.name.label')}
        aria-invalid={empty}
        value={typed}
        maxLength={120}
        size={Math.max(8, Math.min(48, typed.length + 1))}
        onChange={(event) => setTyped(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur();
          if (event.key === 'Escape') {
            event.preventDefault();
            now.current.typed = name;
            setTyped(name);
            event.currentTarget.blur();
          }
        }}
        onBlur={() => {
          const left = now.current.typed.trim();
          if (left === '') return;
          if (left === name) onLeft?.();
          else void send(left).then((stored) => stored && onLeft?.());
        }}
      />
      {empty && (
        <span className="rp-field-error" role="alert">
          {t('reports.name.empty')}
        </span>
      )}
    </>
  );
}

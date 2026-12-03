/**
 * D236 (ek-po-fields): the G00 own fields of ONE record, read and written by the record's own editor.
 *
 * `CustomFieldRow` deliberately holds no client (one request per field would follow it onto every screen).
 * This is the thin host around it for an editor that has no field state of its own yet: it reads the live
 * defs of the entity kind once per kind and the values once per record, renders one row per def, and saves
 * a change with `set_field_value`. It renders nothing while the kind has no live def, so a workspace that
 * defined no field sees no empty group. The engine is the gate: a refused write is reported upward and
 * the value is read back, so the screen never keeps a value the book does not hold.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useI18n } from '../../i18n';
import { CustomFieldRow, type FieldDefDto } from './CustomFieldRow';

export interface EntityOwnFieldsProps {
  workspaceId: string;
  /** A G00 entity kind with a row in `src/core/customization/entities.ts` (`goods_receipt`, `requisition`, ...). */
  entityKind: string;
  entityId: string;
  /** The group's accessible name (the host's own words, e.g. "Eigene Felder"). */
  label: string;
  disabled?: boolean;
  currency?: string;
  /** A refused read or write, for the host's own error banner. */
  onError?: (error: Err | null) => void;
  className?: string;
}

const newKey = (): string => crypto.randomUUID();
/** How long a field waits after the last keystroke before it is written. */
export const SAVE_PAUSE_MS = 400;

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export function EntityOwnFields(props: EntityOwnFieldsProps) {
  const { workspaceId, entityKind, entityId, onError } = props;
  const client = useClient();
  const { locale } = useI18n();
  const [defs, setDefs] = useState<FieldDefDto[]>([]);
  const [values, setValues] = useState<Record<string, unknown>>({});
  // Only the latest read may answer: a record switched while its read was in flight never shows the old values.
  const seq = useRef(0);

  useEffect(() => {
    let live = true;
    void client.call('list_field_defs', { workspaceId, entityKind }).then((res) => {
      if (!live) return;
      setDefs(isErr(res.body) ? [] : asArray<FieldDefDto>((res.body as { fieldDefs?: unknown }).fieldDefs).filter((d) => !d.archived && !d.draft));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, entityKind]);

  const loadValues = useCallback(async () => {
    const mine = ++seq.current;
    const res = await client.call('list_field_values', { workspaceId, entityKind, entityId });
    if (mine !== seq.current) return;
    if (isErr(res.body)) {
      setValues({});
      return;
    }
    const list = asArray<{ key: string; value: unknown }>((res.body as { values?: unknown }).values);
    setValues(Object.fromEntries(list.map((v) => [v.key, v.value])));
  }, [client, workspaceId, entityKind, entityId]);

  useEffect(() => {
    setValues({});
    void loadValues();
  }, [loadValues]);

  const write = useCallback(
    async (key: string, value: unknown) => {
      const res = await client.call('set_field_value', { workspaceId, entityKind, entityId, fieldKey: key, value, idempotencyKey: newKey() });
      if (isErr(res.body)) {
        onError?.(res.body);
        await loadValues();
      } else onError?.(null);
    },
    [client, workspaceId, entityKind, entityId, onError, loadValues],
  );

  // A typed text field reports every keystroke; the write waits until the typing pauses, so one value is
  // stored per pause and two writes of the same field never race each other. A record closed (or switched)
  // inside the pause flushes its pending writes rather than dropping them.
  const pending = useRef(new Map<string, { timer: ReturnType<typeof setTimeout>; run: () => void }>());
  useEffect(() => {
    const open = pending.current;
    return () => {
      for (const p of open.values()) {
        clearTimeout(p.timer);
        p.run();
      }
      open.clear();
    };
  }, [entityId]);
  const save = useCallback(
    (key: string, value: unknown) => {
      setValues((c) => ({ ...c, [key]: value }));
      const open = pending.current;
      const prior = open.get(key);
      if (prior !== undefined) clearTimeout(prior.timer);
      const run = (): void => {
        open.delete(key);
        void write(key, value);
      };
      open.set(key, { timer: setTimeout(run, SAVE_PAUSE_MS), run });
    },
    [write],
  );

  if (defs.length === 0) return null;
  return (
    <div className={props.className ?? 'own-fields'} role="group" aria-label={props.label}>
      {defs.map((def) => (
        <CustomFieldRow
          key={def.fieldDefId}
          def={def}
          value={values[def.key] ?? null}
          locale={locale}
          {...(props.currency !== undefined ? { currency: props.currency } : {})}
          disabled={props.disabled === true}
          onChange={(value) => save(def.key, value)}
        />
      ))}
    </div>
  );
}

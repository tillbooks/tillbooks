/**
 * THE CUSTOM FIELDS OF AN ENTITY AS COLUMNS OF ITS LIST (D311, the follow-up of D293): each field a person may turn on in the
 * page's gear, hidden until then. The definitions are read once; the values only when one of these columns shows, for every
 * record of the list in one call (`list_field_values` with `entityIds`), and again when a value is written in this window or
 * the page reads its rows again. What could not be read is said: a blank cell means a blank value.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useI18n } from '../../i18n';
import { isErr } from '../../lib/client';
import { useOptionalClient } from '../../lib/client-context';
import type { HeaderValue } from '../../lib/headerQuery';
import { onAnsweredCall } from '../../lib/live-settings';
import { useOptionalWorkspaceId } from '../../app/workspace';
import type { TableColumn, TableKind } from './useTableList';

export interface CustomFieldsOf<Row> {
  /** The entity kind the fields are defined on (`contact`, `item`, `sales_order`). */
  entityKind: string;
  /** The record's id. Default: the row's `id`. */
  idOf?: (row: Row) => string;
  /** The currency a money field is in: the book's own. Default CHF. */
  currency?: string;
}

interface FieldDef {
  key: string;
  type: string;
  labelI18n: Record<string, string>;
}

type Values = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

/** One call takes this many records at most. */
export const FIELD_VALUES_PAGE = 500;
const PREFIX = 'field.';
const NONE: readonly never[] = [];
export const isCustomColumn = (key: string): boolean => key.startsWith(PREFIX);

/** What the last reading brought: for which records, and whether a part of it was refused. */
interface Reading {
  ids: string;
  values: Values;
  failed: boolean;
}
const UNREAD: Reading = { ids: '', values: {}, failed: false };

/** The list's own two reads say nothing about the page's rows. */
const OWN_READS = new Set(['list_field_values', 'list_field_defs']);

/**
 * The rows as the page last READ them. Other row objects count as a new reading only when the engine answered a call since
 * the last one: a page that copies its rows on every drawing makes new objects without having read anything.
 */
function useReadRows<Row>(rows: readonly Row[], listens: boolean): readonly Row[] {
  const answered = useRef(0);
  useEffect(() => (listens ? onAnsweredCall((action) => { if (!OWN_READS.has(action)) answered.current += 1; }) : undefined), [listens]);
  const held = useRef({ rows, answered: 0 });
  if (held.current.answered !== answered.current && (held.current.rows.length !== rows.length || rows.some((row, i) => row !== held.current.rows[i]))) held.current = { rows, answered: answered.current };
  return held.current.rows;
}

export interface CustomColumns<Row> {
  columns: readonly TableColumn<Row>[];
  need: (shown: readonly string[]) => void;
  /** Which fields there are is still being read: a remembered filter on one of them is not judged yet. */
  naming: boolean;
  /** The values of the records shown are still being read. */
  reading: boolean;
  /** Not every value could be read: read them again. Null when all are here. */
  retry: (() => void) | null;
}

const KIND: Record<string, TableKind> = { number: 'number', money: 'amount', date: 'date', bool: 'category', select: 'category', multiselect: 'category' };

export function useCustomColumns<Row>(of: CustomFieldsOf<Row> | undefined, every: readonly Row[]): CustomColumns<Row> {
  const { t, locale } = useI18n();
  // A list without custom fields asks nobody, so it also renders where no client is given (a component test).
  const client = useOptionalClient();
  const workspaceId = useOptionalWorkspaceId();
  const entityKind = of?.entityKind;
  const currency = of?.currency ?? 'CHF';
  const [defs, setDefs] = useState<readonly FieldDef[] | null>(null);
  const [read, setRead] = useState<Reading>(UNREAD);
  const [again, setAgain] = useState(0);
  const [wanted, setWanted] = useState(false);
  const idOf = of?.idOf;
  const rows = useReadRows(every, entityKind !== undefined);
  const { values } = read;

  useEffect(() => {
    if (entityKind === undefined || client === null || workspaceId === null) return undefined;
    let live = true;
    const named = (fields: readonly FieldDef[]) => {
      if (live) setDefs(fields.filter((d) => d.type !== 'contact_ref' && d.type !== 'entity_ref'));
    };
    void client.call('list_field_defs', { workspaceId, entityKind }).then(
      ({ body }) => named(isErr(body) ? NONE : ((body as unknown as { fieldDefs?: FieldDef[] }).fieldDefs ?? NONE)),
      () => named(NONE),
    );
    return () => {
      live = false;
    };
  }, [client, workspaceId, entityKind]);

  const ids = useMemo(() => (wanted ? every.map((row) => (idOf === undefined ? String((row as { id?: unknown }).id ?? '') : idOf(row))).filter((x) => x !== '') : []), [wanted, every, idOf]);
  const idsKey = ids.join(' ');
  useEffect(() => {
    if (entityKind === undefined || !wanted) return undefined;
    return onAnsweredCall((action, where) => {
      if (action === 'set_field_value' && (where === null || where === workspaceId)) setAgain((n) => n + 1);
    });
  }, [entityKind, wanted, workspaceId]);

  // `rows` is among the reasons: rows read again (an agent wrote, a filter changed) bring their fields along.
  useEffect(() => {
    if (entityKind === undefined || client === null || workspaceId === null || idsKey === '') return undefined;
    let live = true;
    const list = idsKey.split(' ');
    const pages: string[][] = [];
    for (let i = 0; i < list.length; i += FIELD_VALUES_PAGE) pages.push(list.slice(i, i + FIELD_VALUES_PAGE));
    const ask = async (entityIds: string[]): Promise<{ entityIds: string[]; records: Values | null }> => {
      try {
        const { body } = await client.call('list_field_values', { workspaceId, entityKind, entityIds });
        return { entityIds, records: isErr(body) ? null : ((body as unknown as { records?: Values }).records ?? {}) };
      } catch {
        return { entityIds, records: null };
      }
    };
    void Promise.all(pages.map(ask)).then((answers) => {
      if (!live) return;
      setRead((was) => {
        const next: Record<string, Readonly<Record<string, unknown>>> = {};
        for (const { entityIds, records } of answers) {
          for (const id of entityIds) {
            const known = (records ?? was.values)[id];
            if (known !== undefined) next[id] = known;
          }
        }
        const now: Reading = { ids: idsKey, values: next, failed: answers.some((a) => a.records === null) };
        // The same answer draws nothing again.
        return now.ids === was.ids && now.failed === was.failed && JSON.stringify(now.values) === JSON.stringify(was.values) ? was : now;
      });
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, entityKind, idsKey, rows, again]);

  const columns = useMemo(
    () =>
      (defs ?? NONE).map((d): TableColumn<Row> => {
        const kind = KIND[d.type] ?? 'text';
        return {
          key: `${PREFIX}${d.key}`,
          header: d.labelI18n[locale] ?? d.labelI18n['de-CH'] ?? d.key,
          kind,
          hidden: true,
          value: (row) => {
            const raw = values[idOf === undefined ? String((row as { id?: unknown }).id ?? '') : idOf(row)]?.[d.key];
            if (raw === undefined || raw === null) return null;
            if (typeof raw === 'boolean') return t(raw ? 'dataTable.yes' : 'dataTable.no');
            if (d.type === 'money') return { minor: Number(raw), currency };
            return raw as HeaderValue;
          },
        };
      }),
    [defs, values, locale, idOf, currency, t],
  );
  const need = useCallback((shown: readonly string[]) => setWanted(shown.some(isCustomColumn)), []);
  const readAgain = useCallback(() => setAgain((n) => n + 1), []);
  return { columns, need, naming: entityKind !== undefined && client !== null && workspaceId !== null && defs === null, reading: idsKey !== '' && read.ids !== idsKey, retry: idsKey !== '' && read.failed ? readAgain : null };
}

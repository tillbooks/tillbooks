/** What both places of an own field need: the live fields of a kind, and the names of the contacts one may refer to. */
import { useEffect, useMemo, useState } from 'react';

import { isErr } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import type { SelectOption } from '../../components/Select';
import type { FieldDefDto } from './CustomFieldRow';

const listOf = <T,>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

/** The released fields of a kind in their order; null until they are read. A refused read shows none. */
export function useOwnDefs(workspaceId: string | null, kind: string): FieldDefDto[] | null {
  const client = useClient();
  const [read, setRead] = useState<{ of: string; defs: FieldDefDto[] } | null>(null);
  const of = `${workspaceId ?? ''}/${kind}`;
  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void client.call('list_field_defs', { workspaceId, entityKind: kind }).then(
      ({ body }) => {
        if (live) setRead({ of, defs: isErr(body) ? [] : listOf<FieldDefDto>(body.fieldDefs).filter((d) => !d.archived && !d.draft) });
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [client, workspaceId, kind, of]);
  return read !== null && read.of === of ? read.defs : null;
}

export interface Contacts {
  /** Null while no field asks for them, or they could not be read: such a field is then a plain text. */
  options: SelectOption[] | null;
  nameOf: (id: string) => string;
}

/** The contacts, read only for a kind that has a field which refers to one. */
export function useRefContacts(workspaceId: string | null, defs: readonly FieldDefDto[] | null): Contacts {
  const client = useClient();
  const asked = defs?.some((d) => d.type === 'contact_ref') === true;
  const [people, setPeople] = useState<{ of: string; list: { id: string; name: string }[] } | null>(null);
  useEffect(() => {
    if (!asked || workspaceId === null) return undefined;
    let live = true;
    void client.call('list_contacts', { workspaceId }).then(
      ({ body }) => {
        if (live && !isErr(body)) setPeople({ of: workspaceId, list: listOf<{ id: string; name: string }>(body.contacts) });
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [client, workspaceId, asked]);
  return useMemo(() => {
    const list = people !== null && people.of === workspaceId ? people.list : null;
    const names = new Map(list?.map((c) => [c.id, c.name]));
    return { options: list === null ? null : list.map((c) => ({ value: c.id, label: c.name })), nameOf: (id: string) => names.get(id) ?? id };
  }, [people, workspaceId]);
}

/**
 * The choices of a field for a record that holds `held`: a choice the field no longer offers stays with the record that
 * has it, named so. Only a field that may be empty offers the way out.
 */
export function choicesOf(def: FieldDefDto, held: unknown, contacts: Contacts, words: { none: string; retired: string }): SelectOption[] {
  const own = def.type === 'contact_ref' ? (contacts.options ?? []) : (def.options ?? []).map((o) => ({ value: o, label: o }));
  const has = typeof held === 'string' && held !== '' ? [held] : listOf<string>(held);
  const gone = has.filter((v) => !own.some((o) => o.value === v)).map((v) => ({ value: v, label: v, hint: words.retired }));
  return [...own, ...gone, ...(def.required || def.type === 'multiselect' ? [] : [{ value: '', label: words.none }])];
}

/**
 * The names of the compulsory own fields a refused creation lacks (`own_fields_missing`), for a place that has no room
 * to ask for them. Null for any other refusal, and for a reader the engine does not name them to.
 */
export function missingOwnFieldNames(error: { error?: unknown; fields?: unknown }, locale: string): string | null {
  if (error.error !== 'own_fields_missing' || !Array.isArray(error.fields)) return null;
  const names = (error.fields as { key: string; labelI18n?: Record<string, string> }[]).map((f) => f.labelI18n?.[locale] ?? f.labelI18n?.['en'] ?? f.key);
  return names.length === 0 ? null : names.join(', ');
}

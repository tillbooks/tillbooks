/**
 * THE OWN FIELDS OF AN OPEN RECORD (US-G00.10): the group «Eigene Felder», every field by its name, its value as text until
 * it is clicked. Leaving the field stores it at once (`set_field_value`), a line says so and takes it back. A compulsory
 * field without a value carries an amber sign and «fehlt» until somebody fills it. A company without own fields sees nothing.
 *
 * `useOwnRecord` reads the record once for a page that says elsewhere what is missing (the head of a document); the group
 * alone reads for itself.
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';

import { formatPrefsNow, useI18n } from '../../i18n';
import { isErr, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { editCapabilityForKind, useCan, type EntityKind } from '../../lib/capabilities';
import { WarnTriangleGlyph } from '../../components/icons';
import { MultiSelect } from '../../components/Select';
import { refusalText } from '../../components/states';
import { useUndoToast } from '../../components/UndoToast';
import { InPlace, type Edit } from '../Items/page/InPlace';
import '../Items/page/page.css';
import { labelFor, type FieldDefDto } from './CustomFieldRow';
import { choicesOf, useOwnDefs, useRefContacts, type Contacts } from './ownFieldParts';
import { isEmptyValue, lacksValue, readTyped, valueText, valueWords } from './ownFieldValue';
import './ownRecord.css';

export interface OwnRecord {
  /** Empty until fields and values are read, and for a kind without own fields. */
  defs: FieldDefDto[];
  values: Readonly<Record<string, unknown>>;
  /** The compulsory fields without a value. */
  missing: FieldDefDto[];
  /** Null: the record has no such right for this person. */
  store: ((def: FieldDefDto, value: unknown) => Promise<string | null>) | null;
  refuse: (why: string) => void;
  contacts: Contacts;
  toast: ReactNode;
}

const NONE: Readonly<Record<string, unknown>> = {};

export function useOwnRecord(workspaceId: string, kind: EntityKind, entityId: string | null): OwnRecord {
  const { t, locale } = useI18n();
  const client = useClient();
  const mayWrite = useCan(editCapabilityForKind(kind));
  const live = useOwnDefs(entityId === null ? null : workspaceId, kind);
  const contacts = useRefContacts(workspaceId, live);
  const { say, refuse, toast } = useUndoToast();
  const [read, setRead] = useState<{ of: string; values: Record<string, unknown> } | null>(null);
  const of = `${workspaceId}/${kind}/${entityId ?? ''}`;
  const at = useRef(of);
  at.current = of;
  const has = live !== null && live.length > 0;
  /** Counts every read and every change: an answer older than the last of them is not shown. */
  const turn = useRef(0);

  const again = useCallback(async () => {
    // A change on the record before may end after this one opened: it reads nothing and outdates nothing here.
    if (entityId === null || at.current !== of) return;
    const mine = (turn.current += 1);
    const { body } = await client.call('list_field_values', { workspaceId, entityKind: kind, entityId });
    if (mine !== turn.current || at.current !== of || isErr(body)) return;
    const list = Array.isArray(body.values) ? (body.values as { key: string; value: unknown }[]) : [];
    setRead({ of, values: Object.fromEntries(list.map((v) => [v.key, v.value])) });
  }, [client, workspaceId, kind, entityId, of]);
  useEffect(() => {
    if (has) void again();
  }, [has, again]);

  const values = read !== null && read.of === of ? read.values : null;
  const why = useCallback((error: Err) => refusalText(t, error, { own: 'customization.error' }), [t]);

  /** Stores one value; the engine is the gate. Null when it is stored, else why not. */
  const write = async (def: FieldDefDto, value: unknown): Promise<string | null> => {
    if (entityId === null) return null;
    if (at.current === of) turn.current += 1;
    const { body } = await client.call('set_field_value', { workspaceId, entityKind: kind, entityId, fieldKey: def.key, value, idempotencyKey: crypto.randomUUID() });
    // Also after a refusal: an answer that got lost may hide a value that is stored.
    await again();
    return isErr(body) ? why(body) : null;
  };
  const store = async (def: FieldDefDto, value: unknown): Promise<string | null> => {
    const before = values?.[def.key] ?? null;
    const no = await write(def, value);
    if (no !== null) return no;
    say(t('customization.record.changed', { name: labelFor(def, locale) }), async () => {
      const kept = await write(def, before);
      if (kept !== null) refuse(kept);
      return kept === null;
    });
    return null;
  };

  const defs = live === null || values === null ? [] : live;
  return { defs, values: values ?? NONE, missing: defs.filter((d) => lacksValue(d, values?.[d.key])), store: mayWrite ? store : null, refuse, contacts, toast };
}

function Missing() {
  const { t } = useI18n();
  return (
    <span className="own-rec__missing">
      <WarnTriangleGlyph size={16} />
      {t('customization.record.missing')}
    </span>
  );
}

/** Several choices: the words, until a click opens the list; closing it stores what is ticked. */
function ManyInPlace({ def, label, value, words, empty, contacts, onStore }: { def: FieldDefDto; label: string; value: unknown; words: string; empty: { says: string; shows: ReactNode }; contacts: Contacts; onStore: (value: string[]) => void }) {
  const { t } = useI18n();
  const stood = Array.isArray(value) ? (value as string[]) : [];
  const [chosen, setChosen] = useState<string[] | null>(null);
  const box = useRef<HTMLSpanElement | null>(null);
  const editing = chosen !== null;
  useEffect(() => {
    if (!editing) return;
    const list = box.current?.querySelector<HTMLButtonElement>('[role="combobox"]');
    list?.focus({ preventScroll: true });
    list?.click();
  }, [editing]);
  if (chosen === null)
    return (
      <span className="ip" ref={box}>
        <button type="button" className={`ip__text ip__open${words === '' ? ' is-empty' : ''}`} aria-label={`${label}: ${words === '' ? empty.says : words}`} onClick={() => setChosen(stood)}>
          {words === '' ? empty.shows : words}
        </button>
      </span>
    );
  return (
    <span className="ip ip--choice" ref={box}>
      <MultiSelect
        values={chosen}
        options={choicesOf(def, stood, contacts, { none: '', retired: t('customization.fields.retiredOption') })}
        placeholder={t('customization.record.choose')}
        ariaLabel={label}
        popMinWidth={200}
        onChange={setChosen}
        onOpenChange={(open) => {
          if (open) return;
          setChosen(null);
          if (chosen.length !== stood.length || chosen.some((v) => !stood.includes(v))) onStore(chosen);
        }}
      />
    </span>
  );
}

/** The rows alone, for a page that has its own frame for them; `data-at="own"` marks where its way to what is missing ends. */
export function OwnFieldRows({ record }: { record: OwnRecord }) {
  const { t, locale } = useI18n();
  const { defs, values, store, refuse, contacts } = record;
  const format = formatPrefsNow().dateFormat;

  function editOf(def: FieldDefDto, value: unknown): Edit<{ value: unknown }> {
    const start = valueText(def, value);
    if (def.type === 'select' || (def.type === 'contact_ref' && contacts.options !== null))
      return {
        kind: 'choice',
        start,
        options: choicesOf(def, value, contacts, { none: t('customization.fields.noOption'), retired: t('customization.fields.retiredOption') }),
        read: (v) => ({ patch: { value: v === '' ? null : v } }),
      };
    return {
      kind: 'text',
      start,
      numeric: def.type === 'number' || def.type === 'money',
      ...(def.type === 'date' ? { placeholder: t(`date.placeholder.${format}`) } : {}),
      read: (typed) => {
        const is = readTyped(t, def, typed, format);
        return 'error' in is ? is : { patch: is };
      },
    };
  }

  function valueAt(def: FieldDefDto, label: string): ReactNode {
    const value = values[def.key];
    const words = valueWords(t, def, value, contacts.nameOf);
    const lacks = lacksValue(def, value);
    const empty = { says: t(lacks ? 'customization.record.missing' : 'customization.record.empty'), shows: lacks ? <Missing /> : <span className="own-rec__empty">{t('customization.record.empty')}</span> };
    const stores = async (next: unknown) => {
      const why = await store?.(def, next);
      if (typeof why === 'string') refuse(why);
    };
    if (store === null) return <span className="ip">{words === '' ? empty.shows : <span className="ip__text">{words}</span>}</span>;
    if (def.type === 'bool')
      return (
        <label className="own-rec__tick">
          <input type="checkbox" checked={value === true} aria-label={label} onChange={(e) => void stores(e.target.checked)} />
          <span aria-hidden="true">{words}</span>
        </label>
      );
    if (def.type === 'multiselect') return <ManyInPlace def={def} label={label} value={value} words={words} empty={empty} contacts={contacts} onStore={(next) => void stores(isEmptyValue(next) ? null : next)} />;
    return (
      <InPlace
        label={label}
        value={words}
        edit={editOf(def, value)}
        empty={empty}
        onDropped={refuse}
        onRefused={refuse}
        onStore={async (patch) => {
          const why = await store(def, patch.value);
          return why === null ? null : { why };
        }}
      />
    );
  }

  return (
    <dl className="own-rec">
      {defs.map((def) => {
        const label = labelFor(def, locale);
        return (
          <div className="own-rec__row" key={def.fieldDefId} data-own-field={def.key} data-at={def === record.missing[0] ? 'own' : undefined}>
            <dt>{label}</dt>
            <dd>{valueAt(def, label)}</dd>
          </div>
        );
      })}
    </dl>
  );
}

/** Heading and rows: what a drawer or an opened row shows of the own fields of its record. */
export function OwnRecordFields({ workspaceId, entityKind, entityId, titleClass = 'own-rec__title' }: { workspaceId: string; entityKind: EntityKind; entityId: string; titleClass?: string }) {
  const { t } = useI18n();
  const record = useOwnRecord(workspaceId, entityKind, entityId);
  const title = useId();
  return (
    <>
      {record.defs.length > 0 && (
        <section className="own-rec__group" aria-labelledby={title}>
          <h3 id={title} className={titleClass}>
            {t('customization.fields.title')}
          </h3>
          {/* Another record is another set of fields: nothing half typed goes along. */}
          <OwnFieldRows key={entityId} record={record} />
        </section>
      )}
      {record.toast}
    </>
  );
}

/**
 * «Neues Feld»: one line over the list. A name and a type, Enter; the type is proposed from the name until the person
 * chooses one. A choice asks for its values in the same line, because a choice without a value is no field. The engine
 * makes the key; only `customization.field_create = all` asks for it and for the English name.
 */
import { useEffect, useId, useRef, useState } from 'react';

import { useT } from '../../i18n';
import type { Err } from '../../lib/client';
import { plainNumber } from '../../lib/plainNumber';
import { IconButton } from '../../components/IconButton';
import type { FieldDefDto } from './CustomFieldRow';
import { guessType, isChoice, MAX_NAME, nameIssue, typesFor, valuesOf } from './fieldModel';
import { usePhone } from '../Journal/usePhone';
import { isUsual } from './kinds';
import { issueOf, NameSays, TypeSelect } from './FieldParts';

export interface NewField {
  name: string;
  type: string;
  options: string[];
  en: string;
  key: string;
}

export function NewFieldRow({
  entityKind,
  fields,
  records,
  askEnglish,
  askKey,
  onCreate,
  onOpen,
  onRestore,
  onClose,
}: {
  entityKind: string;
  /** Every field of this kind, archived ones and proposals too: a name is taken by any of them. */
  fields: readonly FieldDefDto[];
  /** How many records get the field; missing when the person does not read them all. */
  records?: number;
  /** The company wants an English name of its own for every field (`customization.field_label_en = own`), or the person all of it. */
  askEnglish: boolean;
  /** `customization.field_create = all`: the key is asked for as well. */
  askKey: boolean;
  /** Null once it is stored, else the refusal. */
  onCreate: (field: NewField) => Promise<Err | null>;
  onOpen: (fieldDefId: string) => void;
  onRestore: (field: FieldDefDto) => void;
  onClose: () => void;
}) {
  const t = useT();
  const saysId = useId();
  const nameRef = useRef<HTMLInputElement | null>(null);
  const valuesRef = useRef<HTMLInputElement | null>(null);
  const enRef = useRef<HTMLInputElement | null>(null);
  const [name, setName] = useState('');
  const [chosen, setChosen] = useState<string | null>(null);
  const [values, setValues] = useState('');
  const [en, setEn] = useState('');
  const [key, setKey] = useState('');
  const [refused, setRefused] = useState<Err | null>(null);
  const sending = useRef(false);
  const phone = usePhone();

  useEffect(() => nameRef.current?.focus(), []);
  useEffect(() => setRefused(null), [name, chosen, values, en, key, entityKind]);

  const types = typesFor(entityKind);
  const type = chosen !== null && types.includes(chosen) ? chosen : guessType(name, types);
  const choice = isChoice(type);
  // With a key of its own the engine would change the field that has it: this row only adds.
  const keyTaken = askKey && key.trim() !== '' ? fields.find((f) => f.key === key.trim()) : undefined;
  const issue = nameIssue(name, entityKind, fields) ?? (keyTaken === undefined ? null : ({ kind: 'taken', field: keyTaken } as const)) ?? (refused === null ? null : (issueOf(refused, fields) ?? refused));
  /** The English name is a name as well: another field may have it. */
  const enIssue = askEnglish && issue === null ? nameIssue(en, entityKind, fields) : null;
  const says = issue ?? enIssue;
  const blocked = issue !== null && issue !== refused;
  /** What is still missing, said on the button; Enter leads there. */
  const missing = name.trim() === '' ? t('customization.name.missing') : choice && valuesOf(values).length === 0 ? t('customization.values.missing') : null;

  const submit = async () => {
    if (sending.current) return;
    if (name.trim() === '' || blocked) return nameRef.current?.focus();
    if (enIssue !== null) return enRef.current?.focus();
    const options = choice ? valuesOf(values) : [];
    if (choice && options.length === 0) return valuesRef.current?.focus();
    sending.current = true;
    const error = await onCreate({ name: name.trim(), type, options, en: en.trim(), key: key.trim() }).finally(() => {
      sending.current = false;
    });
    if (error !== null) setRefused(error);
    return undefined;
  };

  // One place in every state of the row: at its end, on a phone at the end of the type's line.
  const close = <IconButton icon="close" small name={t('customization.cancel')} context="" className="own-new__close" onClick={onClose} />;

  return (
    <form
      className="own-new"
      aria-label={t('customization.fields.create')}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        event.preventDefault();
        onClose();
      }}
    >
      <input
        ref={nameRef}
        className="field own-new__name"
        aria-label={t('customization.name.new')}
        placeholder={t('customization.name.new')}
        aria-invalid={issue !== null || undefined}
        aria-describedby={issue === null ? undefined : saysId}
        maxLength={MAX_NAME + 1}
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      <TypeSelect type={type} types={types} onChange={setChosen} />
      {phone && close}
      {choice && (
        <input
          ref={valuesRef}
          className="field own-new__values"
          aria-label={t('customization.values.typed')}
          placeholder={t('customization.values.typed')}
          value={values}
          onChange={(event) => setValues(event.target.value)}
        />
      )}
      {askEnglish && <input ref={enRef} aria-invalid={enIssue !== null || undefined} aria-describedby={enIssue === null ? undefined : saysId} className="field own-new__extra" aria-label={t('customization.fields.labelEn')} placeholder={t('customization.fields.labelEn')} maxLength={MAX_NAME} value={en} onChange={(event) => setEn(event.target.value)} />}
      {askKey && <input className="field own-new__extra" aria-label={t('customization.fields.key')} placeholder={t('customization.fields.key')} spellCheck={false} value={key} onChange={(event) => setKey(event.target.value)} />}
      {says !== null ? (
        <NameSays id={saysId} issue={says} name={issue === null ? en : name} onOpen={onOpen} onRestore={onRestore} />
      ) : (
        <span className="own-new__go">
          <button type="submit" className="btn btn--secondary own-new__add" aria-disabled={missing !== null || undefined} title={missing ?? undefined}>
            {t('customization.fields.add')}
          </button>
          {records !== undefined && records > 0 && <span className="own-dim">{t('customization.on.all', { records: onWord(t, entityKind, records) })}</span>}
        </span>
      )}
      {!phone && close}
    </form>
  );
}

/** «412 Kontakten», for the four usual kinds in their own word, else «412 Einträgen». */
export function onWord(t: ReturnType<typeof useT>, entityKind: string, n: number): string {
  const word = isUsual(entityKind) ? entityKind : 'other';
  return `${plainNumber(n)} ${t(`customization.on.${word}.${n === 1 ? 'one' : 'many'}`)}`;
}

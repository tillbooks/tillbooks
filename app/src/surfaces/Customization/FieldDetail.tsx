/**
 * An open field, below its row: what can be set on the left, how it looks on the record on the right.
 *
 * Every change goes to the page as one patch (`onChange`), which stores it at once or collects it for «Speichern»
 * (`customization.save_mode`). A type holds once a record has a value, so it is plain text with a lock then. A value
 * nobody uses goes; a used one is retired and stays on its records.
 */
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';

import { formatDate, useI18n, useT } from '../../i18n';
import { isErr, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { plainNumber } from '../../lib/plainNumber';
import { useSeatNames } from '../../app/useSeatNames';
import { useWorkspaceId } from '../../app/workspace';
import { IconButton } from '../../components/IconButton';
import { SparkGlyph, StatusWarnGlyph } from '../../components/icons';
import { LockGlyph } from '../../components/states/glyphs';
import { SettingSwitch } from '../Settings/SettingControl';
import { CustomFieldRow, labelFor, type FieldDefDto } from './CustomFieldRow';
import { isChoice, MAX_NAME, nameIssue, patchSize, sameValue, typesFor, type CountedField, type FieldPatch } from './fieldModel';
import { issueOf, NameSays, TypeSelect, TypeWord } from './FieldParts';
import { dayOf, historyOf, type FieldChange } from './fieldHistory';
import { isUsual } from './kinds';

export interface FieldDetailProps {
  /** As it reads now, collected changes included. */
  field: CountedField;
  /** As it is stored. */
  stored: CountedField;
  fields: readonly CountedField[];
  /** How many records there are; missing when the person does not read them all. */
  records?: number;
  /** The fields before and after it on the record. */
  before?: FieldDefDto;
  after?: FieldDefDto;
  /** The person may change fields. */
  editable: boolean;
  /** The person may read the configuration history. */
  history: boolean;
  /** `customization.field_label_en = own`: the English name does not follow the German one. */
  ownEnglish: boolean;
  /** Changes collected for «Speichern». */
  pending?: FieldPatch;
  busy: boolean;
  /** Just made: the next thing to type takes the focus. */
  fresh: boolean;
  /** Null once it is taken, else the refusal, which the page has said unless `quiet`. */
  onChange: (patch: FieldPatch, quiet?: boolean) => Promise<Err | null>;
  onSave: () => void;
  onDiscard: () => void;
  onArchive: () => void;
  onRestore: (field: FieldDefDto) => void;
  onConfirm: () => void;
  onOpen: (fieldDefId: string) => void;
}

export function FieldDetail(props: FieldDetailProps) {
  const { field, stored, records, editable, pending, busy } = props;
  const t = useT();
  const { locale } = useI18n();
  const open = editable && !field.archived;
  const de = field.labelI18n['de-CH'] ?? '';
  const english = field.labelI18n['en'] ?? '';
  /** The engine's own reason why a type is fixed: a stored value, on an archived record too. */
  const held = stored.held ?? 0;
  const empty = records === undefined || stored.filled === undefined ? 0 : Math.max(0, records - stored.filled);
  const [showHistory, setShowHistory] = useState(false);
  const [trial, setTrial] = useState<unknown>(field.type === 'select' ? (field.options?.[0] ?? null) : null);
  /** A type that needs values before it can be stored. */
  const [waiting, setWaiting] = useState<string | null>(null);
  const valueRef = useRef<HTMLInputElement | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => setWaiting(null), [field.type]);
  useEffect(() => {
    if (props.fresh) (valueRef.current ?? nameRef.current)?.focus();
  }, [props.fresh]);
  useEffect(() => {
    if (waiting !== null) valueRef.current?.focus();
  }, [waiting]);

  const type = waiting ?? field.type;
  const name = labelFor(field, locale);
  const chooseType = (next: string) => {
    if (next === field.type) return setWaiting(null);
    if (isChoice(next) && (field.options ?? []).length === 0) return setWaiting(next);
    return void props.onChange({ type: next });
  };
  /** One value as it is typed, a comma included: only the line of a new field splits, and says so. */
  const addValue = async (value: string): Promise<boolean> => {
    const add = [value];
    return (await props.onChange(waiting === null ? { addOptions: add } : { type: waiting, addOptions: add })) === null;
  };

  /** How many records hold a value; null where none can yet (a proposal), undefined where the person is not told. */
  const countOf = (option: string): number | null | undefined => (field.draft ? null : stored.optionCounts === undefined ? undefined : (stored.optionCounts[option] ?? 0));

  /** The button goes with its value, so the keyboard stands on the next thing to type. */
  const dropValue = (option: string) => void props.onChange({ dropOptions: [option] }).then((no) => no === null && valueRef.current?.focus());

  return (
    <div className="own-field">
      {field.draft && !field.archived && (
        <div className="own-field__bar">
          <span className="own-says own-says--calm">
            <SparkGlyph size={16} />
            <span>{t('customization.draft.says')}</span>
          </span>
          {editable && (
            <span className="own-field__acts">
              <button type="button" className="btn btn--secondary" disabled={busy} onClick={props.onArchive}>
                {t('customization.fields.discard')}
              </button>
              <button type="button" className="btn btn--secondary" disabled={busy} onClick={props.onConfirm}>
                {t('customization.fields.confirm')}
              </button>
            </span>
          )}
        </div>
      )}
      <div className="own-field__body">
        <dl className="own-field__sheet">
          {open && (
            <Line label={t('customization.fields.colLabel')}>
              <NameField inputRef={nameRef} label={t('customization.fields.colLabel')} value={de} className="own-field__name" issueFor={(text) => nameIssue(text, field.entityKind, props.fields, field.fieldDefId)} fields={props.fields} onStore={(text) => props.onChange({ labelI18n: { 'de-CH': text } }, true)} onOpen={props.onOpen} onRestore={props.onRestore} />
            </Line>
          )}
          <Line label={t('customization.fields.typeLabel')}>
            {!open || held > 0 ? <TypeWord type={type} /> : <TypeSelect type={type} types={typesFor(field.entityKind)} onChange={chooseType} />}
            {open && held > 0 && (
              <span className="own-dim own-lock">
                <LockGlyph size={16} />
                {t(held === 1 ? 'customization.values.recordedOne' : 'customization.values.recorded', { n: plainNumber(held) })}
              </span>
            )}
          </Line>
          {isChoice(type) && (
            <Line label={t('customization.values.title')}>
              {(waiting === null ? (field.options ?? []) : []).map((option) => (
                <ValueChip key={option} value={option} count={countOf(option)} last={(field.options ?? []).length === 1} {...(open ? { onRemove: () => dropValue(option) } : {})} />
              ))}
              {(field.retiredOptions ?? []).map((option) => (
                <ValueChip key={`retired:${option}`} value={option} count={countOf(option)} retired {...(open ? { onReturn: () => void props.onChange({ addOptions: [option] }) } : {})} />
              ))}
              {open && <ValueField inputRef={valueRef} there={waiting === null ? (field.options ?? []) : []} onAdd={addValue} />}
            </Line>
          )}
          <Line label={t('customization.fields.required')}>
            {open ? <SettingSwitch on={field.required} label={t('customization.fields.required')} onToggle={() => void props.onChange({ required: !field.required })} /> : t(field.required ? 'customization.fields.yes' : 'customization.fields.no')}
            {field.required && !field.draft && !field.archived && empty > 0 && (
              <span className="own-dim">{t('customization.values.empty', { n: plainNumber(empty) })}</span>
            )}
          </Line>
          {open ? (
            <Line label={t('customization.fields.english')}>
              <NameField label={t('customization.fields.labelEn')} value={english === de && !props.ownEnglish ? '' : english} placeholder={props.ownEnglish ? undefined : de} blank={!props.ownEnglish} issueFor={(text) => nameIssue(text, field.entityKind, props.fields, field.fieldDefId)} fields={props.fields} onStore={(text) => props.onChange({ labelI18n: { en: text } }, true)} onOpen={props.onOpen} onRestore={props.onRestore} />
            </Line>
          ) : (
            english !== '' && english !== de && <Line label={t('customization.fields.english')}>{english}</Line>
          )}
        </dl>
        <div className="own-field__side">
          <div className="own-field__acts">
            {props.history && <IconButton icon="history" small context={name} aria-expanded={showHistory} onClick={() => setShowHistory((o) => !o)} />}
            {editable && field.archived && (
              <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => props.onRestore(stored)}>
                {t('customization.fields.restore')}
              </button>
            )}
            {open && !field.draft && (
              <button type="button" className="btn btn--secondary" disabled={busy} onClick={props.onArchive}>
                {t('customization.fields.archive')}
              </button>
            )}
          </div>
          {!field.archived && (
            <div className="own-field__preview" role="group" aria-label={t(`customization.preview.${isUsual(field.entityKind) ? field.entityKind : 'other'}`)}>
              <p className="own-dim">{t(`customization.preview.${isUsual(field.entityKind) ? field.entityKind : 'other'}`)}</p>
              {props.before !== undefined && <Neighbour def={props.before} locale={locale} />}
              <CustomFieldRow def={{ ...field, type }} value={trial} locale={locale} onChange={setTrial} />
              {props.after !== undefined && <Neighbour def={props.after} locale={locale} />}
            </div>
          )}
        </div>
      </div>
      {showHistory && <FieldHistory field={stored} />}
      {pending !== undefined && (
        <div className="own-field__bar own-field__bar--end" role="group" aria-label={t('customization.pending.aria')}>
          <span aria-live="polite">{t(patchSize(pending) === 1 ? 'customization.pending.one' : 'customization.pending.many', { n: patchSize(pending) })}</span>
          <button type="button" className="btn btn--secondary" disabled={busy} onClick={props.onDiscard}>
            {t('customization.fields.discard')}
          </button>
          <button type="button" className="btn btn--secondary" disabled={busy} onClick={props.onSave}>
            {t('customization.fields.save')}
          </button>
        </div>
      )}
    </div>
  );
}

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="own-field__line">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** A name: stored on leaving the field or with Enter, Escape brings the stored one back. A name that is taken is not stored. */
function NameField({
  inputRef,
  label,
  value,
  placeholder,
  className,
  blank = false,
  issueFor,
  fields,
  onStore,
  onOpen,
  onRestore,
}: {
  inputRef?: RefObject<HTMLInputElement | null>;
  label: string;
  value: string;
  placeholder?: string;
  className?: string;
  /** May be left empty. */
  blank?: boolean;
  issueFor?: (text: string) => ReturnType<typeof nameIssue>;
  fields: readonly FieldDefDto[];
  onStore: (text: string) => Promise<Err | null>;
  onOpen: (fieldDefId: string) => void;
  onRestore: (field: FieldDefDto) => void;
}) {
  const saysId = useId();
  const [text, setText] = useState(value);
  const [refused, setRefused] = useState<Err | null>(null);
  // The stored name moved (this change, an undo, somebody else): the field shows it and keeps the focus.
  useEffect(() => setText(value), [value]);
  const issue = issueFor?.(text) ?? (refused === null ? null : (issueOf(refused, fields) ?? refused));

  const store = () => {
    const next = text.trim();
    if (next === value) return setText(value);
    if (next === '' && !blank) return setText(value);
    if (issue !== null) return undefined;
    return void onStore(next).then(setRefused);
  };
  return (
    <>
      <input
        ref={inputRef}
        className={`field ${className ?? ''}`.trim()}
        aria-label={label}
        placeholder={placeholder}
        aria-invalid={issue !== null || undefined}
        aria-describedby={issue === null ? undefined : saysId}
        maxLength={MAX_NAME + 1}
        value={text}
        onChange={(event) => {
          setRefused(null);
          setText(event.target.value);
        }}
        onBlur={store}
        onKeyDown={(event) => {
          if (event.key === 'Enter') store();
          if (event.key === 'Escape' && text !== value) {
            event.stopPropagation();
            setRefused(null);
            setText(value);
          }
        }}
      />
      {issue !== null && <NameSays id={saysId} issue={issue} name={text} onOpen={onOpen} onRestore={onRestore} />}
    </>
  );
}

/** One value of a choice with how many records hold it (null on a proposal, which no record can hold yet; undefined is not told). A choice keeps at least one value. */
function ValueChip({ value, count, retired = false, last = false, onRemove, onReturn }: { value: string; count: number | null | undefined; retired?: boolean; last?: boolean; onRemove?: () => void; onReturn?: () => void }) {
  const t = useT();
  return (
    <span className="own-value" data-retired={retired ? '' : undefined}>
      <span className="own-value__name">{value}</span>
      {typeof count === 'number' && (
        // The owner's picked picture draws the 0 of a value nobody uses in the warning tone (it is not money below zero).
        <span className="own-value__n" data-sc-ok="red-not-negative" data-none={count === 0 ? '' : undefined}>
          {plainNumber(count)}
        </span>
      )}
      {onRemove !== undefined && !last && (
        <IconButton icon="close" small name={t('customization.values.remove', { value })} context={count === undefined ? '' : count === null || count === 0 ? t('customization.values.unused') : t('customization.values.stays', { n: plainNumber(count) })} onClick={onRemove} />
      )}
      {onReturn !== undefined && <IconButton icon="restore" small name={t('customization.values.offer', { value })} context={t('customization.values.retired')} onClick={onReturn} />}
    </span>
  );
}

function ValueField({ inputRef, there, onAdd }: { inputRef: RefObject<HTMLInputElement | null>; there: readonly string[]; onAdd: (value: string) => Promise<boolean> }) {
  const t = useT();
  const saysId = useId();
  const [text, setText] = useState('');
  /** The value that is there already; what was typed stays, so nothing goes in silence. */
  const [known, setKnown] = useState<string | undefined>(undefined);
  const add = () => {
    const typed = text.trim();
    if (typed === '') return;
    const same = sameValue(typed, there);
    setKnown(same);
    if (same !== undefined) return;
    setText('');
    void onAdd(typed).then((done) => {
      if (!done) setText((now) => (now === '' ? typed : now));
    });
  };
  return (
    <>
      <input
        ref={inputRef}
        className="field own-field__add"
        aria-invalid={known !== undefined || undefined}
        aria-describedby={known === undefined ? undefined : saysId}
        aria-label={t('customization.values.add')}
        placeholder={t('customization.values.add')}
        value={text}
        onChange={(event) => {
          setKnown(undefined);
          setText(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            add();
          }
          if (event.key === 'Escape' && text !== '') {
            event.stopPropagation();
            setKnown(undefined);
            setText('');
          }
        }}
        onBlur={add}
      />
      {known !== undefined && (
        <span className="own-says" id={saysId} role="status">
          <StatusWarnGlyph size={16} />
          <span>{t('customization.name.taken', { name: known })}</span>
        </span>
      )}
    </>
  );
}

/** A neighbour on the record: seen, not used. */
function Neighbour({ def, locale }: { def: FieldDefDto; locale: string }) {
  return (
    <div className="own-field__neighbour">
      <CustomFieldRow def={def} value={null} locale={locale} disabled onChange={() => undefined} />
    </div>
  );
}

function FieldHistory({ field }: { field: CountedField }) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const seat = useSeatNames();
  const [changes, setChanges] = useState<readonly FieldChange[] | null>(null);
  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void client.call('config_history', { workspaceId, object: `fields.${field.entityKind}.${field.key}` }).then(({ body }) => {
      if (live) setChanges(isErr(body) ? [] : ((body as unknown as { changes?: FieldChange[] }).changes ?? []));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, field]);
  if (changes === null) return null;
  return (
    <ul className="own-field__history" aria-label={t('customization.history.title')}>
      {changes.length === 0 && <li>{t('customization.history.none')}</li>}
      {changes.map((change) => (
        <li key={change.id}>
          <span className="own-dim t-num">{formatDate(dayOf(change.at))}</span>
          <span>{historyOf(change, t)}</span>
          <span className="own-dim">
            {change.actor === 'studio' ? t('customization.history.you') : change.actor === 'agent' ? t('customization.history.agent') : seat(change.actor).label}
          </span>
        </li>
      ))}
    </ul>
  );
}


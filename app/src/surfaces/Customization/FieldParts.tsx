/** Small parts the list, the new row and the opened row of «Eigene Felder» share. */
import { useT } from '../../i18n';
import type { Err } from '../../lib/client';
import { Select } from '../../components/Select';
import { refusalText } from '../../components/states';
import { StatusWarnGlyph } from '../../components/icons';
import { FIELD_TYPE_GLYPHS } from '../../components/icons/fieldTypes';
import type { FieldDefDto } from './CustomFieldRow';
import type { NameIssue } from './fieldModel';

/** A type as its sign and its word. */
export function TypeWord({ type }: { type: string }) {
  const t = useT();
  const Glyph = FIELD_TYPE_GLYPHS[type];
  return (
    <span className="own-type">
      {Glyph !== undefined && <Glyph size={16} />}
      <span>{t(`customization.fields.type.${type}`)}</span>
    </span>
  );
}

export function TypeSelect({ type, types, onChange }: { type: string; types: readonly string[]; onChange: (type: string) => void }) {
  const t = useT();
  const Glyph = FIELD_TYPE_GLYPHS[type];
  return (
    <Select
      className="own-type-select"
      value={type}
      onChange={onChange}
      options={types.map((value) => ({ value, label: t(`customization.fields.type.${value}`), content: <TypeWord type={value} /> }))}
      ariaLabel={t('customization.fields.typeLabel')}
      fitLongest
      {...(Glyph === undefined ? {} : { leading: <Glyph size={16} /> })}
    />
  );
}

/** The engine's «no» to a name as the page says it at the field; null for any other refusal. */
export function issueOf(error: Err, fields: readonly FieldDefDto[]): NameIssue | null {
  if (error.error === 'field_name_builtin') return { kind: 'shipped' };
  if (error.error === 'label_too_long') return { kind: 'long' };
  if (error.error !== 'field_name_taken' && error.error !== 'field_key_taken') return null;
  // Without the field it is a refusal in words: somebody who may not read these records is not told which one it is.
  if (typeof error['fieldDefId'] !== 'string') return null;
  const e = error as unknown as { fieldDefId: string; labelI18n?: Record<string, string>; archived?: boolean; draft?: boolean };
  const known = fields.find((f) => f.fieldDefId === e.fieldDefId);
  return { kind: 'taken', field: known ?? ({ fieldDefId: e.fieldDefId, labelI18n: e.labelI18n ?? {}, archived: e.archived === true, draft: e.draft === true } as FieldDefDto) };
}

const isIssue = (issue: NameIssue | Err): issue is NameIssue => 'kind' in issue;

/** What stands against the name, beside the name, with the way on. */
export function NameSays({ id, issue, name, onOpen, onRestore }: { id: string; issue: NameIssue | Err; name: string; onOpen: (fieldDefId: string) => void; onRestore: (field: FieldDefDto) => void }) {
  const t = useT();
  const known = isIssue(issue) ? issue : null;
  const taken = known?.kind === 'taken' ? known.field : null;
  const other = taken === null ? name.trim() : (taken.labelI18n['de-CH'] ?? taken.labelI18n['en'] ?? name.trim());
  const text =
    known === null
      ? refusalText(t, issue as Err, { own: 'customization.error' })
      : known.kind === 'long'
        ? t('customization.name.long')
        : known.kind === 'shipped'
          ? t('customization.name.shipped', { name: other })
          : t(taken?.archived === true ? 'customization.name.archived' : 'customization.name.taken', { name: other });
  return (
    <span className="own-says" id={id} role="status">
      <StatusWarnGlyph size={16} />
      <span>{text}</span>
      {taken !== null && (
        <button type="button" className="btn btn--secondary" onClick={() => (taken.archived ? onRestore(taken) : onOpen(taken.fieldDefId))}>
          {t(taken.archived ? 'customization.fields.restore' : 'customization.fields.open')}
        </button>
      )}
    </span>
  );
}

/** What a change of an own field was, in words, from the two states `config_history` answers. */
export interface FieldState {
  labelI18n?: Record<string, string>;
  type?: string;
  options?: string[] | null;
  required?: boolean;
  defaultValue?: unknown;
  sort?: number;
  archived?: boolean;
  draft?: boolean;
}

export interface FieldChange {
  id: string;
  op: string;
  before: FieldState | null;
  after: FieldState | null;
  actor: string;
  seat: string;
  at: string;
}

type T = (key: string, params?: Record<string, string | number>) => string;

/** A default value as the field shows it. */
function valueWords(value: unknown, type: string | undefined, t: T): string {
  if (typeof value === 'boolean') return t(value ? 'customization.fields.yes' : 'customization.fields.no');
  if (type === 'money' && typeof value === 'number') return (value / 100).toFixed(2);
  return Array.isArray(value) ? value.join(', ') : String(value);
}

/** Everything that is different between two states, each in words. */
export function changeWords(before: FieldState, after: FieldState, t: T): string[] {
  const said: string[] = [];
  const name = (s: FieldState, lang: string): string => s.labelI18n?.[lang] ?? '';
  if (name(before, 'de-CH') !== name(after, 'de-CH')) said.push(t('customization.history.renamed', { from: name(before, 'de-CH'), to: name(after, 'de-CH') }));
  // An English name that only follows the German one is no change of its own.
  const follows = name(before, 'en') === name(before, 'de-CH') && name(after, 'en') === name(after, 'de-CH');
  if (name(before, 'en') !== name(after, 'en') && !follows) said.push(t('customization.history.english', { to: name(after, 'en') }));
  for (const lang of new Set([...Object.keys(before.labelI18n ?? {}), ...Object.keys(after.labelI18n ?? {})])) {
    if (lang !== 'de-CH' && lang !== 'en' && name(before, lang) !== name(after, lang)) said.push(t('customization.history.otherName', { lang, to: name(after, lang) }));
  }
  if (before.type !== after.type) said.push(t('customization.history.type', { to: t(`customization.fields.type.${after.type ?? 'text'}`) }));
  if (before.required !== after.required) said.push(t(after.required === true ? 'customization.said.required' : 'customization.said.optional'));
  const was = before.options ?? [];
  const is = after.options ?? [];
  const came = is.filter((o) => !was.includes(o));
  const gone = was.filter((o) => !is.includes(o));
  if (came.length > 0) said.push(t('customization.history.added', { values: came.join(', ') }));
  if (gone.length > 0) said.push(t('customization.history.removed', { values: gone.join(', ') }));
  if (was.filter((o) => is.includes(o)).join('\n') !== is.filter((o) => was.includes(o)).join('\n')) said.push(t('customization.history.order', { values: is.join(', ') }));
  if (JSON.stringify(before.defaultValue ?? null) !== JSON.stringify(after.defaultValue ?? null)) {
    said.push(after.defaultValue === null || after.defaultValue === undefined ? t('customization.history.noDefault') : t('customization.history.default', { to: valueWords(after.defaultValue, after.type, t) }));
  }
  if (before.sort !== after.sort) said.push(t('customization.history.moved'));
  return said;
}

/** A field that is not there yet, in words: its type, its values, whether it must be filled. */
export function newFieldWords(field: FieldState, t: T): string[] {
  return [
    t(`customization.fields.type.${field.type ?? 'text'}`),
    ...((field.options ?? []).length > 0 ? [(field.options ?? []).join(', ')] : []),
    ...(field.required === true ? [t('customization.fields.required')] : []),
    ...(field.defaultValue === null || field.defaultValue === undefined ? [] : [t('customization.history.default', { to: valueWords(field.defaultValue, field.type, t) })]),
  ];
}

export function historyOf(change: FieldChange, t: T): string {
  const { before, after } = change;
  if (before === null) return t(after?.draft === true ? 'customization.history.proposed' : 'customization.history.create');
  if (change.op === 'archive' || change.op === 'unarchive' || change.op === 'confirm') return t(`customization.history.${change.op}`);
  const said = after === null ? [] : changeWords(before, after, t);
  return said.length > 0 ? said.join(', ') : t('customization.history.update');
}

/** The day of an instant where the person sits. */
export function dayOf(at: string): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return at.slice(0, 10);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

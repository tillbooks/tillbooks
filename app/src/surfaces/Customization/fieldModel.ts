/**
 * The page «Eigene Felder» (G00 US-G00.8, option A «Zeile in der Liste»), the parts without a screen: what type a name
 * asks for, whether a name is taken, what the search finds, and one change to a field.
 *
 * The engine is the judge of every write. What stands here is said while the person types, with the engine's own spelling
 * rule (`sameName`) over the list the page has in hand.
 */
import { formDef } from '../../../../src/core/customization/forms/defs.js';
import { sameName, SHIPPED_NAMES, textNames } from '../../../../src/core/customization/fieldNames.js';
import { entityKindDef } from '../../../../src/core/customization/entities.js';
import type { FieldDefDto } from './CustomFieldRow';

/** The nine types, single-sourced in `core/customization/fields.ts` and mirrored for the picker. */
export const FIELD_TYPES = [
  'text',
  'number',
  'money',
  'date',
  'bool',
  'select',
  'multiselect',
  'contact_ref',
  'entity_ref',
] as const;

/** The engine's own caps (`MAX_LABEL_LENGTH`), so a name is stopped at the field. */
export const MAX_NAME = 200;

/** A field as `list_field_defs` with `withCounts` answers it. */
export interface CountedField extends FieldDefDto {
  /** How many records hold a value. Every number here is missing when the person does not read all records of the kind. */
  filled?: number;
  /** How many values are stored, on archived records too: while there is one the type is fixed. */
  held?: number;
  /** How many stored values hold each value of a choice, the retired ones included. */
  optionCounts?: Record<string, number>;
}

export const isChoice = (type: string): boolean => type === 'select' || type === 'multiselect';

/** The types this kind of record takes: a few kinds take fewer (`fieldTypes` in the engine's registry). */
export function typesFor(entityKind: string): readonly string[] {
  return entityKindDef(entityKind)?.fieldTypes ?? FIELD_TYPES;
}

/** The type a name asks for, a proposal until the person chooses one. The first rule that fits wins. */
const GUESSES: readonly (readonly [string, RegExp])[] = [
  ['date', /datum|termin|geburtstag|ablauf|erstkontakt|fällig|abnahme| (bis|am|seit|ab)$|\b(date|deadline|birthday|due|expiry|until|since)\b/],
  ['bool', /\?$|newsletter|gefahrgut|\b(erlaubt|nötig|aktiv|gesperrt|erwünscht|vereinbart|vorhanden|allowed|required|active|blocked|opt-in)$/],
  ['money', /limite$|betrag|budget|preis$|kosten$|umsatz$|\b(amount|price|cost|limit)$/],
  ['number', /^anzahl|menge$|mitarbeitende$|\b(monate|tage|jahre|stunden|minuten)$|%|prozent|\b(count|quantity|days|months|years|hours|percent)\b/],
  ['select', /gruppe$|klasse$|stufe$|branche$|gebiet$|region$|kategorie$|herkunft$|kanal$|priorität$|bonität$|typ$|(?<!st)art$|\b(group|class|category|region|level|channel|priority|type|industry|source)$/],
  ['contact_ref', /betreuung$|betreuer(in)?$|ansprechperson$|empfohlen von|\b(contact person|referred by|account manager)$/],
];

export function guessType(name: string, allowed: readonly string[]): string {
  const said = name.trim().toLowerCase();
  const type = said === '' ? undefined : GUESSES.find(([t, rule]) => allowed.includes(t) && rule.test(said))?.[0];
  return type ?? (allowed.includes('text') ? 'text' : (allowed[0] ?? 'text'));
}

/** What stands against a name, or null. `taken` names the field that has it, so the page can lead there. */
export type NameIssue = { kind: 'long' } | { kind: 'shipped' } | { kind: 'taken'; field: FieldDefDto };

export function nameIssue(name: string, entityKind: string, fields: readonly FieldDefDto[], own?: string): NameIssue | null {
  const said = name.trim();
  if (said === '') return null;
  if (said.length > MAX_NAME) return { kind: 'long' };
  const wanted = sameName(said);
  const taken = fields
    .filter((f) => f.fieldDefId !== own && Object.values(textNames(f.labelI18n)).some((n) => sameName(n) === wanted))
    .sort((a, b) => Number(a.archived) - Number(b.archived))[0];
  if (taken !== undefined) return { kind: 'taken', field: taken };
  const shipped = [...(formDef(entityKind)?.groups ?? []).flatMap((g) => g.fields).flatMap((f) => Object.values(f.label)), ...(SHIPPED_NAMES[entityKind] ?? [])];
  return shipped.some((n) => sameName(n) === wanted) ? { kind: 'shipped' } : null;
}

/** Values typed in one go, split at the comma the input asks for: «Gross, Mittel, Klein», each once. «A+» and «A-» are two. */
export function valuesOf(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(',')) {
    const value = raw.trim();
    if (value === '' || seen.has(sameName(value))) continue;
    seen.add(sameName(value));
    out.push(value);
  }
  return out;
}

/** The value among `there` a person would read as the typed one. */
export const sameValue = (typed: string, there: readonly string[]): string | undefined => there.find((o) => sameName(o) === sameName(typed));

/** The first values of a choice and how many more: «Grosskunde, Stammkunde +2», in at most `room` letters or one value, so that the names beside it keep one line. */
export function valuesShort(options: readonly string[], room = 28): string {
  let shown = 0;
  let length = 0;
  for (const option of options) {
    if (shown === 3 || (shown > 0 && length + option.length > room)) break;
    shown += 1;
    length += option.length + 2;
  }
  const rest = options.length - shown;
  return options.slice(0, shown).join(', ') + (rest > 0 ? ` +${rest}` : '');
}

/** One change to a field, as `update_field` takes it. */
export interface FieldPatch {
  labelI18n?: Record<string, string>;
  type?: string;
  addOptions?: string[];
  dropOptions?: string[];
  required?: boolean;
}

/** The field as it reads with the changes that are collected for «Speichern». */
export function withPatch<F extends CountedField>(field: F, patch: FieldPatch | undefined): F {
  if (patch === undefined) return field;
  const type = patch.type ?? field.type;
  const dropped = patch.dropOptions ?? [];
  const options = isChoice(type) ? [...(field.options ?? []), ...(patch.addOptions ?? [])].filter((o, i, all) => all.indexOf(o) === i && !dropped.includes(o)) : null;
  const kept = [...(field.retiredOptions ?? []), ...dropped.filter((o) => (field.optionCounts?.[o] ?? 0) > 0)].filter((o, i, all) => all.indexOf(o) === i && options?.includes(o) !== true);
  return { ...field, labelI18n: { ...field.labelI18n, ...patch.labelI18n }, type, options, ...(kept.length > 0 ? { retiredOptions: kept } : { retiredOptions: undefined }), required: patch.required ?? field.required };
}

/** Two changes as one; what is back at the stored state is no change. Undefined when nothing is left. */
export function mergePatch(field: CountedField, before: FieldPatch | undefined, next: FieldPatch): FieldPatch | undefined {
  const target = withPatch(withPatch(field, before), next);
  const patch: FieldPatch = {};
  const names = Object.entries(target.labelI18n).filter(([locale, name]) => field.labelI18n[locale] !== name);
  if (names.length > 0) patch.labelI18n = Object.fromEntries(names);
  if (target.type !== field.type) patch.type = target.type;
  if (target.required !== field.required) patch.required = target.required;
  const was = isChoice(target.type) ? (field.options ?? []) : [];
  const add = (target.options ?? []).filter((o) => !was.includes(o));
  const drop = was.filter((o) => target.options?.includes(o) !== true);
  if (add.length > 0) patch.addOptions = add;
  if (drop.length > 0) patch.dropOptions = drop;
  return Object.keys(patch).length === 0 ? undefined : patch;
}

export function patchSize(patch: FieldPatch): number {
  return Object.keys(patch.labelI18n ?? {}).length + (patch.type === undefined ? 0 : 1) + (patch.required === undefined ? 0 : 1) + (patch.addOptions?.length ?? 0) + (patch.dropOptions?.length ?? 0);
}

/**
 * The page's search: every word has to be found, in the names, the type, the values or the state («pflicht», «vorschlag»,
 * «leer»). `words` are those texts in the person's language.
 */
export function matches(query: string, words: readonly string[]): boolean {
  const all = words.map((w) => w.toLowerCase());
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter((q) => q !== '')
    .every((q) => all.some((w) => w.includes(q)));
}

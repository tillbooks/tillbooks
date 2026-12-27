/**
 * WHAT AN AGENT SEAT SEES OF A SETTLEMENT DOCUMENT IN A RECORD OF THE AGENT: the payload of a Vorschlag
 * (`list_drafted_actions`) and the arguments of a traced call (`get_agent_session`), while the company keeps payers
 * from the agent (`settlement.agent_sees_email` = `masked`, `seesPayers`).
 *
 * ONE RULE AT EVERY LEVEL: A FIELD COMES THROUGH ONLY WHEN IT IS LISTED AND ITS VALUE HAS THE FORM LISTED FOR IT. A
 * list of what to hide failed its critic (22.12.2026): the document is the producer's, the reader ignores its extra
 * fields and the draft keeps them, and any of them may name a person (`refs.customerName`, an event sent as a text, a
 * file name, a document put one level too high). So the call's own arguments, the document, its events and the parts of
 * an event each have their list; everything else is withheld and `hidden` says so. A field the format or a verb gains
 * later stays withheld until it is listed here. No OTHER verb loses anything (`asset_dispose` names its buyer in a
 * `counterpartyName` of its own).
 *
 * A document is recognised by the verb that takes it, also inside a call that names that verb (`call_tool`, a rule's
 * action), or by its schema mark. What stays readable by intent: the agent's own words (`agentReason`,
 * `idempotencyKey`), and the ids and labels an agent matches an event by (`id`, `refs` ids, `document`, `vat.code`,
 * `source`, `clearingAccount`), which the format gives no closed form.
 *
 * THE VIEW ONLY: the stored payload is never touched, an approval replays it whole.
 */

import { isDeepStrictEqual } from 'node:util';

import { PAYER_FREE_REFS } from '../settlement/entryText.js';
import { SETTLEMENT_KINDS } from '../settlement/format.js';
import { SETTLEMENT_SCHEMA_MARK, parsedText } from './tracePrivacy.js';

type Fields = Record<string, unknown>;
type Form = (v: unknown) => boolean;
type Forms = Readonly<Record<string, Form>>;

/** The verbs that take a settlement document, or the table one is made from. */
const DOCUMENT_VERBS: ReadonlySet<string> = new Set(['import_settlement', 'settlement_review', 'validate_settlement', 'settlement_from_table']);
/** How a call inside another call's arguments names its verb. */
const VERB_KEYS = ['name', 'tool', 'verb', 'action', 'actionTool'] as const;
/** Under which keys such a call sends its arguments. */
const ARGUMENT_KEYS: ReadonlySet<string> = new Set(['args', 'arguments', 'input', 'inputTemplate']);
const MAX_DEPTH = 32;

const isObject = (v: unknown): v is Fields => v !== null && typeof v === 'object' && !Array.isArray(v);
const matches = (re: RegExp): Form => (v) => typeof v === 'string' && re.test(v);
const label: Form = (v) => typeof v === 'string' || typeof v === 'number';
const flag: Form = (v) => typeof v === 'boolean';
const day = matches(/^\d{4}-\d{2}-\d{2}$/);
const instant = matches(/^\d{4}-\d{2}-\d{2}(?:T[\d:.]{1,20}(?:Z|[+-]\d{2}:?\d{2})?)?$/);
const decimal: Form = (v) => typeof v === 'number' || matches(/^-?\d{1,20}(?:\.\d{1,20})?$/)(v);
const currency = matches(/^[A-Z]{3}$/);
const verbName = matches(/^[a-z][a-z0-9_]{0,80}$/);
const each = (form: Form): Form => (v) => Array.isArray(v) && v.every(form);
const oneOf = (values: readonly unknown[]): Form => (v) => values.includes(v);

const CALL: Forms = {
  workspaceId: label, idempotencyKey: label, agentReason: label, expectReviewSha256: matches(/^[0-9a-f]{64}$/),
  system: label, processor: label, from: day, to: day, confirmEdgeDays: each(day), confirmIdChange: flag,
};
const DAY_SPAN: Forms = { first: day, last: day };
const DOCUMENT: Forms = { schema: oneOf([SETTLEMENT_SCHEMA_MARK]), generatedAt: instant, currency, clearingAccount: label };
const SOURCE: Forms = { system: label, processor: label, entity: label };
const PERIOD: Forms = { from: day, to: day };
const EVENT: Forms = { id: label, kind: oneOf(SETTLEMENT_KINDS), day, date: instant, month: matches(/^\d{4}-\d{2}$/), currency, amount: decimal, net: decimal };
const VAT: Forms = { amount: decimal, code: label, rate: decimal };
const NUMBERED: Forms = { type: label, number: label };
const REFS: Forms = Object.fromEntries(PAYER_FREE_REFS.map((k) => [k, label]));

/** What the trace already withheld when it stored the call: nothing is left to hide, and its size stays true. */
function isMarker(v: unknown): boolean {
  return isDeepStrictEqual(v, { redacted: true }) || isDeepStrictEqual(v, { omitted: true, reason: 'nested too deep' }) || (isObject(v) && isDeepStrictEqual(v, { omitted: true, bytes: v['bytes'] }) && typeof v['bytes'] === 'number');
}

function withheld(v: unknown): unknown {
  if (v === null || v === undefined || isMarker(v)) return v;
  return { omitted: true, bytes: Buffer.byteLength(typeof v === 'string' ? v : (JSON.stringify(v) ?? ''), 'utf8') };
}

/** The listed fields whose value has its form (or is null); anything else is left out. */
function listed(source: Fields, forms: Forms): Fields {
  return Object.fromEntries(Object.entries(source).filter(([k, v]) => Object.hasOwn(forms, k) && (v === null || (forms[k] as Form)(v))));
}

/** One nested object of the format: its listed fields; null as null; any other value is left out. */
function part(source: Fields, key: string, forms: Forms): Fields {
  const v = source[key];
  if (v === null) return { [key]: null };
  return isObject(v) ? { [key]: listed(v, forms) } : {};
}

function eventView(event: unknown): unknown {
  if (!isObject(event) || isMarker(event)) return withheld(event);
  return { ...listed(event, EVENT), ...part(event, 'vat', VAT), ...part(event, 'document', NUMBERED), ...part(event, 'refs', REFS) };
}

function documentView(document: unknown): unknown {
  if (!isObject(document) || isMarker(document)) return withheld(document);
  const events = document['events'];
  return {
    ...listed(document, DOCUMENT),
    ...part(document, 'source', SOURCE),
    ...part(document, 'period', PERIOD),
    ...(events === undefined ? {} : { events: Array.isArray(events) ? events.map(eventView) : withheld(events) }),
  };
}

/** A Beleg that travels with the import: which document it belongs to, never its name or its bytes. */
const attachmentView = (a: unknown): unknown => (isObject(a) && !isMarker(a) ? { ...listed(a, { documentNumber: label }), omitted: true } : withheld(a));

/** The arguments of a verb that takes a document. A field that is not listed is named and its value withheld. */
function documentCallView(args: Fields): Fields {
  return mapFields(args, (k, v) => {
    if (k === 'settlement') return documentView(v);
    if (k === 'attachments' && Array.isArray(v)) return v.map(attachmentView);
    if (k === 'fileDays' && isObject(v) && !isMarker(v)) return listed(v, DAY_SPAN);
    return Object.hasOwn(CALL, k) && (CALL[k] as Form)(v) ? v : withheld(v);
  });
}

/**
 * A call that names a document verb AND carries arguments: an object or a list, or a text under a key that holds
 * arguments. A verb that only asks about another one (`explain_member_access { action, capability }`) is none.
 */
function isDocumentCall(source: Fields): boolean {
  if (!VERB_KEYS.some((k) => typeof source[k] === 'string' && DOCUMENT_VERBS.has(source[k] as string))) return false;
  return Object.entries(source).some(([k, v]) => (v !== null && typeof v === 'object') || (typeof v === 'string' && ARGUMENT_KEYS.has(k)));
}

/** Such a call: the verb and the agent's own words, then the arguments. */
function nestedCallView(call: Fields, depth: number): Fields {
  return mapFields(call, (k, v) => {
    if ((VERB_KEYS as readonly string[]).includes(k) && verbName(v)) return v;
    if (typeof v === 'string') return Object.hasOwn(CALL, k) && (CALL[k] as Form)(v) ? v : withheld(v);
    return nestedArgsView(v, depth + 1);
  });
}

function nestedArgsView(value: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH || typeof value === 'string') return withheld(value);
  if (Array.isArray(value)) return value.map((v) => nestedArgsView(v, depth + 1));
  if (!isObject(value) || isMarker(value)) return value;
  return value['schema'] === SETTLEMENT_SCHEMA_MARK ? documentView(value) : documentCallView(value);
}

/** Whether a text holds a settlement document at any depth, texts inside it parsed (true past the bound). */
function holdsDocument(value: unknown, depth: number): boolean {
  if (depth > MAX_DEPTH) return true;
  if (typeof value === 'string') {
    const parsed = parsedText(value);
    return parsed !== null && holdsDocument(parsed.value, depth + 1);
  }
  if (Array.isArray(value)) return value.some((v) => holdsDocument(v, depth + 1));
  if (!isObject(value)) return false;
  return value['schema'] === SETTLEMENT_SCHEMA_MARK || Object.values(value).some((v) => holdsDocument(v, depth + 1));
}

/** Anything else: as it stands, down to where a document or a call that takes one begins. */
function otherView(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return holdsDocument(value, depth) ? withheld(value) : value;
  if (value === null || typeof value !== 'object') return value;
  if (depth > MAX_DEPTH) return withheld(value);
  if (Array.isArray(value)) return value.map((v) => otherView(v, depth + 1));
  const source = value as Fields;
  if (source['schema'] === SETTLEMENT_SCHEMA_MARK) return documentView(source);
  if (isDocumentCall(source)) return nestedCallView(source, depth);
  return mapFields(source, (_k, v) => otherView(v, depth + 1));
}

function mapFields(source: Fields, view: (key: string, value: unknown) => unknown): Fields {
  const out: Fields = {};
  // defineProperty: a parsed `__proto__` key stays an ordinary own key, never the object's prototype.
  for (const [k, v] of Object.entries(source)) Object.defineProperty(out, k, { value: view(k, v), enumerable: true, writable: true, configurable: true });
  return out;
}

/** The arguments of `verb` for a reader who may not see payers; `hidden` when anything was withheld. */
export function withoutPayers(verb: string, args: Fields): { args: Fields; hidden: boolean } {
  if (isMarker(args)) return { args, hidden: false };
  const view = (DOCUMENT_VERBS.has(verb) ? documentCallView(args) : otherView(args, 0)) as Fields;
  return { args: view, hidden: !isDeepStrictEqual(view, args) };
}

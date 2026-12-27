/**
 * What the revDSG erasure (US-C00.6, US-C00.9) takes away of D343: every word somebody typed about a customer beside a
 * block, a pause, a limit or a document made anyway. The figures, the days and who decided stay.
 *
 * Such a sentence usually names nobody («Lebt in Trennung»), so the sweeps for the person's name and address never find
 * its copies. First every field that carries a reason about the person is blanked and its sentences remembered. Then THE
 * SENTENCE DECIDES, NOT THE ROW: one that was typed about this person alone goes from every remark and every stored copy of
 * the book, whatever the row is about, so a record TILL cannot place never keeps it. One that says nothing about whom it
 * was typed for (it stands in a reason about somebody else too, or has fewer than four words) goes unless the row is known
 * to be another customer's. What a book, a document or an append-only history keeps is counted and said.
 */
import { CASE_ACTS, CASE_CODED_PARTS, CASE_TYPED_PARTS, CASE_WORDS } from '../debtors/caseCalls.js';
import type { CaseTexts } from '../debtors/caseTexts.js';
import { backfillDraftingCall, isIdShaped, redactPersonalJson } from '../agent/trace.js';
import type { WorkspaceContext } from '../context.js';
import { CUSTOMER_RECORDS, customerOfRecord, recordsEverOf } from './customerRecordWas.js';
import { COMMON_BELOW, likeOf, openingOf, says, saysStart, sentencesOf, withoutSentences, wordCount } from './typedWords.js';
import { leftReasonOf, textColumnsOf } from './typedWordsColumns.js';
import type { LeftReason } from './typedWordsColumns.js';

const REASON_FIELDS: ReadonlySet<string> = new Set(['blockReason', 'block_reason', 'remark', 'overrideReason', ...CASE_WORDS]);
const LETTER_FIELDS: ReadonlySet<string> = new Set(['letterText', 'letter_text']);
/** Longer text is no id: it is not looked up. */
const ID_MAX = 100;
/**
 * `reason` and `note` mean many things in this book. They are the customer's in the answers and calls of these acts: D343 and,
 * beside an invoice or a reminder, D344 (`../debtors/caseCalls.ts`).
 */
const TYPED_ACTS: ReadonlySet<string> = new Set(['contacts_set_standing', 'contacts_set_credit_limit', 'contacts_decide_credit_limit', 'contacts_standing', 'dunning_fee_reverse', ...CASE_ACTS]);
/** Typed once for a whole reminder run: about everybody who is or ever was on it. */
const RUN_FIELDS: ReadonlySet<string> = new Set(['overrideReason', 'override_reason', 'netCreditsOverride']);
/** `reason` in a call or answer that names a run and nobody on it: why its fee was taken back. */
const isRunReason = (key: string, o: Record<string, unknown>): boolean =>
  (key === 'reason' || key === 'agentReason') && typeof o['runId'] === 'string' && o['debtorId'] === undefined && o['documentId'] === undefined;

interface StoredRows {
  readonly table: string;
  /** The column that names the act. */
  readonly act: string;
  /** The JSON columns that say whom the row is about, the call before its answer. */
  readonly names: readonly string[];
  /** Columns or expressions in which an id can stand beside them, alone or among words. */
  readonly beside: readonly string[];
  /** Every column a person's or an agent's words can stand in, with the moments they can have been written at. */
  readonly texts: Readonly<Record<string, readonly string[]>>;
}
/**
 * Every table that keeps a call, its answer or what was said about it. Other tables are told by the ids in their columns;
 * which columns are searched at all stands in `typedWordsColumns.ts`.
 */
export const STORED_ROWS: readonly StoredRows[] = [
  // What was said in an agent's session. It has no act and no field: only an id or the name in the text tells whose it is.
  { table: 'agent_turn', act: 'role', names: [], beside: ['text'], texts: { text: ['at'] } },
  { table: 'idempotency', act: 'verb', names: ['result_json'], beside: [], texts: { result_json: ['created_at'] } },
  { table: 'agent_call', act: 'verb', names: ['args_json'], beside: ['entity_ref', 'agent_action_id'], texts: { args_json: ['at'] } },
  {
    table: 'agent_action',
    act: 'action_tool',
    names: ['payload_json', 'result_json', 'pin_json'],
    beside: [],
    texts: {
      payload_json: ['created_at'],
      pin_json: ['created_at'],
      result_json: ['COALESCE(resolved_at, created_at)'],
      // About the draft as it was made, said when it was decided.
      reject_reason: ['created_at', 'COALESCE(resolved_at, created_at)'],
      history_json: ['created_at', 'COALESCE(resolved_at, created_at)'],
    },
  },
  {
    table: 'automation_run',
    act: 'action_tool',
    names: ['action_input'],
    // The occurrence is `<event>:<entity id>[:<caller key>]` (fire.ts `occurrenceKey`); the key is free text and says nothing.
    beside: ["substr(event_ref, length(trigger_event) + 2, instr(substr(event_ref, length(trigger_event) + 2) || ':', ':') - 1)"],
    texts: { action_input: ['started_at'] },
  },
];

const withReason = (column: string): string => `(${column} LIKE '%reason%' OR ${column} LIKE '%note"%' OR ${column} LIKE '%"remark"%' OR ${column} LIKE '%etter%ext"%')`;

const names = (value: unknown, ids: ReadonlySet<string>): boolean =>
  typeof value === 'string' ? ids.has(value) : value !== null && typeof value === 'object' && Object.values(value).some((v) => names(v, ids));

type Whose = 'person' | 'other' | null;
/** Whose a contact id or a record is; null: neither. */
type Teller = (id: string) => Whose;

const either = (found: readonly Whose[]): Whose => (found.includes('person') ? 'person' : found.includes('other') ? 'other' : null);
/** What `tell` says of the ids in `value`: under `contactId` only, or under any key; `deep` looks below too, else
 * a list of ids is all that is looked into. */
function told(value: unknown, tell: Teller, only: 'contactId' | 'any', deep: boolean, key = ''): Whose {
  if (typeof value === 'string') return only === 'any' || key === 'contactId' || key === 'contact_id' ? tell(value) : null;
  if (value === null || typeof value !== 'object') return null;
  const list = Array.isArray(value);
  return either(
    Object.entries(value).map(([k, v]) => (typeof v === 'string' || deep || (!list && Array.isArray(v)) ? told(v, tell, only, deep, list ? key : k) : null)),
  );
}
/**
 * Whom what is typed in `o` is about: the customer it names itself, then the one named below it (a call that gives a
 * draft to another customer names the new one there, and the reason is about them), then whose record it names. Nothing
 * of the kind: what stands around `o` decides. Two customers side by side count as the person's.
 */
const whoseIn = (o: Record<string, unknown>, tell: Teller, around: Whose): Whose =>
  told(o, tell, 'contactId', false) ?? told(o, tell, 'contactId', true) ?? told(o, tell, 'any', false) ?? told(o, tell, 'any', true) ?? around;

/** A finding (`customer_blocked`), a block or a waiting limit inside any answer, whatever act gave it. */
const isStanding = (o: Record<string, unknown>): boolean =>
  (typeof o['code'] === 'string' && o['code'].startsWith('customer_')) || 'scope' in o || 'askedBy' in o;

/** A field of `o` that carries a reason somebody typed about a customer. A refusal answers `reason` as a code. */
const isTyped = (key: string, here: boolean, o: Record<string, unknown>): boolean =>
  REASON_FIELDS.has(key) || (here && (key === 'note' || key === 'agentReason' || (key === 'reason' && o['ok'] !== false)));
/** A reason of any other act (an order held or cancelled, a deal lost, a draft turned down). In another customer's row it stays, and is said. */
const isAnyReason = (field: string): boolean => /reason$/i.test(field) && field !== 'agentReason';
/** Whether `reason` and `note` in `o` are a customer's. A dispatcher (`call_tool`, `explain_permission`) names the act beside its arguments. */
const namesStandingAct = (o: Record<string, unknown>): boolean => Object.values(o).some((v) => typeof v === 'string' && TYPED_ACTS.has(v));

/** `theirs`: about a reminder run the person is or was on. `unmade`: a call for a run that made none, so it may be about anybody. */
type OfRun = 'theirs' | 'unmade' | undefined;
type RunTeller = (s: StoredRows, row: Row) => OfRun;

interface Sweep {
  readonly ofTypedAct: boolean;
  readonly ofRun: OfRun;
  readonly blank: string;
  readonly tell: Teller;
  readonly found: Set<string>;
  /** The same for the text of a letter, which can repeat what every letter says, and for a reason that may be about anybody. */
  readonly letters: Set<string>;
  /** A reason that was left because the row is another customer's today. */
  readonly leave: (text: string) => void;
}
/** What holds below the field `key`: some parts of an answer hold typed reasons whatever act gave it, some hold codes. */
const below = <S extends Pick<Sweep, 'ofTypedAct' | 'ofRun'>>(sweep: S, key: string): S => {
  const ofTypedAct = CASE_TYPED_PARTS.has(key) || (sweep.ofTypedAct && !CASE_CODED_PARTS.has(key));
  return ofTypedAct === sweep.ofTypedAct ? sweep : { ...sweep, ofTypedAct };
};
const whoseField = (key: string, o: Record<string, unknown>, whose: Whose, { ofRun }: Pick<Sweep, 'ofRun'>): Whose => (ofRun !== undefined && (RUN_FIELDS.has(key) || isRunReason(key, o)) ? 'person' : whose);

function blanked(value: unknown, sweep: Omit<Sweep, 'leave'>, around: Whose = null): unknown {
  if (Array.isArray(value)) return value.map((v) => blanked(v, sweep, around));
  if (value === null || typeof value !== 'object') return value;
  const o = value as Record<string, unknown>;
  const whose = whoseIn(o, sweep.tell, around);
  if (!sweep.ofTypedAct && namesStandingAct(o)) sweep = { ...sweep, ofTypedAct: true };
  const here = sweep.ofTypedAct || isStanding(o);
  return Object.fromEntries(
    Object.entries(o).map(([key, v]) => {
      const about = whoseField(key, o, whose, sweep);
      if (!isTyped(key, here, o) || typeof v !== 'string' || v === '' || v === sweep.blank || about !== 'person') return [key, blanked(v, below(sweep, key), about)];
      (LETTER_FIELDS.has(key) || sweep.ofRun === 'unmade' ? sweep.letters : sweep.found).add(v.trim());
      return [key, sweep.blank];
    }),
  );
}

/**
 * The sentences out of every text below `value`. One thing stays: a reason in what is another customer's. It is that
 * customer's own, or the record changed hands after it was typed: nobody can tell, so it is left and told to `leave`.
 */
function without(value: unknown, sentences: readonly string[], sweep: Omit<Sweep, 'found' | 'letters'>, around: Whose): unknown {
  if (typeof value === 'string') return withoutSentences(value, sentences, sweep.blank);
  if (Array.isArray(value)) return value.map((v) => without(v, sentences, sweep, around));
  if (value === null || typeof value !== 'object') return value;
  const o = value as Record<string, unknown>;
  const whose = whoseIn(o, sweep.tell, around);
  if (!sweep.ofTypedAct && namesStandingAct(o)) sweep = { ...sweep, ofTypedAct: true };
  const here = sweep.ofTypedAct || isStanding(o);
  return Object.fromEntries(
    Object.entries(o).map(([key, v]) => {
      const about = whoseField(key, o, whose, sweep);
      const theirs = typeof v === 'string' && about === 'other' && (isTyped(key, here, o) || isAnyReason(key));
      if (!theirs) return [key, without(v, sentences, below(sweep, key), about)];
      sweep.leave(v);
      return [key, v];
    }),
  );
}

/** The record or list in a stored text; undefined: prose. */
function parsed(text: string | null): object | undefined {
  try {
    const value: unknown = JSON.parse(text ?? '');
    return value !== null && typeof value === 'object' ? value : undefined;
  } catch {
    return undefined;
  }
}

const NOTHING: CaseTexts = { reasons: [], letters: [] };
/** What else the erasure knows to be the person's. */
interface AlsoTheirs {
  /** Records that never change hands: a counter sale, its receipt, an amount held back on an issued invoice. */
  readonly ids: readonly string[];
  /** Names long enough to mean them alone. */
  readonly names: readonly string[];
  /** Reminder runs they are or ever were on, with others. */
  readonly runs: ReadonlySet<string>;
  /** Every run and the proposals that made one; undefined where no run could be about them. */
  readonly allRuns?: ReadonlySet<string> | undefined;
  /** What stands beside their invoices and reminders, and beside everybody else's. */
  readonly beside: CaseTexts;
  readonly besideOthers: () => CaseTexts;
}

/** A place that keeps sentences typed about the erased person, with the reason. Never the words. */
export interface WordsLeft {
  readonly table: string;
  readonly columns: readonly string[];
  readonly rows: number;
  readonly reason: LeftReason;
}

/** Records that say whom a remark beside them is about, by the column that names the customer or a record of the customer. */
const OF_CUSTOMER = ['contact_id', 'counterparty_id', 'debtor_id'];
const OF_RECORD = ['document_id', 'sales_order_id', 'project_id'];
/** These name a customer too, but do not say whom a sentence is about. */
const SAY_NOBODY = /^(item|account|bank_|stored_file|file_|agent_|automation_)/;

/** Whose an id is, asked at the moment the text beside it was written. */
function tellersOf(ctx: WorkspaceContext, identity: readonly string[], theirs: ReadonlySet<string>): (at: string) => Teller {
  const db = ctx.store.db;
  const persons = new Set(identity);
  const drafts = new Set<string>();
  const draft = db.prepare('SELECT payload_json, result_json, created_at AS at FROM agent_action WHERE workspace_id = ? AND id = ?');
  const heldBack = db.prepare('SELECT document_id AS id FROM invoice_held_back WHERE workspace_id = ? AND held_back_id = ? LIMIT 1');
  const allocated = db.prepare("SELECT target_id AS id FROM payment_allocation WHERE workspace_id = ? AND id = ?");
  const isContact = db.prepare('SELECT 1 AS yes FROM contact WHERE workspace_id = ? AND id = ?');
  const hanging = textColumnsOf(ctx)
    .filter(({ table, all }) => all.includes('id') && !SAY_NOBODY.test(table))
    .map(({ table, all }) => ({ table, links: [...OF_CUSTOMER, ...OF_RECORD].filter((c) => all.includes(c)) }))
    .filter(({ links }) => links.length > 0)
    .map(({ table, links }) => db.prepare(`SELECT ${links.join(', ')} FROM ${table} WHERE workspace_id = ? AND id = ?`));
  const ofCustomer = (customer: string): Whose => (persons.has(customer) ? 'person' : 'other');
  const ofRecord = (id: string, at: string): Whose => {
    if (theirs.has(id)) return 'person';
    const customer = isContact.get(ctx.workspaceId, id) !== undefined ? id : customerOfRecord(ctx, id, at);
    return customer === undefined || customer === null ? null : ofCustomer(customer);
  };
  const whoseAt = (id: string, at: string): Whose => {
    if (id.length > ID_MAX || /\s/.test(id)) return null;
    const known = ofRecord(id, at);
    if (known !== null) return known;
    const row = drafts.has(id) ? undefined : (draft.get(ctx.workspaceId, id) as { payload_json: string; result_json: string | null; at: string } | undefined);
    if (row !== undefined) {
      drafts.add(id); // A draft that names itself asks once.
      const whose = either([row.payload_json, row.result_json].map((text) => told(parsed(text), tellAt(row.at), 'any', true)));
      drafts.delete(id);
      return whose;
    }
    // One step further and no more: a payment, a delivery note, hours or a deal, and the customer or the record it names.
    if (!isIdShaped(id)) return null;
    const beside = heldBack.get(ctx.workspaceId, id) as { id: string } | undefined;
    if (beside !== undefined) return ofRecord(beside.id, at);
    // What a payment settled: an invoice, a bill, or the fee of a reminder, which hangs on the customer one step further.
    const settled = allocated.get(ctx.workspaceId, id) as { id: string } | undefined;
    if (settled !== undefined) return whoseAt(settled.id, at);
    for (const q of hanging) {
      const found = q.get(ctx.workspaceId, id) as Record<string, string | null> | undefined;
      if (found !== undefined) return either(Object.values(found).map((v) => (v === null ? null : ofRecord(v, at))));
    }
    return null;
  };
  const tellers = new Map<string, Teller>();
  const tellAt = (at: string): Teller => {
    const known = tellers.get(at);
    if (known !== undefined) return known;
    const asked = new Map<string, Whose>();
    const tell: Teller = (id) => {
      if (!asked.has(id)) asked.set(id, whoseAt(id, at));
      return asked.get(id) as Whose;
    };
    tellers.set(at, tell);
    return tell;
  };
  return tellAt;
}

type Row = Record<string, string | null> & { row: number };

/**
 * The rows of `table` in which one of `columns` can hold one of `likes`, one after the other: a big book is never in memory
 * as a whole. In portions: SQLite takes at most 1000 terms in one OR.
 */
function* rowsHolding(ctx: WorkspaceContext, table: string, columns: readonly string[], likes: readonly string[], more: readonly string[] = [], ofCompany = 'workspace_id = ?'): Generator<Row> {
  const terms = columns.flatMap((column) => likes.map((like) => ({ column, like })));
  const ids = new Set<number>();
  for (let i = 0; i < terms.length; i += 400) {
    const portion = terms.slice(i, i + 400);
    const found = ctx.store.db.prepare(`SELECT rowid AS row FROM ${table} WHERE ${ofCompany} AND (${portion.map((t) => `${t.column} LIKE ?`).join(' OR ')})`);
    for (const { row } of found.all(ctx.workspaceId, ...portion.map((t) => t.like)) as { row: number }[]) ids.add(row);
  }
  if (ids.size === 0) return;
  const one = ctx.store.db.prepare(`SELECT ${['rowid AS row', '*', ...more].join(', ')} FROM ${table} WHERE ${ofCompany} AND rowid = ?`);
  for (const id of ids) yield one.get(ctx.workspaceId, id) as Row;
}

/** What a stored row adds to its columns: the ids beside, and the moments its texts can have been written at. */
const moreOf = (s: StoredRows): string[] => [
  ...s.beside.map((b, i) => `${b} AS beside${i}`),
  ...[...new Set(Object.values(s.texts).flat())].map((t, i) => `${t} AS moment${i}`),
  `${s.act} AS act`,
];
const momentOf = (s: StoredRows, row: Row, time: string): string => row[`moment${[...new Set(Object.values(s.texts).flat())].indexOf(time)}`] as string;
const recordsOf = (s: StoredRows, row: Row): Record<string, unknown>[] =>
  s.names.map((c) => parsed(row[c] ?? null)).filter((v): v is Record<string, unknown> => v !== undefined);
const idsBeside = (s: StoredRows, row: Row): string[] =>
  s.beside.flatMap((_, i) => {
    const text = row[`beside${i}`] ?? '';
    return /\s/.test(text) ? (text.match(/[\p{L}\p{N}_-]+/gu) ?? []).filter(isIdShaped) : (text.match(/[\p{L}\p{N}_-]+/gu) ?? []);
  });
/** Whom a stored row is about where a text in it does not say so itself. */
const around = (s: StoredRows, row: Row, tell: Teller): Whose =>
  recordsOf(s, row).reduce<Whose>((known, o) => known ?? whoseIn(o, tell, null), null) ?? either(idsBeside(s, row).map(tell));

const isRunAct = (act: unknown): boolean => typeof act === 'string' && (act.endsWith('dunning_run') || act === 'dunning_fee_reverse');
/**
 * How a stored row is about a reminder run, in this order: it names a run of the person; it names another run or another
 * customer; it is a call for a run and names nobody, so its reason may be about anybody. Asked once per row.
 */
function runTeller(ids: ReadonlySet<string>, { runs, allRuns }: Pick<AlsoTheirs, 'runs' | 'allRuns'>, tellAt: (at: string) => Teller): RunTeller {
  const known = new Map<string, OfRun>();
  const ask = (s: StoredRows, row: Row): OfRun => {
    const records = recordsOf(s, row);
    const namesAny = (of: ReadonlySet<string>): boolean => records.some((o) => names(o, of)) || [...idsBeside(s, row), row['id'] ?? ''].some((id) => of.has(id));
    // A run that left everybody out names them and has no id.
    if (namesAny(runs) || (runs.size > 0 && (row['act'] ?? '').endsWith('dunning_run') && records.some((o) => names(o, ids)))) return 'theirs';
    // An automation's own call repeats what its rule says for every run.
    if (allRuns === undefined || s.table === 'automation_run' || !(isRunAct(row['act']) || records.some((o) => Object.values(o).some(isRunAct)))) return undefined;
    return namesAny(allRuns) || around(s, row, tellAt(momentOf(s, row, (Object.values(s.texts)[0] as readonly string[])[0] as string))) !== null ? undefined : 'unmade';
  };
  return (s, row) => {
    if (runs.size === 0 && allRuns === undefined) return undefined;
    const key = `${s.table} ${row.row}`;
    if (!known.has(key)) known.set(key, ask(s, row));
    return known.get(key);
  };
}

/** Every id a row of any other table carries: alone in a column, in a stored record, or in a text. The caller's own keys say nothing. */
function idsIn(row: Row, tell: Teller): Whose {
  return either(
    Object.entries(row).map(([column, value]) => {
      if (typeof value !== 'string' || /(^|_)key$/.test(column)) return null;
      const record = parsed(value);
      if (record !== undefined) return told(record, tell, 'any', true);
      return /\s/.test(value) ? either((value.match(/[\p{L}\p{N}_-]+/gu) ?? []).filter(isIdShaped).map(tell)) : tell(value);
    }),
  );
}

/** Why a person turned down the proposal of an act whose words are about a customer, and whom that proposal is about. */
function* turnedDown(ctx: WorkspaceContext, runOf: RunTeller, tellAt: (at: string) => Teller): Generator<{ row: Row; whose: Whose; ofRun: OfRun }> {
  const s = STORED_ROWS.find(({ table }) => table === 'agent_action') as StoredRows;
  // One that was closed by the book itself carries a code.
  const rows = ctx.store.db.prepare(`SELECT rowid AS row, *, ${moreOf(s).join(', ')} FROM agent_action WHERE workspace_id = ? AND reject_reason IS NOT NULL AND closure_kind IS NULL`).all(ctx.workspaceId) as Row[];
  for (const row of rows) {
    const ofRun = runOf(s, row);
    if (ofRun === undefined && !TYPED_ACTS.has(row['act'] ?? '') && !recordsOf(s, row).some(namesStandingAct)) continue;
    // The customer the proposal names comes before the run it stands in.
    const whose = told(parsed(row['payload_json'] ?? null), tellAt(momentOf(s, row, 'created_at')), 'any', true);
    yield { row, whose, ofRun: whose === null ? ofRun : undefined };
  }
}

/** Every reason typed about somebody else in a stored call or answer. */
function othersReasons(value: unknown, sweep: Omit<Sweep, 'found' | 'letters' | 'leave'>, whose: Whose, add: (text: string) => void): void {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) return value.forEach((v) => othersReasons(v, sweep, whose, add));
  const o = value as Record<string, unknown>;
  const here = sweep.ofTypedAct || namesStandingAct(o);
  const mine = whoseIn(o, sweep.tell, whose);
  for (const [key, v] of Object.entries(o)) {
    const about = whoseField(key, o, mine, sweep);
    if (typeof v === 'string') {
      if (about === 'other' && isTyped(key, here || isStanding(o), o)) add(v);
    } else othersReasons(v, below({ ...sweep, ofTypedAct: here }, key), about, add);
  }
}

const REASON_COLUMNS = [['contact_standing', ['block_reason', 'remark']], ['contact_limit_change', ['reason', 'note']], ['customer_override', ['reason']]] as const;

/** Blank the words and take their copies away; the answer counts what stays when it is asked, at the end of the erasure. It runs before the names are swept: a row can be told by a name alone. */
export function eraseStandingText(ctx: WorkspaceContext, identity: readonly string[], blank: string, also: AlsoTheirs = { ids: [], names: [], runs: new Set(), beside: NOTHING, besideOthers: () => NOTHING }): () => WordsLeft[] {
  if (identity.length === 0) return () => [];
  const db = ctx.store.db;
  const marks = identity.map(() => '?').join(', ');
  const found = new Set<string>();
  for (const [table, columns] of REASON_COLUMNS) {
    for (const row of db.prepare(`SELECT ${columns.join(', ')} FROM ${table} WHERE workspace_id = ? AND contact_id IN (${marks})`).all(ctx.workspaceId, ...identity) as Record<string, string | null>[]) {
      for (const text of Object.values(row)) if (text !== null && text !== blank) found.add(text.trim());
    }
  }
  const letters = new Set<string>();
  for (const text of also.beside.reasons) if (text !== blank) found.add(text.trim());
  for (const text of also.beside.letters) letters.add(text.trim());
  const run = (sql: string, ...values: unknown[]) => db.prepare(`${sql} WHERE workspace_id = ? AND contact_id IN (${marks})`).run(...values, ctx.workspaceId, ...identity);
  run('UPDATE contact_standing SET block_reason = CASE WHEN block_reason IS NULL THEN NULL ELSE ? END, remark = NULL', blank);
  run('UPDATE contact_limit_change SET reason = NULL, note = NULL');
  run('UPDATE customer_override SET reason = ?', blank);

  const everTheirs = recordsEverOf(ctx, identity);
  const ids = new Set([...identity, ...also.ids, ...everTheirs]);
  // A Vorschlag about the person: a call that decides it names nothing else.
  for (const row of db.prepare('SELECT id, payload_json, result_json FROM agent_action WHERE workspace_id = ? ORDER BY rowid').all(ctx.workspaceId) as { id: string; payload_json: string; result_json: string | null }[]) {
    if ([row.payload_json, row.result_json].some((text) => names(parsed(text), ids))) ids.add(row.id);
  }
  const tellAt = tellersOf(ctx, identity, new Set(also.ids));
  const runOf = runTeller(ids, also, tellAt);
  const write = writerOf(ctx);

  // First the fields that carry a reason about the person.
  for (const s of STORED_ROWS) {
    for (const column of s.names) {
      for (const row of db.prepare(`SELECT rowid AS row, *, ${moreOf(s).join(', ')} FROM ${s.table} WHERE workspace_id = ? AND ${withReason(column)}`).all(ctx.workspaceId) as Row[]) {
        const value = parsed(row[column] ?? null);
        const ofRun = runOf(s, row);
        if (value === undefined || !(ofRun !== undefined || recordsOf(s, row).some((o) => names(o, ids)) || idsBeside(s, row).some((id) => ids.has(id)))) continue;
        const tell = tellAt(momentOf(s, row, (s.texts[column] as readonly string[])[0] as string));
        write(s.table, column, row, JSON.stringify(value), JSON.stringify(blanked(value, { ofTypedAct: TYPED_ACTS.has(row['act'] as string), ofRun, blank, tell, found, letters }, around(s, row, tell))));
      }
    }
  }
  for (const { row, whose, ofRun } of turnedDown(ctx, runOf, tellAt)) {
    if (whose !== 'person' && ofRun === undefined) continue;
    (ofRun === undefined ? found : letters).add((row['reject_reason'] as string).trim());
    write('agent_action', 'reject_reason', row, row['reject_reason'] as string, blank);
  }
  const left = sweepSentences(ctx, { sentences: sentencesToFind(ctx, new Set([...found, ...letters])), letters, identity, blank, names: also.names, tellAt, write, runOf, also, everTheirs });
  // The last act: until here the book had to know whose the records were.
  run('DELETE FROM customer_record_was');
  return left;
}

type Writer = (table: string, column: string, row: Row, before: string, next: string) => boolean;

/**
 * One cell at a time, so that a table which refuses the change (an append-only history, a posted row) keeps just that cell
 * and says so (`false`). Any other failure fails the whole erasure. A waiting Vorschlag that lost a word of what it would
 * write is void: nobody may approve it into a new record with a hole in it.
 */
function writerOf(ctx: WorkspaceContext): Writer {
  const db = ctx.store.db;
  const withoutNote = (json: string): string => JSON.stringify(parsed(json) ?? json, (key, v) => (key === 'agentReason' ? undefined : (v as unknown)));
  const updates = new Map<string, { run: (...values: unknown[]) => unknown }>();
  const updateOf = (table: string, column: string): { run: (...values: unknown[]) => unknown } => {
    const key = `${table}.${column}`;
    const known = updates.get(key) ?? db.prepare(`UPDATE ${table} SET ${column} = ? WHERE workspace_id = ? AND rowid = ?`);
    updates.set(key, known);
    return known;
  };
  return (table, column, row, before, next) => {
    if (next === before) return true;
    try {
      updateOf(table, column).run(next, ctx.workspaceId, row.row);
    } catch (e) {
      if ((e as { code?: unknown }).code === 'SQLITE_CONSTRAINT_TRIGGER') return false;
      throw e;
    }
    if (table === 'agent_action' && column === 'payload_json' && row['status'] === 'pending' && row['committed_at'] === null && withoutNote(before) !== withoutNote(next)) {
      db.prepare("UPDATE agent_action SET status = 'stale', resolved_at = ?, resolved_by = ? WHERE workspace_id = ? AND rowid = ? AND status = 'pending'").run(ctx.clock.now(), ctx.actor, ctx.workspaceId, row.row);
      backfillDraftingCall(ctx, row['id'] as string, undefined);
    }
    // A run that got stuck could be sent again, with the hole in it.
    if (table === 'automation_run' && row['status'] === 'running') {
      db.prepare("UPDATE automation_run SET status = 'failed', error_code = 'words_erased', finished_at = ? WHERE workspace_id = ? AND rowid = ? AND status = 'running'").run(ctx.clock.now(), ctx.workspaceId, row.row);
    }
    return true;
  };
}

/** The sentences of what was typed. One that is a name in the book, letter for letter, is no sentence. */
function sentencesToFind(ctx: WorkspaceContext, found: ReadonlySet<string>): string[] {
  const isName = ctx.store.db.prepare(
    `SELECT EXISTS (SELECT 1 FROM contact WHERE workspace_id = @ws AND name = @text COLLATE NOCASE)
         OR EXISTS (SELECT 1 FROM account WHERE workspace_id = @ws AND name = @text COLLATE NOCASE)
         OR EXISTS (SELECT 1 FROM item WHERE workspace_id = @ws AND name = @text COLLATE NOCASE) AS yes`,
  );
  return [...new Set([...found].flatMap(sentencesOf))].filter((text) => (isName.get({ ws: ctx.workspaceId, text }) as { yes: number }).yes === 0);
}

interface Search {
  readonly sentences: readonly string[];
  readonly identity: readonly string[];
  readonly blank: string;
  readonly names: readonly string[];
  readonly tellAt: (at: string) => Teller;
  readonly write: Writer;
  readonly letters: ReadonlySet<string>;
  readonly runOf: RunTeller;
  readonly also: AlsoTheirs;
  /** Records that are or ever were the person's. */
  readonly everTheirs: ReadonlySet<string>;
}

/** The sentences that somebody typed about another customer too, or wrote in a letter: they stay in another customer's row. */
function alsoAboutOthers(ctx: WorkspaceContext, { sentences, letters, identity, blank, tellAt, runOf, also }: Search): Set<string> {
  const out = new Set<string>();
  const likes = [...new Set(sentences.map(likeOf))];
  const add = (text: string): void => {
    for (const s of sentences) if (!out.has(s) && says(text, s)) out.add(s);
  };
  const others = also.besideOthers();
  for (const text of [...letters, ...others.reasons, ...others.letters]) add(text);
  for (const [table, columns] of REASON_COLUMNS) {
    for (const row of rowsHolding(ctx, table, columns, likes)) {
      if (!identity.includes(row['contact_id'] as string)) for (const c of columns) add(row[c] ?? '');
    }
  }
  for (const { row, whose, ofRun } of turnedDown(ctx, runOf, tellAt)) if (whose === 'other' && ofRun === undefined) add(row['reject_reason'] as string);
  for (const s of STORED_ROWS) {
    for (const row of rowsHolding(ctx, s.table, s.names, likes, moreOf(s))) {
      for (const column of s.names) {
        const tell = tellAt(momentOf(s, row, (s.texts[column] as readonly string[])[0] as string));
        othersReasons(parsed(row[column] ?? null), { ofTypedAct: TYPED_ACTS.has(row['act'] as string), ofRun: runOf(s, row), blank, tell }, around(s, row, tell), add);
      }
    }
  }
  return out;
}

/** Take the sentences out of every remark and copy of the book, and count where they stay. */
function sweepSentences(ctx: WorkspaceContext, search: Search): () => WordsLeft[] {
  const { sentences, blank, tellAt, write, runOf } = search;
  if (sentences.length === 0) return () => [];
  const others = alsoAboutOthers(ctx, search);
  const common = sentences.filter((s) => others.has(s) || wordCount(s) < COMMON_BELOW);
  const alone = sentences.filter((s) => !common.includes(s));
  // A copy can be cut short: what stays is told by the start of a sentence too.
  const saysOne = (text: string, list: readonly string[]): boolean => list.some((s) => saysStart(text, s));
  const likes = [...new Set(sentences.map((s) => likeOf(openingOf(s))))];
  const left = new Map<string, { table: string; column: string; rows: number[]; reason: LeftReason }>();
  const stays = (table: string, column: string, reason: LeftReason, row: number): void => {
    const key = `${table}.${column}.${reason}`;
    const known = left.get(key);
    if (known === undefined) left.set(key, { table, column, rows: [row], reason });
    else known.rows.push(row);
  };
  const tables = textColumnsOf(ctx);
  const ofCompany = new Map(tables.map((t) => [t.table, t.ofCompany]));
  for (const { table, swept, kept } of tables) {
    const stored = STORED_ROWS.find((s) => s.table === table);
    for (const row of rowsHolding(ctx, table, [...swept, ...kept], likes, stored === undefined ? [] : moreOf(stored), ofCompany.get(table))) {
      const about = aboutOf(table, row, stored, search);
      for (const column of swept) {
        const text = row[column];
        if (typeof text !== 'string' || !saysOne(text, sentences)) continue;
        const { whose, at, wasTheirs } = about(column);
        let another = false;
        const leave = (reason: string): void => {
          another ||= saysOne(reason, alone);
        };
        const go = whose === 'other' ? alone : sentences;
        const value = parsed(text);
        const tell = tellAt(at);
        let next: string;
        if (value !== undefined) {
          next = JSON.stringify(without(value, go, { ofTypedAct: TYPED_ACTS.has(row['act'] ?? ''), ofRun: stored === undefined ? undefined : runOf(stored, row), blank, tell, leave }, stored === undefined ? whose : around(stored, row, tell)));
        } else if (whose === 'other' && isAnyReason(column)) {
          leave(text);
          next = text;
        } else next = withoutSentences(text, go, blank);
        if (!write(table, column, row, value === undefined ? text : JSON.stringify(value), next)) stays(table, column, leftReasonOf(table, true), row.row);
        else if (another) stays(table, column, 'reason_about_another', row.row);
        else if (saysOne(next, alone)) stays(table, column, 'only_the_start', row.row);
        // Nobody can tell whether it was typed about the person or about the customer the record has now.
        else if (wasTheirs === true && saysOne(next, common)) stays(table, column, 'reason_about_another', row.row);
      }
      for (const column of kept) {
        const text = row[column];
        if (typeof text !== 'string') continue;
        if (saysOne(text, alone) || (saysOne(text, common) && (about(column).whose !== 'other' || about(column).wasTheirs === true))) stays(table, column, leftReasonOf(table, false), row.row);
      }
    }
  }
  // Counted when it is asked: what the rest of the erasure takes away does not stay.
  return () =>
    [...left.values()].flatMap(({ table, column, rows, reason }) => {
      const now = ctx.store.db.prepare(`SELECT ${column} AS text FROM ${table} WHERE ${ofCompany.get(table) as string} AND rowid = ?`);
      const still = rows.filter((row) => {
        const text = (now.get(ctx.workspaceId, row) as { text: string | null } | undefined)?.text;
        return typeof text === 'string' && saysOne(text, sentences);
      });
      return still.length === 0 ? [] : [{ table, columns: [column], rows: still.length, reason }];
    });
}

interface About {
  readonly whose: Whose;
  readonly at: string;
  /** The record is another customer's today and was the person's before. */
  readonly wasTheirs?: boolean;
}
/**
 * Whom a row is about, per column, at the moments its text can have been written at. The person's wins. A record that can
 * change its customer holds today's text and no moment of its own: whose it is today decides.
 */
function aboutOf(table: string, row: Row, stored: StoredRows | undefined, { names: named, tellAt, everTheirs }: Search): (column: string) => About {
  const changesHands = (CUSTOMER_RECORDS as readonly string[]).includes(table);
  const theirName = (): boolean =>
    named.length > 0 && Object.values(row).some((v) => typeof v === 'string' && redactPersonalJson(v, named) !== v);
  const answers = new Map<string, About>();
  const ask = (tell: Teller): Whose => (stored === undefined ? idsIn(row, tell) : either([...recordsOf(stored, row).map((o) => told(o, tell, 'any', true)), ...idsBeside(stored, row).map(tell)]));
  return (column) => {
    if (changesHands) {
      const tellToday = tellAt(END_OF_TIME);
      const text = row[column];
      // Words that name the person themselves are about them, whoever has the record.
      const namesThem = typeof text === 'string' && named.length > 0 && redactPersonalJson(text, named) !== text;
      const whose = namesThem ? 'person' : (tellToday(row['id'] as string) ?? ask(tellToday));
      return { whose, at: END_OF_TIME, wasTheirs: whose === 'other' && everTheirs.has(row['id'] as string) };
    }
    const times = stored?.texts[column]?.map((t) => momentOf(stored, row, t)) ?? momentsIn(row);
    const key = times.join(' ');
    const known = answers.get(key);
    if (known !== undefined) return known;
    const said = times.map((at) => ({ whose: ask(tellAt(at)), at }));
    const answer = said.find((a) => a.whose === 'person') ?? (theirName() ? { whose: 'person' as const, at: times[0] as string } : (said.find((a) => a.whose === 'other') ?? (said[0] as { whose: Whose; at: string })));
    answers.set(key, answer);
    return answer;
  };
}

const END_OF_TIME = '9999-12-31T23:59:59.999Z';
/** Every moment a row names, else the end of time: whose the records are today. */
function momentsIn(row: Row): string[] {
  const at = Object.entries(row).flatMap(([c, v]) => (typeof v === 'string' && /(^|_)at$/.test(c) && /^\d{4}-\d\d-\d\dT/.test(v) ? [v] : []));
  return at.length > 0 ? [...new Set(at)].sort() : [END_OF_TIME];
}

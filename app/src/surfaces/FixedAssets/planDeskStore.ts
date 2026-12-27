/**
 * The desk of the planned purchases: ONE per company, held above the screens, so what a person did there goes on when
 * they leave the view. Built from docs/planning/design/asset-plan-store-paper.md; the rules named here are its rules.
 *
 * ONLY THE LIST SAYS WHAT THE BOOK HOLDS (R1). The answer of a write gives an id or a refusal, nothing else: a key that
 * comes again is answered with the plan as it was first stored, and a lost answer says nothing at all.
 *
 * ONE TURN AT A TIME (R2): read, send at most one change, read, judge. A turn whose first read fails sends nothing. What
 * the list does not hold in the end stays with its plan as `open` and is shown over it in the fields; figures are the
 * list's alone.
 *
 * A NEW PLAN IS ONE THING (R6), with one key for its whole life. Before a list is shown that holds plans the draft does not
 * know, the book is asked which of them is the draft's: a plan is never on screen as a row and as a draft at once.
 */
import { isErr, type Err, type Result, type TillClient } from '../../lib/client';
import type { UndoToast } from '../../components/UndoToast';
import { complete, differs, fieldsOf, parsePlan, parsePlanCategories, parsePlans, type Plan, type PlanCategory, type PlanPatch } from './assetPlans';

export const NEW = 'new';
const LOST = { ok: false, error: 'transport_error' } as Err;
const isLost = (e: Err): boolean => e.error === 'transport_error';
/** Refusals of the verb itself. Any other (the right, an archived company) comes before the book looks at the key. */
const BY_THE_VERB = new Set(['invalid_input', 'not_found', 'category_archived', 'invalid_useful_life', 'invalid_residual', 'setting_off', 'unknown_tax_code', 'rate_era_unknown']);

export interface Failure {
  patch: PlanPatch;
  error: Err;
}

export interface DeskState {
  /** Null while it is read. */
  plans: Plan[] | null;
  today: string;
  categories: PlanCategory[];
  loadError: Err | null;
  failed: Readonly<Record<string, Failure>>;
  /** What the person wants a plan to be, where the book has not said yes: over the plan in its fields. */
  meant: Readonly<Record<string, PlanPatch>>;
  /** Of that, what is on its way: a block stands there until the book has answered. */
  waiting: Readonly<Record<string, PlanPatch>>;
  /** The plan being written down, until the book has it. */
  draft: PlanPatch | null;
  /** The plan the last new one became, in the same step in which `draft` ended. */
  became: string | null;
  /** Counts the new plans begun, so that each has fields of its own. */
  begun: number;
  /** Goes up whenever the plans changed: the year is read again. */
  version: number;
}

/** A screen that is open lends its language and its toast. */
export interface Voice {
  t: (key: string, vars?: Record<string, string>) => string;
  toast: UndoToast;
}

/** Fields the list does not hold, why, and what the list said before. */
interface Open extends Failure {
  told: Record<string, unknown>;
}

interface Act {
  id: string;
  patch: PlanPatch;
  said?: string;
}

interface Making {
  patch: PlanPatch;
  key: string;
  /** The ids the list held before the first send without an answer. */
  known: Set<string>;
  /** Every set of fields sent without an answer: the book may have made the plan of any of them. */
  sent: PlanPatch[];
  /** Which plan it became, once an answer named it: its row is not on screen yet. */
  mine: { id: string; fields: PlanPatch } | null;
  /** The book would not say whether one of the unknown plans is this one. */
  doubt: Err | null;
  sending: boolean;
  leaving: boolean;
  /** The fields of the last try, so that leaving a field without a change does not send them again. */
  tried: string;
}

interface Listed {
  today: string;
  plans: Plan[];
}

const newKey = (): string => `plan-${globalThis.crypto.randomUUID()}`;
const empty = (o: object): boolean => Object.keys(o).length === 0;
const only = (patch: PlanPatch, keep: (field: string) => boolean): PlanPatch => Object.fromEntries(Object.entries(patch).filter(([k]) => keep(k))) as PlanPatch;
const ofStatus = (field: string): boolean => field === 'status' || field === 'assetId';

export class PlanDeskStore {
  private state: DeskState = { plans: null, today: '', categories: [], loadError: null, failed: {}, meant: {}, waiting: {}, draft: null, became: null, begun: 0, version: 0 };
  private open = new Map<string, Open>();
  private draftFailure: Failure | null = null;
  private acts: Act[] = [];
  private making: Making | null = null;
  /** The plan the last new one became: a field of the new plan left after its answer belongs to it. */
  private made: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private listeners = new Set<() => void>();
  private voice: Voice | null = null;
  /** The views that draw the plans now: they show the failure of a planned plan themselves. */
  private views: ((id: string) => void)[] = [];
  /** What nobody could hear: said by the first page of this company that opens. */
  private unsaid: { id: string; key: string; name: string }[] = [];

  constructor(
    private readonly client: TillClient,
    private readonly workspaceId: string,
  ) {}

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  snapshot = (): DeskState => this.state;

  /** `onCreated` opens the plan a new one became. */
  shown(onCreated: (id: string) => void): () => void {
    this.views = [...this.views, onCreated];
    return () => {
      this.views = this.views.filter((v) => v !== onCreated);
    };
  }
  speakThrough(voice: Voice): void {
    this.voice = voice;
    const left = this.unsaid.filter((u) => u.key !== 'assets.plan.notStored' || !this.seen(u.id));
    this.unsaid = [];
    const lines = [...new Set(left.map((u) => u.key))].map((key) => voice.t(key, { name: [...new Set(left.filter((u) => u.key === key).map((u) => u.name))].join(', ') }));
    if (lines.length > 0) voice.toast.refuse(lines.join(' '));
  }
  /** The page is gone or shows another company: nothing of this one is said there. */
  hush = (): void => {
    this.voice = null;
  };

  /* ---------- what a person does ---------- */

  reload = (): Promise<void> =>
    this.enqueue(async () => void (await this.read({ show: true })));

  start = (first: PlanPatch): void => {
    this.making = { patch: first, key: newKey(), known: new Set(), sent: [], mine: null, doubt: null, sending: false, leaving: false, tried: '' };
    this.made = null;
    this.draftFailure = null;
    this.draw({ begun: this.state.begun + 1 });
  };

  discard = (): void => {
    const m = this.making;
    if (m === null) return;
    if (!m.sending && m.sent.length === 0) return this.forget();
    m.leaving = true;
    void this.enqueue(() => this.leave(m));
  };

  /** Stores fields of a plan, or of the new one. `said` is the line of the toast. */
  change = (id: string, patch: PlanPatch, said?: string): void => {
    if (id !== NEW) return this.act({ id, patch, ...(said === undefined ? {} : { said }) });
    const m = this.making;
    if (m === null) return this.made === null ? undefined : this.act({ id: this.made, patch });
    m.patch = { ...m.patch, ...patch };
    this.draw();
    void this.enqueue(async () => {
      // Fields left quickly wait together: the first turn sends them all, the others have nothing new.
      if (this.making === m && !m.leaving && m.tried !== JSON.stringify(m.patch)) await this.make(m);
    });
  };

  retry = (id: string): void => {
    if (id !== NEW) return this.act({ id, patch: {} });
    const m = this.making;
    if (m !== null) void this.enqueue(async () => (this.making === m && !m.leaving ? this.make(m) : undefined));
  };

  /* ---------- the book ---------- */

  private enqueue(run: () => Promise<void>): Promise<void> {
    const turn = this.queue.then(run).catch(() => undefined);
    this.queue = turn;
    return turn;
  }

  private draw(change: Partial<DeskState> = {}): void {
    const failed: Record<string, Failure> = this.draftFailure === null ? {} : { [NEW]: this.draftFailure };
    const meant: Record<string, PlanPatch> = {};
    for (const [id, o] of this.open) {
      failed[id] = o;
      meant[id] = { ...o.patch };
    }
    const waiting: Record<string, PlanPatch> = {};
    for (const a of this.acts) {
      waiting[a.id] = { ...waiting[a.id], ...a.patch };
      meant[a.id] = { ...meant[a.id], ...a.patch };
    }
    this.state = { ...this.state, ...change, failed, meant, waiting, draft: this.making?.patch ?? null, became: this.made };
    for (const fn of this.listeners) fn();
  }

  private async call(verb: string, input: Record<string, unknown>): Promise<Result> {
    try {
      return (await this.client.call(verb, { workspaceId: this.workspaceId, ...input })).body as Result;
    } catch {
      return LOST;
    }
  }

  /** The id is all that is taken from an answer. */
  private async send(input: PlanPatch & { planId?: string }, key: string): Promise<{ id: string } | { error: Err }> {
    const body = await this.call('asset_plan_set', { ...input, idempotencyKey: key });
    if (isErr(body)) return { error: body };
    const plan = parsePlan((body as { plan?: unknown }).plan);
    return plan === null ? { error: LOST } : { id: plan.id };
  }

  private async list(): Promise<Listed | null> {
    const body = await this.call('asset_plan_list', { includeEnded: true });
    return isErr(body) ? null : parsePlans(body);
  }

  /**
   * Reads the list and puts it on screen, whole; null when it does not answer, and then nothing changes. A new plan the
   * book may have made is found first, so that its draft and its row change places in one step. `then` runs before the
   * list is drawn. `show`: a view asked for it, so a failure stands above the old list and the categories are read too.
   */
  private async read({ show = false, then }: { show?: boolean; then?: (list: Listed) => void } = {}): Promise<Listed | null> {
    const cats = show || this.state.categories.length === 0 ? this.call('asset_category_list', {}) : null;
    let listed = await this.list();
    const m = this.making;
    if (listed !== null && m !== null && m.mine === null && m.sent.length > 0) {
      const answered = await this.ask(m, listed);
      if (!answered) listed = null;
      else if (m.mine !== null) listed = await this.list();
    }
    const answer = cats === null ? null : await cats;
    const categories = answer === null || isErr(answer) ? {} : { categories: parsePlanCategories(answer) };
    if (listed === null) {
      if (show) this.draw({ loadError: LOST, ...categories });
      return null;
    }
    for (const [id, o] of this.open) {
      const now = listed.plans.find((p) => p.id === id);
      if (now !== undefined) this.remember(now, o);
    }
    if (m !== null && m.mine !== null) this.become(m, m.mine, listed);
    this.settle(listed.plans);
    then?.(listed);
    // After a list that did not answer, the year is read again too.
    const same = this.state.loadError === null && JSON.stringify(this.state.plans) === JSON.stringify(listed.plans);
    this.draw({ ...listed, ...categories, loadError: null, version: this.state.version + (same ? 0 : 1) });
    return listed;
  }

  /** C6: the value a field goes back to is the last one the list showed that was not the one wanted. */
  private remember(now: Plan, o: Open): void {
    const fields = fieldsOf(now) as Record<string, unknown>;
    for (const k of Object.keys(differs(now, o.patch))) o.told[k] = fields[k];
  }

  private act(act: Act): void {
    this.acts = [...this.acts, act];
    this.draw();
    void this.enqueue(async () => {
      try {
        await this.store(act);
      } finally {
        this.done(act);
      }
    });
  }
  private done(act: Act): void {
    if (!this.acts.includes(act)) return;
    this.acts = this.acts.filter((a) => a !== act);
    this.draw();
  }

  /** One act of a plan the book has (R2 to R5). */
  private async store(act: Act): Promise<void> {
    const { id, patch } = act;
    const name = this.state.plans?.find((p) => p.id === id)?.name ?? '';
    const before = this.open.get(id);
    const again = empty(patch);
    // A new end takes the place of an open one, with its asset.
    const kept = before === undefined ? {} : patch.status === undefined ? before.patch : only(before.patch, (k) => !ofStatus(k));
    const wanted: PlanPatch = { ...kept, ...patch };
    // «Streichen» and «Ist gekauft» send only themselves; a field sends the fields that are open, never an open end.
    const ends = Object.keys(again ? wanted : patch).some(ofStatus);
    const mine = (field: string): boolean => ofStatus(field) === ends;
    const o: Open = { patch: wanted, error: before?.error ?? LOST, told: { ...before?.told } };

    const first = await this.read({ then: (l) => this.remember(l.plans.find((p) => p.id === id) as Plan, o) });
    const now = first?.plans.find((p) => p.id === id);
    if (first === null || now === undefined) return this.leaveOpen(act, { ...o, error: LOST }, name);
    // The person went on with a plan whose end was not stored: it does not end.
    if (!ends && !empty(only(differs(now, wanted), ofStatus))) o.patch = only(wanted, (k) => !ofStatus(k));
    const want = differs(now, only(o.patch, mine));
    if (empty(want)) return this.judge(act, o, now, null);
    const res = await this.send({ planId: id, ...want }, newKey());
    const error = 'error' in res ? res.error : null;
    let judged = false;
    await this.read({
      then: (l) => {
        judged = true;
        this.judge(act, o, l.plans.find((p) => p.id === id) as Plan, error, mine);
      },
    });
    if (!judged) this.leaveOpen(act, { ...o, error: error ?? LOST }, now.name);
  }

  /** The end of an act, read from the list (R3); it speaks once (C4). */
  private judge(act: Act, o: Open, now: Plan, error: Err | null, mine: (field: string) => boolean = () => false): void {
    let rest = differs(now, o.patch);
    // The book took them, and somebody else has changed them since: theirs stands.
    if (error === null) rest = only(rest, (k) => !mine(k));
    const held = only(o.patch, (k) => !(k in rest) && k in o.told && empty(differs(now, { [k]: o.patch[k as keyof PlanPatch] })));
    this.acts = this.acts.filter((a) => a !== act);
    if (empty(rest)) this.open.delete(now.id);
    else {
      const failed = error !== null && !empty(only(rest, mine));
      const left: Open = { patch: rest, error: failed ? error : o.error, told: o.told };
      if (failed) this.leaveOpen(act, left, now.name, now);
      else this.open.set(now.id, left);
    }
    this.draw();
    this.say(now, held, o.told, act.said !== undefined && empty(differs(now, act.patch)) ? act.said : undefined);
  }

  private leaveOpen(act: Act, o: Open, name: string, now?: Plan): void {
    this.acts = this.acts.filter((a) => a !== act);
    this.open.set(act.id, o);
    this.draw();
    if (!this.seen(act.id, now)) this.refuse('assets.plan.notStored', act.id, name);
  }

  /**
   * What an earlier act wanted and the list just read turns out to hold is done, and said (R4). Only ever against that
   * list, never against the one on screen: after a read that failed nothing is known. A plan whose act waits or runs is
   * judged by that act.
   */
  private settle(plans: readonly Plan[]): void {
    for (const [id, o] of [...this.open]) {
      const now = plans.find((p) => p.id === id);
      if (now === undefined || this.acts.some((a) => a.id === id) || !empty(differs(now, o.patch))) continue;
      this.open.delete(id);
      this.say(now, o.patch, o.told, undefined);
    }
  }

  /** In the words of what the book did; «Rückgängig» takes back all of it. */
  private say(now: Plan, held: PlanPatch, told: Record<string, unknown>, said: string | undefined): void {
    const after = only(held, (k) => k in told);
    if (empty(after) || this.voice === null) return;
    const { t, toast } = this.voice;
    const { name } = now;
    const words =
      after.status === undefined
        ? (said ?? t('assets.plan.changed', { name }))
        : now.status === 'dropped'
          ? t('assets.plan.saidDropped', { name })
          : now.status === 'planned'
            ? t('assets.plan.saidAgain', { name })
            : now.assetNumber === null
              ? t('assets.plan.saidBought', { name })
              : t('assets.plan.saidBoughtAs', { name, number: now.assetNumber });
    const back = Object.fromEntries(Object.keys(after).map((k) => [k, told[k]])) as PlanPatch;
    toast.say(words, this.takeBack(now.id, name, back, after));
  }

  private seen(id: string, now = this.state.plans?.find((p) => p.id === id)): boolean {
    return this.views.length > 0 && (id === NEW || now?.status === 'planned');
  }
  private refuse(key: string, id: string, name: string): void {
    if (this.voice === null) this.unsaid.push({ id, key, name });
    else this.voice.toast.refuse(this.voice.t(key, { name }));
  }

  /** «Rückgängig» of one act (R8, C5). */
  private takeBack(id: string, name: string, back: PlanPatch, after: PlanPatch): () => Promise<boolean | 'gone'> {
    return async () => {
      let out: boolean | 'gone' = false;
      await this.enqueue(async () => {
        const no = (key: string): void => this.refuse(key, id, name);
        const now = (await this.read())?.plans.find((p) => p.id === id);
        if (now === undefined) return no('assets.plan.undoLost');
        if (empty(differs(now, back))) {
          out = true;
          return;
        }
        if (!empty(differs(now, after))) {
          out = 'gone';
          return no('assets.plan.undoGone');
        }
        const res = await this.send({ planId: id, ...back }, newKey());
        const then = (await this.read())?.plans.find((p) => p.id === id);
        if (then !== undefined && empty(differs(then, back))) out = true;
        else if ('error' in res && !isLost(res.error)) no('assets.plan.undoFailed');
        else no('assets.plan.undoLost');
      });
      return out;
    };
  }

  /* ---------- a new plan ---------- */

  /** Asks which of the plans the draft does not know is the draft's (R6, C3); false when that is not answered. */
  private async ask(m: Making, listed: Listed): Promise<boolean> {
    m.doubt = null;
    if (listed.plans.every((p) => m.known.has(p.id))) return true;
    for (const fields of m.sent) {
      const res = await this.send(fields, m.key);
      if ('id' in res) {
        m.mine = { id: res.id, fields };
        return true;
      }
      if (isLost(res.error)) return false;
      if (res.error.error === 'idempotency_key_conflict' || BY_THE_VERB.has(res.error.error)) continue;
      m.doubt = res.error;
      return true;
    }
    // The key is free, so none of them is ours.
    for (const p of listed.plans) m.known.add(p.id);
    return true;
  }

  /** The draft is a plan of the book now; what was typed since it was sent goes after it. */
  private become(m: Making, mine: { id: string; fields: PlanPatch }, listed: Listed): void {
    const plan = listed.plans.find((p) => p.id === mine.id);
    if (plan === undefined) return;
    this.making = null;
    this.made = plan.id;
    this.draftFailure = null;
    const sent = mine.fields as Record<string, unknown>;
    const since = only(m.patch, (k) => sent[k] !== (m.patch as Record<string, unknown>)[k]);
    const { name } = plan;
    queueMicrotask(() => {
      if (plan.status !== 'planned') return this.voice?.toast.say(this.voice.t(plan.status === 'dropped' ? 'assets.plan.saidDropped' : 'assets.plan.saidBought', { name }));
      if (m.leaving) return this.act({ id: plan.id, patch: { status: 'dropped' } });
      this.voice?.toast.say(this.voice.t('assets.plan.planned', { name }), this.takeBack(plan.id, name, { status: 'dropped' }, { status: 'planned' }));
      this.views.at(-1)?.(plan.id);
      if (!empty(since)) this.act({ id: plan.id, patch: since });
    });
  }

  private async make(m: Making): Promise<void> {
    if (m.sent.length === 0 && !complete(m.patch)) return;
    m.sending = true;
    try {
      const listed = await this.read();
      if (this.making !== m) return;
      if (listed === null) return this.draftFails(m, LOST);
      if (m.doubt !== null) return this.draftFails(m, m.doubt);
      if (!complete(m.patch)) return;
      if (m.sent.length === 0) m.known = new Set(listed.plans.map((p) => p.id));
      const fields = { ...m.patch };
      const res = await this.send(fields, m.key);
      const error = 'error' in res ? res.error : null;
      if ('id' in res) m.mine = { id: res.id, fields };
      if (error === null || isLost(error)) m.sent.push(fields);
      if (error === null || isLost(error) || error.error === 'idempotency_key_conflict') {
        await this.read();
        if (this.making !== m) return;
      }
      // «Verwerfen» was pressed meanwhile: its own turn says how it ended.
      if (m.leaving) return;
      this.draftFails(m, error ?? LOST, fields);
    } finally {
      m.sending = false;
    }
  }

  private draftFails(m: Making, error: Err, fields: PlanPatch = m.patch): void {
    m.tried = JSON.stringify(fields);
    this.draftFailure = { patch: { ...m.patch }, error };
    this.draw();
    if (!this.seen(NEW)) this.refuse('assets.plan.notStored', NEW, m.patch.name ?? '');
  }

  private forget(): void {
    this.making = null;
    this.made = null;
    this.draftFailure = null;
    this.draw();
  }

  /** «Verwerfen» of a plan the book may have (R7). */
  private async leave(m: Making): Promise<void> {
    if (this.making !== m) return;
    const listed = m.sent.length === 0 ? this.state : await this.read();
    // Found, it is struck in the next turn.
    if (this.making !== m) return;
    if (listed !== null && m.doubt === null) return this.forget();
    m.leaving = false;
    this.draftFails(m, m.doubt ?? LOST);
  }
}

const stores = new WeakMap<TillClient, Map<string, PlanDeskStore>>();

export function planDeskOf(client: TillClient, workspaceId: string): PlanDeskStore {
  const mine = stores.get(client) ?? new Map<string, PlanDeskStore>();
  stores.set(client, mine);
  const store = mine.get(workspaceId) ?? new PlanDeskStore(client, workspaceId);
  mine.set(workspaceId, store);
  return store;
}

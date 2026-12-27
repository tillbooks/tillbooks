/**
 * The desk of the planned purchases against a MODEL BOOK (docs/planning/design/asset-plan-store-paper.md, «Tests»): random
 * sequences of what a person does, what a colleague does and what the transport loses. The book behaves as the real verb:
 * a known key is answered with its FIRST answer, or refused with other fields; the right is asked before the key; a refused
 * call leaves its key free. Synthetic data only.
 */
import { describe, expect, it } from 'vitest';

import { TillClient, type RestResponse } from '../../lib/client';
import { fieldsOf, parsePlan, type Plan, type PlanPatch } from './assetPlans';
import { NEW, planDeskOf, type PlanDeskStore, type Voice } from './planDeskStore';

type Raw = Record<string, unknown>;
type How = 'ok' | 'lost' | 'never';
interface Call {
  verb: string;
  input: Raw;
  answer: (how: How) => void;
}

const LISTED = ['name', 'categoryId', 'plannedOn', 'costRappen', 'taxCode', 'usefulLifeMonths', 'residualValueRappen', 'note', 'payOn', 'status', 'assetId'];

class Book {
  rows: Raw[] = [];
  keys = new Map<string, { args: string; answer: Raw }>();
  right = true;
  refuses: (fields: Raw) => string | null = () => null;
  writes: Raw[] = [];
  /** Ids the desk's own keys made. */
  mine: string[] = [];
  private n = 0;

  add(name: string): string {
    this.n += 1;
    const id = `p${this.n}`;
    this.rows.push({ id, name, categoryId: 'c', plannedOn: '2027-06-15', costRappen: 100, taxCode: null, usefulLifeMonths: null, residualValueRappen: null, note: null, payOn: null, status: 'planned', assetId: null });
    return id;
  }
  out(r: Raw): Raw {
    return { ...r, categoryName: 'C', ownPayOn: r.payOn, payOn: r.payOn ?? r.plannedOn, payRappen: r.costRappen, ownUsefulLifeMonths: r.usefulLifeMonths, ownResidualRappen: r.residualValueRappen, usefulLifeMonths: 60, residualValueRappen: 0, depreciation: null, late: false, assetNumber: null };
  }
  list(): Raw {
    return { ok: true, today: '2027-01-01', plans: this.rows.map((r) => this.out(r)) };
  }
  set({ workspaceId: _w, idempotencyKey, planId, ...fields }: Raw): Raw {
    if (!this.right) return { ok: false, error: 'permission_denied' };
    const args = JSON.stringify([planId, Object.entries(fields).sort()]);
    const seen = this.keys.get(String(idempotencyKey));
    if (seen !== undefined) return seen.args === args ? seen.answer : { ok: false, error: 'idempotency_key_conflict' };
    const row = planId === undefined ? undefined : this.rows.find((r) => r.id === planId);
    const next = { ...row, ...fields };
    const no = this.refuses(next);
    if (no !== null) return { ok: false, error: no };
    if (fields.assetId != null && next.status !== 'bought') return { ok: false, error: 'invalid_input' };
    if (next.status !== 'bought') next.assetId = null;
    if (next.assetId === 'gone') return { ok: false, error: 'not_found' };
    // One rule of the verb: the residual is not above the price.
    if (Number(next.residualValueRappen ?? 0) > Number(next.costRappen)) return { ok: false, error: 'invalid_residual' };
    let target = row;
    if (target === undefined) {
      const id = this.add('');
      this.mine.push(id);
      target = this.rows.find((r) => r.id === id) as Raw;
    }
    Object.assign(target, fields, { assetId: next.assetId });
    this.writes.push({ planId, ...fields });
    const answer = { ok: true, plan: this.out(target) };
    this.keys.set(String(idempotencyKey), { args, answer });
    return answer;
  }
  fields(id: string): Raw {
    return Object.fromEntries(LISTED.map((k) => [k, (this.rows.find((r) => r.id === id) as Raw)[k]]));
  }
}

class Run {
  book = new Book();
  calls: Call[] = [];
  /** What the toast said, with its undo. */
  said: { text: string; undo?: () => Promise<boolean | 'gone'> }[] = [];
  refused: string[] = [];
  lists = new Set<string>(['null']);
  desk: PlanDeskStore;
  close: (() => void) | null = null;
  voice: Voice;

  constructor() {
    const client = new TillClient(
      (verb, input) =>
        new Promise<RestResponse>((resolve) => {
          this.calls.push({
            verb,
            input: input as Raw,
            answer: (how) => {
              let body: Raw = { ok: false, error: 'transport_error' };
              if (how !== 'never') {
                const got = verb === 'asset_plan_set' ? this.book.set(input as Raw) : verb === 'asset_plan_list' ? this.book.list() : { ok: true, categories: [{ id: 'c', name: 'C', usefulLifeMonths: 60, residualValueRappen: null, residualValuePct: 0, active: true }] };
                if (how === 'ok') body = JSON.parse(JSON.stringify(got)) as Raw;
                if (how === 'ok' && verb === 'asset_plan_list') this.lists.add(JSON.stringify((body.plans as Raw[]).map((p) => fieldsOf(parsePlan(p) as Plan))));
              }
              resolve({ status: 200, body: body as unknown as RestResponse['body'] });
            },
          });
        }),
    );
    this.voice = {
      t: (key, vars) => `${key.replace('assets.plan.', '')}:${vars?.name ?? ''}`,
      toast: { say: (text, undo) => void this.said.push(undo === undefined ? { text } : { text, undo }), refuse: (text) => void this.refused.push(text), clear: () => undefined, forget: () => undefined, reset: () => undefined, toast: null },
    };
    this.desk = planDeskOf(client, 'ws');
    this.desk.speakThrough(this.voice);
    this.desk.subscribe(() => this.check());
    this.openView();
  }
  openView(): void {
    if (this.close !== null) return;
    this.close = this.desk.shown(() => undefined);
    this.desk.speakThrough(this.voice);
    void this.desk.reload();
  }
  leaveView(): void {
    this.close?.();
    this.close = null;
  }
  get state() {
    return this.desk.snapshot();
  }
  plan(id: string): Plan | undefined {
    return this.state.plans?.find((p) => p.id === id);
  }
  /** I1, I2: after every change of the screen. */
  check(): void {
    const s = this.state;
    if (s.plans !== null) expect(this.lists.has(JSON.stringify(s.plans.map(fieldsOf))), 'I1').toBe(true);
    expect(this.calls.filter((c) => c.verb !== 'asset_category_list').length, 'I2').toBeLessThanOrEqual(1);
  }
  async tick(): Promise<void> {
    for (let i = 0; i < 25; i += 1) await Promise.resolve();
  }
  async answer(how: How = 'ok'): Promise<void> {
    this.calls.shift()?.answer(how);
    await this.tick();
    this.check();
  }
  /** Everything is answered; the script gives the answers of the writes, in order. */
  async rest(writes: How[] = [], lists: How[] = []): Promise<void> {
    await this.tick();
    for (let n = 0; this.calls.length > 0; n += 1) {
      if (n > 400) throw new Error('never at rest');
      const verb = this.calls[0]?.verb;
      await this.answer((verb === 'asset_plan_set' ? writes.shift() : verb === 'asset_plan_list' ? lists.shift() : undefined) ?? 'ok');
    }
  }
  async draft(name = 'Kran', more: PlanPatch = {}): Promise<void> {
    this.desk.start({ taxCode: null });
    this.desk.change(NEW, { name, categoryId: 'c', plannedOn: '2027-06-15', costRappen: 60, ...more });
    await this.tick();
  }
  ours(): Raw[] {
    return this.book.rows.filter((r) => this.book.mine.includes(String(r.id)));
  }
}

async function ready(...names: string[]): Promise<Run> {
  const r = new Run();
  names.forEach((n) => r.book.add(n));
  await r.rest();
  return r;
}

describe('the desk of the planned purchases, case by case', () => {
  it('a lost change that arrived is done, and said once', async () => {
    const r = await ready('A');
    r.desk.change('p1', { costRappen: 46 });
    await r.rest(['lost']);
    expect(r.state.failed).toEqual({});
    expect(r.said.map((s) => s.text)).toEqual(['changed:A']);
    await Promise.all([r.said[0]?.undo?.(), r.rest()]);
    expect(r.book.fields('p1').costRappen).toBe(100);
  });

  it('a lost change that did not arrive stays open; the old value typed again ends it', async () => {
    const r = await ready('A');
    r.desk.change('p1', { costRappen: 46 });
    await r.rest(['never']);
    expect(r.state.failed.p1?.error.error).toBe('transport_error');
    r.desk.change('p1', { costRappen: 100 });
    await r.rest();
    expect(r.state.failed).toEqual({});
    expect(r.book.writes).toHaveLength(0);
  });

  it('nothing is sent while the list does not answer', async () => {
    const r = await ready('A');
    r.desk.change('p1', { costRappen: 46 });
    await r.rest([], ['never']);
    expect(r.book.writes).toHaveLength(0);
    r.desk.retry('p1');
    await r.rest();
    expect(r.book.fields('p1').costRappen).toBe(46);
  });

  it('M1: the plan of a draft whose answer got lost is found by the next read, whoever asks; it is one thing', async () => {
    const r = await ready('A');
    await r.draft();
    await r.rest(['lost'], ['ok', 'never']);
    expect(r.state.draft).not.toBeNull();
    r.desk.change('p1', { note: 'x' });
    await r.rest();
    expect(r.state.draft).toBeNull();
    r.desk.change('p2', { costRappen: 70 });
    await r.rest();
    r.desk.retry(NEW);
    await r.rest();
    expect(r.plan('p2')?.costRappen).toBe(70);
    expect(r.ours()).toHaveLength(1);
  });

  it('N1: changed after the lost answer, the plan has the last price; there is one', async () => {
    for (const how of ['lost', 'never'] as const) {
      const r = await ready();
      await r.draft();
      await r.rest([how], ['ok', 'never']);
      r.desk.change(NEW, { costRappen: 70 });
      await r.rest();
      expect(r.ours().map((p) => p.costRappen)).toEqual([70]);
      expect(r.state).toMatchObject({ draft: null, failed: {} });
    }
  });

  it('the right is gone while the answer was lost, and comes back: still one plan', async () => {
    const r = await ready();
    await r.draft();
    await r.rest(['lost'], ['ok', 'never']);
    r.book.right = false;
    r.desk.retry(NEW);
    await r.rest();
    expect(r.state.failed[NEW]?.error.error).toBe('permission_denied');
    r.book.right = true;
    r.desk.retry(NEW);
    await r.rest();
    expect(r.ours()).toHaveLength(1);
    expect(r.state.draft).toBeNull();
  });

  it('a refused draft is not sent because a colleague entered a plan', async () => {
    const r = await ready();
    await r.draft('Kran', { residualValueRappen: 90 });
    await r.rest();
    expect(r.state.failed[NEW]?.error.error).toBe('invalid_residual');
    r.book.add('Colleague');
    await Promise.all([r.desk.reload(), r.rest()]);
    expect(r.ours()).toHaveLength(0);
    r.desk.change(NEW, { residualValueRappen: 10 });
    await r.rest();
    expect(r.ours()).toHaveLength(1);
  });

  it('a first send that never arrived with a wrong field does not stand in the way of the right one', async () => {
    const r = await ready();
    await r.draft('Kran', { residualValueRappen: 90 });
    await r.rest(['never']);
    r.desk.change(NEW, { residualValueRappen: 10 });
    await r.rest();
    expect(r.ours().map((p) => p.residualValueRappen)).toEqual([10]);
  });

  it('a colleague changed the plan while its answer was lost: only what was typed since goes after it', async () => {
    const r = await ready();
    await r.draft();
    await r.rest(['lost'], ['ok', 'never']);
    Object.assign(r.ours()[0] as Raw, { costRappen: 75 });
    r.desk.change(NEW, { note: 'mine' });
    await r.rest();
    expect(r.ours()[0]).toMatchObject({ costRappen: 75, note: 'mine' });
  });

  it('a colleague struck the plan while its answer was lost: the draft closes and says so', async () => {
    const r = await ready();
    await r.draft();
    await r.rest(['lost'], ['ok', 'never']);
    Object.assign(r.ours()[0] as Raw, { status: 'dropped' });
    r.desk.retry(NEW);
    await r.rest();
    expect(r.state.draft).toBeNull();
    expect(r.said.at(-1)?.text).toBe('saidDropped:Kran');
    expect(r.ours()[0]?.status).toBe('dropped');
  });

  it('«Verwerfen» strikes what the book made, forgets what it did not, and stays while it does not answer', async () => {
    for (const how of ['lost', 'never'] as const) {
      // A plan that was there before is not the draft's: nothing is made only to be struck.
      const r = await ready('A');
      await r.draft();
      await r.rest([how], ['ok', 'never']);
      r.desk.discard();
      await r.rest([], ['never']);
      expect(r.state.draft).not.toBeNull();
      r.desk.discard();
      await r.rest();
      expect(r.state).toMatchObject({ draft: null, failed: {} });
      expect(r.ours().map((p) => p.status)).toEqual(how === 'lost' ? ['dropped'] : []);
    }
  });

  it('while the question which plan is the draft\'s is not answered, the old list stays', async () => {
    const r = await ready('A');
    await r.draft();
    await r.rest(['lost'], ['ok', 'never']);
    void r.desk.reload();
    await r.rest(['lost']);
    expect(r.state.plans?.map((p) => p.name)).toEqual(['A']);
    expect(r.state.draft).not.toBeNull();
    expect(r.state.loadError).not.toBeNull();
    void r.desk.reload();
    await r.rest();
    expect(r.state.plans?.map((p) => p.name)).toEqual(['A', 'Kran']);
    expect(r.state).toMatchObject({ draft: null, loadError: null });
  });

  it('a colleague who changed the field between the write and the read has the last word, without a note', async () => {
    const r = await ready('A');
    r.desk.change('p1', { costRappen: 46 });
    await r.tick();
    await r.answer();
    await r.answer();
    Object.assign(r.book.rows[0] as Raw, { costRappen: 99 });
    await r.rest();
    expect(r.plan('p1')?.costRappen).toBe(99);
    expect(r.state.failed).toEqual({});
    expect(r.said).toEqual([]);
  });

  it('an undo that arrived without its answer, pressed again, is done and not «changed in the meantime»', async () => {
    const r = await ready('A');
    r.desk.change('p1', { status: 'dropped' });
    await r.rest();
    const undo = r.said[0]?.undo;
    const [first] = await Promise.all([undo?.(), r.rest(['lost'], ['ok', 'never'])]);
    expect(first).toBe(false);
    expect(r.refused).toEqual(['undoLost:A']);
    const [again] = await Promise.all([undo?.(), r.rest()]);
    expect(again).toBe(true);
    expect(r.plan('p1')?.status).toBe('planned');
  });

  it('an undo after a colleague changed the same field sends nothing and says so', async () => {
    const r = await ready('A');
    r.desk.change('p1', { costRappen: 46 });
    await r.rest();
    Object.assign(r.book.rows[0] as Raw, { costRappen: 99 });
    const [out] = await Promise.all([r.said[0]?.undo?.(), r.rest()]);
    expect(out).toBe('gone');
    expect(r.refused).toEqual(['undoGone:A']);
    expect(r.book.fields('p1').costRappen).toBe(99);
  });

  it('a lost «Streichen» that arrived, then a note: said as struck, and one undo takes back both', async () => {
    const r = await ready('A');
    r.desk.change('p1', { status: 'dropped' });
    await r.rest(['lost'], ['ok', 'never']);
    r.desk.change('p1', { note: 'n' });
    await r.rest();
    expect(r.said.map((s) => s.text)).toEqual(['saidDropped:A']);
    await Promise.all([r.said[0]?.undo?.(), r.rest()]);
    expect(r.book.fields('p1')).toMatchObject({ status: 'planned', note: null });
  });

  it('«Rückgängig» goes back to what the book had, not to what the screen showed before', async () => {
    const r = await ready('A');
    r.desk.change('p1', { costRappen: 46 });
    await r.rest(['never']);
    Object.assign(r.book.rows[0] as Raw, { costRappen: 99 });
    r.desk.retry('p1');
    await r.rest();
    await Promise.all([r.said.at(-1)?.undo?.(), r.rest()]);
    expect(r.book.fields('p1').costRappen).toBe(99);
  });

  it('S1: the old value typed again while the list is still down is not taken for stored', async () => {
    const r = await ready('A');
    r.desk.change('p1', { costRappen: 40 });
    await r.rest(['lost'], ['ok', 'never']);
    r.desk.change('p1', { costRappen: 100 });
    await r.rest([], ['never']);
    expect(r.said).toEqual([]);
    expect(r.state.failed.p1?.patch).toEqual({ costRappen: 100 });
    r.desk.retry('p1');
    await r.rest();
    expect(r.book.fields('p1').costRappen).toBe(100);
    expect(r.state.failed).toEqual({});
  });

  it('S3: «Streichen» after an «Ist gekauft» the book refused', async () => {
    const r = await ready('A');
    r.desk.change('p1', { status: 'bought', assetId: 'gone' });
    await r.rest();
    expect(r.state.failed.p1?.error.error).toBe('not_found');
    r.desk.change('p1', { status: 'dropped' });
    await r.rest();
    expect(r.book.fields('p1').status).toBe('dropped');
    expect(r.state.failed).toEqual({});
  });

  it('S5: what a later turn of another kind finds done loses its mark, and is said as what it was', async () => {
    const r = await ready('A', 'B');
    r.desk.change('p1', { status: 'bought', assetId: 'a7' });
    await r.rest(['lost'], ['ok', 'never']);
    expect(r.state.failed.p1).toBeDefined();
    const { version } = r.state;
    await r.draft();
    await r.rest();
    expect(r.state.failed).toEqual({});
    expect(r.said.map((s) => s.text)).toEqual(['saidBought:A', 'planned:Kran']);
    expect(r.state.version).toBeGreaterThan(version);
  });

  it('a failure of a plan that is struck is said, since no row shows it', async () => {
    const r = await ready('A');
    r.desk.change('p1', { status: 'dropped' });
    await r.rest();
    r.desk.change('p1', { status: 'planned', assetId: null });
    await r.rest(['never']);
    expect(r.refused).toEqual(['notStored:A']);
  });

  it('an undo is only done when the list says so', async () => {
    const r = await ready('A');
    r.desk.change('p1', { note: 'n' });
    await r.rest();
    const [out] = await Promise.all([r.said[0]?.undo?.(), r.rest(['ok'], ['ok', 'never'])]);
    expect(out).toBe(false);
    expect(r.refused).toEqual(['undoLost:A']);
  });

  it('S4: a first send that never arrived, with a day the code refuses, is no doubt about a colleague\'s plan', async () => {
    const r = await ready();
    r.book.refuses = (f) => (f.plannedOn === '1990-01-01' ? 'rate_era_unknown' : null);
    await r.draft('Kran', { plannedOn: '1990-01-01' });
    await r.rest(['never']);
    r.book.add('Colleague');
    r.desk.change(NEW, { plannedOn: '2027-06-15' });
    await r.rest();
    expect(r.ours().map((p) => p.plannedOn)).toEqual(['2027-06-15']);
  });

  it('a refused field does not keep a plan from being struck, and a failed «Streichen» not from going on', async () => {
    const r = await ready('A', 'B');
    r.desk.change('p1', { residualValueRappen: 900 });
    await r.rest();
    r.desk.change('p1', { status: 'dropped' });
    await r.rest();
    expect(r.book.fields('p1').status).toBe('dropped');
    r.desk.change('p2', { status: 'dropped' });
    await r.rest(['never']);
    r.desk.change('p2', { note: 'n' });
    await r.rest();
    expect(r.book.fields('p2')).toMatchObject({ status: 'planned', note: 'n' });
    expect(r.state.failed.p2).toBeUndefined();
  });

  it('what fails while no page is open is said by the next one, every plan by name', async () => {
    const r = await ready('A', 'B');
    r.leaveView();
    r.desk.hush();
    r.desk.change('p1', { note: 'n' });
    r.desk.change('p2', { note: 'n' });
    await r.rest(['never', 'never']);
    expect(r.refused).toEqual([]);
    r.desk.speakThrough(r.voice);
    expect(r.refused).toEqual(['notStored:A, B']);
  });
});

/** Small and repeatable. */
function dice(seed: number): (n: number) => number {
  let a = seed * 7919 + 1;
  return (n) => {
    a = (Math.imul(a, 1103515245) + 12345) & 0x7fffffff;
    return (a >>> 8) % n;
  };
}

async function sequence(seed: number, steps: number): Promise<number> {
  const roll = dice(seed);
  const r = await ready('A', 'B');
  /** The value a person last wanted, by plan and field; gone when somebody else wrote the field after it. */
  const want = new Map<string, Raw>([['p1', {}], ['p2', {}]]);
  let drafts = 0;
  let discarded = false;
  /** The note of the draft when «Verwerfen» was pressed: a new one says that it did not go through, and the draft stays. */
  let note: unknown;
  let colleague = 0;
  const values: PlanPatch[] = [{ costRappen: 40 }, { costRappen: 80 }, { costRappen: 100 }, { note: 'x' }, { note: null }, { residualValueRappen: 90 }, { residualValueRappen: 10 }, { plannedOn: '2027-08-15' }];
  const ends: PlanPatch[] = [{ status: 'dropped' }, { status: 'bought', assetId: 'a7' }, { status: 'bought', assetId: 'gone' }, { status: 'planned', assetId: null }];
  const ofEnd = (k: string): boolean => k === 'status' || k === 'assetId';
  const undos: Promise<unknown>[] = [];
  for (let i = 0; i < steps; i += 1) {
    const what = roll(20);
    if (what < 10 && r.calls.length > 0) {
      const luck = roll(10);
      await r.answer(luck < 6 ? 'ok' : luck < 8 ? 'lost' : 'never');
    } else if (what < 13) {
      const id = `p${1 + roll(2)}`;
      const end = roll(5) === 0;
      const patch = (end ? ends[roll(ends.length)] : values[roll(values.length)]) as PlanPatch;
      r.desk.change(id, patch);
      const w = want.get(id) as Raw;
      // A new end takes the place of the one before; a field typed after an end that was not stored gives it up.
      for (const k of Object.keys(w)) if (ofEnd(k)) delete w[k];
      Object.assign(w, patch);
    } else if (what === 13) r.desk.retry(`p${1 + roll(2)}`);
    else if (what === 14) {
      if (r.state.draft === null && drafts === 0) {
        drafts += 1;
        await r.draft();
      } else if (r.state.draft !== null) r.desk.change(NEW, values[roll(values.length)] as PlanPatch);
    } else if (what === 15 && r.state.draft !== null) {
      if (roll(3) === 0) {
        r.desk.discard();
        discarded = true;
        note = r.state.failed[NEW];
      } else r.desk.retry(NEW);
    } else if (what === 16) (r.close === null ? r.openView() : r.leaveView());
    else if (what === 17) {
      const undo = r.said.at(-1)?.undo;
      if (undo !== undefined) {
        // After an undo nothing is claimed of the plans: the cases above hold it.
        for (const w of want.values()) for (const k of Object.keys(w)) delete w[k];
        discarded = false;
        undos.push(undo());
      }
    } else if (what === 18) {
      const row = r.book.rows[roll(r.book.rows.length)] as Raw;
      row.costRappen = 95 + roll(3);
      delete want.get(String(row.id))?.costRappen;
      if (roll(4) === 0) {
        Object.assign(row, { status: 'dropped', assetId: null });
        for (const k of ['status', 'assetId']) delete want.get(String(row.id))?.[k];
      }
      if (roll(4) === 0) {
        r.book.add('Colleague');
        colleague += 1;
      }
    } else if (what === 19) r.book.right = roll(3) !== 0;
    await r.tick();
    r.check();
    // At rest what is on screen for a plan is the list, or it is marked.
    if (r.calls.length === 0) for (const id of Object.keys(r.state.meant)) expect(r.state.failed[id], `marked seed ${seed}`).toBeDefined();
    if (discarded && r.state.draft !== null && r.state.failed[NEW] !== note) discarded = false;
  }
  r.book.right = true;
  await r.rest();
  await Promise.all([r.desk.reload(), r.rest()]);
  await Promise.all(undos);
  const where = `seed ${seed}`;
  // I3 and I4.
  expect(r.ours().length, `I3 ${where}`).toBeLessThanOrEqual(1);
  expect(r.book.rows.length, `I3 ${where}`).toBe(2 + colleague + r.ours().length);
  if (r.state.draft !== null) expect(r.ours(), `I4 ${where}`).toHaveLength(0);
  // I5: the screen is the book, and nothing a person wanted is gone without a mark.
  expect(r.state.plans?.map((p) => fieldsOf(p)), `I5 book ${where}`).toEqual(expect.arrayContaining(r.book.rows.map((row) => expect.objectContaining(r.book.fields(String(row.id))))));
  for (const [id, w] of want) {
    const meant = { ...r.book.fields(id), ...r.state.meant[id] } as Raw;
    for (const [k, v] of Object.entries(w)) expect(meant[k], `I5 ${where} ${id} ${k}`).toEqual(v);
  }
  // R4: no mark stands over what the list holds.
  for (const p of r.state.plans ?? []) {
    const open = r.state.failed[p.id]?.patch;
    if (open !== undefined) expect(Object.entries(open).some(([k, v]) => (fieldsOf(p) as Raw)[k] !== v), `mark ${where}`).toBe(true);
  }
  // I6.
  if (discarded && r.state.draft === null) for (const p of r.ours()) expect(p.status === 'dropped' || r.state.failed[String(p.id)] !== undefined, `I6 ${where}`).toBe(true);
  return r.book.writes.length;
}

describe('the desk of the planned purchases, any order', () => {
  it('holds the invariants in 1500 random sequences', async () => {
    let writes = 0;
    for (let seed = 1; seed <= 1500; seed += 1) writes += await sequence(seed, 60);
    expect(writes).toBeGreaterThan(5000);
  }, 60_000);
});

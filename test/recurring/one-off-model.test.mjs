// @ts-nocheck
/**
 * A12 US-A12.10, the model: random orders of what people, runs and crashes do to a Serie with one-off lines. A small model
 * keeps where each line is, from what the acts mean and from the invoices themselves, never from the engine's marks. After every
 * act each line is in exactly one place (free, on one draft, billed on one invoice, open, or taken off by a named act), with its
 * figure and currency, and the read says that place. Synthetic book. A failure prints its seed and its acts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { world, serie, scheduleRow, setSetting, call } from './w2-support.mjs';
import { fixedClock } from '../../dist/core/clock.js';

const PRICE = { CHF: 5000, EUR: 4000 };
const PROBE = 'rtline_nobody';

/** mulberry32: a small generator with a seed, so an order can be run again. */
function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function play(seed, { units, steps }) {
  const rnd = random(seed);
  const chance = (p) => rnd() < p;
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const w = world(`m${seed}`);
  const { db } = w.deps.store;
  let at = Date.parse('2026-07-01T08:00:00.000Z');
  let n = 0;
  const deps = () => ({ ...w.deps, clock: fixedClock(new Date(at).toISOString()) });
  const send = (name, input) => call(deps(), name, { workspaceId: w.workspaceId, ...input });
  const keyed = (name, input) => send(name, { idempotencyKey: `m${seed}-${++n}`, ...input });
  const must = (res, what) => {
    assert.equal(res.ok, true, `${what}: ${JSON.stringify(res)}`);
    return res;
  };
  /** The day's rate. A run now and then goes without, so an issue in EUR is refused after its draft was made. */
  const rate = () => must(keyed('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9412', asOf: new Date(at).toISOString().slice(0, 10) }), 'rate');
  rate();
  if (units) setSetting(w, 'items.units', 'on');
  const itemId = must(keyed('create_item', { name: 'Einrichtung', type: 'service', defaultUnitPriceMinor: PRICE.CHF }), 'item').item.id;
  const list = must(keyed('price_lists_upsert', { name: 'Euro', contactId: w.contactId }), 'list');
  /** The customer's list holds the item in one currency at a time: the one the Serie bills in. */
  const listPrice = (cur) =>
    must(keyed('price_lists_set_price', { priceListId: list.priceList?.id ?? list.priceListId ?? list.id, itemId, priceMinor: PRICE[cur], currency: cur, validFrom: new Date(at).toISOString().slice(0, 10) }), 'price');
  listPrice('CHF');
  const template = units ? { itemId, description: 'Gartenpflege', unitPriceMinor: PRICE.CHF, taxCode: 'UST81' } : { description: 'Gartenpflege', unitPriceMinor: 42000, taxCode: 'UST81' };
  let autoIssue = chance(0.6);
  let s = serie(w, { lines: [template], autoIssue });

  // --- the model ---
  let currency = 'CHF';
  let locked = null;
  let ended = false;
  /** word -> { id, item, price, currency, doc: null | id, gone: null | 'removed' | 'closed', stamped, ask: null | id } */
  const lines = new Map();
  const log = [];
  const docStatus = (id) => db.prepare('SELECT status FROM document WHERE workspace_id = ? AND id = ?').pluck().get(w.workspaceId, id) ?? null;
  const docs = () => db.prepare('SELECT id FROM document WHERE workspace_id = ? ORDER BY rowid').pluck().all(w.workspaceId);
  const wordsOn = (id) => db.prepare("SELECT description AS word, unit_price_minor AS price FROM document_line WHERE workspace_id = ? AND document_id = ? AND description GLOB 'P[0-9]*' ORDER BY position").all(w.workspaceId, id);
  /** What a free line would be billed at: its figure, or in another currency (units on) the item's price, or nothing. */
  const billable = (l) => (l.currency === currency || !units ? l.price : l.item ? PRICE[currency] : null);
  const place = (l) => {
    if (l.gone !== null) return l.gone;
    if (l.doc !== null) return docStatus(l.doc) === 'draft' ? 'draft' : 'billed';
    if (l.ask !== null) return 'open';
    return billable(l) === null ? 'open' : 'free';
  };
  const inPlace = (p) => [...lines].filter(([, l]) => place(l) === p);
  const view = () => must(send('get_recurring_schedule', { scheduleId: s.id }), 'read').schedule;
  const enter = (word, item, price) => ({ description: word, ...(item ? { itemId } : {}), unitPriceMinor: price, taxCode: 'UST81' });

  function check() {
    const v = view();
    const said = new Map();
    const say = (word, what) => {
      assert.ok(!said.has(word), `${word} is in one list`);
      said.set(word, what);
    };
    for (const l of v.nextOnly) say(l.description, ['free', l.unitPriceMinor, null]);
    for (const d of v.nextOnlyInDraft) for (const l of d.lines) say(l.description, ['draft', l.unitPriceMinor, d.documentId]);
    for (const d of v.nextOnlyBilled) for (const l of d.lines) say(l.description, ['billed', l.unitPriceMinor, d.documentId]);
    for (const o of v.nextOnlyOpen) say(o.line.description, ['open', o.line.unitPriceMinor, null]);
    for (const [word, l] of lines) {
      const p = place(l);
      const billed = [p, l.price, l.doc];
      if (p === 'billed') assert.ok(!said.has(word) || JSON.stringify(said.get(word)) === JSON.stringify(billed), `${word}: ${JSON.stringify([said.get(word), billed])}`);
      else assert.deepEqual(said.get(word) ?? 'nowhere', p === 'free' ? [p, billable(l), null] : p === 'removed' || p === 'closed' ? 'nowhere' : [p, l.price, l.doc], word);
      said.delete(word);
      l.id = [...v.nextOnly, ...v.nextOnlyInDraft.flatMap((d) => d.lines)].find((x) => x.description === word)?.id ?? l.id;
    }
    assert.deepEqual([...said], [], 'the read names no line nobody entered');
    assert.equal(scheduleRow(w, s.id).status === 'ended', ended);
  }

  /** A run, and what the invoices themselves say it did: the first new one carries every free line, no other one any. */
  function run(more = {}) {
    const before = new Set(docs());
    const free = inPlace('free');
    const res = send('run_due_recurring', more);
    must(res, 'run');
    const made = docs().filter((d) => !before.has(d));
    if (made.length > 0) {
      assert.deepEqual(wordsOn(made[0]), free.map(([word, l]) => ({ word, price: billable(l) })).sort((a, b) => order.get(a.word) - order.get(b.word)), 'the draft carries exactly the free lines');
      for (const [, l] of free) Object.assign(l, { price: billable(l), currency, doc: made[0], stamped: false });
      for (const d of made.slice(1)) assert.deepEqual(wordsOn(d), [], 'and no other one does');
    }
    // A line in one place: never on two documents that exist.
    const seen = db.prepare("SELECT description, COUNT(DISTINCT document_id) AS n FROM document_line WHERE workspace_id = ? AND description GLOB 'P[0-9]*' GROUP BY description HAVING n > 1").all(w.workspaceId);
    assert.deepEqual(seen, [], 'no line is on two documents');
    ended = scheduleRow(w, s.id).status === 'ended';
    return { res, made };
  }
  /** The order of the list: a line keeps its place, a sent one goes to the end. */
  const order = new Map();
  let serial = 0;
  let words = 0;

  function refusedIf(res, codes) {
    assert.ok(codes.includes(res.error), `${JSON.stringify(res)} should be one of ${codes}`);
  }
  const CODES = { draft: 'one_off_in_draft', billed: 'one_off_billed', open: 'one_off_open' };

  function save(read, { withRead = true, plan = false } = {}) {
    const kept = read.filter(() => chance(0.6));
    const sent = kept.map((l) => (chance(0.4) ? { ...l, unitPriceMinor: 100 + Math.floor(rnd() * 9000) } : l));
    const fresh = Array.from({ length: Math.floor(rnd() * 3) }, () => {
      words += 1;
      return enter(`P${words}`, chance(0.5), 1000 + words);
    });
    const nextOnly = [...sent, ...fresh];
    const more = plan && scheduleRow(w, s.id).pending_change === null ? { effectiveFrom: '2027-12-01', patch: { dueDays: 20 } } : { patch: {} };
    // Every line on an invoice so far, before the removal step of this save.
    const named = [...sent.map((l) => l.description), ...(withRead ? read.map((l) => l.description) : [])];
    const blocked = named.map((word) => place(lines.get(word))).filter((p) => p !== 'free');
    const res = send('update_recurring_schedule', { scheduleId: s.id, ...more, nextOnly, ...(withRead ? { nextOnlyRead: read.map((l) => l.id) } : {}) });
    if (blocked.length > 0) {
      const codes = blocked.flatMap((p) => (p === 'billed' ? [CODES.billed, 'line_id_unknown'] : [CODES[p] ?? 'line_id_unknown']));
      if (blocked.every((p) => p === 'removed' || p === 'closed') && named.length > 0 && res.ok) {
        // A line that was taken off already, and is taken off once more: nothing to refuse.
        assert.ok(!sent.some((l) => ['removed', 'closed'].includes(place(lines.get(l.description)))));
      } else return refusedIf(res, codes);
    }
    must(res, 'save');
    const wanted = [];
    for (const [word, l] of lines) {
      if (place(l) !== 'free' || sent.some((x) => x.description === word)) continue;
      if (withRead ? read.some((x) => x.description === word) : !l.stamped) {
        wanted.push(word);
        l.gone = 'removed';
      }
    }
    assert.deepEqual((res.nextOnlyRemoved ?? []).map((l) => l.description).sort(), wanted.sort(), 'the answer names what left');
    for (const l of sent) {
      Object.assign(lines.get(l.description), { price: l.unitPriceMinor, currency, stamped: false });
      order.set(l.description, (serial += 1));
    }
    for (const l of fresh) {
      lines.set(l.description, { id: null, item: l.itemId !== undefined, price: l.unitPriceMinor, currency, doc: null, gone: null, stamped: false, ask: null });
      order.set(l.description, (serial += 1));
    }
  }

  const drafts = () => docs().filter((d) => docStatus(d) === 'draft');
  const patch = (p) => send('update_recurring_schedule', { scheduleId: s.id, patch: p });
  let staleRead = null;
  const DAY = 86_400_000;
  const month = () => new Date(at).toISOString().slice(0, 7);

  const ACTS = {
    save: () => save(view().nextOnly),
    'planned save': () => save(view().nextOnly, { plan: true }),
    'blind save': () => save(view().nextOnly, { withRead: false }),
    'read a form': () => void (staleRead = view().nextOnly),
    'stale save': () => {
      if (staleRead !== null) save(staleRead);
      staleRead = null;
    },
    run: () => {
      // A locked month stays the month of the run, so its draft waits.
      if (locked === null) at += Math.floor(rnd() * 40) * DAY;
      if (chance(0.7)) rate();
      const dry = locked === null && !ended ? must(send('run_due_recurring', { dryRun: true }), 'dry').results : null;
      const { res } = run();
      if (dry === null || res.results.some((r) => ['failed', 'skipped_locked'].includes(r.outcome))) return;
      const net = (r) => (r.documentId == null ? null : db.prepare('SELECT subtotal_minor FROM document WHERE id = ?').pluck().get(r.documentId));
      const said = { due: ['drafted', 'issued'], issued: ['issued'], discarded: ['discarded'], skipped: ['skipped'] };
      assert.deepEqual(res.results.map((r) => r.periodKey), dry.map((r) => r.periodKey), 'the dry run names the same periods');
      for (const [i, d] of dry.entries()) {
        assert.ok(said[d.outcome].includes(res.results[i].outcome), JSON.stringify([d, res.results[i]]));
        if (d.outcome === 'due') assert.equal(d.amountMinor, net(res.results[i]), 'with the same amount');
      }
    },
    'run, cut': () => {
      at += 31 * DAY;
      const [name, on] = pick([
        ['before the draft', 'BEFORE INSERT ON document BEGIN'],
        ['at the mark', "BEFORE UPDATE OF one_off_draft ON recurring_schedule WHEN NEW.one_off_draft LIKE '%documentId%' BEGIN"],
        ['before the run row', 'BEFORE INSERT ON recurring_run_log BEGIN'],
        ['at the settle', 'BEFORE UPDATE OF next_run_date ON recurring_schedule BEGIN'],
      ]);
      log.push(name);
      db.exec(`CREATE TEMP TRIGGER cut ${on} SELECT RAISE(ABORT, 'power cut'); END`);
      try {
        run();
      } finally {
        db.exec('DROP TRIGGER cut');
      }
    },
    'run beside a second process': () => {
      at += 31 * DAY;
      db.exec("CREATE TEMP TRIGGER person AFTER INSERT ON document BEGIN UPDATE recurring_schedule SET due_days = COALESCE(due_days, 0) + 1; END");
      try {
        assert.deepEqual(run().made, []);
      } finally {
        db.exec('DROP TRIGGER person');
      }
    },
    'run, refused before the draft': () => {
      at += 31 * DAY;
      const { lines_json: json } = scheduleRow(w, s.id);
      db.prepare("UPDATE recurring_schedule SET lines_json = '[]' WHERE id = ?").run(s.id);
      assert.deepEqual(run().made, []);
      db.prepare('UPDATE recurring_schedule SET lines_json = ? WHERE id = ?').run(json, s.id);
    },
    'edit a draft': () => {
      const id = pick(drafts());
      if (id === undefined) return;
      const doc = must(send('get_document', { documentId: id }), 'doc');
      const kept = doc.lines.filter((l, i) => i === 0 || chance(0.6)).map((l) => ({ id: l.id, description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor + 5, taxCode: l.taxCode, ...(l.itemId ? { itemId: l.itemId } : {}) }));
      must(send('update_document', { documentId: id, patch: { lines: kept } }), 'edit');
    },
    cancel: () => {
      const id = pick(drafts());
      if (id === undefined) return;
      must(keyed('transition_document', { documentId: id, to: 'cancelled' }), 'cancel');
      for (const l of lines.values()) {
        if (l.doc === id) Object.assign(l, { doc: null, stamped: true });
        if (l.ask === id) l.ask = null;
      }
    },
    'hand issue': () => {
      const id = pick(drafts());
      if (id === undefined) return;
      if (locked !== null) ACTS['lock and open the month']();
      rate();
      must(keyed('issue_invoice', { invoiceId: id }), 'issue');
    },
    skip: () => {
      const row = scheduleRow(w, s.id);
      const res = keyed('skip_recurring_period', { scheduleId: s.id, period: row.next_run_date, reason: 'Ferien' });
      if (!res.ok) refusedIf(res, ['invalid_state', 'schedule_ended', 'invalid_input']);
    },
    'pause and resume': () => {
      const verb = scheduleRow(w, s.id).status === 'paused' ? 'resume_recurring_schedule' : 'pause_recurring_schedule';
      must(send(verb, { scheduleId: s.id }), verb);
    },
    'the rhythm': () => {
      const row = scheduleRow(w, s.id);
      const p = row.interval === 'monthly' ? { interval: 'weekly', anchorDate: new Date(at + 3 * DAY).toISOString().slice(0, 10) } : { interval: 'monthly', anchorDate: '2026-07-01' };
      must(patch(p), 'rhythm');
    },
    'the currency': () => {
      const to = currency === 'CHF' ? 'EUR' : 'CHF';
      const free = inPlace('free');
      listPrice(to);
      const res = patch({ currency: to });
      if (units && free.some(([, l]) => !l.item && l.currency !== to)) {
        listPrice(currency);
        return refusedIf(res, ['currency_mismatch']);
      }
      must(res, 'currency');
      for (const [, l] of free) {
        if (units && l.currency !== to) Object.assign(l, { price: PRICE[to], currency: to });
        else if (!units) l.currency = to;
        l.stamped = false;
      }
      currency = to;
    },
    'issue by itself or not': () => {
      autoIssue = !autoIssue;
      must(patch({ autoIssue }), 'autoIssue');
    },
    'lock and open the month': () => {
      if (locked === null) {
        locked = month();
        must(keyed('close_month', { period: locked }), 'close');
      } else {
        must(keyed('reopen_month', { period: locked }), 'reopen');
        locked = null;
      }
    },
    'merge the customer': () => {
      if (units) return;
      const targetId = must(keyed('create_contact', { partyRole: 'customer', name: `Gärtnerei Lindenhof ${++n}` }), 'contact').contact.id;
      must(keyed('contacts_merge', { sourceId: scheduleRow(w, s.id).contact_id, targetId }), 'merge');
    },
    'the bound': () => {
      if (!chance(0.3)) return;
      must(patch({ maxOccurrences: scheduleRow(w, s.id).occurrences_done + 2 }), 'bound');
    },
    end: () => {
      if (!chance(0.15)) return;
      must(send('end_recurring_schedule', { scheduleId: s.id }), 'end');
      ended = true;
    },
    'the build before': () => {
      // Its book: no line has an id or names a document. It put the whole list on a draft and cleared it at the settle, so a
      // list of its own is all on one draft that waits, or all on none.
      const listed = [...lines].filter(([, l]) => ['free', 'draft', 'open'].includes(place(l)));
      const [doc] = new Set(listed.map(([, l]) => l.doc));
      if (listed.length === 0 || listed.some(([, l]) => l.doc !== doc || l.ask !== null || billable(l) === null)) return;
      const period = doc === null ? null : db.prepare("SELECT substr(key, -10) FROM idempotency WHERE key LIKE 'recurring:%' AND result_json LIKE '%' || ? || '%'").pluck().get(doc);
      const settled = db.prepare("SELECT period_key FROM recurring_run_log WHERE schedule_id = ? AND outcome IN ('drafted', 'issued', 'discarded', 'skipped')").pluck().all(s.id);
      const unsettled = docs().filter((d) => !settled.includes(db.prepare("SELECT substr(key, -10) FROM idempotency WHERE key LIKE 'recurring:%' AND result_json LIKE '%' || ? || '%'").pluck().get(d)));
      if (doc === null ? unsettled.length > 0 : unsettled.length !== 1 || settled.includes(period)) return;
      log.push(doc === null ? 'all free' : 'all on a draft');
      const bare = JSON.parse(scheduleRow(w, s.id).next_only).map(({ id: _id, draft: _draft, open: _open, ...l }) => l);
      db.prepare('UPDATE recurring_schedule SET next_only = ?, one_off_draft = NULL WHERE id = ?').run(JSON.stringify(bare), s.id);
      const made = doc === null ? null : db.prepare('SELECT created_at FROM document WHERE id = ?').pluck().get(doc);
      const acts = db.prepare("SELECT at FROM audit_log WHERE entity_id = ? AND action IN ('recurring_schedule_updated', 'recurring_change_planned', 'recurring_index_confirmed')").pluck().all(s.id);
      const sure = acts.length > 0 && acts.every((a) => a.slice(0, 19) < made?.slice(0, 19));
      staleRead = null;
      for (const [, l] of listed) {
        l.stamped = false;
        if (doc === null) Object.assign(l, { price: billable(l), currency });
        else if (!sure) Object.assign(l, { doc: null, ask: doc, truth: doc });
        // The old list holds no currency: a draft made before a change of it cannot be told, so the model skips that one.
      }
      if (doc !== null && listed.some(([, l]) => l.currency !== currency)) for (const [, l] of listed) l.currency = currency;
    },
    answer: () => {
      const open = view().nextOnlyOpen;
      if (open.length === 0) return;
      const answers = open.map((o) => {
        const l = lines.get(o.line.description);
        // The person looks at the invoice, and answers what it says.
        if (l.ask !== null) return { id: o.id, billed: true };
        return { id: o.id, billed: false, unitPriceMinor: 777 };
      });
      const res = must(send('update_recurring_schedule', { scheduleId: s.id, patch: {}, oneOffOpen: answers }), 'answer');
      assert.equal(res.schedule.nextOnlyOpen.length, 0);
      for (const [i, o] of open.entries()) {
        const l = lines.get(o.line.description);
        if (answers[i].billed) l.gone = 'closed';
        else Object.assign(l, { price: 777, currency, stamped: false });
      }
    },
  };
  const OFTEN = { save: 3, run: 5, cancel: 2, 'hand issue': 2, 'read a form': 2, 'stale save': 3, 'lock and open the month': 2 };
  const weights = Object.keys(ACTS).flatMap((a) => Array(OFTEN[a] ?? 1).fill(a));
  const counts = {};
  try {
    for (let i = 0; i < steps; i += 1) {
      const act = pick(weights);
      const onEnded = ['run', 'cancel', 'hand issue', 'edit a draft', 'read a form'];
      if (ended && !onEnded.includes(act)) continue;
      at += 60_000;
      log.push(act);
      ACTS[act]();
      check();
      counts[act] = (counts[act] ?? 0) + 1;
    }
    // Every billed line is known by its id: an old form cannot bring it back.
    if (!ended) {
      for (const [word, l] of inPlace('billed')) {
        const res = send('update_recurring_schedule', { scheduleId: s.id, patch: {}, nextOnly: [{ ...enter(word, false, l.price), id: l.id ?? PROBE }] });
        refusedIf(res, ['one_off_billed', 'line_id_unknown']);
      }
    }
  } catch (e) {
    e.message = `seed ${seed}, units ${units}: ${log.slice(-14).join(' | ')}\n${e.message}`;
    throw e;
  } finally {
    w.deps.store.close();
  }
  return counts;
}

for (const units of [false, true]) test(`every line is in exactly one place after every act, units ${units ? 'on' : 'off'}`, () => {
  const total = {};
  const first = Number(process.env.TILL_ONE_OFF_SEED ?? 1);
  for (let seed = first; seed < first + Number(process.env.TILL_ONE_OFF_ORDERS ?? 60); seed += 1) {
    for (const [act, times] of Object.entries(play(seed, { units, steps: 40 }))) total[act] = (total[act] ?? 0) + times;
  }
  assert.ok(Object.keys(total).length >= 18, `every kind of act ran: ${JSON.stringify(total)}`);
});

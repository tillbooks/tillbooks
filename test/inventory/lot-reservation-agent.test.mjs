// J01 US-J01.20: the agent names free goods for a line on its own; taking away what a PERSON named is a proposal. The
// proposal holds for the lots as they stood when it was made. Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { readAsks } from '../../dist/core/inventory/lotReservationRows.js';
import { namedByPersons } from '../../dist/core/stock/lotAsks.js';
import { lotScene } from './lot-reservation-support.mjs';

function scene() {
  const s = lotScene();
  s.set('stock.lot_merge', 'on');
  const [a, b] = [s.lot('A', '2027-01-01', 10), s.lot('B', '2027-06-01', 10)];
  const [o, p] = [s.order(6), s.order(6)];
  const agent = (line, lots) =>
    JSON.parse(callTool({ ...s.w.ctx, origin: undefined, actor: 'agent' }, 'sales_order_reserve_lots', { workspaceId: s.w.workspaceId, soLineId: line.lineId, lots: Object.entries(lots).map(([lotId, qty]) => ({ lotId, qty })), idempotencyKey: s.w.key('ag') }).content[0].text);
  const approve = (draft) => getAction('approve_drafted_action').run({ ...s.w.ctx, origin: undefined }, { workspaceId: s.w.workspaceId, actionId: draft.actionId });
  const asks = (line) => Object.fromEntries(readAsks(s.w.ctx, { soLineId: line.lineId }).filter((x) => x.ask > 0).map((x) => [x.lotId, x.ask]));
  const persons = (line) => Object.fromEntries(namedByPersons(s.w.ctx, line.lineId));
  const direct = (r, why) => assert.deepEqual([r.ok, r.drafted], [true, undefined], `${why}: ${JSON.stringify(r)}`);
  const drafted = (r, why) => { assert.deepEqual([r.drafted, r.dialCapability], [true, 'issue'], `${why}: ${JSON.stringify(r)}`); return r; };
  return { s, a, b, o, p, agent, approve, asks, persons, direct, drafted };
}

test('an agent names free goods and changes its own names directly', () => {
  const { a, b, o, p, agent, asks, direct } = scene();
  direct(agent(o, { [a]: 4 }), 'free goods');
  direct(agent(o, { [a]: 2, [b]: 3 }), 'less of its own');
  direct(agent(o, {}), 'its own released');
  direct(agent(p, { [a]: 6 }), 'for another order');
  assert.deepEqual([asks(o), asks(p)], [{}, { [a]: 6 }]);
});

test('what a person named is lowered or released by a proposal only, and then the goods can go to another order', () => {
  const { s, a, b, o, p, agent, approve, asks, direct, drafted } = scene();
  s.reserve(o, { [a]: 4 });
  s.reserve(p, { [a]: 6 });
  const rows = s.rows();
  for (const [lots, why] of [[{}, 'released'], [{ [a]: 3 }, 'lowered'], [{ [b]: 4 }, 'another lot instead']]) drafted(agent(o, lots), why);
  assert.deepEqual([asks(o), s.rows()], [{ [a]: 4 }, rows], 'nothing is written');
  direct(agent(o, { [a]: 4, [b]: 2 }), 'more beside it');
  direct(agent(o, { [a]: 4 }), 'back to what the person said');
  const draft = drafted(agent(o, {}), 'released');
  const done = approve(draft);
  assert.ok(done.ok, JSON.stringify(done));
  assert.deepEqual(asks(o), {});
  // A person took over what the agent had named: from then on it is theirs.
  direct(agent(o, { [b]: 2 }), 'free goods');
  s.reserve(o, { [b]: 3 });
  drafted(agent(o, { [b]: 2 }), 'the person said three');
  // What the verb refuses is refused, not proposed.
  assert.equal(agent(o, { [b]: 0 }).error, 'invalid_qty');
});

test('the proposal is void when the lots of the line change meanwhile', () => {
  const changes = {
    'a person names other lots': ({ s, a, b, o }) => s.reserve(o, { [a]: 4, [b]: 1 }),
    'the named goods leave in part': ({ s, a, o }) => s.deliver(o, 1, { lotId: a }),
    'the lot is merged into another': ({ s, a, o }) => s.merge(a, s.lot('C', '2027-01-01', 1)),
    'the lot is blocked': ({ s, a }) => s.w.must('lot_set_status', { lotId: a, status: 'held', idempotencyKey: s.w.key('h') }),
    'the lot wanted instead is blocked': ({ s, b }) => s.w.must('lot_set_status', { lotId: b, status: 'held', idempotencyKey: s.w.key('h') }),
  };
  for (const [why, change] of Object.entries(changes)) {
    const x = scene();
    x.s.reserve(x.o, { [x.a]: 4 });
    const draft = x.drafted(x.agent(x.o, { [x.b]: 4 }), why);
    change(x);
    const before = x.s.rows();
    assert.equal(x.approve(draft).error, 'vorschlag_stale', why);
    assert.equal(x.s.rows(), before, why);
  }
  const x = scene();
  x.s.reserve(x.o, { [x.a]: 4 });
  const draft = x.drafted(x.agent(x.o, { [x.b]: 4 }), 'nothing changed');
  x.s.reserve(x.p, { [x.a]: 1 });
  assert.ok(x.approve(draft).ok, 'another line of another order changes nothing here');
});

test('goods a person named stay theirs through a delivery, its reversal and a merge', () => {
  const { s, a, b, o, agent, persons, direct, drafted } = scene();
  s.reserve(o, { [a]: 4 });
  direct(agent(o, { [a]: 4, [b]: 2 }), 'two more by the agent');
  const note = s.deliver(o, 3, { lotId: a });
  assert.deepEqual(persons(o), { [a]: 1 });
  s.reverse(note);
  assert.deepEqual(persons(o), { [a]: 4 });
  // Delivered from a lot nobody named: the line needs less, and the reversal gives back what that cut.
  const c = s.lot('C', '2027-01-01', 10);
  const other = s.deliver(o, 5, { lotId: c });
  assert.deepEqual(persons(o), { [a]: 1 });
  s.reverse(other);
  assert.deepEqual(persons(o), { [a]: 4 });
  s.merge(a, c);
  assert.deepEqual(persons(o), { [c]: 4 });
  drafted(agent(o, { [b]: 2 }), 'released under its new number');
  direct(agent(o, { [c]: 4 }), 'only what the agent had added');
});

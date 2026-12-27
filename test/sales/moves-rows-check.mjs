// THE CHECK OF THE ONE READING (`src/core/sales/itemUnitMovesRows.ts`), by change and without a second model.
//
// Every field of an answer the real verb gave is changed alone, and exactly the value its table names changes: no other value, no
// key, no row. A field the table says is not said changes nothing. A record more or less is one row more or less.
// The verb's own test files hand in every answer they get, so the scenes are the verb's, never drawn for this check.
import assert from 'node:assert/strict';
import { movesInRows, MOVES_FIELDS, PRICE_REFUSALS } from '../../dist/core/sales/itemUnitMovesRows.js';

const LISTS = [['units', 'unit'], ['prices', 'price'], ['packs', 'pack'], ['written', 'written'], ['sets', 'set']];
const copy = (x) => JSON.parse(JSON.stringify(x));
const other = (v) => (typeof v === 'string' ? `${v}~` : typeof v === 'number' ? v + 1 : typeof v === 'boolean' ? !v : '~');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** The cells that differ, as `row.value`; throws where a row came, went or changed its key. */
function cells(base, next, why) {
  assert.deepEqual(next.map((r) => r.say), base.map((r) => r.say), `${why}: a key or a row changed`);
  return base.flatMap((r, i) => Object.keys(r.values).filter((k) => !same(r.values[k], next[i].values[k])).map((k) => `${i}.${k}`));
}
/** Inside one value: the fields that differ. */
const inside = (a, b) => Object.keys(a).filter((k) => !same(a[k], b[k]));

/**
 * @param answer one answer of `item_unit_moves`
 * @param seen   collects `table.field` for every field that stood in the answer
 */
export function rowsHold(answer, seen) {
  const { ok: _ok, ...a } = copy(answer);
  const base = movesInRows(a);
  const reads = (change) => {
    const b = copy(a);
    change(b);
    return movesInRows(b);
  };
  let offset = 0;
  for (const [list, table] of LISTS) {
    a[list].forEach((record, i) => {
      const row = offset + i;
      for (const key of Object.keys(record)) {
        seen.add(`${table}.${key}`);
        const decl = MOVES_FIELDS[table][key];
        assert.ok(decl !== undefined, `${table}.${key} is in no table`);
        const why = `${list}[${i}].${key}`;
        if (table === 'price' && (key === 'from' || key === 'to')) {
          for (const sk of Object.keys(record[key])) {
            seen.add(`side.${sk}`);
            const d = MOVES_FIELDS.side[sk];
            assert.ok(d !== undefined, `side.${sk} is in no table`);
            if (sk === 'error') assert.ok(PRICE_REFUSALS.includes(record[key][sk]), `a refusal nobody has a word for: ${record[key][sk]}`);
            const leaves = sk === 'stated' ? Object.keys(record[key].stated).map((leaf) => (b) => (b[list][i][key].stated[leaf] = other(record[key].stated[leaf]))) : [(b) => (b[list][i][key][sk] = other(record[key][sk]))];
            for (const change of leaves) {
              const next = reads(change);
              const got = cells(base, next, `${why}.${sk}`);
              if (typeof d === 'string') assert.deepEqual(got, [], `${why}.${sk} is not said, and changed a row`);
              else {
                assert.deepEqual(got, [`${row}.${key}`], `${why}.${sk}`);
                assert.deepEqual(inside(base[row].values[key], next[row].values[key]), [d.as], `${why}.${sk}`);
              }
            }
          }
          continue;
        }
        const next = reads((b) => (b[list][i][key] = Array.isArray(record[key]) ? [...record[key], '~'] : other(record[key])));
        const got = cells(base, next, why);
        if (typeof decl === 'string') assert.deepEqual(got, [], why);
        else {
          assert.ok(got.includes(`${row}.${decl.as}`), why);
          // Beside it only the unit of a quantity, where the table says so.
          const beside = got.filter((cell) => cell !== `${row}.${decl.as}`).map((cell) => cell.slice(cell.indexOf('.') + 1));
          // `also` names them all: a range always has its unit, a side only where it has a step. A unit that is not the line's moves none.
          const line = key === 'workedOutFrom' || record.workedOutFrom === undefined;
          const must = (decl.also ?? []).filter((name) => line && (name === 'range' || base[row].values[name].step !== null));
          assert.deepEqual(beside.sort(), must.sort(), why);
          for (const name of beside) assert.deepEqual(inside(base[row].values[name], next[row].values[name]), [name === 'range' ? 'unit' : 'step'], `${why}: ${name}`);
        }
      }
    });
    // A record more is one row more, at its place, and one less is one row less: none is left out, none is merged.
    if (a[list].length > 0) {
      const more = reads((b) => b[list].push(copy(a[list].at(-1))));
      const end = offset + a[list].length;
      // A further written line also moves the count of lines not named, which is held below.
      const rest = (rows) => rows.filter((r) => r.say !== 'written_more');
      assert.deepEqual(rest(more), rest([...base.slice(0, end), base[end - 1], ...base.slice(end)]), `${list}: one more`);
      const less = reads((b) => b[list].pop());
      assert.deepEqual(rest(less), rest([...base.slice(0, end - 1), ...base.slice(end)]), `${list}: one less`);
    }
    offset += a[list].length;
  }
  const records = offset;
  for (const key of Object.keys(a)) {
    seen.add(`answer.${key}`);
    const decl = MOVES_FIELDS.answer[key];
    assert.ok(decl !== undefined, `answer.${key} is in no table`);
    if (LISTS.some(([list]) => list === key)) continue;
    if (typeof decl === 'string') {
      const next = reads((b) => (b[key] = Array.isArray(a[key]) ? [...a[key], '2999-01-01'] : a[key] !== null && typeof a[key] === 'object' ? { ...a[key], more: '~' } : other(a[key])));
      assert.deepEqual(next, base, `answer.${key} is not said, and changed a row`);
    } else if ('inEvery' in decl) {
      assert.deepEqual(cells(base, reads((b) => (b[key] = other(a[key]))), key), base.map((_, i) => `${i}.${decl.inEvery}`), key);
    }
  }
  // The three figures of the head that have a row of their own: there only where there is something to say, and then with the figure.
  const tail = (rows) => rows.slice(records).map((r) => r.say);
  const own = (rows, say) => rows.find((r) => r.say === say)?.values;
  for (const n of [0, 1, a.payersLeft + 3]) {
    const next = reads((b) => (b.payersLeft = n));
    assert.deepEqual(own(next, 'payers_more'), n > 0 ? { count: n, day: a.day } : undefined, `payersLeft ${n}`);
    assert.deepEqual(tail(next).filter((s) => s !== 'payers_more'), tail(base).filter((s) => s !== 'payers_more'));
    assert.deepEqual(next.slice(0, records), base.slice(0, records));
  }
  for (const n of [a.written.length, a.written.length + 1, a.written.length + 40]) {
    const next = reads((b) => (b.writtenCount = n));
    assert.deepEqual(own(next, 'written_more'), n > a.written.length ? { count: n, named: a.written.length, day: a.day } : undefined, `writtenCount ${n}`);
    assert.deepEqual(next.slice(0, records), base.slice(0, records));
  }
  const held = reads((b) => (b.withheld = 'read_sales'));
  assert.deepEqual(own(held, 'written_withheld'), { day: a.day });
  const open = reads((b) => delete b.withheld);
  assert.equal(own(open, 'written_withheld'), undefined);
  assert.deepEqual(open.slice(0, records), base.slice(0, records));
}

/** Every field of every table, as `table.field`. */
export const ALL_FIELDS = Object.entries(MOVES_FIELDS).flatMap(([table, fields]) => Object.keys(fields).map((key) => `${table}.${key}`));

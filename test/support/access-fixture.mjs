// Test fixtures that seed the access tables directly (a `user` row, a `workspace_member` row, an expired invite)
// write behind the access gate (`src/core/access/accessGate.ts`, the Verwaltung rebuild point 2): the triggers refuse
// every such write while the gate is closed. `fixtureDb(target)` is `target.db` (or a raw db) whose statements run
// with the gate open under the reason `test_fixture`, statement by statement, so nothing else in the test is gated
// differently from production.
import { withAccessGate } from '../../dist/core/access/accessGate.js';

export function fixtureDb(target) {
  const db = typeof target.prepare === 'function' ? target : target.db;
  const gated = (fn) => withAccessGate(db, 'test_fixture', fn);
  return {
    prepare(sql) {
      const st = db.prepare(sql);
      return {
        run: (...a) => gated(() => st.run(...a)),
        get: (...a) => gated(() => st.get(...a)),
        all: (...a) => gated(() => st.all(...a)),
      };
    },
    exec: (sql) => gated(() => db.exec(sql)),
  };
}

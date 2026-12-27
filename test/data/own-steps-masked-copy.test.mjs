/**
 * A masked copy of a company with checklist steps of its own (G22 §13): the days and months a step is asked for are no words
 * of a person. Masked away, the step was never asked again and the copy closed its months without it.
 *
 * SYNTHETIC BY CONSTRUCTION: every company, person and date is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { environmentCopy, key, must, ownSteps } from './restored-company-support.mjs';

const OLD_MASK = { maskScope: 'name_patterns', maskingReason: 'Vergleich' };
for (const more of [{ sanitize: 'pseudonymize' }, { sanitize: 'structure_synthetic' }, { sanitize: 'structure_synthetic', ...OLD_MASK }])
  test(`a masked copy (${Object.values(more).join(', ')}) still asks the company's own steps, without their words`, (t) => {
    const copy = environmentCopy(t, (i) => ownSteps(i, { months: [1, 4], instruction: 'Bei Frau Beispiel holen' }), more);
    const { workspaceId } = copy.store.db.prepare('SELECT workspace_id AS workspaceId FROM checklist_own_step').get();
    const [step] = must(copy.run('checklist_steps', { workspaceId }), 'steps').steps;
    assert.deepEqual([step.from, step.months, step.holdsClose], ['2026-01-01', [1, 4], true]);
    const asked = (period) => copy.run('close_month', { workspaceId, period, idempotencyKey: key() }).error;
    assert.equal(asked('2026-01'), 'own_steps_open');
    const rows = ['checklist_own_step', 'checklist_run_own_step', 'checklist_item_note', 'opening_draft'].map((table) => copy.store.db.prepare(`SELECT * FROM ${table}`).all());
    assert.doesNotMatch(JSON.stringify(rows), /Lagerliste|Beispiel|kommt am 7/);
    // Amounts either stay as they were (pseudonymize), are all moved, or the half-typed opening is left out.
    const draft = rows[3].map((r) => JSON.parse(r.lines_json)[0].debitMinor);
    if (more.maskScope !== undefined) assert.deepEqual(draft, []);
    else assert.equal(draft[0] === 1250000, more.sanitize === 'pseudonymize');
  });

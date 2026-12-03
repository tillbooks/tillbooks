// @ts-check
/**
 * D213 (P8 re-cut): `decisionCallRefusal` is held to the ENGINE. For every combination of the owner's grant, the
 * owner's-word setting, a carried word (valid or malformed), `allowFuture`, the batch mode, an over-long reason and an
 * empty or oversized batch, each decision verb is called for real on ids that do not exist, by the agent and a person: when the check names a refusal, the real call answers
 * that very code (and reason); when it names none, the real call reached the row (`not_found`, per id in a batch).
 * And `explain_permission` answers exactly that: the refusal, or `decide_per_vorschlag`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from './support.mjs';

const mcp = (deps, name, args) => JSON.parse(/** @type {any} */ (callTool(deps, name, args).content[0]).text);
const run = (deps, actor, name, input) => /** @type {any} */ (getAction(name)).run({ ...deps, actor }, input);

const GOOD_WORD = { quote: 'ja, freigegeben', saidAt: '2026-07-16T00:00:00.000Z' };
const BAD_WORD = { quote: '', saidAt: 'nicht ein Datum' };

test('the call-level refusals equal the engine for every combination, and explain says the same', () => {
  const failures = [];
  let cases = 0;
  for (const grant of ['off', 'reject', 'decide']) {
    for (const wordSetting of ['off', 'on']) {
      for (const batchMode of [null, 'single']) {
        const deps = freshDeps();
        const { workspaceId } = mintWorkspace(deps);
        const set = (key, value) => assert.equal(run(deps, 'studio', 'settings_set', { workspaceId, key, value, reason: 'probe', idempotencyKey: `dc-${key}-${value}` }).ok, true);
        if (grant !== 'off') set('agent.decide_proposals', grant);
        if (wordSetting === 'on') set('agent.approve_on_owner_word', 'on');
        if (batchMode !== null) set('attention.approval_batch_mode', batchMode);
        set('agent.batch_max_items', 2);
        for (const seat of ['agent', 'studio']) {
        const as = { ...deps, actor: seat };
        for (const word of [undefined, GOOD_WORD, BAD_WORD]) {
          for (const allowFuture of [undefined, true]) {
            for (const variant of ['base', 'longReason', 'emptyIds', 'tooMany']) {
            for (const verb of ['approve_drafted_action', 'reject_drafted_action', 'approve_drafted_actions', 'reject_drafted_actions']) {
              const batch = verb.endsWith('s');
              if (allowFuture !== undefined && verb !== 'approve_drafted_action') continue;
              if (variant === 'longReason' && !verb.startsWith('reject')) continue;
              if ((variant === 'emptyIds' || variant === 'tooMany') && !batch) continue;
              const ids = variant === 'emptyIds' ? [] : variant === 'tooMany' ? ['agent_action_n1', 'agent_action_n2', 'agent_action_n3'] : ['agent_action_nope'];
              const input = {
                ...(batch ? { ids } : { actionId: 'agent_action_nope' }),
                ...(word !== undefined ? { ownerWord: word } : {}),
                ...(allowFuture !== undefined ? { allowFuture } : {}),
                ...(verb.startsWith('reject') ? { reason: variant === 'longReason' ? 'x'.repeat(501) : 'probe' } : {}),
                idempotencyKey: `dc-${cases}`,
              };
              cases += 1;
              const label = `${seat} ${verb} ${variant} grant=${grant} word=${wordSetting} batch=${batchMode} carried=${word === undefined ? 'none' : word === GOOD_WORD ? 'good' : 'bad'} future=${allowFuture}`;
              const asked = mcp(as, 'explain_permission', { workspaceId, verb, input });
              const real = mcp(as, verb, { ...input, workspaceId });
              const reachedRow = batch ? real.ok === true && (real.items ?? []).every((/** @type {any} */ i) => i.ok === false) : real.error === 'not_found';
              if (asked.verdict === 'decide_per_vorschlag') {
                if (!reachedRow) failures.push(`${label}: explain says per Vorschlag, the call answered ${JSON.stringify(real).slice(0, 160)}`);
              } else if (asked.verdict === 'refuse') {
                if (real.ok !== false || real.error !== asked.reason) failures.push(`${label}: explain refuses ${asked.reason}, the call answered ${JSON.stringify(real).slice(0, 160)}`);
              } else {
                failures.push(`${label}: unexpected verdict ${asked.verdict} (${asked.reason})`);
              }
            }
            }
          }
        }
        }
        deps.store.close();
      }
    }
  }
  assert.ok(cases > 100, `${cases} cases`);
  assert.deepEqual(failures, []);
});

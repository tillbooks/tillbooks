/**
 * D213 (R18 of the MCP-first audit): EVERY COOKBOOK RECIPE RUNS. The six recipes in `site-docs/mcp/cookbook/` are
 * published claims about what an agent's calls answer. This suite runs each one, step by step, against a temp
 * book over `callTool` (the exact path the MCP server's `tools/call` takes): the agent seat as the stdio server
 * seats it, and the person seat (`studio`) where a step is the person's. Each step must answer as the page says:
 * it runs, it drafts a Vorschlag in the named dial family, or it is refused with the named error. A step that
 * names answer fields must carry them.
 *
 * Every agent step is sent the way an agent on the default `essentials` profile sends it: a listed tool directly, any
 * other tool as `call_tool { name, args }` (`routeOf`). A tool `call_tool` does not dispatch is sent directly, as
 * the `full` profile lists it, and is allowed only for a step the page shows as refused.
 *
 * It also holds each page's call blocks to the recipe data (`renderRecipeBlock`), so a page cannot show a call the
 * suite does not run.
 *
 * HOW IT BITES: flip a family's default to `auto`, or let the agent approve its own Vorschlag, and a `drafts` or a
 * `refused` step fails; rename an argument and the step's verb refuses it; edit a page by hand and the block
 * comparison fails.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { callTool } from '../../dist/api/mcp.js';
import { createScheduler } from '../../dist/api/scheduler.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { AT, mintWorkspace } from './support.mjs';
import { RECIPES, resolved, renderRecipeBlock, blockBetween, routeOf } from './mcp-cookbook-recipes.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * A clock that moves one second per reading, from the support suite's instant. A real book's clock moves, and the
 * autobook step books only lines that arrived AFTER the grant (`created_at > granted_at`), which a pinned clock
 * can never show. Every reading stays on the same Swiss day, so the digest's day is AT's.
 */
function steppingClock() {
  let ms = Date.parse(AT);
  return { now: () => new Date((ms += 1000)).toISOString() };
}

/** A fresh book with one workspace, and a caller for each seat. */
function world() {
  const clock = steppingClock();
  const deps = { store: new SqliteStore({ clock }), clock, ids: sequenceIdGen(), actor: 'agent' };
  const { workspaceId, accId } = mintWorkspace(deps, 'Muster Velo GmbH', 'cookbook-ws');
  const seats = { agent: deps, person: { ...deps, actor: 'studio' } };
  const call = (who, tool, args) => {
    const input = { workspaceId, ...args };
    // An essentials connection reaches an unlisted tool through `call_tool`, which answers the verb's own result.
    const raw = who === 'agent' && routeOf(tool) === 'call_tool' ? callTool(seats.agent, 'call_tool', { name: tool, args: input }) : callTool(seats[who], tool, input);
    return { raw, body: JSON.parse(raw.content[0].text) };
  };
  const w = {
    deps,
    workspaceId,
    accId,
    call,
    /** A setup call as the person: it must succeed, or the recipe's premise is false. */
    person(tool, args) {
      const { body } = call('person', tool, args);
      assert.equal(body.ok, true, `setup ${tool}: ${JSON.stringify(body)}`);
      return body;
    },
  };
  return w;
}

for (const recipe of RECIPES) {
  test(`cookbook: ${recipe.page} runs as its page says`, () => {
    const w = world();
    recipe.setup(w);
    const answers = {};
    recipe.steps.forEach((step, i) => {
      const where = `${recipe.page} step ${i + 1} (${step.who} ${step.tool})`;
      const args = resolved(step.args, answers, w);
      const { raw, body } = w.call(step.who, step.tool, args);
      if (step.expect === 'runs') {
        assert.equal(body.ok, true, `${where} should run: ${JSON.stringify(body).slice(0, 600)}`);
        assert.notEqual(body.drafted, true, `${where} should run, not draft`);
        assert.notEqual(raw.isError, true, `${where}: a run is no tool error`);
      } else if (step.expect === 'drafts') {
        assert.equal(body.ok, true, `${where} should draft: ${JSON.stringify(body).slice(0, 600)}`);
        assert.equal(body.drafted, true, `${where} should draft a Vorschlag: ${JSON.stringify(body).slice(0, 400)}`);
        assert.equal(body.dialCapability, step.family, `${where}: the family`);
        if (step.reason !== undefined) assert.equal(body.reason, step.reason, `${where}: the reason`);
      } else {
        assert.equal(body.ok, false, `${where} should be refused: ${JSON.stringify(body).slice(0, 600)}`);
        assert.equal(body.error, step.error, `${where}: the refusal`);
        assert.equal(raw.isError, true, `${where}: a refusal says isError (R11)`);
      }
      for (const [field, value] of Object.entries(step.answer ?? {})) {
        assert.deepEqual(body[field], value, `${where}: answer field ${field}`);
      }
      if (step.as !== undefined) answers[step.as] = body;
      // The scheduler tick `till up` runs on its own: the autopilot steps, once, for this workspace.
      if (step.tick === true) createScheduler(w.deps, { ruleMiner: false }).autopilotTickOnce(w.workspaceId);
    });
    if (recipe.page === 'autobook') {
      // The page says the tick booked the new line by the rule, as the person who granted it.
      const booked = answers.digest.booked;
      assert.equal(booked.length, 1, `the digest lists the one automatic booking: ${JSON.stringify(answers.digest)}`);
    }
  });

  test(`cookbook: the call blocks of ${recipe.page}.mdx are the ones this suite runs`, () => {
    const page = readFileSync(join(ROOT, 'site-docs/mcp/cookbook', `${recipe.page}.mdx`), 'utf8');
    const block = blockBetween(page, 'calls');
    assert.notEqual(block, null, `${recipe.page}.mdx has no GENERATED:calls block`);
    assert.equal(block, renderRecipeBlock(recipe), `${recipe.page}.mdx is stale: regenerate its call blocks from the recipe data`);
  });
}

test('cookbook: every agent step is reachable on the essentials profile, listed or through call_tool', () => {
  const unreachable = [];
  for (const recipe of RECIPES) {
    recipe.steps.forEach((step, i) => {
      if (step.who !== 'agent' || routeOf(step.tool) !== 'full') return;
      // A tool call_tool refuses may appear only as a refusal: the page shows what the tool answers under the full
      // profile, and on essentials the agent cannot make the call at all.
      if (step.expect !== 'refused') unreachable.push(`${recipe.page} step ${i + 1} ${step.tool}`);
    });
  }
  assert.deepEqual(unreachable, [], 'agent steps that only the full profile can make, yet the page shows as working');
});

test('cookbook: there are six recipes, each with its own page in docs.json', () => {
  const docs = JSON.parse(readFileSync(join(ROOT, 'site-docs/docs.json'), 'utf8'));
  const pages = new Set();
  const walk = (node) => {
    if (typeof node === 'string') pages.add(node);
    else if (Array.isArray(node)) node.forEach(walk);
    else if (node !== null && typeof node === 'object') Object.values(node).forEach(walk);
  };
  walk(docs.navigation);
  assert.equal(RECIPES.length, 6);
  for (const r of RECIPES) assert.ok(pages.has(`mcp/cookbook/${r.page}`), `docs.json does not list mcp/cookbook/${r.page}`);
});

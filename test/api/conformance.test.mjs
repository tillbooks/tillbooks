/**
 * D14.2, the MCP conformance gate.
 *
 * This is NOT a suite over today's 51 verbs. It is a STANDING CI gate: every rule below is derived
 * from `ACTIONS`, so a verb appended to the registry next month is held to the identical contract
 * with nobody editing this file, and it goes RED if it breaks it. The only per-verb knowledge lives
 * in `conformance-contract.mjs`, which a human must consciously edit (see the note there).
 *
 * The contract a verb must satisfy, and why each rule earns its place:
 *
 *  1. IDENTITY (§H-ENUM). The tool name is a stable external contract, so it is unique, snake_case,
 *     and identical on the wire to its registry name. A description that is missing, duplicated or
 *     one word is a defect: it is the only thing an agent has to choose the verb with.
 *  2. SCHEMA. `inputSchema` is a well-formed object schema whose `required` names are all declared.
 *     An agent that cannot trust the schema falls back to guessing arguments.
 *  3. HONEST ANNOTATIONS. `readOnlyHint` defaults to FALSE in the MCP spec, so a read verb must SAY
 *     it is read-only, and a write verb must never claim it. Asserted on the real wire, and the
 *     claim is then TESTED (rule 4), because an untested hint is marketing. Every tool also carries a
 *     non-empty human `title` (in `Tool.title` and `annotations.title`), and every write states its
 *     `destructiveHint`.
 *  4. READ MEANS READ. Every read verb is called and the whole database is compared before and
 *     after. A read verb that writes is the failure mode a client cannot defend against.
 *  5. STRUCTURED ERRORS. Garbage in gives `{ok:false, error:'<stable code>'}`. Never a throw, never
 *     a promise, never `unexpected_error` (which means an exception escaped the verb into the catch
 *     guard), and never a stack trace or a filesystem path in the payload.
 *  6. TENANT DISCIPLINE. A ctx verb with a missing tenant is `invalid_input` and with an unknown one
 *     is `workspace_not_found`. Two distinct codes, and never a silent `ok` on a typo'd tenant.
 *  7. THE FACES AGREE. The same call through the registry, through MCP `callTool` and through REST
 *     returns the identical Result, and a domain rejection is never an MCP protocol error.
 *  8. IDEMPOTENCY, the headline. Every write verb is called TWICE with the identical input and the
 *     database is compared row by row. A key-carrying verb must replay: both calls ok, identical
 *     results, not one row different anywhere. This is the money path, so rule 9 counts the rows of
 *     `post_entry` by hand as well rather than trusting a snapshot to have noticed.
 * 10. APPEND-ONLY, guarded at the layer that enforces it. Immutability is not a TypeScript check, it
 *     is five BEFORE triggers in `schema.ts`, so the rule asserts the TRIGGERS are present and still
 *     abort. A sweep of the verbs would be vacuous: the database refuses before a verb gets a say.
 * 11. REVERSAL SYMMETRY. Every entry carrying `reverses_entry_id` nets its original back to zero,
 *     account by account, in base minor units. Derived from the DATA, so a capability that invents
 *     its own reversal path is covered without anyone knowing the path exists.
 * 12. §H-TENANT, isolation and not merely rejection. Rule 6 covers the tenant that is missing or
 *     unknown. This covers the tenant that is real and WRONG, which is the shape a leak actually
 *     takes: valid workspace, valid session, entity ids belonging to somebody else.
 *
 * RULES 10 TO 12 ARE PROVEN BY MUTATION (D85). `invariant-mutation.test.mjs` breaks each one and
 * proves it goes red, driving the SAME detectors from `invariants.mjs` that these rules drive. A
 * money-path assertion nobody has watched fail is the vacuous kind, and the vacuous kind reports
 * safety it never measured.
 *
 * TWO OF CLAUDE.md's FIVE INVARIANTS ARE DELIBERATELY ABSENT, because each was already standing here
 * and a second copy is not a second guarantee. Idempotent-on-rows IS rule 8. Balanced (debits equal
 * credits) is structural in `postEntry.ts`, the one door every posting verb goes through.
 *
 * Everything runs offline against fresh in-memory stores.
 *
 * The rules stand in four parts, so none nears the time a file may take: rules 1 to 6 here, rule 7 in
 * `conformance-b`, rules 8 and 9 in `conformance-c`, rules 10 to 12 in `conformance-d`; helpers in `conformance-support.mjs`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTIONS, getAction } from '../../dist/api/registry.js';
import { toolDescription } from '../../dist/api/mcp.js';
import { advertisedRequired } from '../../dist/api/idempotency-contract.js';
import { freshDeps, mintWorkspace } from './support.mjs';
import {
  READ_SCENARIOS,
  READ_SCENARIO_FLOOR,
  READ_WRITE_CARVEOUTS,
  fixture,
  seatFor,
} from './conformance-contract.mjs';
import { isCtx, reads, snapshotByTable, snapshot, changedTables, collector, validFiller, hostileInputs, withWire } from './conformance-support.mjs';

// --- Rule 1, identity (§H-ENUM) ----------------------------------------------------------------

test('conformance: every verb has a stable snake_case name and a usable description', () => {
  const c = collector();
  const seenNames = new Set();
  const seenSummaries = new Map();
  for (const a of ACTIONS) {
    c.check(/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(a.name), `${a.name}: a tool name must be snake_case`);
    c.check(!seenNames.has(a.name), `${a.name}: duplicate tool name`);
    seenNames.add(a.name);

    c.check(a.kind === 'read' || a.kind === 'write', `${a.name}: kind must be read or write`);
    c.check(typeof a.run === 'function', `${a.name}: run must be a function`);

    const s = a.summary;
    c.check(typeof s === 'string' && s.length >= 12, `${a.name}: description is missing or too short`);
    c.check(typeof s === 'string' && s.trim().split(/\s+/).length >= 3, `${a.name}: description is not a sentence`);
    c.check(typeof s === 'string' && /^[A-Z]/.test(s), `${a.name}: description should start with a capital`);
    c.check(typeof s === 'string' && s.trim().endsWith('.'), `${a.name}: description should end in a full stop`);
    const twin = seenSummaries.get(s);
    c.check(twin === undefined, `${a.name}: shares its description with ${twin} (an agent cannot tell them apart)`);
    seenSummaries.set(s, a.name);

    c.check(getAction(a.name) === a, `${a.name}: getAction does not resolve to this action`);
  }
  c.done('identity');
});

test('conformance: a verb named like a read is a read, and one named like a write is a write', () => {
  // A mislabelled kind is invisible in review and lies to every client through `readOnlyHint`.
  const READ_PREFIXES = ['get_', 'list_'];
  const WRITE_PREFIXES = ['create_', 'update_', 'delete_', 'archive_', 'unarchive_', 'set_', 'post_', 'save_'];
  const c = collector();
  for (const a of ACTIONS) {
    if (READ_PREFIXES.some((p) => a.name.startsWith(p))) {
      c.check(a.kind === 'read', `${a.name}: named like a read but declared ${a.kind}`);
    }
    if (WRITE_PREFIXES.some((p) => a.name.startsWith(p))) {
      c.check(a.kind === 'write', `${a.name}: named like a write but declared ${a.kind}`);
    }
  }
  c.done('name and kind agreement');
});

// --- Rule 2, schema ----------------------------------------------------------------------------

test('conformance: every verb declares a well-formed input schema', () => {
  const c = collector();
  for (const a of ACTIONS) {
    const s = a.inputSchema;
    c.check(s !== null && typeof s === 'object', `${a.name}: no input schema`);
    if (s === null || typeof s !== 'object') continue;
    c.check(s.type === 'object', `${a.name}: an MCP inputSchema must be type object`);
    c.check(s.properties !== null && typeof s.properties === 'object', `${a.name}: properties must be an object`);
    c.check(Array.isArray(s.required), `${a.name}: required must be an array`);
    c.check(typeof s.additionalProperties === 'boolean', `${a.name}: additionalProperties must be declared`);
    if (!Array.isArray(s.required)) continue;
    c.check(new Set(s.required).size === s.required.length, `${a.name}: required lists a field twice`);
    for (const field of s.required) {
      c.check(typeof field === 'string', `${a.name}: a required entry is not a string`);
      c.check(field in s.properties, `${a.name}: requires "${field}" but never declares it in properties`);
    }
    for (const [field, spec] of Object.entries(s.properties)) {
      c.check(spec !== null && typeof spec === 'object', `${a.name}.${field}: a property must be a schema object`);
      c.check(
        spec !== null && typeof spec === 'object' && ('type' in spec || 'oneOf' in spec || 'anyOf' in spec),
        `${a.name}.${field}: a property must declare a type`,
      );
    }
  }
  c.done('input schema');
});

test('conformance: a ctx verb requires its tenant and a pre-workspace verb never does', () => {
  // Derived from the tenant invariant §H-TENANT: a verb that touches workspace-scoped rows without
  // requiring a workspace id is either cross-tenant or crashing, and both are worse than a rejection.
  const c = collector();
  for (const a of ACTIONS) {
    const declaresTenant = 'workspaceId' in a.inputSchema.properties;
    const requiresTenant = a.inputSchema.required.includes('workspaceId');
    c.check(
      declaresTenant === requiresTenant,
      `${a.name}: declares workspaceId=${declaresTenant} but requires it=${requiresTenant} (an optional tenant is a cross-tenant read waiting to happen)`,
    );
  }
  c.done('tenant declaration');
});

// --- Rule 3, honest annotations on the real wire -----------------------------------------------

test('conformance: tools/list advertises exactly the registry, name for name, with honest hints', async () => {
  await withWire(async ({ client }) => {
    const { tools } = await client.listTools();
    const c = collector();
    const advertised = new Map(tools.map((t) => [t.name, t]));

    c.check(
      tools.length === ACTIONS.length,
      `the wire advertises ${tools.length} tools, the registry defines ${ACTIONS.length}`,
    );
    for (const t of tools) {
      c.check(getAction(t.name) !== undefined, `${t.name}: advertised over MCP but absent from the registry`);
    }
    for (const a of ACTIONS) {
      const t = advertised.get(a.name);
      c.check(t !== undefined, `${a.name}: in the registry but never advertised over tools/list`);
      if (t === undefined) continue;
      // §H-ENUM: the advertised name IS the registry name. A translation layer here is a rename
      // waiting to break every stored agent prompt.
      c.check(t.name === a.name, `${a.name}: advertised as ${t.name}`);
      // A35 (critic F11): a dial-governed verb advertises its consequence sentence to the MCP
      // client, appended to the summary. D213 (R16): within the description budget, the summary cut
      // at a sentence end, the consequence whole, and a pointer to till://verb/{name}
      // (`test/api/mcp-description-budget.test.mjs` holds the budget and the pointer).
      const expectedDescription = toolDescription(a);
      c.check(t.description === expectedDescription, `${a.name}: the advertised description drifted from the registry`);
      c.check(t.inputSchema?.type === 'object', `${a.name}: the advertised schema is not an object schema`);
      c.check(
        JSON.stringify(t.inputSchema?.required ?? []) === JSON.stringify(advertisedRequired(a)),
        `${a.name}: the advertised required list drifted from the registry`,
      );
      // MCP defaults readOnlyHint to false, so silence means "this writes". A read verb that stays
      // silent is under-claiming and a write verb that claims it is lying.
      const hint = t.annotations?.readOnlyHint;
      if (a.kind === 'read') c.check(hint === true, `${a.name}: a read verb must advertise readOnlyHint`);
      else c.check(hint !== true, `${a.name}: a write verb must not advertise readOnlyHint`);
      // A human title on every tool, in both places a client reads it (MCP 2025-06-18 `Tool.title`, and
      // `annotations.title`): the Claude directory refuses a tool without one.
      c.check(typeof t.title === 'string' && t.title.trim().length > 0, `${a.name}: advertises no title`);
      c.check(t.annotations?.title === t.title, `${a.name}: annotations.title drifted from Tool.title`);
      if (a.kind === 'write') c.check(typeof t.annotations?.destructiveHint === 'boolean', `${a.name}: a write verb must state destructiveHint`);
    }
    c.done('tools/list');
  });
});

// --- Rule 4, read means read -------------------------------------------------------------------

test('conformance: no read verb mutates the database, on the happy path or the rejecting one', () => {
  const c = collector();
  for (const a of reads()) {
    const fx = fixture();
    // Two shapes: the tenant alone (the happy read), and the tenant plus bogus ids (the rejecting
    // read). A read verb must be inert on both, including the path where it decides to reject.
    const inputs = [
      isCtx(a) ? { workspaceId: fx.workspaceId } : {},
      Object.fromEntries(
        a.inputSchema.required.map((k) => [k, k === 'workspaceId' ? fx.workspaceId : 'no_such_id']),
      ),
    ];
    for (const input of inputs) {
      const before = snapshot(fx.deps.store);
      a.run(seatFor(fx, a.name), input);
      const after = snapshot(fx.deps.store);
      c.check(before === after, `${a.name}: a read verb changed the database (input ${JSON.stringify(input)})`);
    }
    fx.deps.store.close();
  }
  c.done('read-only honesty');
});

/**
 * A figure of the machine, not of the book, may move between two calls: the free room on a disk another process writes
 * to (the night run of 26.12.2026 was red on exactly that). Only such a figure is left out of «the same twice», and
 * only for the verb named here; everything else of the answer is still compared.
 */
const MACHINE_FIGURES = Object.freeze({
  system_status: (answer) => ({ ...answer, disks: (answer.disks ?? []).map((d) => ({ ...d, freeBytes: null })) }),
});
const withoutMachineFigures = (name, answer) => (MACHINE_FIGURES[name] === undefined || answer?.ok !== true ? answer : MACHINE_FIGURES[name](answer));

test('conformance: a read verb driven on REAL data still writes nothing, and answers the same twice', () => {
  // The rule above proves a read is inert when it REJECTS and when the workspace is empty, because
  // those are the only inputs a machine can invent. This one proves it on the happy path, which is
  // the shape a "read" defect actually takes: a verb that writes only when it succeeds passes the
  // rule above untouched. The inputs come from `READ_SCENARIOS`, which is opt-in, so this rule grows
  // one verb at a time rather than landing red on forty.
  const c = collector();
  const readNames = new Set(reads().map((a) => a.name));
  for (const [name, scenario] of Object.entries(READ_SCENARIOS)) {
    c.check(readNames.has(name), `${name}: has a read scenario but is not a read verb in the registry`);
    const action = getAction(name);
    if (action === undefined || action.kind !== 'read') continue;

    const fx = fixture();
    // A scenario answers one input, or several (a verb with modes, `compose_entry`): every one is driven
    // between the same two snapshots, so a write by ANY of them fails the rule.
    const scenarioInputs = /** @type {Record<string, unknown>[]} */ ([scenario(fx)].flat());
    const input = scenarioInputs[0];
    // The snapshot is taken AFTER the scenario's own setup writes, so what is compared is the verb
    // under test and not its fixture.
    const beforeObj = snapshotByTable(fx.deps.store);
    const before = JSON.stringify(beforeObj);
    const first = action.run(fx.deps, input);
    c.check(first.ok === true, `${name}: the read scenario's call must succeed, got ${JSON.stringify(first)}`);
    for (const more of scenarioInputs.slice(1)) {
      const r = action.run(fx.deps, more);
      c.check(r.ok === true, `${name}: the read scenario's call must succeed, got ${JSON.stringify(r)}`);
      c.check(JSON.stringify(action.run(fx.deps, more)) === JSON.stringify(r), `${name}: a read answered differently the second time`);
    }

    const carveout = READ_WRITE_CARVEOUTS[name];
    if (carveout !== undefined) {
      // THE ONE BLESSED READ-VERB WRITER (D96): `egress_self_test` proves the local-first claim by
      // running the real E04 -> E06 draft loop under the hard egress probe, which PERSISTS a local
      // draft. The exception is BOUNDED to exactly the named tables: every table that changed must be
      // in the carve-out, so a money, ledger or audit row it touched is NOT in the set and FAILS
      // here. No other read verb is a key in `READ_WRITE_CARVEOUTS`, so this branch is unreachable
      // for them and the rule below is not loosened for anything else. The identical-answer check
      // does NOT apply: a fresh local draft on each press is the behaviour, not a defect (the verb
      // takes no idempotency key on purpose).
      const allowed = new Set(carveout);
      const changed = changedTables(beforeObj, snapshotByTable(fx.deps.store));
      for (const t of changed) {
        c.check(
          allowed.has(t),
          `${name}: the blessed read-verb writer touched \`${t}\`, outside its carve-out {${carveout.join(', ')}} (a read verb may write ONLY the tables D96 blessed)`,
        );
      }
      // Non-vacuous: the carve-out is a live exception only if the verb actually wrote the draft. A
      // scenario that fell through to `needs_setup` would change nothing and silently un-test the
      // exception, which is the exact silence D96 set out to remove.
      c.check(
        changed.length > 0,
        `${name}: the blessed read-verb writer wrote NOTHING, so its carve-out is untested (its scenario did not reach the real draft loop)`,
      );
      fx.deps.store.close();
      continue;
    }

    const second = action.run(fx.deps, input);
    c.check(
      JSON.stringify(withoutMachineFigures(name, second)) === JSON.stringify(withoutMachineFigures(name, first)),
      `${name}: a read answered differently the second time (${JSON.stringify(second)} vs ${JSON.stringify(first)})`,
    );
    // The WHOLE database, audit tables included: an audit row is a write however small.
    c.check(snapshot(fx.deps.store) === before, `${name}: a read verb CHANGED the database on its happy path`);
    fx.deps.store.close();
  }
  c.done('read-only honesty on real data');
});

test('conformance: egress_self_test (D96) is the ONE blessed read-verb writer and writes ONLY a local draft', () => {
  // D96. `egress_self_test` STAYS a read verb (gated on `egress.read`, held by every role including a
  // viewer) because the offline proof is a trust feature everyone must be able to run. To PROVE the
  // local-first claim it runs the REAL E04 -> E06 draft loop under the hard egress probe, which
  // persists a LOCAL draft (draft_run + mail_draft). The generic "no read writes on real data" rule
  // above passed it before D96 only because no scenario drove it against a set-up workspace, so it
  // hit `needs_setup` and stayed inert. This test converts "passes because unexercised" into "passes
  // because asserted": on a fully set-up workspace it must pass with zero sockets AND write EXACTLY
  // the local draft, touching no money, ledger, or audit row.
  const c = collector();
  const carveout = READ_WRITE_CARVEOUTS.egress_self_test;
  assert.ok(carveout !== undefined, 'egress_self_test must carry a D96 read-write carve-out');
  const allowed = new Set(carveout);

  const fx = fixture();
  const input = READ_SCENARIOS.egress_self_test(fx);
  const beforeObj = snapshotByTable(fx.deps.store);
  const result = getAction('egress_self_test').run(fx.deps, input);

  // The claim, measured: the loop ran end to end (envelope ok) and opened zero sockets, with no
  // offender named. `passed` is the test verdict, distinct from the envelope's `ok` on purpose.
  c.check(result.ok === true, `egress_self_test did not pass on a set-up workspace: ${JSON.stringify(result)}`);
  c.check(result.passed === true, `egress_self_test.passed is not true: ${JSON.stringify(result)}`);
  c.check(result.socketsOpened === 0, `egress_self_test opened ${result.socketsOpened} socket(s) on a clean run`);
  c.check(
    JSON.stringify(result.offenders ?? []) === '[]',
    `egress_self_test named egress offenders on a clean run: ${JSON.stringify(result.offenders)}`,
  );

  // EXACTLY a local draft: the set of tables it changed is precisely the carve-out. "Nothing more"
  // is the narrowness (a money/ledger/audit write would show up here and fail); "nothing less" proves
  // the loop actually persisted the draft rather than short-circuiting, so the proof is not vacuous.
  const changed = new Set(changedTables(beforeObj, snapshotByTable(fx.deps.store)));
  for (const t of changed) {
    c.check(allowed.has(t), `egress_self_test wrote \`${t}\`, outside its {${carveout.join(', ')}} carve-out`);
  }
  for (const t of carveout) {
    c.check(changed.has(t), `egress_self_test did not write \`${t}\`: the local draft was not persisted, so the proof is vacuous`);
  }

  fx.deps.store.close();
  c.done('egress_self_test carve-out (D96)');
});

test('the count of read verbs driven on real data never falls', () => {
  // LOW 4 from the critic on this branch. Opt-in is the right call (mandatory would land red on
  // forty verbs at once, and a gate that lands red teaches people to skip it), but opt-in with no
  // floor means a scenario deleted or commented out is a SILENCE: the verb drops back to being
  // covered only by the rule that never reaches its happy path, which is the exact gap this rule was
  // built to close. A RENAMED scenario is NOT one this floor catches, because the count is unchanged;
  // the cross-check below that every scenario name is a read verb in the registry catches that one.
  //
  // The repo already owns the answer to this shape, and this branch raised it: `DECLARED_FLOOR` in
  // `test/style/result-payload-is-declared.test.mjs` is a monotonic ratchet on an opt-in list. This
  // is the same instrument. The floor is a RECORDED number, so it is raised in the same commit as
  // the scenario it counts, and lowering it is a visible edit in a reviewed diff rather than a
  // deletion nobody sees.
  const covered = Object.keys(READ_SCENARIOS).length;
  assert.ok(
    covered >= READ_SCENARIO_FLOOR,
    `${covered} read verbs are driven on real data and the recorded floor is ${READ_SCENARIO_FLOOR}. ` +
      'Coverage lands one verb at a time and does not go backwards. If a scenario was genuinely ' +
      'removed because its verb was, remove it from the floor in the same commit and say why.',
  );
  assert.equal(
    covered,
    READ_SCENARIO_FLOOR,
    `\`READ_SCENARIO_FLOOR\` is ${READ_SCENARIO_FLOOR} and ${covered} read verbs have a scenario. ` +
      'The floor is the recorded number: raise it in the same commit as the scenario you add.',
  );
  // Stated rather than asserted upward, for the reason `DECLARED_FLOOR` states it: this is a
  // starting position, and a green test that implied otherwise would report a partial capability as
  // a complete one.
  const uncovered = reads().filter((a) => !(a.name in READ_SCENARIOS)).length;
  assert.ok(
    uncovered > 0,
    'every read verb now has a real-data scenario. If that is real, delete this assertion and make ' +
      'the rule above mandatory, which is what the opt-in was always a staging post for.',
  );
});

// --- Rule 5, structured errors -----------------------------------------------------------------

test('conformance: garbage input gives a structured error, never a throw and never a leak', () => {
  const c = collector();
  const deps = freshDeps();
  const { workspaceId } = mintWorkspace(deps);

  for (const a of ACTIONS) {
    for (const [label, input] of hostileInputs(a, workspaceId)) {
      const where = `${a.name} [${label}]`;
      let result;
      try {
        result = a.run(deps, input);
      } catch (e) {
        c.check(false, `${where}: THREW instead of returning a Result (${e && e.message})`);
        continue;
      }
      c.check(result !== null && typeof result === 'object', `${where}: did not return a Result object`);
      if (result === null || typeof result !== 'object') continue;
      c.check(typeof result.then !== 'function', `${where}: returned a promise; both adapters are synchronous`);
      c.check(typeof result.ok === 'boolean', `${where}: a Result must carry a boolean ok`);
      if (result.ok) continue;

      c.check(typeof result.error === 'string' && result.error.length > 0, `${where}: a rejection needs an error code`);
      c.check(
        typeof result.error === 'string' && /^[a-z][a-z0-9_]*$/.test(result.error),
        `${where}: "${result.error}" is not a stable machine-readable code`,
      );
      // `unexpected_error` is the catch-all the registry stamps when an exception escaped a verb. It
      // is never a legitimate answer to a bad ARGUMENT: it means the input reached code that was not
      // expecting it, and the caller is handed an internal failure they cannot act on.
      c.check(
        result.error !== 'unexpected_error',
        `${where}: an exception escaped the verb (${result.message}); bad input must be a named rejection`,
      );

      // Nothing internal may cross the boundary to an untrusted client.
      const payload = JSON.stringify(result);
      c.check(!payload.includes('\\n    at '), `${where}: leaks a stack trace`);
      c.check(!/[/\\](Users|home|node_modules|dist)[/\\]/.test(payload), `${where}: leaks a filesystem path`);
      c.check(!payload.includes('SqliteError'), `${where}: leaks the database driver`);
      c.check(!payload.includes('SELECT '), `${where}: leaks SQL`);
    }
  }
  deps.store.close();
  c.done('structured errors');
});

// --- Rule 6, tenant discipline -----------------------------------------------------------------

test('conformance: a missing tenant and an unknown tenant get distinct codes, never a silent ok', () => {
  const c = collector();
  const deps = freshDeps();
  mintWorkspace(deps);

  for (const a of ACTIONS.filter(isCtx)) {
    // Type-valid filler, so the ONLY thing wrong with each call below is the tenant.
    const filler = validFiller(a, undefined);

    const missing = a.run(deps, filler);
    c.check(missing.ok === false, `${a.name}: returned ok with NO tenant at all`);
    c.check(missing.error === 'invalid_input', `${a.name}: a missing tenant should be invalid_input, saw ${missing.error}`);

    const blank = a.run(deps, { ...filler, workspaceId: '' });
    c.check(blank.ok === false, `${a.name}: returned ok on a blank tenant`);
    c.check(blank.error === 'invalid_input', `${a.name}: a blank tenant should be invalid_input, saw ${blank.error}`);

    const unknown = a.run(deps, { ...filler, workspaceId: 'ws_does_not_exist' });
    c.check(unknown.ok === false, `${a.name}: returned ok on a tenant that does not exist`);
    c.check(
      unknown.error === 'workspace_not_found',
      `${a.name}: an unknown tenant should be workspace_not_found, saw ${unknown.error}`,
    );
    // The two must stay DISTINCT: a client retries a typo, but it fixes a missing argument.
    c.check(missing.error !== unknown.error, `${a.name}: cannot tell a missing tenant from an unknown one`);
  }
  deps.store.close();
  c.done('tenant discipline');
});

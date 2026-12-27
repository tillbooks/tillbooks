// D321 (the sink rule): the save path refuses a rule whose template copies personnel data into an action that does
// not itself require the right (`personnel_sink_refused`). The critic probes of US-A24.15 are about the FIRE path,
// which stays the authority for a rule that is already stored (saved before D321, a restored backup, a rule on an
// event whose needs are not knowable at save). So where the save path refuses a probe's rule, the probe stores it
// the way such an older row sits in the table, written by the same author, and goes on to fire it.
// Not a test file: a helper for the probes beside it.
let n = 0;

/** A rule row as an older build stored it: enabled, written by `who.actor`. `who` is the deps of that caller. */
export function storeLegacyRule(who, input) {
  const ruleId = `arule_legacy_${++n}`;
  const at = `2026-01-01T00:00:${String(n % 60).padStart(2, '0')}.000Z`;
  who.store.db
    .prepare(
      `INSERT INTO automation_rule
         (id, workspace_id, name, trigger_event, condition, action_tool, action_input, enabled, archived, created_by, last_fired_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, NULL, ?, ?)`,
    )
    .run(ruleId, input.workspaceId, input.name, input.trigger.event, JSON.stringify(input.condition ?? null), input.action.tool, JSON.stringify(input.action.inputTemplate ?? {}), who.actor, at, at);
  return { ok: true, legacy: true, rule: { ruleId, name: input.name } };
}

/**
 * `create_automation_rule` as `who`; when the save path refuses the rule by the sink rule, or because its author may
 * not read what it reads (US-G01.8, `template_withheld`), the same rule as a legacy row. `call` is the probe's own
 * caller. Any other refusal is returned as it is.
 */
export function createRuleOrLegacy(call, who, input) {
  const made = call(who, 'create_automation_rule', input);
  return made.error === 'personnel_sink_refused' || made.error === 'template_withheld' ? storeLegacyRule(who, input) : made;
}

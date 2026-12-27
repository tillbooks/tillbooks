/**
 * AN INCOMPLETE CALL TO A GOVERNED VERB IS REFUSED AT THE SEAM, NEVER RUN (D156 critic F1).
 *
 * The defect: `planGoverned` drafted a governed call only when its input passed the draft screen
 * (every schema-required field present and non-blank), and a call that FAILED the screen fell through
 * to `action.run`, on the premise that the verb refuses what its schema requires. The premise was
 * false: `contacts_anonymise {workspaceId, contactId}` with no `idempotencyKey`, or with `''`, erased
 * the contact as the agent with no Vorschlag, and `reports_delete` did the same. An input-keyed verb
 * had the twin hole: dropping the field its rule keyed on (`book_bank_line` without `bankTxnId`) made
 * the rule miss, so the call ran ungoverned.
 *
 * THE SWEEP: for EVERY dial-governed verb (by name, or by an input-keyed rule, driven with an input
 * that rule governs), against the REAL conformance fixture of that verb, omit each schema-required
 * field and then send it as `''`, through the real REST seam as the agent seat. Each call must be
 * refused with `invalid_input` naming the field, traced as a `deny` that carries a dial capability,
 * and leave every non-trace table byte-identical. The full input, the positive control, must draft.
 *
 * HOW IT BITES: restore the old fall-through in `src/api/agent-gate.ts` and every name-keyed verb's
 * omitted-field call is traced `execute` with a null capability (and the verb's own code instead of
 * `invalid_input`), which the sweep names.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { DIAL_CAPABILITY_FOR_ACTION, INPUT_KEYED_DIAL_RULES, dialCapabilitiesForCall } from '../../dist/core/agent/index.js';
import { stateKeyedDialCapabilities } from '../../dist/core/agent/dialMap.js';
import { makeContext } from '../../dist/core/context.js';
import { SCENARIOS, fixture } from '../api/conformance-contract.mjs';

const TRACE_TABLES = new Set(['agent_session', 'agent_turn', 'agent_call']);

/** Every non-trace table, row for row: "no data changed" is this digest staying equal. */
function digest(db) {
  const h = createHash('sha256');
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  for (const { name } of tables) {
    if (TRACE_TABLES.has(name)) continue;
    h.update(name);
    for (const row of db.prepare(`SELECT * FROM "${name}"`).all()) h.update(JSON.stringify(row));
  }
  return h.digest('hex');
}

/**
 * An input-keyed verb's conformance scenario is often the UNGOVERNED shape (a routine checklist tick,
 * a draft-only schedule, a rename). These turn it into the shape its rule governs.
 */
const GOVERNED_SHAPE = {
  checklist_item_complete: (input) => ({ ...input, evidence: { kind: 'filed_attestation' } }),
  create_recurring_schedule: (input) => ({ ...input, autoIssue: true }),
  update_recurring_schedule: (input) => ({ ...input, patch: { ...(input.patch ?? {}), autoIssue: true } }),
  // D234 W2: a pause is governed only with a resume day.
  pause_recurring_schedule: (input) => ({ ...input, resumeOn: '2026-10-01' }),
  // Stopping a recurring supplier bill is free; resuming one is governed.
  pause_bill_series: (input, fx) => (asPerson(fx, 'pause_bill_series', { ...input, idempotencyKey: 'gs-pbs' }), { ...input, pause: false }),
  // A VAT code changes freely until recurring bookings are set up: here a daily pull of sales.
  vat_code_upsert: (input, fx) => (asPerson(fx, 'vat_code_upsert', { ...input, idempotencyKey: 'gs-vcu' }), standingOrder(fx), { ...input, validFrom: '2026-12-01' }),
  vat_code_reactivate: (input, fx) => (asPerson(fx, 'vat_code_deactivate', { code: input.code }), standingOrder(fx), input),
  update_bank_account: (input) => ({ ...input, iban: 'CH5604835012345678009' }),
  set_creditor_profile: (input) => ({ ...input, iban: 'CH5604835012345678009' }),
  // D161.3: the MWST number is the governed input of update_company_profile.
  update_company_profile: (input) => ({ ...input, mwstNo: 'CHE-116.281.710 MWST' }),
  // N04 (D183): mode post is human-only (refused before any draft, under every dial); an agent proposes a
  // schedule that proposes, which is the governed input it drafts.
  set_vorlage_schedule: (input) => ({ ...input, mode: 'propose' }),
  // D01 §13 (A07b): only an act that frees blocked goods is governed, so the goods are blocked first.
  lot_set_status: (input, fx) => (asPerson(fx, 'lot_set_status', { lotId: input.lotId, status: 'held' }), { ...input, status: 'open' }),
  lot_update: (input, fx) => (asPerson(fx, 'lot_update', { lotId: input.lotId, patch: { expiryDate: '2026-01-31' } }), { ...input, patch: { expiryDate: '2027-01-31' } }),
  serial_set_status: (input, fx) => (asPerson(fx, 'serial_set_status', { serialId: input.serialId, status: 'scrapped' }), { ...input, status: 'available' }),
  po_reopen: (input, fx) => (fx.deps.store.db.prepare('UPDATE purchase_order SET dropship = 1 WHERE id = ?').run(input.poId), input),
  // D01 §13: an order is governed only when the call lifts the company's rule on what is free.
  sales_order_confirm: (input, fx) => ({ ...input, ...oversellRefused(fx), allowMoreThanFree: true, overrideReason: 'Nachschub ist zugesagt' }),
  sales_order_update: (input, fx) => ({ ...input, ...oversellRefused(fx), allowMoreThanFree: true, overrideReason: 'Nachschub ist zugesagt' }),
  // J01 US-J01.20: only what a person named is governed: they name the lots, the agent takes them away.
  sales_order_reserve_lots: (input, fx) => (asPerson(fx, 'sales_order_reserve_lots', { soLineId: input.soLineId, lots: input.lots }), { ...input, lots: [] }),
  // D03 US-D03.43: a call-off past its agreement lifts the company's rule, which refuses by default.
  sales_agreement_call_off: (input) => ({ ...input, lines: input.lines.map((l) => ({ ...l, quantityMilli: 999000 })), allowMoreThanAgreed: true, overrideReason: 'Der Kunde braucht mehr' }),
  // D03 US-D03.43: only a change that gives more is governed, and only opening one again.
  sales_agreement_save: (input, fx) => {
    const { agreement, lines } = fx.call('sales_agreement_save', { ...input, idempotencyKey: 'scene-agreement' });
    return { workspaceId: input.workspaceId, agreementId: agreement.id, lines: lines.map((l) => ({ agreementLineId: l.id, unitPriceMinor: 1 })), idempotencyKey: input.idempotencyKey };
  },
  sales_agreement_close: (input, fx) => (asPerson(fx, 'sales_agreement_close', { agreementId: input.agreementId }), { ...input, reopen: true }),
  // D00 US-D00.4: a segment change is governed when a price list names the segment.
  contacts_tag: (input, fx) => ({ ...input, segments: [pricedSegment(fx)] }),
  update_contact: (input, fx) => ({ ...input, patch: { ...input.patch, segments: [pricedSegment(fx)] } }),
  // C00 US-C00.40: a template is governed when every new customer takes it.
  contact_template_save: (input, fx) => ({ ...input, templateId: defaultTemplate(fx) }),
};

function defaultTemplate(fx) {
  const made = getAction('contact_template_save').run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, name: 'Laden', idempotencyKey: 'scene-template' });
  asPerson(fx, 'settings_set', { key: 'contacts.default_template', value: made.template.id, reason: 'Neue Kunden' });
  return made.template.id;
}

/** A call a person makes to set the scene. */
function asPerson(fx, verb, input) {
  const r = getAction(verb).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input, idempotencyKey: `scene-${verb}` });
  assert.equal(r.ok, true, JSON.stringify(r));
}

/** A source the scheduler books from every day. */
function standingOrder(fx) {
  fx.deps.store.db
    .prepare("INSERT INTO settlement_source (id, workspace_id, source_system, source_processor, base_url, from_date, updated_by, updated_at) VALUES ('src_beispiel', ?, 'shop', 'karte', 'https://shop.example', '2026-01-01', 'studio', '2026-01-01T00:00:00.000Z')")
    .run(fx.workspaceId);
}

/** The company refuses to promise more than is free: only then is the exception a governed act. */
function oversellRefused(fx) {
  asPerson(fx, 'settings_set', { key: 'stock.oversell', value: 'refuse' });
  return {};
}

/** A segment with a price list that prices an item (synthetic). */
function pricedSegment(fx) {
  const item = fx.call('create_item', { name: 'Musterartikel', defaultUnitPriceMinor: 1000, idempotencyKey: 'seg-item' });
  const list = fx.call('price_lists_upsert', { name: 'Grosskunden', segment: 'Grosskunde', idempotencyKey: 'seg-list' });
  fx.call('price_lists_set_price', { priceListId: list.priceList.id, itemId: item.item.id, priceMinor: 900, validFrom: '2026-01-01', idempotencyKey: 'seg-price' });
  return 'Grosskunde';
}

/**
 * D161: a governed verb whose A24 capability the governed seat can never hold (A24 step 0 denies it
 * `manage_agent_dial`). The seam checks A24 before the dial, so its complete input is DENIED with a
 * deny row naming the family, never drafted; the omit and blank sweep still refuses it as not draftable.
 */
const NEVER_HELD_BY_THE_SEAT = { agent_prose_delete: 'manage_agent_dial' };

/**
 * D161: a token verb's TOKEN is its tenant. Without a token naming a live grant there is no workspace
 * to trace or draft in, so the seam hands the call to the verb, which refuses it exactly as it refuses
 * any bad token (`grant_denied`, no oracle). Every other required field of such a verb is swept as usual.
 */
const TOKEN_FIELD = { portal_quote_accept: 'token' };

/** The one field with a use for the empty text (a list setting with nothing in it, `minLength: 0`): blank is a value, and the setting's own rule judges it. */
const BLANK_IS_A_VALUE = { settings_set: 'value' };

const GOVERNED_VERBS = [...new Set([...Object.keys(DIAL_CAPABILITY_FOR_ACTION), ...INPUT_KEYED_DIAL_RULES.map((r) => r.action)])].sort();

function governedInput(name, fx) {
  const base = SCENARIOS[name](fx);
  return GOVERNED_SHAPE[name] !== undefined ? GOVERNED_SHAPE[name](base, fx) : { ...base };
}

test('the sweep reaches every governed verb, each with a conformance fixture and a governed input', () => {
  const missing = GOVERNED_VERBS.filter((name) => SCENARIOS[name] === undefined);
  assert.deepEqual(missing, [], 'a governed verb with no conformance scenario cannot be swept');
  for (const name of GOVERNED_VERBS) {
    const fx = fixture();
    const input = governedInput(name, fx);
    // Critic round 3 (N2): a book-keyed rule (`whenBook`) governs against the book, not the input alone.
    const ctx = makeContext(fx.deps.store, { workspaceId: fx.workspaceId, actor: 'agent', clock: fx.deps.clock, ids: fx.deps.ids });
    const governs = dialCapabilitiesForCall(name, input).length > 0 || stateKeyedDialCapabilities(ctx, name, { ...input, workspaceId: fx.workspaceId }).length > 0;
    assert.ok(governs, `${name}: the swept input is one the dial governs`);
    fx.deps.store.close();
  }
});

test('SWEEP: omitting or blanking any schema-required field of a governed verb is refused at the seam, traced as deny, and changes nothing', () => {
  const failures = [];
  let calls = 0;
  for (const name of GOVERNED_VERBS) {
    const required = getAction(name).inputSchema.required.filter((f) => f !== 'workspaceId');
    for (const field of required) {
      for (const variant of ['omit', 'blank']) {
        const fx = fixture();
        const input = governedInput(name, fx);
        if (variant === 'omit') delete input[field];
        else input[field] = '';
        const before = digest(fx.deps.store.db);
        const res = handleRest(name, input, { ...fx.deps, actor: 'agent' }).body;
        calls += 1;
        const rows = fx.deps.store.db.prepare('SELECT mode, ok, dial_capability, decision_reason FROM agent_call WHERE verb = ?').all(name);
        const label = `${name} ${variant} ${field}`;
        if (TOKEN_FIELD[name] === field) {
          if (res.ok !== false || res.error !== 'grant_denied') failures.push(`${label}: answered ${JSON.stringify(res).slice(0, 160)}`);
          if (rows.length !== 0) failures.push(`${label}: traced without a tenant`);
          if (fx.deps.store.db.prepare('SELECT COUNT(*) AS n FROM agent_action').get().n !== 0) failures.push(`${label}: queued`);
          fx.deps.store.close();
          continue;
        }
        if (variant === 'blank' && BLANK_IS_A_VALUE[name] === field) {
          if (res.error !== 'invalid_setting_value') failures.push(`${label}: answered ${JSON.stringify(res).slice(0, 160)}`);
          if (rows.some((r) => r.mode === 'execute' && r.dial_capability === null)) failures.push(`${label}: ran ungoverned`);
          if (!rows.some((r) => r.mode === 'deny' && r.dial_capability !== null && r.decision_reason === 'not_draftable')) failures.push(`${label}: no deny row with a capability`);
          if (digest(fx.deps.store.db) !== before) failures.push(`${label}: data changed`);
          fx.deps.store.close();
          continue;
        }
        if (res.ok !== false || res.error !== 'invalid_input' || res.field !== field) failures.push(`${label}: answered ${JSON.stringify(res).slice(0, 160)}`);
        if (rows.some((r) => r.mode === 'execute' && r.dial_capability === null)) failures.push(`${label}: ran ungoverned (execute, no dial capability)`);
        if (!rows.some((r) => r.mode === 'deny' && r.dial_capability !== null && r.decision_reason === 'not_draftable')) failures.push(`${label}: no deny row with a capability`);
        if (digest(fx.deps.store.db) !== before) failures.push(`${label}: data changed`);
        fx.deps.store.close();
      }
    }
  }
  assert.ok(calls > 300, `the sweep is real (${calls} calls)`);
  assert.deepEqual(failures, []);
});

test('POSITIVE CONTROL: the complete governed input of every governed verb drafts and changes no business data', () => {
  const failures = [];
  for (const name of GOVERNED_VERBS) {
    const fx = fixture();
    const input = governedInput(name, fx);
    const res = handleRest(name, input, { ...fx.deps, actor: 'agent' }).body;
    if (NEVER_HELD_BY_THE_SEAT[name] !== undefined) {
      const rows = fx.deps.store.db.prepare('SELECT mode, dial_capability FROM agent_call WHERE verb = ?').all(name);
      if (res.error !== 'permission_denied' || res.capability !== NEVER_HELD_BY_THE_SEAT[name]) failures.push(`${name}: ${JSON.stringify(res).slice(0, 160)}`);
      if (rows.length !== 1 || rows[0].mode !== 'deny' || rows[0].dial_capability === null) failures.push(`${name}: traced as ${JSON.stringify(rows)}`);
    } else if (res.drafted !== true) failures.push(`${name}: ${JSON.stringify(res).slice(0, 160)}`);
    fx.deps.store.close();
  }
  assert.deepEqual(failures, []);
});

test('the F1 repro: contacts_anonymise and reports_delete with no key or a blank key erase nothing, at the seam and in the engine', () => {
  for (const name of ['contacts_anonymise', 'reports_delete']) {
    for (const key of [undefined, '']) {
      const fx = fixture();
      const input = { ...SCENARIOS[name](fx) };
      if (key === undefined) delete input.idempotencyKey;
      else input.idempotencyKey = key;
      const before = digest(fx.deps.store.db);
      const seam = handleRest(name, input, { ...fx.deps, actor: 'agent' }).body;
      assert.equal(seam.error, 'invalid_input', `${name} key=${JSON.stringify(key)} at the seam: ${JSON.stringify(seam)}`);
      // The engine refuses it too, for a caller that never meets the seam (a person, an embedder).
      const engine = getAction(name).run({ ...fx.deps, actor: 'studio' }, input);
      assert.equal(engine.error, 'invalid_input', `${name} key=${JSON.stringify(key)} in the engine: ${JSON.stringify(engine)}`);
      assert.equal(engine.field, 'idempotencyKey');
      assert.equal(digest(fx.deps.store.db), before, `${name}: nothing erased`);
      fx.deps.store.close();
    }
  }
});

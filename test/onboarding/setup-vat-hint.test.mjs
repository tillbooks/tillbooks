// @ts-nocheck
/**
 * THE MWST HINT (Einrichten, owner answer 7 of 02.12.2026): a Pendenz once a book that is not registered for MWST
 * reaches `setup.vat_hint_turnover` in the running year. Measured on posted revenue:
 *
 *  H1  Below the threshold: silent. At it: one `note` item in Accounting, the turnover as its amount, linking to the
 *      MWST question (`/einrichten?area=buchhaltung&step=B7`).
 *  H2  The threshold is the setting: lowered, the hint appears; 0 silences it (a person's choice, humanOnly).
 *  H3  Silent once a person answered `setup.vat_liable = yes`, and silent for a book registered for MWST.
 *  H4  Revenue older than the last completed fiscal year does not count; §H-TENANT: a second workspace's revenue
 *      never reaches the first.
 *  H8  Critic B2 (the critic's R2): a calendar year that crossed CHF 100'000 still hints on 05.01. of the next year,
 *      the month the registration is due: the last completed fiscal year counts (`setup.vat_hint_period`,
 *      default `fiscal_year`).
 *  H9  A fiscal year starting in July: the last completed one (2025/26) is read from `workspace.fiscal_year_start`.
 *  H10 `rolling_12_months` reads the last twelve months only; the setting is a person's (an agent is refused).
 *  H11 Critic S4: a EUR book is converted to CHF at a person's recorded rate before the CHF threshold; its amount is
 *      never a EUR sum labelled CHF.
 *  H12 Security review: with no rate the hint FAILS LOUD (its own sum in EUR, "Kurs CHF zu EUR fehlt", a link to the rates),
 *      and an agent seat's tiny rate never silences it: the hint skips the agent's rate.
 *  H6  The club threshold (`setup.vat_hint_turnover_verein`, 200'000: non-profit clubs register from CHF 250'000)
 *      applies only once a PERSON declared the book a non-profit club (`setup.vat_hint_nonprofit`, humanOnly).
 *  H7  Security review: an agent seat that switches the menu areas to the Verein set does not raise the threshold,
 *      and its own call to the declaration is refused; undeclared, the stricter of the two values applies.
 *  H5  Registered as a provider: in `ATTENTION_PROVIDERS`, its route routed, reachable through `attention_list`.
 *
 * SYNTHETIC BY CONSTRUCTION: invented names (Atelier Feldmann GmbH), a fresh in-memory book, invented sales.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { ATTENTION_PROVIDERS, ROUTED_SURFACES } from '../../dist/core/attention/providers.js';
import { setupVatHintProvider, vatHint } from '../../dist/core/onboarding/vatHintProvider.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { handleRest } from '../../dist/api/rest.js';
import * as AREAS from '../../dist/core/settings/bookAreas.js';

let seq = 0;
const ikey = (p) => `${p}-${(seq += 1)}`;

function world(seed, name = 'Atelier Feldmann GmbH') {
  const deps = freshDeps();
  deps.actor = 'studio';
  const { workspaceId, accId } = mintWorkspace(deps, name, `${seed}-ws`);
  return { deps, ws: workspaceId, accId };
}

const run = (w, name, input = {}) => getAction(name).run(w.deps, { workspaceId: w.ws, ...input });
const must = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
const ctxOf = (w, at) => makeContext(w.deps.store, { workspaceId: w.ws, actor: 'studio', clock: at ? fixedClock(at) : w.deps.clock, ids: w.deps.ids });

/** An invented cash sale on 3200 (the clock stands at 16.07.2026). */
function sale(w, minor, date = '2026-07-10') {
  must(
    run(w, 'post_entry', {
      date,
      source: 'manual',
      description: 'Barverkauf Atelier (erfunden)',
      idempotencyKey: ikey('sale'),
      lines: [
        { account: w.accId('1000'), debit: minor },
        { account: w.accId('3200'), credit: minor },
      ],
    }),
  );
}

const items = (w) => setupVatHintProvider.list(ctxOf(w), { limit: 10 });

test('H1: silent below the threshold, one note at it, linking to the MWST question', () => {
  const w = world('h1');
  sale(w, 7_999_900);
  assert.equal(setupVatHintProvider.count(ctxOf(w)), 0);
  assert.deepEqual(items(w), []);
  sale(w, 100);
  assert.equal(setupVatHintProvider.count(ctxOf(w)), 1);
  const [item] = items(w);
  assert.equal(item.queueId, 'setup_vat_hint');
  assert.equal(item.amountMinor, 8_000_000);
  assert.equal(item.currency, 'CHF');
  assert.deepEqual(item.deepLink, { route: '/einrichten', params: { area: 'buchhaltung', step: 'B7' } });
  assert.equal(setupVatHintProvider.kind, 'note');
  assert.equal(setupVatHintProvider.area, 'accounting');
});

test('H2: the threshold is the setting; 0 silences the hint', () => {
  const w = world('h2');
  sale(w, 3_000_000);
  assert.equal(vatHint(ctxOf(w)), null);
  must(run(w, 'settings_set', { key: 'setup.vat_hint_turnover', value: 25000, idempotencyKey: ikey('s') }));
  assert.deepEqual(vatHint(ctxOf(w)), { from: '2026-01-01', to: '2026-07-16', year: '2026', period: 'fiscal_year_running', turnoverMinor: 3_000_000, thresholdMinor: 2_500_000 });
  must(run(w, 'settings_set', { key: 'setup.vat_hint_turnover', value: 0, idempotencyKey: ikey('s') }));
  assert.equal(vatHint(ctxOf(w)), null);
  assert.equal(setupVatHintProvider.count(ctxOf(w)), 0);
});

test('H3: silent after a person answered yes, and for a book registered for MWST', () => {
  const w = world('h3');
  sale(w, 9_000_000);
  assert.notEqual(vatHint(ctxOf(w)), null);
  must(run(w, 'settings_set', { key: 'setup.vat_liable', value: 'no', idempotencyKey: ikey('s') }));
  assert.notEqual(vatHint(ctxOf(w)), null, 'a no keeps the hint: the turnover may have changed the answer');
  must(run(w, 'settings_set', { key: 'setup.vat_liable', value: 'yes', idempotencyKey: ikey('s') }));
  assert.equal(vatHint(ctxOf(w)), null);

  const r = world('h3r');
  sale(r, 9_000_000);
  assert.notEqual(vatHint(ctxOf(r)), null);
  r.deps.store.db.prepare('UPDATE workspace SET vat_registered = 1 WHERE id = ?').run(r.ws);
  assert.equal(vatHint(ctxOf(r)), null);
});

test('H4: older than the last fiscal year does not count; a second workspace never reaches the first (§H-TENANT)', () => {
  const a = world('h4a');
  sale(a, 9_000_000, '2024-11-20');
  assert.equal(vatHint(ctxOf(a)), null, 'revenue of 2024 is neither the running nor the last fiscal year');
  // The same store as a: mint a second workspace beside it.
  const second = mintWorkspace(a.deps, 'Velowerkstatt Sutter GmbH', 'h4-second-ws');
  const w2 = { deps: a.deps, ws: second.workspaceId, accId: second.accId };
  sale(w2, 9_000_000);
  assert.notEqual(vatHint(ctxOf(w2)), null);
  assert.equal(vatHint(ctxOf(a)), null);
  assert.equal(setupVatHintProvider.count(ctxOf(a)), 0);
});

test('H5: registered, routed and reachable through attention_list', () => {
  assert.ok(ATTENTION_PROVIDERS.includes(setupVatHintProvider));
  assert.ok(ROUTED_SURFACES.has(setupVatHintProvider.deepLinkRoute));
  const w = world('h5');
  sale(w, 8_500_000);
  const r = must(run(w, 'attention_list', { queueId: 'setup_vat_hint' }));
  const listed = (r.items ?? r.groups?.flatMap((g) => g.items) ?? []).filter((i) => i.queueId === 'setup_vat_hint');
  assert.equal(listed.length, 1, JSON.stringify(r).slice(0, 400));
});

const setAs = (w, actor, key, value) => handleRest('settings_set', { workspaceId: w.ws, key, value, idempotencyKey: ikey('s') }, { ...w.deps, actor }).body;

test('H6: the club threshold (200000) applies once a person declared the book a non-profit club', () => {
  const w = world('h6', 'Turnverein Lindenweg (erfunden)');
  sale(w, 15000000);
  assert.equal(items(w).length, 1, 'undeclared, CHF 150000 is past the general 80000');
  must(setAs(w, 'studio', 'setup.vat_hint_nonprofit', true));
  assert.equal(items(w).length, 0, 'declared, CHF 150000 is far from the club threshold');
  must(setAs(w, 'studio', 'setup.vat_hint_turnover_verein', 120000));
  assert.equal(items(w).length, 1, 'the club value is itself a setting');
});

test('H7: an agent switching the areas to Verein never raises the threshold; the declaration is a person\'s', () => {
  const w = world('h7', 'Turnverein Lindenweg (erfunden)');
  sale(w, 15000000);
  assert.equal(items(w).length, 1);
  const { BOOK_AREAS, BETRIEBSART_DEFS, bookAreaKey } = AREAS;
  const def = BETRIEBSART_DEFS.find((d) => d.id === 'verein');
  // The person opens the dial wide, so the agent's area switches apply directly.
  must(handleRest('set_agent_dial', { workspaceId: w.ws, capability: 'customize', level: 'auto', idempotencyKey: ikey('d') }, { ...w.deps, actor: 'studio' }).body);
  for (const a of BOOK_AREAS) setAs(w, 'agent', bookAreaKey(a), def.areas.includes(a));
  const book = run(w, 'setup_status', {}).book;
  assert.equal(book.betriebsart, 'verein', 'the agent did switch the book to the Verein areas');
  assert.equal(items(w).length, 1, 'the Verein areas alone do not move the hint to the club threshold');
  setAs(w, 'agent', 'setup.vat_hint_nonprofit', true);
  const stored = w.deps.store.db.prepare("SELECT 1 FROM workspace_setting WHERE workspace_id = ? AND key = 'setup.vat_hint_nonprofit'").get(w.ws);
  assert.equal(stored, undefined, 'the agent cannot declare it');
  assert.equal(items(w).length, 1, 'still the general threshold');
  // Undeclared, a lower club value is the stricter one and applies.
  must(setAs(w, 'studio', 'setup.vat_hint_turnover', 200000));
  assert.equal(items(w).length, 0);
  must(setAs(w, 'studio', 'setup.vat_hint_turnover_verein', 100000));
  assert.equal(items(w).length, 1, 'min(general, verein)');
});

test('H8: CHF 120000 in 2026 still hints on 05.01.2027, the month the registration is due (critic R2)', () => {
  const w = world('h8');
  sale(w, 12_000_000);
  assert.notEqual(vatHint(ctxOf(w)), null, 'hint at 16.07.2026');
  const jan = vatHint(ctxOf(w, '2027-01-05T09:00:00.000Z'));
  assert.notEqual(jan, null, 'the hint went quiet on 05.01.2027');
  assert.equal(jan.period, 'fiscal_year_last');
  assert.equal(jan.year, '2026');
  assert.equal(jan.turnoverMinor, 12_000_000);
  const [item] = setupVatHintProvider.list(ctxOf(w, '2027-01-05T09:00:00.000Z'), { limit: 5 });
  assert.equal(item.since, '2026-01-01');
  assert.deepEqual(item.titleParams, { year: '2026' });
  // A year later still, 2026 is no longer the last completed year: quiet again.
  assert.equal(vatHint(ctxOf(w, '2028-01-05T09:00:00.000Z')), null);
});

test('H9: a fiscal year starting in July reads the last completed one, 2025/26', () => {
  const w = world('h9');
  w.deps.store.db.prepare("UPDATE workspace SET fiscal_year_start = '07-01' WHERE id = ?").run(w.ws);
  sale(w, 12_000_000, '2026-03-10');
  const h = vatHint(ctxOf(w));
  assert.ok(h !== null, 'the sale of March 2026 is in the fiscal year 2025/26 that ended on 30.06.2026');
  assert.deepEqual([h.period, h.year, h.from, h.to], ['fiscal_year_last', '2025/26', '2025-07-01', '2026-06-30']);
  const old = world('h9b');
  old.deps.store.db.prepare("UPDATE workspace SET fiscal_year_start = '07-01' WHERE id = ?").run(old.ws);
  sale(old, 12_000_000, '2025-06-15');
  assert.equal(vatHint(ctxOf(old)), null, 'June 2025 belongs to 2024/25, two years back');
});

test('H10: rolling_12_months reads the last twelve months; only a person sets it', () => {
  const w = world('h10');
  sale(w, 12_000_000);
  must(setAs(w, 'studio', 'setup.vat_hint_period', 'rolling_12_months'));
  const h = vatHint(ctxOf(w, '2027-05-01T09:00:00.000Z'));
  assert.deepEqual([h.period, h.from, h.to], ['rolling_12_months', '2026-05-02', '2027-05-01']);
  assert.equal(setupVatHintProvider.list(ctxOf(w, '2027-05-01T09:00:00.000Z'), { limit: 5 })[0].titleKey, 'attention.item.setupVatHint.titleRolling');
  assert.equal(vatHint(ctxOf(w, '2027-08-01T09:00:00.000Z')), null, 'July 2026 left the window');
  must(setAs(w, 'studio', 'setup.vat_hint_period', 'fiscal_year'));
  assert.notEqual(vatHint(ctxOf(w, '2027-08-01T09:00:00.000Z')), null, 'fiscal_year: 2026 is the last completed year');
  const agent = setAs(w, 'agent', 'setup.vat_hint_period', 'rolling_12_months');
  assert.deepEqual([agent.drafted, agent.reason], [true, 'person_only'], 'an agent only proposes it; a person decides');
  assert.equal(w.deps.store.db.prepare("SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = 'setup.vat_hint_period'").get(w.ws)?.value_json, '"fiscal_year"');
});

test('H11: a EUR book converts at a person-recorded rate for CHF, and its amount is CHF', () => {
  const w = world('h11');
  w.deps.store.db.prepare("UPDATE workspace SET base_currency = 'EUR' WHERE id = ?").run(w.ws);
  sale(w, 9_000_000); // EUR 90'000
  // 1 CHF = 1.05 EUR: EUR 90'000 is CHF 85'714.29, past the 80'000.
  const low = world('h11b');
  low.deps.store.db.prepare("UPDATE workspace SET base_currency = 'EUR' WHERE id = ?").run(low.ws);
  sale(low, 8_200_000);
  for (const book of [w, low]) {
    must(handleRest('record_exchange_rate', { workspaceId: book.ws, baseCurrency: 'CHF', quoteCurrency: 'EUR', rate: '1.05', asOf: '2026-07-15', provenance: 'invented for the test', idempotencyKey: ikey('fx') }, { ...book.deps, actor: 'studio' }).body);
  }
  const h = vatHint(ctxOf(w));
  assert.equal(h.turnoverMinor, 8_571_429);
  assert.deepEqual(h.converted, { currency: 'EUR', turnoverMinor: 9_000_000, rate: '1.05', rateAsOf: '2026-07-15' });
  const [item] = items(w);
  assert.deepEqual([item.amountMinor, item.currency, item.titleKey], [8_571_429, 'CHF', 'attention.item.setupVatHint.title']);
  assert.equal(vatHint(ctxOf(low)), null, 'EUR 82000 is CHF 78095.24, under the threshold');
});

test('H12: no rate fails loud in the book currency; an agent seat\'s tiny rate never silences the hint', () => {
  const w = world('h12');
  w.deps.store.db.prepare("UPDATE workspace SET base_currency = 'EUR' WHERE id = ?").run(w.ws);
  sale(w, 9_000_000);
  const loud = vatHint(ctxOf(w));
  assert.ok(loud !== null, 'no rate: the hint still shows');
  assert.deepEqual([loud.missingRate, loud.turnoverMinor, loud.thresholdMinor], [{ currency: 'EUR', turnoverMinor: 9_000_000 }, 0, 0]);
  const [item] = items(w);
  assert.deepEqual([item.titleKey, item.currency, item.amountMinor], ['attention.item.setupVatHint.titleNoRate', 'EUR', 9_000_000]);
  assert.equal(item.deepLink.route, '/wechselkurse');
  assert.ok(ROUTED_SURFACES.has('/wechselkurse'));
  // An agent seat records a tiny rate (1 CHF = 1000 EUR would make EUR 90'000 a CHF 90): the hint ignores it.
  const agentRate = handleRest('record_exchange_rate', { workspaceId: w.ws, baseCurrency: 'CHF', quoteCurrency: 'EUR', rate: '1000', asOf: '2026-07-15', idempotencyKey: ikey('fx') }, { ...w.deps, actor: 'agent' }).body;
  if (agentRate.ok === true) {
    const still = vatHint(ctxOf(w));
    assert.ok(still !== null && still.missingRate !== undefined, `an agent's rate silenced or priced the hint: ${JSON.stringify(still)}`);
  } else {
    // The dial drafted it instead: a rate the agent only proposed is no rate either.
    assert.ok(vatHint(ctxOf(w))?.missingRate !== undefined);
  }
  // Written straight to the row as the agent seat (whatever route let it in): still ignored.
  w.deps.store.db
    .prepare("INSERT INTO exchange_rate (id, workspace_id, base_currency, quote_currency, rate, rate_scaled, as_of, source, created_at, created_by) VALUES ('fx_agent_h12', ?, 'CHF', 'EUR', '1000', ?, '2026-07-16', 'manual', '2026-07-16T08:00:00.000Z', 'agent')")
    .run(w.ws, 1000n * 1_000_000_000_000n);
  assert.ok(vatHint(ctxOf(w))?.missingRate !== undefined, 'the agent row is skipped');
  // A person's rate prices it.
  must(handleRest('record_exchange_rate', { workspaceId: w.ws, baseCurrency: 'CHF', quoteCurrency: 'EUR', rate: '1.05', asOf: '2026-07-14', idempotencyKey: ikey('fx') }, { ...w.deps, actor: 'studio' }).body);
  const priced = vatHint(ctxOf(w));
  assert.deepEqual([priced.missingRate, priced.turnoverMinor], [undefined, 8_571_429]);
});

test('H13: the hint takes a rate no older than the company allows (A22 US-A22.8), and a monthly average in its own month only', () => {
  const w = world('h13');
  w.deps.store.db.prepare("UPDATE workspace SET base_currency = 'EUR' WHERE id = ?").run(w.ws);
  sale(w, 9_000_000);
  const today = vatHint(ctxOf(w)).to;
  const ago = (days) => new Date(Date.parse(`${today}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
  const days = (value) => must(handleRest('settings_set', { workspaceId: w.ws, key: 'fx.rate_max_age_days', value, idempotencyKey: ikey('win') }, { ...w.deps, actor: 'studio' }).body);
  must(handleRest('record_exchange_rate', { workspaceId: w.ws, baseCurrency: 'CHF', quoteCurrency: 'EUR', rate: '1.05', asOf: ago(10), idempotencyKey: ikey('fx') }, { ...w.deps, actor: 'studio' }).body);
  assert.ok(vatHint(ctxOf(w)).missingRate !== undefined, 'ten days old, seven allowed');
  days(10);
  assert.equal(vatHint(ctxOf(w)).turnoverMinor, 8_571_429);
  days(9);
  assert.ok(vatHint(ctxOf(w)).missingRate !== undefined);
  // The average of last month, 31 days allowed: it says nothing about this month.
  days(31);
  const [y, m] = today.split('-').map(Number);
  const lastMonth = m === 1 ? `${y - 1}-12-01` : `${y}-${String(m - 1).padStart(2, '0')}-01`;
  w.deps.store.db.prepare("UPDATE exchange_rate SET method = 'monthly_avg', as_of = ? WHERE workspace_id = ?").run(lastMonth, w.ws);
  assert.ok(vatHint(ctxOf(w)).missingRate !== undefined, 'an average stays in its month');
  w.deps.store.db.prepare('UPDATE exchange_rate SET as_of = ? WHERE workspace_id = ?').run(`${today.slice(0, 7)}-01`, w.ws);
  days(0);
  assert.equal(vatHint(ctxOf(w)).turnoverMinor, 8_571_429, 'and holds for all of it, whatever the window');
});

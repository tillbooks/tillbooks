// @ts-nocheck
/**
 * Critic 0424 (24.11.2026), the B04 regressions: the non-author critic's probes P1, P2, P3 and P5, each asserting
 * the FIXED behaviour.
 *
 *  - P1 (finding 1, re-asserted after round 3 parked the void): a Mandat draft is never deleted or cancelled
 *    (`mandate_invoice_locked`, nothing written), so the period stays billed exactly once and its time stays on it.
 *  - P2 (finding 2): `billing_release_time` refuses a Mandat draft with `mandate_invoice`, so the next draw can
 *    never bill the same hours twice.
 *  - P3 (finding 6): two keyless runs of one period on two connections: the loser hits the fee-once index and
 *    answers the existing draft, the run continues.
 *  - P5 (finding 3): a pre-W0 Mandat without a VAT code: setting the missing code with a closed period waiting is
 *    not `period_pending`; P5b: generation 27 backfills the code and the period drafts.
 * Synthetic data only (Atelier Feldmann GmbH). §H-TENANT: a second workspace on the same store sees nothing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { getAction } from '../../dist/api/registry.js';
import { w0World, mandat, approvedEntry, invoiceCount, serviceItem } from './w0-support.mjs';

const draws = (w, sql = '') =>
  w.store.db.prepare(`SELECT id, period_key, kind, time_entry_id, minutes, amount_rappen, invoice_id, draft_seq FROM retainer_draws WHERE workspace_id = ? ${sql} ORDER BY rowid`).all(w.workspaceId);
const entry = (w, id) => w.store.db.prepare('SELECT status, invoice_line_id FROM time_entry WHERE workspace_id = ? AND id = ?').get(w.workspaceId, id);

test('P1: a Mandat draft is locked: its delete refuses mandate_invoice_locked, nothing changes, the period stays billed once', () => {
  const w = w0World({ tag: 'c1' });
  const id = mandat(w);
  const e = approvedEntry(w, 150, '2026-06-10');
  const g = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'c1-g' });
  assert.equal(g.ok, true, JSON.stringify(g));
  assert.equal(entry(w, e).status, 'billed');
  const before = draws(w);

  // Void parked (critic 0424 round 3): the delete is refused before any write, naming the correction path.
  const c = w.call('transition_document', { documentId: g.invoiceId, to: 'cancelled', idempotencyKey: 'c1-c' });
  assert.equal(c.ok, false, JSON.stringify(c));
  assert.equal(c.error, 'mandate_invoice_locked');
  assert.deepEqual(c.correction, ['issue', 'credit_note', 'manual_invoice']);
  assert.deepEqual(draws(w), before, 'no draw row written');
  assert.equal(draws(w, "AND kind = 'void'").length, 0);
  assert.equal(entry(w, e).status, 'billed', 'the time stays on the Mandat draft');
  assert.equal(invoiceCount(w), 1);

  // Idempotent: a second ask, and the tick, answer the same draft and write nothing.
  const again = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'c1-g2' });
  assert.equal(again.existing, true);
  assert.equal(again.invoiceId, g.invoiceId);
  const due = w.call('retainer_run_due', {});
  assert.equal(due.ok, true, JSON.stringify(due));
  assert.equal(due.generated.filter((x) => x.periodKey === '2026-06').length, 0);
  assert.equal(invoiceCount(w), 1);
  // The fee-once floor holds: a raw second fee draw at the same draft_seq is refused.
  assert.throws(() =>
    w.store.db
      .prepare("INSERT INTO retainer_draws (id, workspace_id, retainer_id, period_key, kind, minutes, amount_rappen, created_at, draft_seq) VALUES ('x', ?, ?, '2026-06', 'fee', 0, 1, '2026-07-16', 0)")
      .run(w.workspaceId, id),
  /UNIQUE/);
});

test('P1 tenant: a second workspace on the same store cannot cancel or see the first one\'s draws', () => {
  const w = w0World({ tag: 'c1t' });
  const id = mandat(w);
  const g = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'c1t-g' });
  assert.equal(g.ok, true, JSON.stringify(g));
  const other = w0World({ tag: 'c1t2', store: w.store, ids: w.ids, name: 'Schreinerei Bergmann AG' });
  const c = other.call('transition_document', { documentId: g.invoiceId, to: 'cancelled', idempotencyKey: 'c1t-c' });
  assert.equal(c.ok, false, JSON.stringify(c));
  assert.notEqual(c.error, 'mandate_invoice_locked', 'the other workspace does not even see the document');
  assert.equal(draws(w, "AND kind = 'void'").length, 0);
});

test('P2: billing_release_time refuses a Mandat draft (mandate_invoice), so no hour is billed twice', () => {
  const w = w0World({ tag: 'c2' });
  const id = mandat(w);
  const e = approvedEntry(w, 150, '2026-06-10');
  const g = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'c2-g' });
  assert.equal(g.ok, true, JSON.stringify(g));
  const rel = w.call('billing_release_time', { invoiceId: g.invoiceId, idempotencyKey: 'c2-r' });
  assert.equal(rel.ok, false);
  assert.equal(rel.error, 'mandate_invoice');
  assert.match(rel.message, /Gutschrift/);
  const lines = w.store.db.prepare('SELECT id FROM document_line WHERE workspace_id = ? AND document_id = ?').all(w.workspaceId, g.invoiceId).map((l) => l.id);
  const relLines = w.call('billing_release_time', { lineIds: lines, idempotencyKey: 'c2-r2' });
  assert.equal(relLines.error, 'mandate_invoice');
  assert.equal(entry(w, e).status, 'billed');
  w.state.t = '2026-08-02T09:00:00.000Z';
  const july = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-07', idempotencyKey: 'c2-g2' });
  assert.equal(july.ok, true, JSON.stringify(july));
  assert.equal(july.overCapMinutes, 0, 'June hours stay on the June draft');
  const timeDraws = draws(w, "AND kind = 'time'");
  assert.ok(timeDraws.every((d) => d.invoice_id === g.invoiceId), JSON.stringify(timeDraws));
});

test('P3: two keyless runs of one period on two connections: the loser answers the existing draft', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-c0424-p3-'));
  const location = join(dir, 'book.db');
  const state = { t: '2026-07-16T09:00:00.000Z' };
  const clock = { now: () => state.t };
  const a = w0World({ tag: 'c3', store: new SqliteStore({ location, clock }), ids: systemIdGen });
  const storeB = new SqliteStore({ location, clock });
  const ctxB = makeContext(storeB, { workspaceId: a.workspaceId, actor: 'user_1', clock, ids: systemIdGen, ...ledgerPorts({ store: storeB, workspaceId: a.workspaceId, ids: systemIdGen }) });
  const callB = (verb, input) => getAction(verb).run(ctxB, { workspaceId: a.workspaceId, ...input });
  try {
    const id = mandat(a);
    const orig = a.store.tx.bind(a.store);
    let armed = true;
    let bInvoice = null;
    a.store.tx = (fn) => {
      if (armed) {
        armed = false;
        const r = callB('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06' });
        assert.equal(r.ok, true, JSON.stringify(r));
        bInvoice = r.invoiceId;
      }
      return orig(fn);
    };
    const res = a.call('retainer_run_due', {});
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(res.failed, []);
    const mine = [...res.existing, ...res.generated].filter((x) => x.retainerId === id && x.periodKey === '2026-06');
    assert.equal(mine.length, 1, JSON.stringify(res));
    assert.equal(mine[0].invoiceId, bInvoice);
    assert.equal(a.store.db.prepare("SELECT COUNT(*) AS n FROM retainer_draws WHERE kind = 'fee' AND retainer_id = ?").get(id).n, 1);
    assert.equal(a.store.db.prepare("SELECT COUNT(*) AS n FROM document WHERE type = 'invoice'").get().n, 1, 'the loser rolled back its draft');
  } finally {
    a.store.close();
    storeB.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P5: a pre-W0 Mandat without a code: setting the missing code with a closed period waiting is not period_pending', () => {
  const w = w0World({ tag: 'c5' });
  const id = mandat(w);
  w.store.db.prepare('UPDATE retainer SET tax_code = NULL WHERE id = ?').run(id);
  const g = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'c5-g' });
  assert.equal(g.ok, false, 'a registered book refuses a Mandat without a code, visibly');
  const u = w.call('retainer_update', { retainerId: id, patch: { taxCode: 'UST81' }, idempotencyKey: 'c5-u' });
  assert.equal(u.ok, true, JSON.stringify(u));
  const after = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'c5-g2' });
  assert.equal(after.ok, true, JSON.stringify(after));
  // A real change of an existing code still counts while a period waits.
  w.state.t = '2026-08-02T09:00:00.000Z';
  const change = w.call('retainer_update', { retainerId: id, patch: { taxCode: 'none' }, idempotencyKey: 'c5-u2' });
  assert.equal(change.ok, false);
  assert.equal(change.error, 'period_pending');
});

test('P5b: generation 27 backfills a NULL code from the fee item, else the revenue account, and the period drafts', () => {
  const w = w0World({ tag: 'c5b' });
  const item = serviceItem(w, { code: 'UST81' });
  const withItem = mandat(w, { feeItemId: item });
  const plain = mandat(w);
  w.store.db.prepare('UPDATE retainer SET tax_code = NULL WHERE workspace_id = ?').run(w.workspaceId);
  // The revenue account (3200) carries a default code in this book, or the plain Mandat stays NULL (refuses).
  const acct = w.store.db.prepare("SELECT vat_code_default AS c FROM account WHERE workspace_id = ? AND number = '3200'").get(w.workspaceId);
  // A second, NOT registered workspace on the same store keeps its NULL (it reads the account live).
  const other = w0World({ tag: 'c5b2', store: w.store, ids: w.ids, name: 'Schreinerei Bergmann AG', registered: false });
  const otherId = mandat(other);
  w.store.db.prepare('UPDATE retainer SET tax_code = NULL WHERE id = ?').run(otherId);

  const step = DATA_MIGRATIONS.find((m) => m.generation === 27);
  assert.ok(step, 'generation 27 exists');
  w.store.tx(() => step.apply(w.store.db));
  const code = (rid) => w.store.db.prepare('SELECT tax_code FROM retainer WHERE id = ?').get(rid).tax_code;
  assert.equal(code(withItem), 'UST81');
  assert.equal(code(plain), acct?.c && acct.c.trim() !== '' ? acct.c : null);
  assert.equal(code(otherId), null, 'a book that is not registered is untouched');
  // One audit row per backfilled Mandat, and a replay writes nothing new.
  const audits = () => w.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'retainer_tax_code_backfilled'").get().n;
  const n = audits();
  assert.equal(n, acct?.c ? 2 : 1);
  w.store.tx(() => step.apply(w.store.db));
  assert.equal(audits(), n, 'replay-safe');
  const g = w.call('retainer_generate_invoice', { retainerId: withItem, periodKey: '2026-06', idempotencyKey: 'c5b-g' });
  assert.equal(g.ok, true, JSON.stringify(g));
});

test('finding 7: retainer_update with applyToPending drafts under issue; a plain Mandat edit stays free', async () => {
  const { dialCapabilityForCall } = await import('../../dist/core/agent/dialMap.js');
  const rid = { workspaceId: 'ws', retainerId: 'retainer_1', patch: { feeRappen: 260000 } };
  assert.equal(dialCapabilityForCall('retainer_update', { ...rid, applyToPending: true, reason: 'Neu vereinbart' }), 'issue');
  assert.equal(dialCapabilityForCall('retainer_update', rid), undefined);
  assert.equal(dialCapabilityForCall('retainer_update', { ...rid, applyToPending: false }), undefined);
});

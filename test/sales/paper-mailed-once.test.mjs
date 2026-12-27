// A paper is claimed before it is mailed (`src/core/sales/sendAttempt.ts`): whatever breaks, whoever presses again and from
// wherever, one mail is one mail. Orders, delivery notes and orders to suppliers; the till receipt has its own test
// (`test/cash/pos-returns.test.mjs`). All names and addresses are invented.
import assert from 'node:assert/strict';
import test from 'node:test';

import { getAction } from '../../dist/api/registry.js';
import { makeContext } from '../../dist/core/context.js';
import { releaseOrigin, seatOrigin } from '../../dist/core/origin.js';
import { book, confirmedOrder, stockItem } from './so-w0-support.mjs';

const LINE = { description: 'Werkzeug', quantityMilli: 1000, unitPriceMinor: 90000, taxCode: 'UST81' };
const START = Date.parse('2026-12-27T08:00:00.000Z');
const TO = 'einkauf@moser.example';

const PAPERS = {
  sales_order_send: (w) => ({ salesOrderId: confirmedOrder(w, [LINE]) }),
  delivery_note_notify: (w) => {
    w.must('settings_set', { key: 'delivery_notes.notify_customer', value: 'on', idempotencyKey: w.key('set') });
    const { itemId, locationId } = stockItem(w, 5);
    const id = confirmedOrder(w, [{ itemId, quantityMilli: 1000, unitPriceMinor: 5000, taxCode: 'UST81' }]);
    const note = w.must('delivery_note_create', { salesOrderId: id, locationId, idempotencyKey: w.key('n') });
    w.must('delivery_note_issue', { deliveryNoteId: note.deliveryNote.id, idempotencyKey: w.key('i') });
    return { deliveryNoteId: note.deliveryNote.id };
  },
  po_mail: (w) => {
    const supplierContactId = w.must('create_contact', { partyRole: 'vendor', name: 'Schrauben Muster GmbH', email: TO, idempotencyKey: w.key('v') }).contact.id;
    const { poId } = w.must('po_upsert', { supplierContactId, lines: [{ description: 'Schraube M4', qty: 10, unitPriceRappen: 25, taxCode: 'none' }], idempotencyKey: w.key('po') });
    w.must('po_send', { poId, idempotencyKey: w.key('s') });
    return { poId };
  },
};

for (const [verb, paperOf] of Object.entries(PAPERS)) {
  const world = () => {
    const w = book();
    w.store.db.prepare('UPDATE contact SET email = ? WHERE id = ?').run(TO, w.contactId);
    const paper = paperOf(w);
    const mails = [];
    let minutes = 0;
    const x = { w, mails, later: (n) => { minutes += n; }, relay: null };
    x.good = (m) => { mails.push(m); return { ok: true }; };
    x.lost = (m) => { mails.push(m); throw new Error('Verbindung weg'); };
    x.relay = x.good;
    x.send = (input = {}, over = {}) => {
      const actor = over.actor ?? 'studio';
      const ctx = makeContext(w.store, {
        workspaceId: w.workspaceId, actor, ids: w.ids, clock: { now: () => new Date(START + minutes * 60_000).toISOString() },
        origin: over.origin ?? seatOrigin(actor, 'rest'), emailRelay: { send: (m) => x.relay(m) },
      });
      // A mail that may have left throws to the caller; what the verb answers is asked, not how it is said.
      try {
        return getAction(verb).run(ctx, { workspaceId: w.workspaceId, ...paper, confirmed: true, ...input });
      } catch (e) {
        return { ok: false, thrown: String(e) };
      }
    };
    // What another program does between two steps of this one: before the claim is written, or once the mail is out.
    const once = (when, act) => {
      const tx = w.store.tx.bind(w.store);
      w.store.tx = (fn) => {
        if (!when()) return tx(fn);
        delete w.store.tx;
        act();
        return w.store.tx(fn);
      };
    };
    const attempts = () => w.store.db.prepare("SELECT result_json AS r FROM idempotency WHERE verb LIKE '%_attempt'").all().map((a) => JSON.parse(a.r).phase);
    x.whileMaking = (act, minutesLater = 0) => {
      const claims = () => /at mailPaper/.test(new Error().stack);
      once(claims, () => { act(); minutes += minutesLater; });
    };
    x.afterLeaving = (act) => once(() => attempts().includes('transmitted'), act);
    // Until 27.12.2026 a recorded send left this row standing.
    x.oldRow = (key, answer) =>
      w.store.db
        .prepare('INSERT INTO idempotency (workspace_id, key, verb, result_json, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(w.workspaceId, JSON.stringify([Object.values(paper)[0], key]), `${verb}_attempt`, JSON.stringify({ phase: 'transmitted', to: answer.sentTo, artifactDocumentId: answer.artifactDocumentId ?? answer.fileId }), new Date(START).toISOString());
    x.logged = () => w.store.db.prepare("SELECT recipient_email AS at FROM dispatches WHERE workspace_id = ? AND outcome = 'sent' ORDER BY rowid").all(w.workspaceId).map((r) => r.at);
    x.breakRecords = () => w.store.db.exec("CREATE TEMP TRIGGER broken BEFORE INSERT ON dispatches WHEN NEW.outcome = 'sent' BEGIN SELECT RAISE(ABORT, 'kein Platz'); END");
    x.repairRecords = () => w.store.db.exec('DROP TRIGGER broken');
    return x;
  };

  test(`${verb}: a second press while the first is on its way mails nothing, with a key, another key or none`, () => {
    for (const first of [{ idempotencyKey: 'a' }, {}]) {
      const x = world();
      const second = [];
      x.relay = (m) => {
        x.relay = x.good;
        second.push(x.send({ idempotencyKey: 'b' }), x.send({}), x.send({ idempotencyKey: 'c' }, { actor: 'agent' }));
        return x.good(m);
      };
      assert.equal(x.send(first).ok, true);
      // The agent's own call may be stopped earlier by its rights; it mails nothing either way.
      assert.deepEqual(second.slice(0, 2).map((r) => [r.error, r.transmitted]), [['send_running', false], ['send_running', false]]);
      assert.equal(second[2].ok, false);
      assert.equal(x.mails.length, 1);
      assert.deepEqual(x.logged(), [TO]);
    }
  });

  test(`${verb}: nobody knows whether it left: the key is closed, a person decides after ten minutes, nobody else does`, () => {
    const x = world();
    x.relay = x.lost;
    assert.equal(x.send({ idempotencyKey: 'a' }).ok, false);
    x.relay = x.good;
    assert.equal(x.send({ idempotencyKey: 'a' }).error, 'send_outcome_unknown');
    x.later(9);
    assert.equal(x.send({ idempotencyKey: 'b' }).error, 'send_running');
    x.later(2);
    assert.equal(x.send({ idempotencyKey: 'g' }, { origin: releaseOrigin('a1', 'grant') }).error, 'send_outcome_unknown', 'a standing permission is no person');
    assert.equal(x.mails.length, 1);
    assert.equal(x.send({ idempotencyKey: 'b' }).transmitted, true);
    assert.equal(x.mails.length, 2);
    // Settled: the paper is free again, and a late repeat of the first key still mails nothing.
    assert.equal(x.send({ idempotencyKey: 'a' }).error, 'send_outcome_unknown');
    assert.equal(x.mails.length, 2);
    assert.equal(x.send({ idempotencyKey: 'c' }, { origin: releaseOrigin('a1', 'grant') }).transmitted, true, 'the matter is settled for everybody');
    assert.equal(x.mails.length, 3);
  });

  test(`${verb}: a call without a key that got lost is seen too`, () => {
    const x = world();
    x.relay = x.lost;
    x.send({});
    x.relay = x.good;
    assert.equal(x.send({}).error, 'send_running');
    assert.equal(x.send({ idempotencyKey: 'a' }).error, 'send_running');
    assert.equal(x.mails.length, 1);
  });

  test(`${verb}: it left and its record failed: the next press writes the record and mails nothing`, () => {
    const x = world();
    x.breakRecords();
    assert.equal(x.send({ idempotencyKey: 'a' }).ok, false);
    x.repairRecords();
    assert.deepEqual([x.mails.length, x.logged()], [1, []]);
    const landed = x.send({ idempotencyKey: 'b' });
    assert.deepEqual([landed.transmitted, landed.sentTo], [true, TO]);
    assert.deepEqual(x.send({ idempotencyKey: 'a' }), landed, 'the first key says what became of it');
    assert.deepEqual([x.mails.length, x.logged()], [1, [TO]]);
  });

  test(`${verb}: it left unrecorded and is wanted at another address: that is a mail of its own, and the first is not lost`, () => {
    const x = world();
    x.breakRecords();
    x.send({ idempotencyKey: 'a' });
    x.repairRecords();
    assert.equal(x.send({ idempotencyKey: 'b', email: 'kontor@moser.example' }).sentTo, 'kontor@moser.example');
    assert.equal(x.send({ idempotencyKey: 'a' }).sentTo, TO);
    assert.deepEqual([x.mails.map((m) => m.to), x.logged()], [[TO, 'kontor@moser.example'], [TO, 'kontor@moser.example']], 'recorded in the order they left');
  });

  test(`${verb}: calls without a key are told apart: a refusal clears no older doubt, and no mail is forgotten`, () => {
    const x = world();
    x.relay = x.lost;
    x.send({});
    x.later(11);
    x.relay = () => ({ ok: false, reason: 'unreachable' });
    assert.equal(x.send({}).error, 'email_send_failed');
    x.relay = x.good;
    assert.equal(x.send({}, { origin: releaseOrigin('a1', 'grant') }).error, 'send_outcome_unknown', 'the doubt still stands');
    assert.equal(x.mails.length, 1);

    const y = world();
    y.breakRecords();
    y.send({});
    y.repairRecords();
    assert.equal(y.send({ email: 'kontor@moser.example' }).ok, true);
    assert.deepEqual(y.logged(), [TO, 'kontor@moser.example']);
  });

  test(`${verb}: another program finishes the same press while this one makes the paper: one mail, one record`, () => {
    for (const key of ['a', 'b']) {
      const x = world();
      x.whileMaking(() => assert.equal(x.send({ idempotencyKey: 'a' }).transmitted, true));
      const r = x.send({ idempotencyKey: key });
      // The same press gets the first one's answer. Another press after it is a new mail on purpose.
      assert.equal(r.transmitted, true);
      assert.deepEqual([x.mails.length, x.logged().length], key === 'a' ? [1, 1] : [2, 2]);
    }
    // The other program lost its mail: this one, with the same key, does not send either, however much later.
    for (const [minutes, error] of [[0, 'send_running'], [11, 'send_outcome_unknown']]) {
      const x = world();
      x.whileMaking(() => {
        x.relay = x.lost;
        x.send({ idempotencyKey: 'a' });
        x.relay = x.good;
      }, minutes);
      assert.equal(x.send({ idempotencyKey: 'a' }).error, error);
      assert.equal(x.mails.length, 1);
    }
  });

  test(`${verb}: a press that waited behind a settled doubt gets its answer and mails nothing`, () => {
    const x = world();
    x.whileMaking(() => {
      x.relay = x.lost;
      x.send({ idempotencyKey: 'a' });
      x.relay = x.good;
      x.later(11);
      x.send({ idempotencyKey: 'b' });
    }, 11);
    assert.equal(x.send({ idempotencyKey: 'a' }).error, 'send_outcome_unknown');
    assert.equal(x.mails.length, 2);
  });

  test(`${verb}: a slow mail that lands late does not settle the doubt about a later one`, () => {
    const x = world();
    x.relay = (m) => {
      x.later(11);
      x.relay = x.lost;
      x.send({ idempotencyKey: 'b' });
      x.relay = x.good;
      return x.good(m);
    };
    assert.equal(x.send({ idempotencyKey: 'a' }).transmitted, true);
    assert.equal(x.send({ idempotencyKey: 'c' }).error, 'send_running');
  });

  test(`${verb}: another program records the mail before the one that sent it: one record, one answer`, () => {
    const x = world();
    let other;
    x.afterLeaving(() => { other = x.send({ idempotencyKey: 'b' }); });
    assert.deepEqual(x.send({ idempotencyKey: 'a' }), other);
    assert.deepEqual([other.transmitted, x.mails.length, x.logged()], [true, 1, [TO]]);
  });

  test(`${verb}: the same address in other letters is the same address`, () => {
    const x = world();
    x.breakRecords();
    x.send({ idempotencyKey: 'a' });
    x.repairRecords();
    assert.equal(x.send({ idempotencyKey: 'b', email: 'Einkauf@Moser.example' }).ok, true);
    assert.deepEqual([x.mails.length, x.logged()], [1, [TO]]);
  });

  test(`${verb}: a paper mailed before the update is taken for what it is: recorded, and free to be mailed again`, () => {
    for (const email of [undefined, 'kontor@moser.example']) {
      const x = world();
      x.oldRow('a', x.send({ idempotencyKey: 'a' }));
      x.later(60 * 24);
      const again = x.send({ idempotencyKey: 'b', ...(email === undefined ? {} : { email }) });
      assert.equal(again.sentTo, email ?? TO);
      assert.deepEqual([x.mails.map((m) => m.to), x.logged()], [[TO, email ?? TO], [TO, email ?? TO]]);
    }
  });

  test(`${verb}: a record that cannot be written holds up no other mail, and marks nothing as run`, () => {
    const x = world();
    x.breakRecords();
    x.send({ idempotencyKey: 'a' });
    x.repairRecords();
    x.w.store.db.exec(`CREATE TEMP TRIGGER broken BEFORE INSERT ON dispatches WHEN NEW.outcome = 'sent' AND NEW.recipient_email = '${TO}' BEGIN SELECT RAISE(ABORT, 'kein Platz'); END`);
    const writtenAs = () =>
      [['sales_order', 'confirmation_sent_to'], ['purchase_order', 'mailed_to']].flatMap(([t, c]) => x.w.store.db.prepare(`SELECT ${c} AS a FROM ${t} WHERE ${c} IS NOT NULL`).all().map((r) => r.a));
    x.relay = (m) => {
      assert.deepEqual(writtenAs(), [], 'nothing half written stays on the paper');
      return x.good(m);
    };
    assert.equal(x.send({ idempotencyKey: 'b', email: 'kontor@moser.example' }).ok, true);
    x.repairRecords();
    // An error that ends the whole transaction ends the claim too: no false doubt stays behind.
    x.w.store.db.exec("CREATE TEMP TRIGGER broken BEFORE INSERT ON dispatches WHEN NEW.outcome = 'sent' BEGIN SELECT RAISE(ROLLBACK, 'Platte voll'); END");
    assert.equal(x.send({ idempotencyKey: 'd', email: 'dritte@moser.example' }).ok, false);
    x.repairRecords();
    assert.equal(x.w.store.db.prepare("SELECT COUNT(*) AS n FROM idempotency WHERE verb LIKE '%_attempt' AND result_json LIKE '%dispatching%'").get().n, 0);
    const seen = [];
    x.relay = () => { seen.push('call'); return { ok: false, reason: 'unreachable' }; };
    x.w.store.withCommitMark((did) => seen.push(did), () => x.send({ idempotencyKey: 'c', email: 'lager@moser.example' }));
    assert.equal(seen.slice(0, seen.indexOf('call')).includes(true), false, 'landing another mail is no act of this one');
    assert.deepEqual(x.logged(), ['kontor@moser.example', TO], 'recorded as soon as it can be');
  });

  test(`${verb}: a newer version of the paper is a mail of its own, the older one is recorded as what it was`, () => {
    const x = world();
    x.breakRecords();
    x.send({ idempotencyKey: 'a' });
    x.repairRecords();
    x.w.store.db.prepare("UPDATE idempotency SET result_json = json_set(result_json, '$.artifactDocumentId', 'zuvor') WHERE verb LIKE '%_attempt'").run();
    const newer = x.send({ idempotencyKey: 'b' });
    const older = x.send({ idempotencyKey: 'a' });
    const file = (r) => r.artifactDocumentId ?? r.fileId;
    assert.equal(file(older), 'zuvor');
    assert.notEqual(file(newer), 'zuvor');
    assert.deepEqual([x.mails.length, x.logged()], [2, [TO, TO]]);
  });

  test(`${verb}: a doubt from a day the clock was wrong holds nobody up`, () => {
    const x = world();
    x.later(60 * 24 * 400);
    x.relay = x.lost;
    x.send({ idempotencyKey: 'a' });
    x.later(-60 * 24 * 400);
    x.relay = x.good;
    assert.equal(x.send({ idempotencyKey: 'b' }).transmitted, true);
  });

  test(`${verb}: an approval counts as run when the mail may have left, never for a claim alone`, () => {
    const ran = (x, act) => {
      const marks = [];
      x.w.store.withCommitMark((did) => marks.push(did), act);
      return marks.includes(true);
    };
    const refused = world();
    refused.relay = () => ({ ok: false, reason: 'unreachable' });
    // The refusal's log row is an act of its own, so the claim is read at the moment of the call.
    const seen = [];
    refused.w.store.withCommitMark((did) => seen.push(did), () => {
      refused.relay = () => { seen.push('call'); return { ok: false, reason: 'unreachable' }; };
      refused.send({ idempotencyKey: 'a' });
    });
    assert.equal(seen.slice(0, seen.indexOf('call')).includes(true), false, 'the claim marks nothing');
    const lost = world();
    lost.relay = lost.lost;
    assert.equal(ran(lost, () => lost.send({ idempotencyKey: 'a' })), true, 'it may have left');
    const held = lost;
    held.relay = held.good;
    assert.equal(ran(held, () => held.send({ idempotencyKey: 'b' })), false, 'a held paper did nothing');
  });

  test(`${verb}: a server that refused holds nobody up`, () => {
    const x = world();
    x.relay = () => ({ ok: false, reason: 'unreachable' });
    assert.equal(x.send({ idempotencyKey: 'a' }).error, 'email_send_failed');
    assert.equal(x.send({}).error, 'email_send_failed');
    x.relay = x.good;
    assert.equal(x.send({ idempotencyKey: 'b' }).transmitted, true);
    assert.equal(x.mails.length, 1);
    assert.equal(x.w.store.db.prepare("SELECT COUNT(*) AS n FROM idempotency WHERE verb LIKE '%_attempt'").get().n, 0, 'nothing stays behind');
  });

  test(`${verb}: another company's paper and claims stay its own`, () => {
    const x = world();
    x.relay = x.lost;
    x.send({ idempotencyKey: 'a' });
    x.relay = x.good;
    x.w.store.db.prepare("UPDATE idempotency SET workspace_id = (SELECT id FROM workspace WHERE id <> ? UNION ALL SELECT 'ws_fremd' LIMIT 1) WHERE verb LIKE '%_attempt'").run(x.w.workspaceId);
    assert.equal(x.send({ idempotencyKey: 'b' }).transmitted, true);
  });
}

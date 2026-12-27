/**
 * Test harness: the page against the REAL engine (root `dist/`, so build first), every call through `handleRest`. An
 * answer can be held (the engine has done the work, the page does not know yet), lost (done, but the answer never
 * comes) or cut (the call never reached the engine). Invented data only.
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import type { RestResponse, Transport } from '../../../lib/client';
import type { PageLine } from './draftTypes';

const DIST = `${resolve(process.cwd(), '..', 'dist')}/`;
const nodeRequire = createRequire(`${DIST}page.cjs`);
/* eslint-disable @typescript-eslint/no-explicit-any */
const { SqliteStore } = nodeRequire(`${DIST}core/store/sqlite-store.js`) as Record<string, any>;
const { sequenceIdGen } = nodeRequire(`${DIST}core/ids.js`) as Record<string, any>;
const { getAction } = nodeRequire(`${DIST}api/registry.js`) as Record<string, any>;
const { handleRest } = nodeRequire(`${DIST}api/rest.js`) as Record<string, any>;
/* eslint-enable @typescript-eslint/no-explicit-any */

export type Row = Record<string, unknown>;

export function engineBook() {
  const clock = { now: () => new Date().toISOString() };
  const store = new SqliteStore({ clock });
  const deps = { store, clock, ids: sequenceIdGen(), actor: 'user_1' };
  const agent = { ...deps, actor: 'agent_1' };
  const workspaceId = (getAction('create_workspace').run(deps, { name: 'Muster Haustechnik GmbH', idempotencyKey: 'ws' }) as Row).workspaceId as string;
  let n = 0;
  const run = (who: typeof deps, verb: string, input: Row): Row => (handleRest(verb, { workspaceId, idempotencyKey: `t${++n}`, ...input }, who) as RestResponse).body as Row;
  const must = (verb: string, input: Row = {}): Row => {
    const body = run(deps, verb, input);
    if (body.ok !== true) throw new Error(`${verb}: ${JSON.stringify(body)}`);
    return body;
  };
  must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true });
  const contactId = (must('create_contact', { partyRole: 'customer', name: 'Muster AG' }).contact as Row).id as string;
  const item = (name: string, price: number, extra: Row = {}) => {
    const r = must('create_item', { name, defaultUnitPriceMinor: price, defaultTaxCode: 'UST81', ...extra });
    return ((r.item as Row | undefined)?.id ?? r.itemId) as string;
  };
  const draft = (lines: Row[], extra: Row = {}): string => (must('create_document', { type: 'invoice', contactId, currency: 'CHF', lines, ...extra }).document as Row).id as string;

  const asked: { verb: string; input: Row }[] = [];
  const next = new Map<string, ('hold' | 'lose' | 'cut')[]>();
  const held: { verb: string; go: () => void }[] = [];
  const extra = new Map<string, Row>();
  const transport: Transport = async (verb, input) => {
    asked.push({ verb, input });
    const how = next.get(verb)?.shift();
    if (how === 'cut') return { status: 0, body: { ok: false, error: 'transport_error' } } as RestResponse;
    const res = handleRest(verb, { ...input, workspaceId }, deps) as RestResponse;
    const told = extra.get(verb);
    if (told !== undefined && extra.delete(verb)) (res.body as Row).warnings = [...(((res.body as Row).warnings as Row[] | undefined) ?? []), told];
    if (how === 'lose') return { status: 0, body: { ok: false, error: 'transport_error' } } as RestResponse;
    if (how === 'hold') await new Promise<void>((go) => held.push({ verb, go }));
    return res;
  };
  const read = (documentId: string) => must('get_document', { documentId }) as unknown as { document: Row & { draftVersion: number }; lines: PageLine[]; rows: Row[]; parts: Row[] };
  return {
    store,
    workspaceId,
    contactId,
    must,
    item,
    draft,
    read,
    asked,
    transport,
    /** Data as an older build left it: no verb writes it any more. */
    plant: (sql: string, ...args: (string | number)[]) => store.db.prepare(sql).run(...args),
    /** One stored row, as it is written. */
    row: (sql: string, ...args: (string | number)[]) => store.db.prepare(sql).get(...args) as Row | undefined,
    count: (verb: string) => asked.filter((a) => a.verb === verb).length,
    /** Another writer: an agent edits the same draft. */
    other: (documentId: string, ops: Row[]) => {
      const body = run(agent, 'document_edit', { documentId, ops });
      if (body.ok !== true) throw new Error(JSON.stringify(body));
      return body;
    },
    then: (verb: string, ...how: ('hold' | 'lose' | 'cut')[]) => void next.set(verb, [...(next.get(verb) ?? []), ...how]),
    /** The next answer of this verb carries one more warning: for what the engine tells only in rare books. */
    tell: (verb: string, warning: Row) => void extra.set(verb, warning),
    held: () => held.length,
    release: () => held.shift()?.go(),
    documents: () => (must('list_documents').documents as Row[]).length,
  };
}
export type EngineBook = ReturnType<typeof engineBook>;

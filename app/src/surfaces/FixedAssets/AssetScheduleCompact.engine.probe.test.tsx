/**
 * The compact Anlagespiegel against the REAL engine (critic round 1, 26.11.2026). A property, not an instance: for a
 * book holding every kind of movement the schedule sorts (an opening balance in the cutover year, a plain year of
 * depreciation, a revaluation, a partial disposal through a split, a fully depreciated disposal), every row and the
 * Total read Buchwert 01.01 + Zugänge - Abgänge + Übrige - Abschreibung = Buchwert 31.12, and that closing figure is
 * the engine's own closingNbvRappen. A second check holds the class shut: every *Rappen field the engine's row
 * carries is named in COMPACT_FEEDS, so a field the engine adds later cannot be dropped from the table silently.
 *
 * `dist/` must be built first (`npx tsc -p tsconfig.json`): the engine is loaded by Node's own require, as the other
 * engine probes do, never by vite.
 */
import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import { TillClientProvider } from '../../lib/client-context';
import { TillClient, type RestResponse, type Transport } from '../../lib/client';
import { I18nProvider } from '../../i18n';
import { WorkspaceProvider } from '../../app/workspace';
import * as Reports from './AssetReports';
import de from './messages.de-CH.json';

const DIST = `${resolve(process.cwd(), '..', 'dist')}/`;
const nodeRequire = createRequire(`${DIST}probe.cjs`);
/* eslint-disable @typescript-eslint/no-explicit-any */
const { SqliteStore } = nodeRequire(`${DIST}core/store/sqlite-store.js`) as Record<string, any>;
const { makeContext } = nodeRequire(`${DIST}core/context.js`) as Record<string, any>;
const { fixedClock } = nodeRequire(`${DIST}core/clock.js`) as Record<string, any>;
const { sequenceIdGen } = nodeRequire(`${DIST}core/ids.js`) as Record<string, any>;
const { createWorkspace } = nodeRequire(`${DIST}core/setup/index.js`) as Record<string, any>;
const { ledgerPorts } = nodeRequire(`${DIST}core/ledger/index.js`) as Record<string, any>;
const { settingsSet } = nodeRequire(`${DIST}core/settings/index.js`) as Record<string, any>;
const A = nodeRequire(`${DIST}core/assets/index.js`) as Record<string, any>;
const { assetScheduleReport } = nodeRequire(`${DIST}core/assets/reports.js`) as Record<string, any>;
/* eslint-enable @typescript-eslint/no-explicit-any */

type Row = Record<string, unknown>;
const YEAR = String(new Date().getFullYear());

function okOr(r: Row, what: string): Row {
  if (r.ok !== true) throw new Error(`${what}: ${JSON.stringify(r)}`);
  return r;
}

/** One real book with every movement kind in YEAR. */
function book() {
  const clock = fixedClock(`${YEAR}-08-16T00:00:00.000Z`);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids }, { name: 'Probe AG' }).workspaceId as string;
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids, ...ledgerPorts({ store, workspaceId, ids }) });
  const acc = (n: string) => (store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND number = ?').get(workspaceId, n) as Row).id as string;
  let n = 0;
  const category = (code: string, name: string) =>
    (okOr(A.createAssetCategory(ctx, { code, name, depreciationMethod: 'straight_line', usefulLifeMonths: 12, glAssetAccountId: acc('1500'), glAccumDeprAccountId: acc('1510'), glDeprExpenseAccountId: acc('6800'), idempotencyKey: `cat-${code}` }), 'category').category as Row).id as string;
  const created = (categoryId: string, cost: number, date: string) =>
    (okOr(A.createAsset(ctx, { categoryId, name: `Anlage ${(n += 1)}`, acquisitionDate: date, acquisitionCostRappen: cost, idempotencyKey: `as-${n}` }), 'asset').asset as Row).id as string;
  const acquired = (categoryId: string, cost: number, date: string) => {
    const id = created(categoryId, cost, date);
    okOr(A.assetAcquire(ctx, { assetId: id, date, acquisitionCostRappen: cost, creditAccountId: acc('1020'), idempotencyKey: `acq-${id}` }), 'acquire');
    return id;
  };
  const opened = (categoryId: string, cost: number, accum: number) => {
    const id = created(categoryId, cost, '2020-01-01');
    okOr(A.assetOpeningBalance(ctx, { assetId: id, date: `${YEAR}-01-01`, costRappen: cost, accumulatedDeprRappen: accum, offsetAccountId: acc('2979'), idempotencyKey: `ob-${id}` }), 'opening');
    return id;
  };
  const depreciate = (assetId: string, period: string) => {
    const draft = okOr(A.assetDepreciationRunCreate(ctx, { period, assetIds: [assetId], idempotencyKey: `dr-${assetId}-${period}` }), 'run');
    okOr(A.assetDepreciationRunPost(ctx, { runId: (draft.run as Row).id, idempotencyKey: `dp-${assetId}-${period}` }), 'post');
  };
  const dispose = (assetId: string, date: string, proceeds: number) =>
    okOr(A.assetDispose(ctx, { assetId, disposalDate: date, proceedsRappen: proceeds, ...(proceeds > 0 ? { proceedsAccountId: acc('1020') } : {}), gainLossAccountId: acc('6900'), idempotencyKey: `disp-${assetId}` }), 'dispose');

  const ma = category('MA', 'Maschinen');
  const it = category('IT', 'Informatik');
  // The cutover: an asset brought in with its carried depreciation (H07).
  opened(ma, 1_000_000, 600_000);
  // A plain year: bought and depreciated.
  const plain = acquired(ma, 1_200_000, `${YEAR}-02-10`);
  depreciate(plain, `${YEAR}-02`);
  depreciate(plain, `${YEAR}-03`);
  // A revaluation (the schedule's `other` buckets): no verb writes one today, so the row is seated as the sub-ledger
  // would hold it, on the plain asset.
  const entry = (store.db.prepare('SELECT journal_entry_id AS id FROM asset_transaction WHERE workspace_id = ? AND asset_id = ? LIMIT 1').get(workspaceId, plain) as Row).id;
  store.db
    .prepare(
      `INSERT INTO asset_transaction (id, workspace_id, asset_id, type, date, delta_cost_rappen, delta_accum_depr_rappen,
         proceeds_rappen, gain_loss_rappen, journal_entry_id, source_document_type, source_document_id, description,
         created_at, created_by, idempotency_key)
       VALUES ('atxn_reval', ?, ?, 'revaluation', ?, 50000, 10000, NULL, NULL, ?, NULL, NULL, 'Aufwertung', ?, 'user_1', 'reval-1')`,
    )
    .run(workspaceId, plain, `${YEAR}-06-01`, entry, `${YEAR}-06-01T00:00:00.000Z`);
  // A partial disposal: a split, then the split-off part sold.
  const whole = acquired(it, 1_200_000, `${YEAR}-02-10`);
  depreciate(whole, `${YEAR}-02`);
  okOr(settingsSet(ctx, { key: 'assets.split', value: true, idempotencyKey: 'set-split' }), 'split setting');
  const split = okOr(A.assetSplit(ctx, { assetId: whole, date: `${YEAR}-04-01`, costRappen: 300_000, reason: 'Werkzeugsatz separat', idempotencyKey: 'split' }), 'split');
  dispose((split.created as Row).assetId as string, `${YEAR}-05-04`, 100_000);
  // A fully depreciated disposal.
  const done = opened(it, 500_000, 500_000);
  dispose(done, `${YEAR}-03-02`, 0);

  const transport: Transport = async (verb, input) =>
    verb === 'asset_schedule_report'
      ? ({ status: 200, body: assetScheduleReport(ctx, input ?? {}) } as RestResponse)
      : { status: 404, body: { ok: false, error: 'unknown_action' } };
  return { ctx, transport };
}

/** "691'039.35" (or "-41'300.00") as Rappen. */
const rappen = (text: string): number => {
  const clean = text.replace(/[^0-9.-]/g, '');
  if (clean === '' || clean === '-') return 0;
  const [whole = '0', frac = '00'] = clean.replace('-', '').split('.');
  const v = Number(whole) * 100 + Number(frac.padEnd(2, '0').slice(0, 2));
  return clean.startsWith('-') ? -v : v;
};

describe('the compact Anlagespiegel against the real engine', () => {
  it('every row and the Total foot on every engine term, and close on the engine closingNbvRappen', async () => {
    const b = book();
    const engine = assetScheduleReport(b.ctx, { year: YEAR, includeAssets: true }) as Row;
    expect(engine.ok).toBe(true);
    render(
      <TillClientProvider client={new TillClient(b.transport)}>
        <I18nProvider>
          <WorkspaceProvider initialId="ws_probe">
            <MemoryRouter>
              <Reports.ScheduleReport compact />
            </MemoryRouter>
          </WorkspaceProvider>
        </I18nProvider>
      </TillClientProvider>,
    );
    await screen.findByText('Maschinen');
    const table = screen.getByRole('table');
    const heads = Array.from(table.querySelectorAll('thead th')).map((th) => th.textContent ?? '');
    const col = (label: string) => heads.findIndex((h) => h.startsWith(label));
    const cols = de.assets.reports.schedule.col;
    const iOpen = col(cols.openingNbvOn.replace(' {date}', ''));
    const iClose = heads.length - 1;
    const iAdd = col(cols.additions);
    const iDisp = col(cols.disposals);
    const iDep = col(cols.depreciation);
    const iOther = col((cols as Record<string, string>).other ?? '\u0000');
    const lines = within(table)
      .getAllByRole('row')
      .filter((r) => r.closest('thead') === null);
    const categories = engine.categories as Row[];
    expect(lines).toHaveLength(categories.length + 1);
    const engineClosing = [...categories.map((c) => c.closingNbvRappen), (engine.total as Row).closingNbvRappen] as number[];
    const off: string[] = [];
    lines.forEach((line, k) => {
      const cells = Array.from(line.children).map((c) => c.textContent ?? '');
      const v = (i: number) => (i < 0 ? 0 : rappen(cells[i] ?? ''));
      const footed = v(iOpen) + v(iAdd) - v(iDisp) + v(iOther) - v(iDep);
      if (footed !== engineClosing[k] || v(iClose) !== engineClosing[k]) {
        off.push(`${cells[0]}: footed ${footed}, shown ${v(iClose)}, engine ${engineClosing[k]} (off ${engineClosing[k]! - footed})`);
      }
    });
    expect(off).toEqual([]);
  });

  it('every *Rappen field of the engine row is named in COMPACT_FEEDS', () => {
    const b = book();
    const engine = assetScheduleReport(b.ctx, { year: YEAR }) as Row;
    const fields = Object.keys(engine.total as Row).filter((k) => k.endsWith('Rappen'));
    const fed = Object.keys(((Reports as Record<string, unknown>).COMPACT_FEEDS ?? {}) as Row);
    expect(fields.filter((f) => !fed.includes(f))).toEqual([]);
  });
});

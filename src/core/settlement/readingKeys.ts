/**
 * WHICH READING AN EVENT CAME THROUGH (A43 §2a). A reading is one way of making event ids:
 *
 *  - `producer`: the producer's own ids, a feed and a JSON file alike.
 *  - `table:<hash>`: a table under one id spec, CSV or XLSX. The hash covers the id columns, how a day or an amount in
 *    them is read, and the encoding. The delimiter and the header row are left out: they never change what a cell says.
 *
 * A table event names its reading in `refs.tableReading`. One from before names only `refs.tableIdRecipe` (every table
 * event carries that since the table door exists); the saved mappings, their change log and the built-in profiles
 * translate it, and a recipe nobody can translate is a reading of its own.
 */

import { createHash } from 'node:crypto';

import type { WorkspaceContext } from '../context.js';
import { idRecipeHashOf, idSpecOf, settlementTableProfiles } from './tableMapping.js';
import type { TableMapping } from './tableMapping.js';

export const PRODUCER = 'producer';

const HASH = /^[0-9a-f]{16}$/;

/** What `refs.tableReading` says for a table read under `m`. */
export function tableReadingOf(m: TableMapping): string {
  const { reader, ...ids } = idSpecOf({ ...m, idScheme: m.idScheme ?? 1 });
  return createHash('sha256').update(JSON.stringify({ ...ids, encoding: reader.encoding })).digest('hex').slice(0, 16);
}

/** The key of the reading a table under `m` is. */
export const readingOfMapping = (m: TableMapping): string => `table:${tableReadingOf(m)}`;

/** Every mapping this source ever saved: the live row and its change log. */
export function mappingsOf(ctx: WorkspaceContext, system: string, processor: string): TableMapping[] {
  const live = ctx.store.db
    .prepare('SELECT id, mapping_json FROM settlement_table_mapping WHERE workspace_id = ? AND source_system = ? AND source_processor = ?')
    .get(ctx.workspaceId, system, processor) as { id: string; mapping_json: string } | undefined;
  if (live === undefined) return [];
  const out = [JSON.parse(live.mapping_json) as TableMapping];
  const changes = ctx.store.db.prepare('SELECT old_json, new_json FROM settlement_table_mapping_change WHERE workspace_id = ? AND mapping_id = ?').all(ctx.workspaceId, live.id) as {
    old_json: string | null;
    new_json: string;
  }[];
  for (const c of changes) for (const j of [c.old_json, c.new_json]) if (j !== null) out.push((JSON.parse(j) as { mapping: TableMapping }).mapping);
  return out;
}

/** The two refs that name a reading, from an event's refs (an object, or its JSON). */
export function readingRefsOf(refs: unknown): { reading: string | null; recipe: string | null } {
  let o = refs;
  if (typeof refs === 'string') {
    if (!refs.includes('"table')) return { reading: null, recipe: null };
    try {
      o = JSON.parse(refs) as unknown;
    } catch {
      return { reading: null, recipe: null };
    }
  }
  if (o === null || typeof o !== 'object') return { reading: null, recipe: null };
  const { tableReading, tableIdRecipe } = o as Record<string, unknown>;
  return {
    reading: typeof tableReading === 'string' && HASH.test(tableReading) ? tableReading : null,
    recipe: typeof tableIdRecipe === 'string' && tableIdRecipe.length > 0 ? tableIdRecipe.slice(0, 64) : null,
  };
}

/** Reads the reading of any event of one source from its two refs. */
export class ReadingKeys {
  private known: Map<string, string> | undefined;

  constructor(
    private readonly ctx: WorkspaceContext,
    private readonly system: string,
    private readonly processor: string,
  ) {}

  /** An event that names both says what its recipe is. */
  learn(refs: { reading: string | null; recipe: string | null }): void {
    if (refs.reading !== null && refs.recipe !== null) this.recipes().set(refs.recipe, refs.reading);
  }

  of(refs: { reading: string | null; recipe: string | null }): string {
    if (refs.recipe === null) return PRODUCER;
    const reading = refs.reading ?? this.recipes().get(refs.recipe);
    return reading === undefined ? `table:recipe-${refs.recipe}` : `table:${reading}`;
  }

  private recipes(): Map<string, string> {
    if (this.known === undefined) {
      this.known = new Map();
      for (const m of [...settlementTableProfiles().map((p) => p.mapping), ...mappingsOf(this.ctx, this.system, this.processor)]) {
        this.known.set(idRecipeHashOf({ ...m, idScheme: m.idScheme ?? 1 }), tableReadingOf(m));
      }
    }
    return this.known;
  }
}

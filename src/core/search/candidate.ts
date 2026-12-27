/** What every reader of `search_global` answers (`records.ts`, `papers.ts`), and how many rows it reads. */

import type { WorkspaceContext } from '../context.js';
import type { RecordHaystack } from './recordQuery.js';

/** The most rows one record kind reads per search, newest first. */
export const RECORD_SCAN_LIMIT = 20_000;

/** One record a reader offers the matcher. */
export interface RecordCandidate extends RecordHaystack {
  id: string;
  title: string;
  /** The title is another record's name (a retainer without one is called by its customer): it never ranks as this record's own. */
  borrowed?: true;
  snippet?: string;
  createdAt: string;
  /** The record's own date (ISO day), when it has one. */
  date?: string;
  /** The record's own amount, signed as the record states it, when it has one. */
  amountMinor?: number;
  currency?: string;
}

export type RecordReader = (ctx: WorkspaceContext) => RecordCandidate[];

/** A `group_concat` of amounts as magnitudes, zeros left out. */
export function amountList(csv: string | null): number[] {
  if (csv === null || csv === '') return [];
  return csv
    .split(',')
    .map((s) => Number(s))
    .filter((n) => Number.isSafeInteger(n) && n !== 0)
    .map((n) => Math.abs(n));
}

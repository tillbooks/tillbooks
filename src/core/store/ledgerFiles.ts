/**
 * THE NAMES TILL ITSELF USES BESIDE A LEDGER, in one place: SQLite's sidecars, the file a build is written to before the
 * swap, and the file a copy is compacted through. The code that makes or removes such a file takes its name from here, and
 * `confineDataRoot` refuses every one of them as the place of an environment's ledger: a reset, a copy or a delete of the
 * ledger next to it would take that environment's books along. The payroll test files are named in `shadowStore.ts` alone
 * (US-Q00.G1), which answers for them (`isShadowFileName`).
 */
import { basename } from 'node:path';

/** What SQLite puts beside a database in WAL mode. */
export const WAL_SIDECARS = ['-wal', '-shm'] as const;

/** Every sidecar SQLite may leave, the rollback journal included. */
export const SQLITE_SIDECARS = [...WAL_SIDECARS, '-journal'] as const;

const BUILDING = '.building';
const VACUUM = '.vacuum';

/** Where a new version of the ledger at `path` is built before it is swapped in. */
export const buildingOf = (path: string): string => `${path}${BUILDING}`;

/** Where the file at `path` is compacted to before it takes its name. */
export const vacuumOf = (path: string): string => `${path}${VACUUM}`;

/**
 * Is this a name TILL uses beside a ledger? In any letter case: on a disk that folds it, `till.db-WAL` is the
 * operator's own sidecar (served-security re-critic, residual R2).
 */
export function isLedgerSideFile(path: string): boolean {
  const name = basename(path).toLowerCase();
  return [...SQLITE_SIDECARS, BUILDING, VACUUM].some((end) => name.endsWith(end));
}

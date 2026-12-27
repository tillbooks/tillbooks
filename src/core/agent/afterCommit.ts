/**
 * D309 (critic R1-1): what a verb hands on AFTER it committed (G01's rules, which may send a mail or a payment) waits
 * until an approval that runs in ONE transaction has committed too. Without this a rule would run inside that
 * transaction: under the write lock while it mails, and its mail would be out if the approval then rolled back.
 *
 * `holdingAfterCommit(fn)`: `fn` opens the transaction and returns after its COMMIT; everything handed to `afterCommit`
 * meanwhile then runs, in order. A throw (the transaction rolled back) drops it. Outside such an act `afterCommit` runs
 * at once, so every other call behaves as before. Synchronous only, like the store's own scopes. No imports, so the api
 * layer and the engine both read it without a cycle.
 */
let held: (() => void)[] | null = null;

export function holdingAfterCommit<T>(fn: () => T): T {
  if (held !== null) return fn();
  const mine: (() => void)[] = [];
  held = mine;
  let value: T;
  try {
    value = fn();
  } finally {
    held = null;
  }
  for (const next of mine) next();
  return value;
}

/** How many acts run now whose every write is taken back at their end (`droppingAfterCommit`). */
let dropping = 0;

/**
 * `fn` tries an act and rolls all of it back (`access/secondPerson.ts`): nothing is committed, so nothing follows a commit. What it
 * hands on is dropped, also inside an approval that holds what follows, where it would otherwise run after that commit.
 */
export function droppingAfterCommit<T>(fn: () => T): T {
  dropping += 1;
  try {
    return fn();
  } finally {
    dropping -= 1;
  }
}

export function afterCommit(next: () => void): void {
  if (dropping > 0) return;
  if (held === null) next();
  else held.push(next);
}

// D258: test support for suites that drive the MASKED copy levels (pseudonymize, structure_synthetic).
//
// The copy gate (`copyLevelRefusal`, src/core/landscape/copy.ts) opens a masked copy only when EVERY source
// workspace the copy moves has `environments.masked_copies` = `on`, read from the SOURCE ledger. A suite that
// proves what the masking does therefore switches it on in its source ledgers, the way a person would in each
// workspace before copying. Synthetic: it writes one settings row per workspace a test seeded itself.

import Database from 'better-sqlite3';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';

const KEY = 'environments.masked_copies';

/** Switch the masked copies on for every workspace in the ledger file at `dbPath`. */
export function allowMaskedCopies(dbPath) {
  const db = new Database(dbPath);
  registerAccessGate(db); // a raw connection to a store file: the access triggers call it
  try {
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'workspace_setting'").get();
    if (has === undefined) return;
    const ids = db.prepare('SELECT id FROM workspace').all().map((r) => r.id);
    const put = db.prepare(
      `INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, key) DO UPDATE SET value_json = excluded.value_json`,
    );
    for (const id of ids) put.run(id, KEY, JSON.stringify('on'), '2026-11-30T00:00:00.000Z', 'studio');
  } finally {
    db.close();
  }
}

/**
 * LandscapeDeps whose every seeder also switches the masked copies on in the ledger it seeded, so a source a
 * suite creates with `env_create policy=synthetic` is one whose owner allowed masked copies.
 */
export function withMaskedCopiesOn(deps) {
  const seeders = {};
  for (const [name, seed] of Object.entries(deps.seeders ?? {})) {
    seeders[name] = (path, ...rest) => {
      const out = seed(path, ...rest);
      if (out !== null && typeof out === 'object' && typeof out.then === 'function') {
        return out.then((v) => {
          allowMaskedCopies(path);
          return v;
        });
      }
      allowMaskedCopies(path);
      return out;
    };
  }
  return { ...deps, seeders };
}

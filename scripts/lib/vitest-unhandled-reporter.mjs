// A vitest reporter that writes how many unhandled errors a run had to TILL_STUDIO_ERRORS_FILE. vitest's JSON report
// leaves them out, so a red run with one failed file and an unhandled error in another looked like one failed file
// (critic r1 of the second run, D322, R2). Used by `scripts/gate-studio.mjs`.

import { writeFileSync } from 'node:fs';

export default class UnhandledReporter {
  /** @param {unknown} _modules @param {ReadonlyArray<unknown>} errors */
  onTestRunEnd(_modules, errors) {
    if (process.env.TILL_STUDIO_ERRORS_FILE) writeFileSync(process.env.TILL_STUDIO_ERRORS_FILE, String(errors?.length ?? 0));
  }
}

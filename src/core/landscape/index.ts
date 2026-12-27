/**
 * The environment landscape (D126): a host-level registry of isolated TILL runtimes, above any single
 * workspace. Phase A ships the model, the tamper-evident + audited control file, the down-only tier
 * rank, and the list/status/current/switch/create/reset/delete operations for synthetic and live
 * policies. The `copy` path (create policy=copy, reset of a copy-policy env) is Phase B.
 */

export * from './model.js';
export * from './tierRank.js';
export * from './seed.js';
export * from './sanitize.js';
export * from './secrets.js';
export {
  LandscapeIntegrityError,
  readLandscape,
  readAuditChain,
  writeLandscape,
  landscapeExists,
  controlChecksum,
  auditHashRecord,
  canonicalJson,
} from './controlFile.js';
export {
  envList,
  envStatus,
  envCurrent,
  envSwitch,
  envCreate,
  envReset,
  envDelete,
  envRename,
  readOrBootstrap,
  type LandscapeDeps,
  type WholeCopyListAsk,
  type WholeCopyListJudge,
} from './operations.js';
export { envCopy, envCreateCopy, envResetCopy, swapInto, LandscapeSwapError, copyLevelRefusal, copySourceWorkspaceIds, resolveRootBook, resolveRootInLedger, resolveCopiedBookRoot, locateBookRoot, type BrokenRoot, MASKED_COPIES_SETTING } from './copy.js';
export {
  missingEnvironmentLedger,
  assertEnvironmentLedgerPresent,
  ledgerFilePresent,
  MissingEnvironmentLedgerError,
  type MissingEnvironmentLedger,
} from './ledgerGuard.js';
export { compareLedgerFiles, environmentsOnLedger, ledgerAbsent, openLedgerPath, type LedgerMatch } from './ledgerIdentity.js';

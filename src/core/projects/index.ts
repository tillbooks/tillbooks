/**
 * B00, the projects master: the barrel `src/api/` imports from.
 */

export {
  createProject,
  updateProject,
  setProjectStatus,
  deleteProject,
  listProjects,
  getProject,
  readProject,
  mapProject,
  registerCloseGuard,
  registerCloseNotice,
  reopenProject,
  projectReferences,
} from './projects.js';
export type { CreateProjectInput, ProjectPatch, ProjectRow, CloseGuard } from './projects.js';
export { addPhase, updatePhase, phaseDone, deletePhase, reorderPhases } from './phases.js';
export type { AddPhaseInput, PhasePatch } from './phases.js';
export { mapPhase, budgetMinutesOf, hoursOfMinutes } from './shared.js';
export type { PhaseRow } from './shared.js';
export { projectBudgetActual, registerCostSource } from './budgetActual.js';
export type { CostSource } from './budgetActual.js';
export { PROJECT_STATUSES, PROJECT_TRANSITIONS, isProjectStatus, isLegalTransition } from './enums.js';
export type { ProjectStatus } from './enums.js';
export { addAddition, withdrawAddition, additionSums, agreementOf } from './additions.js';
export { ceilingMinorOf, ceilingBilled, ceilingStanding, ceilingsReached } from './ceiling.js';
export type { CeilingStanding } from './ceiling.js';
export { PROJECTS_SCHEMA_SQL } from './schema.js';

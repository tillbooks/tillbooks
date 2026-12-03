/**
 * Public entry point for the Wiederkehrend page (D234 W3, layout A), wired at `/recurring` in `router.tsx`: Serien and
 * Mandate as tabs. The A12 Serien surface stays exported for the tab and its suites.
 */
export { Recurring } from './Recurring';
export { Wiederkehrend, default } from './Wiederkehrend';
export type { ScheduleDto, ScheduleLineDto, RunDto } from './Recurring';

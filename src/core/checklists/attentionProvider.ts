/**
 * G22's G15 provider, `checklist_items_due`: every open item of an open run due within the look-ahead
 * window (14 days by default, the workspace setting `checklists.attention_window_days`, D172), `due`
 * until its date and `overdue` after it (spec §2 story 7). An abandoned run contributes nothing; a
 * done run has no open item to contribute.
 *
 * THE COUNT IS THE DERIVATION, NOT A LIST LENGTH TRUNCATED BY A LIMIT: a system check item is stored
 * `open` forever and only the live read knows it passed, so a SQL count over stored rows would show
 * an erfüllt check as pending. The open runs of a workspace are few (one per period per template), so
 * deriving them all on every hub read is the honest price. `list` pages the same derived set.
 *
 * The row cannot settle an item: its only option is the link into the run, where the item's own
 * action lives (a verb, a sign-off dialog, a deep link to the owning surface).
 *
 * r-home-row (owner's pick, 12.12.2026): an item of a `vat_period` run also carries the period's facts the
 * Übersicht's one MWST row shows, read once per run: the due date's state and the statutory date
 * (`vat_periods`' rule, `vatStatutoryDueDate`), the payable amount (`amountMinor`, from `vat_return`), the open
 * bank lines and the bookings without a receipt (`vat_period_checks`' reads). A recorded ESTV extension
 * (`vat_due_extend`) moves the filing and payment items' date to the extended one, so the row stops calling
 * the period overdue; the statutory date stays in the row's params for the interest hint.
 */

import type { WorkspaceContext } from '../context.js';
import type { AttentionItem, QueueProvider } from '../attention/types.js';
import { addDays } from './deadlines.js';
import { deriveRun, openRunRows, type ChecklistItemView, type ChecklistRunView } from './runs.js';
import { getSetting, settingDef } from '../settings/index.js';
import { bookToday } from '../time/day.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { vatReturnFor } from '../vat/returnReaders.js';
import { vatDueState, vatFilingDueDate } from '../vat/dueDate.js';
import { vatDueDateFor } from '../vat/dueRule.js';
import { currentExtensions, entriesNeedingReceipt, openBankLinesIn } from '../vat/dueExtension.js';
import type { VatDueExtension } from '../vat/dueExtension.js';

/** The workspace setting that holds the look-ahead window (D172, the settings registry's seed entry). */
export const CHECKLIST_DUE_WINDOW_SETTING = 'checklists.attention_window_days';

/**
 * How far ahead the hub looks by DEFAULT: an item due within this window is `due`. The registry entry
 * is the source; this export stays for readers that want the default without a workspace.
 */
export const CHECKLIST_DUE_WINDOW_DAYS = settingDef(CHECKLIST_DUE_WINDOW_SETTING)?.default as number;

/** Hoisted const, so the audit-vocabulary scraper does not read this provider as an audit emitter. */
const CHECKLIST_ITEM_ENTITY_KIND = 'checklist_run_item';

/**
 * The row's subtitle names who the step is for IN WORDS (beta launch P0.4b). It used to interpolate
 * the raw `ownerKind` into one sentence, so Pendenzen read "zuständig: human". The engine has no
 * locale, so it picks a KEY per owner kind and the Studio's catalogue says the words ("du", "ein
 * Agent", "das System"); an owner kind with no key of its own falls back to the template alone.
 */
export const CHECKLIST_SUBTITLE_KEY_BY_OWNER: Readonly<Record<string, string>> = {
  human: 'attention.item.checklistItem.subtitleOwner.human',
  agent: 'attention.item.checklistItem.subtitleOwner.agent',
  system: 'attention.item.checklistItem.subtitleOwner.system',
};
const CHECKLIST_SUBTITLE_FALLBACK_KEY = 'attention.item.checklistItem.subtitle';

interface DueItem {
  readonly run: ChecklistRunView;
  readonly item: ChecklistItemView;
  /**
   * The item's date as `deriveRun` answers it: for the MWST filing and payment rules derived at read time
   * (`liveDueDates` in `runs.ts`, the one reader), otherwise the stored date.
   */
  readonly dueAt: string;
  readonly overdue: boolean;
}

/** The checklist kind whose items carry the MWST facts (G22's `vat_period` template). */
const VAT_PERIOD_KIND = 'vat_period';

function dueItems(ctx: WorkspaceContext): DueItem[] {
  const today = bookToday(ctx);
  const horizon = addDays(today, getSetting<number>(ctx, CHECKLIST_DUE_WINDOW_SETTING));
  const out: DueItem[] = [];
  for (const row of openRunRows(ctx)) {
    const run = deriveRun(ctx, row);
    if (run.status !== 'open') continue;
    for (const item of run.items) {
      if (item.status !== 'open' || item.dueAt === null) continue;
      const dueAt = item.dueAt;
      if (dueAt > horizon) continue;
      out.push({ run, item, dueAt, overdue: dueAt < today });
    }
  }
  out.sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.item.position - b.item.position);
  return out;
}

/** The facts of one MWST period the Übersicht row shows (r-home-row), keyed into the item's params. */
interface VatRowFacts {
  readonly params: Readonly<Record<string, string | number>>;
  readonly amountMinor: number | null;
}

function vatRowFacts(ctx: WorkspaceContext, run: ChecklistRunView, extensions: ReadonlyMap<string, VatDueExtension>): VatRowFacts {
  const statutoryDueDate = vatDueDateFor(ctx, run.periodEnd);
  // The same read-time derivation as the run's items (`liveDueDates`) and `vat_periods`: an extension counts
  // only while it lies after the statutory date under the CURRENT rule.
  const filing = vatFilingDueDate(statutoryDueDate, extensions.get(run.periodLabel)?.extendedUntil ?? null);
  const extendedUntil = filing === statutoryDueDate ? null : filing;
  const dueState = vatDueState({
    statutoryDueDate,
    extendedUntil,
    filed: false,
    asOf: bookToday(ctx),
    windowDays: getSetting<number>(ctx, CHECKLIST_DUE_WINDOW_SETTING),
  });
  const ret = vatReturnFor(ctx, 'attention', { periodStart: run.periodStart, periodEnd: run.periodEnd });
  let amountMinor: number | null = null;
  let withoutReceipt = 0;
  if (ret.ok) {
    const body = ret as unknown as { payableMinor: number; creditMinor: number; lines: { entryIds: string[] }[] };
    amountMinor = body.payableMinor - body.creditMinor;
    const ids = [...new Set(body.lines.flatMap((l) => l.entryIds))];
    withoutReceipt = entriesNeedingReceipt(ctx, ids, { period: { start: run.periodStart, end: run.periodEnd } }).length;
  }
  return {
    params: {
      vatDueState: dueState ?? 'none',
      vatStatutoryDueDate: statutoryDueDate,
      // The statutory date is always the row's date; an extension shows BESIDE it (class 1).
      vatDueDate: statutoryDueDate,
      vatExtendedUntil: extendedUntil ?? '',
      vatOpenBankLines: openBankLinesIn(ctx, run.periodStart, run.periodEnd),
      vatWithoutReceipt: withoutReceipt,
    },
    amountMinor,
  };
}

export const checklistItemsDueProvider: QueueProvider = {
  queueId: 'checklist_items_due',
  labelKey: 'attention.queue.checklistItemsDue',
  area: 'accounting',
  readCapability: 'read_books',
  rank: 50,
  freshness: 'live',
  dismissal: 'act_only',
  deepLinkRoute: '/abschluss',
  count(ctx: WorkspaceContext): number {
    return dueItems(ctx).length;
  },
  list(ctx: WorkspaceContext, opts: { limit: number }): AttentionItem[] {
    const extensions = currentExtensions(ctx);
    const facts = new Map<string, VatRowFacts>();
    const factsOf = (run: ChecklistRunView): VatRowFacts | null => {
      if (run.kind !== VAT_PERIOD_KIND) return null;
      let f = facts.get(run.runId);
      if (f === undefined) {
        f = vatRowFacts(ctx, run, extensions);
        facts.set(run.runId, f);
      }
      return f;
    };
    return dueItems(ctx)
      .slice(0, opts.limit)
      .map(({ run, item, dueAt, overdue }) => {
        const deepLink = { route: '/abschluss', params: { run: run.runId } };
        const vat = factsOf(run);
        return {
          queueId: 'checklist_items_due',
          entityKind: CHECKLIST_ITEM_ENTITY_KIND,
          entityId: item.runItemId,
          titleKey: 'attention.item.checklistItem.title',
          titleParams: { period: run.periodLabel, title: item.title, ...(vat?.params ?? {}) },
          subtitleKey: CHECKLIST_SUBTITLE_KEY_BY_OWNER[item.ownerKind] ?? CHECKLIST_SUBTITLE_FALLBACK_KEY,
          // D261: the run's kind (`vat_period`, ...) beside its label, so the Übersicht card puts a MWST-Periode step in
          // its MWST group whatever the template is called. A subtitle reads only {template}; the kind is never shown.
          subtitleParams: { template: run.templateLabel, checklistKind: run.kind },
          since: run.createdAt,
          dueAt,
          urgency: overdue ? 'overdue' : 'due',
          ...(vat !== null && vat !== undefined && vat.amountMinor !== null ? { amountMinor: vat.amountMinor, currency: baseCurrencyOf(ctx) } : {}),
          deepLink,
          decisionOptions: [
            { id: 'open', verb: null, labelKey: 'attention.act.openChecklist', role: 'link', input: {}, deepLink },
          ],
        } satisfies AttentionItem;
      });
  },
};

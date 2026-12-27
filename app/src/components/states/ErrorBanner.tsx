/**
 * Error state: says what failed and what the operator can do, never a stack trace.
 *
 * Accepts an engine rejection `Err` (`{ ok:false, error, ... }`) and maps its `error` code to a
 * friendly i18n message under `errors.<code>`, falling back to `errors.fallback`. `role="alert"`
 * announces it to assistive tech.
 *
 * ONE GLYPH, ONE GROUND (K-35, D137). The banner used to open with a warning triangle AND a text "!",
 * inside a red box: two exclamation marks and a border shouting over the page. Now the glyph alone
 * carries the danger colour (so the state is still never colour alone: a shape and the words), the
 * title reads in the text ink at 600, and the banner lies on `--t-danger-soft` with no border. Retry
 * and "Report this error" sit in one row, 16px apart.
 *
 * READ OR WRITE (K-35). A failed WRITE is "Aktion fehlgeschlagen" and its generic sentence asks the
 * person to check their input. A failed READ has no input to check: the Übersicht tiles answered a
 * page load with "prüfe die Eingaben". `context="read"` gives a read its own title and its own
 * generic sentence; `DataTable` passes it, because a table's error is always its read.
 *
 * REFUSED OR FAILED (ui87, A5). A READ the engine refuses because the person lacks the right is no failure: it is the
 * padlock that names the right, here, for every page that hands its read's `error` over (`isRightRefusal`). Everything
 * else stays the red banner: no connection, a 500, an answer that cannot be read. A refused WRITE stays the banner too,
 * beside the form it was asked from.
 *
 * G08 §6: it also carries **Report this error**, and it reads the feedback context ITSELF rather
 * than taking an `onReport` prop, which is what keeps its 19 call sites untouched. The offer is not
 * unconditional. It appears for
 *
 *   - the `DEFECT_SHAPED_CODES` from `src/core/support/redact.ts`, imported rather than mirrored so
 *     the Studio and the engine cannot drift on what counts as a defect, and
 *   - any code with no `errors.<code>` message at all, which today renders the generic fallback
 *     sentence with **no way out whatsoever**.
 *
 * A mistyped field keeps its own recovery and gets no report link: journaling every rejection would
 * bury one real defect under a hundred form validations, and offering to report one would train the
 * person to ignore the offer.
 */
import { isDefectShaped } from '../../../../src/core/support/redact.js';
import type { Err } from '../../lib/client';
import { useI18n } from '../../i18n';
import { useFeedback } from '../FeedbackProvider';
import { AlertGlyph } from './glyphs';
import { isRightRefusal } from './missingRight';
import { PermissionDenied } from './PermissionDenied';
import { commonRefusalKey, refusalSuffix, sharedRefusalKey } from './refusalSuffix';
import { laterRunSentence } from '../../lib/laterRuns';
import { blockedByLaterRuns, vatReturnRefusal } from './refusalText';
import './states.css';

/**
 * Refusals that name their own remedy and are never a defect, even where a locale lacks their sentence:
 * `schema_newer_than_runtime` (a book a newer TILL wrote or migrated, critic finding M3) is answered by
 * updating TILL, and a report would only file the person's own upgrade as a bug.
 */
const NEVER_REPORTABLE: ReadonlySet<string> = new Set(['schema_newer_than_runtime']);

/** The refusal's own words and numbers, for a sentence that names them (`{name}`: the article a set refusal is about). */
function wordsOf(error: Err | undefined): Record<string, string | number> {
  const words: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(error ?? {})) if (typeof value === 'string' || typeof value === 'number') words[key] = value;
  return words;
}

/** What failed: a write the person asked for, or a read the page made on its own. */
export type ErrorContext = 'action' | 'read';

export interface ErrorBannerProps {
  /** The engine rejection to explain. Its `error` code drives the friendly message; a read always hands it over. */
  error?: Err;
  /** Override the mapped body copy entirely. */
  message?: string;
  /** Optional retry affordance. */
  onRetry?: () => void;
  /**
   * A failed write (`action`, the default) or a failed read (`read`): decides the title and the
   * generic sentence an unmapped code falls back to. A read never asks the person to check input.
   */
  context?: ErrorContext;
}

export function ErrorBanner(props: ErrorBannerProps) {
  if (props.context === 'read' && isRightRefusal(props.error)) return <PermissionDenied refusal={props.error} />;
  return <FailureBanner {...props} />;
}

function FailureBanner({ error, message, onRetry, context = 'action' }: ErrorBannerProps) {
  const { t } = useI18n();
  const feedback = useFeedback();
  const code = error?.error;
  const fallbackKey = context === 'read' ? 'errors.read_fallback' : 'errors.fallback';
  const suffix = refusalSuffix(error);
  const messageKey = error === undefined ? undefined : commonRefusalKey(error);
  // A call saved WHOLE before the book moved on (critic R4-1): its sentence says not to repeat it, so
  // no "try again" button may sit beside it. Every other refusal keeps the offer it was given.
  const retry = suffix === '_saved' ? undefined : onRetry;
  // The shared sentence wins over a surface's own `message` for a newer-book or after-save refusal
  // (critic R5-1): the surface's words were written for a call that did not save, and say so.
  const shared = error === undefined ? undefined : sharedRefusalKey(error);
  const vat = vatReturnRefusal(error);
  const later = blockedByLaterRuns(error) ? laterRunSentence(t, error) : undefined;
  const body = shared !== undefined ? t(shared) : message ?? later ?? (vat !== null ? t(vat.key, vat.params) : messageKey !== undefined ? t(messageKey, wordsOf(error)) : t(fallbackKey));
  // A key that has no dedicated message falls back to the generic sentence, never the raw code.
  const unmapped = body === messageKey;
  const resolved = unmapped ? t(fallbackKey) : body;
  const title = t(context === 'read' ? 'states.error.readTitle' : 'states.error.title');

  // The unmapped case is the one that most needs the offer: the generic sentence is all the person
  // gets, and without this there is nothing else on the banner at all.
  const reportable =
    feedback !== null &&
    code !== undefined &&
    !NEVER_REPORTABLE.has(code) &&
    (isDefectShaped(code) || unmapped);

  return (
    <div className="error-banner panel" role="alert" data-context={context}>
      <AlertGlyph className="error-glyph" size={20} />
      <div className="error-content">
        <p className="error-title">{title}</p>
        <p className="error-body">{resolved}</p>
        {(retry !== undefined || reportable) && (
          <div className="error-actions">
            {retry !== undefined && (
              <button type="button" className="error-retry" onClick={retry}>
                {t('states.error.retry')}
              </button>
            )}
            {reportable && (
              <button
                type="button"
                className="error-report"
                onClick={() =>
                  feedback.open({
                    kind: 'bug',
                    subject: t('errors.report_this'),
                    // Codes and names only. The banner has no exception object and no route pattern
                    // to hand over, so nothing is invented to fill the gap.
                    clientError: { kind: 'verb_error', code },
                  })
                }
              >
                {t('errors.report_this')}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

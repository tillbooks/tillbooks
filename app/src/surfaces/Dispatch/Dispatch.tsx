/**
 * G05 §10, Versand (`/dispatch`): the Textbausteine editor and the Protokoll, the two tabs the
 * spec draws (§10.6).
 *
 * WHY A ROUTE OF ITS OWN: the spec asked for "Settings → Versand"; there is no such surface (D89,
 * the settings-shaped screen is Setup and is A00's), so it lands as a rail item in the
 * workspace-governance cluster, the DocumentTemplates precedent exactly (spec §0 item 8e).
 *
 * THE SEND LINE: an invoice or a reminder goes out with the text saved here, as the preview shows it
 * (US-A11.24), and nothing else about a send changes. The title's help says so (D152 rule 4:
 * words on demand, not a lede at rest), because the operator editing the Mahnung text deserves to
 * know the channels, confirmations and recipients stay with the documents. The Protokoll is
 * append-only: no control here (or anywhere) edits or deletes a logged send.
 *
 * THE STANDARD TEXT IS A VALUE, NOT A GAP (D152 rule 1). An unsaved slot prefills Betreff and
 * Nachrichtentext with the engine's own built-in text (`dispatchDefaultText`, the literal the send
 * falls back to, imported from its pure leaf, never mirrored), tagged "Standard" while a field
 * equals it. Speichern appears only once the text differs from what is in force, so saving an
 * untouched standard can never create a stored override: an unsaved slot stays unsaved, and the
 * send keeps falling back to the built-in text exactly as before. "Auf Standard zurücksetzen" on a
 * SAVED slot calls `dispatch_text_reset`, which deletes the stored text so the slot follows the
 * built-in default again; on an unsaved slot it only discards the edit.
 *
 * TWO LANGUAGES ON ONE SCREEN, deliberately (the §6 discipline): the editor chrome renders in the
 * operator's Studio locale; the text being edited belongs to the slot's locale tab.
 *
 * The preview re-renders on selection and ON SAVE, never per keystroke (§6 verbatim). Permission
 * gates are the Studio convenience over `whoami` (fail-open); the engine is the real gate, and the
 * pre-disabled Speichern carries its reason as a `.lock-note` beside it, never a hover-only title.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { Tabs, type TabItem } from '../../components/Tabs';
import { DataTable } from '../../components/DataTable';
import { HeaderFilterButton } from '../../components/HeaderFilter';
import { TableGear, useTableList, type TableColumn } from '../../components/TableList';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton, refusalText } from '../../components/states';
import { Segmented } from '../../components/Segmented';
import { Status, type StatusKind } from '../../components/Status';
import { LockGlyph } from '../../components/states/glyphs';
import { Tooltip } from '../../components/Tooltip';
import { PageExplain } from '../../components/PageExplain';
import { dispatchDefaultText } from '../../../../src/core/customization/dispatchDefaults.js';
import { formatCalendar } from '../../lib/format';
import { documentHref } from '../../lib/addresses';
import { HeadSearch } from './HeadSearch';
import './Dispatch.css';

/** The engine's §H-ENUM kinds, mirrored (anything else is refused with unknown_document_kind). */
const KINDS = ['invoice', 'quote', 'dunning_run'] as const;
type Kind = (typeof KINDS)[number];

const KIND_KEY: Record<Kind, string> = { invoice: 'invoice', quote: 'quote', dunning_run: 'dunningRun' };

/**
 * The word of every kind the send log carries. The log knows more kinds than the texts tab: an order, a slip
 * and an order confirmation are mailed with a fixed text and logged all the same. A kind without a word here
 * reads «Dokument», never the name of another document.
 */
const LOG_KIND_KEY: Readonly<Record<string, string>> = {
  ...KIND_KEY,
  purchase_order: 'purchaseOrder',
  delivery_note: 'deliveryNote',
  order_confirmation: 'orderConfirmation',
};
const logKindKey = (kind: string): string => (Object.hasOwn(LOG_KIND_KEY, kind) ? (LOG_KIND_KEY[kind] as string) : 'other');

/** The four render locales (P11), mirrored from the engine's TEMPLATE_LOCALES. */
const LOCALES = ['de-CH', 'en', 'fr-CH', 'it-CH'] as const;

/**
 * The per-kind variable registry, MIRRORED from the engine's DISPATCH_VARIABLES (§H-ENUM): the
 * palette offers exactly what the save would accept, so a chip can never insert a refusal.
 */
const VARIABLES: Record<Kind, readonly string[]> = {
  invoice: ['contact_name', 'company_name', 'invoice_number', 'amount_total', 'currency', 'due_date'],
  quote: ['contact_name', 'company_name', 'quote_number', 'amount_total', 'currency', 'valid_until', 'accept_link'],
  dunning_run: [
    'contact_name',
    'company_name',
    'dunning_level',
    'overdue_total',
    'currency',
    'invoice_numbers',
    'run_date',
  ],
};

const OUTCOMES = ['sent', 'degraded', 'failed', 'artifact_created'] as const;
type Outcome = (typeof OUTCOMES)[number];
const OUTCOME_KEY: Record<Outcome, string> = {
  sent: 'sent',
  degraded: 'degraded',
  failed: 'failed',
  artifact_created: 'artifactCreated',
};
/** Outcome renders as the one Status word, glyph AND text, never colour alone (§10.6, K-22). */
const OUTCOME_KIND: Record<Outcome, StatusKind> = { sent: 'success', degraded: 'warn', failed: 'danger', artifact_created: 'neutral' };

/**
 * The degrade-reason codes the engine emits on a degraded/failed row (§H-ENUM, mirrored from
 * `src/core/sales/invoice.ts`, `src/core/dunning/run.ts` and `src/core/purchase/poMail.ts`). Each has a `dispatch.log.degradeReason.<code>`
 * key in BOTH locales; the sibling channel/outcome columns are already translated, so this closes the
 * one raw-code leak in the Protokoll. Unknown or future codes fall back to a humanised form of the
 * code itself (`some_new_code` -> `Some new code`), never the raw token, so a new engine reason never
 * shows machine text to an operator.
 */
const DEGRADE_CODES = [
  'needs_customer_email',
  'needs_supplier_email',
  'no_email',
  'settled_since_issue',
  'needs_email_config',
  'needs_email_transport',
  'render_failed',
  'send_failed',
] as const;
const DEGRADE_CODE_SET = new Set<string>(DEGRADE_CODES);

/** Humanise a degrade code for the fallback: `settled_since_issue` -> `Settled since issue`. */
function humaniseDegradeCode(code: string): string {
  const words = code.replace(/[_-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

interface SavedText {
  documentKind: Kind;
  locale: string;
  subject: string;
  body: string;
}

interface LogRow {
  dispatchId: string;
  /** As the engine wrote it, never narrowed to the text kinds. */
  documentKind: string;
  documentId: string | null;
  dunningRunId: string | null;
  /** Who and what, in words (null where the engine names none). */
  contactName: string | null;
  documentNumber: string | null;
  dunningRunDate: string | null;
  /** The mail's subject: an order, a slip and an order confirmation carry their number only there. */
  subjectResolved: string | null;
  /** The right this seat lacks to read the document (or `unknown_kind`): the engine then sends neither number nor day. */
  withheld: string | null;
  recipientEmail: string | null;
  channel: string;
  outcome: Outcome;
  degradeReason: string | null;
  sentAt: string;
}

interface Preview {
  subject: string;
  body: string;
  defaulted: boolean;
}

function parseTexts(body: unknown): SavedText[] {
  const texts = (body as { texts?: unknown })?.texts;
  if (!Array.isArray(texts)) return [];
  return texts
    .filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object')
    .filter((x) => KINDS.includes(x.documentKind as Kind))
    .map((x) => ({
      documentKind: x.documentKind as Kind,
      locale: typeof x.locale === 'string' ? x.locale : 'de-CH',
      subject: typeof x.subject === 'string' ? x.subject : '',
      body: typeof x.body === 'string' ? x.body : '',
    }));
}

function parseRows(body: unknown): LogRow[] {
  const rows = (body as { dispatches?: unknown })?.dispatches;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object')
    .filter((x) => typeof x.dispatchId === 'string')
    .map((x) => ({
      dispatchId: x.dispatchId as string,
      documentKind: typeof x.documentKind === 'string' ? x.documentKind : '',
      documentId: typeof x.documentId === 'string' ? x.documentId : null,
      dunningRunId: typeof x.dunningRunId === 'string' ? x.dunningRunId : null,
      contactName: typeof x.contactName === 'string' && x.contactName !== '' ? x.contactName : null,
      documentNumber: typeof x.documentNumber === 'string' && x.documentNumber !== '' ? x.documentNumber : null,
      dunningRunDate: typeof x.dunningRunDate === 'string' ? x.dunningRunDate : null,
      subjectResolved: typeof x.subjectResolved === 'string' && x.subjectResolved !== '' ? x.subjectResolved : null,
      withheld: typeof x.withheld === 'string' ? x.withheld : null,
      recipientEmail: typeof x.recipientEmail === 'string' ? x.recipientEmail : null,
      channel: typeof x.channel === 'string' ? x.channel : 'smtp',
      outcome: (OUTCOMES.includes(x.outcome as Outcome) ? x.outcome : 'sent') as Outcome,
      degradeReason: typeof x.degradeReason === 'string' ? x.degradeReason : null,
      sentAt: typeof x.sentAt === 'string' ? x.sentAt : '',
    }));
}

/** `dd.mm.yyyy` from an ISO timestamp: the Swiss written-date convention, no time-zone maths. */

export function Dispatch() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const canManage = can(CAP.manageDispatchTexts);

  const [tab, setTab] = useState<'texts' | 'log'>('texts');
  const [kind, setKind] = useState<Kind>('invoice');
  const [locale, setLocale] = useState<string>('de-CH');
  const [texts, setTexts] = useState<SavedText[]>([]);
  const [rows, setRows] = useState<LogRow[]>([]);
  const [subject, setSubject] = useState('');
  const [bodyText, setBodyText] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [logSearch, setLogSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);
  // The one-line outcome under the editor after a write: the save, or the reset to the standard.
  const [notice, setNotice] = useState<'saved' | 'reset' | null>(null);
  const [busy, setBusy] = useState(false);
  const bodyRef = useRef<HTMLTextAreaElement | null>(null);
  const fieldId = useId();

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(false);
    setDenied(false);
    const listed = await client.call('list_dispatches', { workspaceId });
    if (isErr(listed.body)) {
      if (listed.body.error === 'permission_denied' || listed.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }
    setTexts(parseTexts(listed.body));
    setRows(parseRows(listed.body));
    setLoading(false);
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  /** The resolved sample preview for one slot: re-rendered on selection and on save, never per keystroke. */
  const renderPreview = useCallback(
    async (forKind: Kind, forLocale: string) => {
      if (workspaceId === null) return;
      const response = await client.call('dispatch_preview', {
        workspaceId,
        documentKind: forKind,
        locale: forLocale,
      });
      if (isErr(response.body)) {
        setPreview(null);
        return;
      }
      const messages = (response.body as unknown as { messages: Preview[] }).messages;
      setPreview(messages[0] ?? null);
    },
    [client, workspaceId],
  );

  /** Prefill the editor from the saved slot, or with the built-in standard text when none is saved. */
  const pickSlot = useCallback(
    (forKind: Kind, forLocale: string) => {
      setWriteError(null);
      const slot = texts.find((x) => x.documentKind === forKind && x.locale === forLocale);
      const standard = dispatchDefaultText(forKind, forLocale);
      setSubject(slot?.subject ?? standard.subject);
      setBodyText(slot?.body ?? standard.body);
      void renderPreview(forKind, forLocale);
    },
    [texts, renderPreview],
  );

  // The editor follows the loaded state: on first load and on slot switches.
  useEffect(() => {
    if (!loading && !failed && !denied) pickSlot(kind, locale);
  }, [loading, failed, denied, kind, locale, pickSlot]);

  const save = useCallback(async () => {
    if (workspaceId === null || subject.trim() === '' || bodyText.trim() === '') return;
    // Nothing to write while the editor holds exactly what is in force: for an unsaved slot that is
    // the built-in standard, so an untouched standard never becomes a stored override (D152 rule 1).
    const slot = texts.find((x) => x.documentKind === kind && x.locale === locale);
    const inForce = slot ?? dispatchDefaultText(kind, locale);
    if (subject === inForce.subject && bodyText === inForce.body) return;
    setWriteError(null);
    setNotice(null);
    setBusy(true);
    // Naturally idempotent (spec §10.4): the verb asserts the absolute state of one slot, so there
    // is deliberately NO idempotencyKey here.
    const response = await client.call('dispatch_text_upsert', {
      workspaceId,
      documentKind: kind,
      locale,
      subject,
      body: bodyText,
    });
    setBusy(false);
    if (isErr(response.body)) {
      setWriteError(response.body);
      return;
    }
    setNotice('saved');
    await load();
    void renderPreview(kind, locale);
  }, [client, workspaceId, texts, kind, locale, subject, bodyText, load, renderPreview]);

  /**
   * Return a SAVED slot to the built-in default: `dispatch_text_reset` deletes the stored text, so
   * the slot follows the standard again (a later change to the built-in text reaches it) instead of
   * freezing a copy of it. No Speichern step: the reset is the write. The reload re-prefills the
   * fields with the standard and the preview re-renders as "Eingebauter Standardtext".
   */
  const resetSaved = useCallback(async () => {
    if (workspaceId === null) return;
    setWriteError(null);
    setNotice(null);
    setBusy(true);
    // Naturally idempotent (spec §10.4): resetting an unsaved slot is a no-op, so no idempotencyKey.
    const response = await client.call('dispatch_text_reset', { workspaceId, documentKind: kind, locale });
    setBusy(false);
    if (isErr(response.body)) {
      setWriteError(response.body);
      return;
    }
    setNotice('reset');
    await load();
    void renderPreview(kind, locale);
  }, [client, workspaceId, kind, locale, load, renderPreview]);

  /** Insert a variable chip into the body at the cursor (keyboard-reachable: chips are buttons). */
  const insertVariable = useCallback(
    (name: string) => {
      const token = `{{${name}}}`;
      const field = bodyRef.current;
      if (field === null) {
        setBodyText((current) => `${current}${token}`);
        return;
      }
      const start = field.selectionStart ?? bodyText.length;
      const end = field.selectionEnd ?? bodyText.length;
      setBodyText((current) => `${current.slice(0, start)}${token}${current.slice(end)}`);
      field.focus();
    },
    [bodyText],
  );

  const errorMessage = (error: Err): string => {
    if (error.error === 'unknown_variable') {
      const valid = Array.isArray((error as unknown as { valid?: unknown }).valid)
        ? ((error as unknown as { valid: string[] }).valid ?? []).join(', ')
        : '';
      return t('dispatch.err.unknownVariable', {
        variable: String((error as unknown as { variable?: unknown }).variable ?? ''),
        valid,
      });
    }
    if (error.error === 'permission_denied') return t('dispatch.needsPermission');
    return refusalText(t, error);
  };

  // One column says how it went and by which way («Per E-Mail gesendet»). What nobody sent for you has no way to name.
  const outcomeLabel = useCallback(
    (row: LogRow) => {
      const key = OUTCOME_KEY[row.outcome];
      if (row.channel === 'artifact_only' || row.outcome === 'artifact_created') return t(`dispatch.log.outcome.${key}`);
      return t(`dispatch.log.outcomeBy.${key}`, { channel: t(`dispatch.log.channelName.${row.channel}`) });
    },
    [t],
  );
  /** What the document cell says; a withheld row says only that it is held back, never a number. */
  const documentText = useCallback(
    (row: LogRow): string => {
      if (row.withheld !== null) return t('dispatch.log.withheld');
      if (row.documentId !== null) return row.documentNumber ?? t('dispatch.log.open');
      if (row.dunningRunId !== null) return row.dunningRunDate === null ? t('dispatch.log.openRun') : t('dispatch.log.run', { date: formatCalendar(row.dunningRunDate) });
      return row.subjectResolved ?? '';
    },
    [t],
  );

  // D311: the Protokoll is the shared list. The heads sort and filter it; the search is the magnifier in the page head.
  const logColumns = useMemo<TableColumn<LogRow>[]>(() => {
    /**
     * The human label for a row's degrade reason. A known code resolves through the catalogue in the
     * operator's locale; a prefixed code (`render_failed:<detail>`) resolves on its head so the detail
     * never bleeds machine text into the cell; anything unknown is humanised from the code itself.
     */
    const degradeReasonLabel = (code: string): string => {
      const head = code.split(':')[0] ?? code;
      return DEGRADE_CODE_SET.has(head) ? t(`dispatch.log.degradeReason.${head}`) : humaniseDegradeCode(head);
    };
    /** A right in the words the roles page uses (`capability.*`); an id without a word shows as it is. */
    const capabilityLabel = (capability: string): string => {
      const label = t(`capability.${capability}`);
      return label === `capability.${capability}` ? capability : label;
    };
    return [
      { key: 'date', header: t('dispatch.log.date'), kind: 'date', value: (row) => row.sentAt, render: (row) => formatCalendar(row.sentAt) },
      { key: 'kind', header: t('dispatch.log.kind'), value: (row) => t(`dispatch.kind.${logKindKey(row.documentKind)}`) },
      {
        key: 'recipient',
        header: t('dispatch.log.recipient'),
        name: true,
        // The one text column that takes the free room (class j): the others stand whole on one line.
        fill: true,
        value: (row) => row.contactName ?? row.recipientEmail ?? '',
        render: (row) => (
          <span title={[row.contactName, row.recipientEmail].filter((x) => x !== null).join(' ')}>
            {row.contactName ?? row.recipientEmail ?? ''}
            {row.contactName !== null && row.recipientEmail !== null && <span className="dispatch-muted"> {row.recipientEmail}</span>}
          </span>
        ),
      },
      {
        key: 'result',
        header: t('dispatch.log.result'),
        kind: 'status',
        value: outcomeLabel,
        render: (row) => (
          <>
            <Status kind={OUTCOME_KIND[row.outcome]} label={outcomeLabel(row)} />
            {row.degradeReason !== null && (
              <span className="dispatch-muted dispatch-reason">{degradeReasonLabel(row.degradeReason)}</span>
            )}
          </>
        ),
      },
      {
        key: 'document',
        header: t('dispatch.log.document'),
        value: documentText,
        render: (row) =>
          row.withheld === 'unknown_kind' ? (
            // A kind this version does not know: no right is named, because none is known to open it.
            <span className="dispatch-withheld">
              <LockGlyph size={14} />
              {t('dispatch.log.withheld')}
            </span>
          ) : row.withheld !== null ? (
            // No link either: it would open on a refusal.
            <Tooltip content={t('dispatch.log.withheldRight', { capability: capabilityLabel(row.withheld) })}>
              <span className="dispatch-withheld" tabIndex={0}>
                <LockGlyph size={14} />
                {t('dispatch.log.withheld')}
              </span>
            </Tooltip>
          ) : row.documentId !== null ? (
            <Link className="link-inline" to={documentHref(row.documentId)}>{documentText(row)}</Link>
          ) : row.dunningRunId !== null ? (
            <Link className="link-inline" to="/dunning">
              {documentText(row)}
            </Link>
          ) : (
            // An order, a slip and an order confirmation have no page of their own to open: their words carry the number.
            <span className="dispatch-doc" title={documentText(row)}>
              {documentText(row)}
            </span>
          ),
      },
    ];
  }, [t, outcomeLabel, documentText]);
  const logNeedle = logSearch.trim().toLowerCase();
  const keep = useCallback(
    (r: LogRow) => logNeedle === '' || [r.contactName, r.recipientEmail, documentText(r)].some((text) => (text ?? '').toLowerCase().includes(logNeedle)),
    [logNeedle, documentText],
  );
  const list = useTableList<LogRow>({
    id: 'dispatch.log',
    columns: logColumns,
    rows,
    rowKey: (row) => row.dispatchId,
    loads: 'all',
    keep,
    defaultSort: { key: 'date', dir: 'desc' },
  });

  if (workspaceId === null) return <NoWorkspaceState />;
  if (denied) return <PermissionDenied body={t('dispatch.permissionDenied.read')} />;

  const savedSlot = texts.find((x) => x.documentKind === kind && x.locale === locale);
  const standard = dispatchDefaultText(kind, locale);
  const inForce = savedSlot ?? standard;
  const subjectIsStandard = subject === standard.subject;
  const bodyIsStandard = bodyText === standard.body;
  // Speichern exists only when there is something to save: the text differs from what is in force
  // and neither field is blank (D152 rule 3: absent, not disabled, beside the fields that unlock it).
  const canSave =
    (subject !== inForce.subject || bodyText !== inForce.body) && subject.trim() !== '' && bodyText.trim() !== '';
  const ids = {
    subject: `${fieldId}-subject`,
    subjectTag: `${fieldId}-subject-standard`,
    body: `${fieldId}-body`,
    bodyTag: `${fieldId}-body-standard`,
  };
  // A saved slot resets through the engine (the stored text is deleted); an unsaved slot with an
  // edit only discards the edit, because the standard is already what is in force.
  const resetToStandard = () => {
    if (savedSlot !== undefined) {
      void resetSaved();
      return;
    }
    setSubject(standard.subject);
    setBodyText(standard.body);
    setNotice(null);
    setWriteError(null);
  };
  // The reset is offered while the text differs from the standard, and on any saved slot: a stored
  // copy of the standard text still freezes the slot, and releasing it is a real reset.
  const canReset = savedSlot !== undefined || !subjectIsStandard || !bodyIsStandard;

  const headFiltered = list.view.activeCount > 0;
  const logFiltered = logNeedle !== '' || headFiltered;
  const clearLogFilters = () => {
    setLogSearch('');
    list.view.clearAll();
  };

  const textsTab = (
    <div className="dispatch-body">
      <div className="dispatch-main">
        {/* The document kind and the locale pick which slot the one editor shows: two to five sibling
            values each, so two Segmented controls (K-11), the chosen value a neutral raise. */}
        <div className="dispatch-pickers">
          <Segmented
            label={t('dispatch.tab.texts')}
            options={KINDS.map((k) => ({ value: k, label: t(`dispatch.kind.${KIND_KEY[k]}`) }))}
            value={kind}
            onChange={(k) => {
              setKind(k);
              setNotice(null);
            }}
          />
          <Segmented
            label={t('dispatch.texts.localeTabs')}
            options={LOCALES.map((l) => ({ value: l, label: l }))}
            value={locale}
            onChange={(l) => {
              setLocale(l);
              setNotice(null);
            }}
          />
        </div>

        <form
          className="dispatch-editor"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <div className="dispatch-field">
            <span className="dispatch-field-head">
              <label htmlFor={ids.subject}>{t('dispatch.texts.subject')}</label>
              {subjectIsStandard && (
                <span id={ids.subjectTag}>
                  <Status kind="neutral" label={t('dispatch.texts.standard')} />
                </span>
              )}
            </span>
            <input
              id={ids.subject}
              className="field"
              type="text"
              value={subject}
              aria-describedby={subjectIsStandard ? ids.subjectTag : undefined}
              onChange={(e) => {
                setSubject(e.target.value);
                setNotice(null);
              }}
            />
          </div>
          <div className="dispatch-field">
            <span className="dispatch-field-head">
              <label htmlFor={ids.body}>{t('dispatch.texts.body')}</label>
              {bodyIsStandard && (
                <span id={ids.bodyTag}>
                  <Status kind="neutral" label={t('dispatch.texts.standard')} />
                </span>
              )}
            </span>
            <textarea
              id={ids.body}
              className="field"
              ref={bodyRef}
              rows={7}
              value={bodyText}
              aria-describedby={bodyIsStandard ? ids.bodyTag : undefined}
              onChange={(e) => {
                setBodyText(e.target.value);
                setNotice(null);
              }}
            />
          </div>

          <fieldset className="dispatch-field">
            <legend className="dispatch-field-head">
              {t('dispatch.texts.variables')}
              <PageExplain of="textVariables" name={t('dispatch.texts.variablesInfo')} placement="bottom" />
            </legend>
            <div className="dispatch-chips">
              {VARIABLES[kind].map((name) => (
                <button
                  key={name}
                  type="button"
                  className="dispatch-chip"
                  onClick={() => insertVariable(name)}
                >
                  {`{{${name}}}`}
                </button>
              ))}
            </div>
          </fieldset>

          {writeError !== null && <ErrorBanner message={errorMessage(writeError)} />}
          {notice !== null && (
            <p role="status" className="dispatch-muted">
              {t(notice === 'saved' ? 'dispatch.texts.saved' : 'dispatch.texts.resetDone')}
            </p>
          )}

          <div className="dispatch-actions">
            {/* A text save is not a money write, so it is the primary, never the tinted commit (K-08).
                Without the capability it stays, pre-disabled, with its reason beside it; with it, it
                appears only once there is a change to save. */}
            {(!canManage || canSave) && (
              <button type="submit" className="btn btn--primary" disabled={!canManage || busy}>
                {t('dispatch.texts.save')}
              </button>
            )}
            {canManage && canReset && (
              <button type="button" className="btn btn--ghost" disabled={busy} onClick={resetToStandard}>
                {t('dispatch.texts.reset')}
              </button>
            )}
            {!canManage && <p className="lock-note">{t('dispatch.needsPermission')}</p>}
          </div>
        </form>
      </div>

      <aside className="dispatch-preview" aria-labelledby="dispatch-preview-title">
        <div className="dispatch-field-head">
          <h2 id="dispatch-preview-title" className="dispatch-preview-title">
            {t('dispatch.texts.preview')}
          </h2>
          <PageExplain of="textPreview" name={t('dispatch.texts.previewInfo')} placement="bottom" />
        </div>
        {preview !== null && (
          <>
            <p className="dispatch-muted">
              {preview.defaulted ? t('dispatch.texts.previewDefault') : t('dispatch.texts.previewSaved')}
            </p>
            <p className="dispatch-preview-subject">{preview.subject}</p>
            <p className="dispatch-preview-body">{preview.body}</p>
          </>
        )}
      </aside>
    </div>
  );

  const nothingFound = (
    <EmptyState
      filtered={{ onClear: clearLogFilters, clearLabel: t(headFiltered ? 'dispatch.log.filterClear' : 'dispatch.log.searchClear') }}
      {...(headFiltered ? {} : { hint: t('dispatch.log.noMatchSearchHint') })}
    />
  );

  const logTab = (
    <div className="dispatch-main dispatch-log">
      <DataTable
        list={list}
        caption={t('dispatch.log.caption')}
        // The search of the page and the heads' filters say the same, under the heads, with their one way back.
        {...(logFiltered ? { noMatch: nothingFound } : {})}
        emptyState={logFiltered ? nothingFound : <EmptyState title={t('dispatch.log.empty')} hint={t('dispatch.log.emptyHint')} />}
      />
    </div>
  );

  // Each top-level panel handles the shared loading/failed states in place, so the tab strip stays
  // in view while the read is in flight instead of the whole surface blanking to a skeleton.
  const panelBody = (content: React.ReactNode) =>
    loading ? <Skeleton rows={4} labelKey="dispatch.loading" /> : failed ? null : content;

  const onLog = tab === 'log' && !loading && !failed;
  const tabs: TabItem[] = [
    { id: 'texts', label: t('dispatch.tab.texts'), panel: panelBody(textsTab) },
    { id: 'log', label: t('dispatch.tab.log'), panel: panelBody(logTab) },
  ];

  return (
    <section className="dispatch" aria-labelledby="dispatch-title">
      <SurfaceHeader
        title={t('dispatch.title')}
        titleId="dispatch-title"
        {...(onLog ? list.count : {})}
        help={<SurfaceHelp surface="Dispatch" />}
        actions={
          onLog && rows.length > 0 ? (
            <>
              <HeadSearch value={logSearch} onChange={setLogSearch} label={t('dispatch.log.search')} />
              <HeaderFilterButton view={list.view} />
              <TableGear />
            </>
          ) : undefined
        }
      />
      {failed && <ErrorBanner context="read" onRetry={() => void load()} />}

      <Tabs
        tabs={tabs}
        activeId={tab}
        onChange={(id) => setTab(id as 'texts' | 'log')}
        label={t('dispatch.title')}
      />
    </section>
  );
}
export default Dispatch;

/**
 * G05, Vorlagen (`/document-templates`): branded document templates per kind (Rechnung, Gutschrift,
 * Offerte, Mahnung), with the live Vorschau pane beside the editor.
 *
 * WHY IT IS A ROUTE OF ITS OWN: the spec asked for "Settings → Branding"; there is no such surface
 * (D89, the settings-shaped screen is Setup and is A00's), so it lands as a rail item in the
 * workspace-governance cluster, the G00/G01/E05 precedent (see nav.ts).
 *
 * THE STATUTORY LINE, stated where it renders: a template changes PRESENTATION only. The Swiss
 * QR-bill payload, the VAT figures and the legal content are produced by the document itself and
 * pass through byte-identical under every template; the lede says so, because the operator
 * branding an invoice deserves to know what CANNOT break.
 *
 * TWO LANGUAGES ON ONE SCREEN, deliberately (spec §6): the editor chrome renders in the operator's
 * own Studio locale; the Vorschau pane renders in whatever locale the template resolves
 * (fixedLocale, or the sample contact's language). They are never the same control.
 *
 * The preview re-renders ON SAVE and on selection, never per keystroke (spec §6). The permission
 * gates are the Studio convenience over `whoami` (fail-open); the engine is the real gate, and the
 * pre-disabled controls carry the reason as a `.lock-note` beside them, never a hover-only title.
 */
import { Field } from '../../components/Field';
import { useCallback, useEffect, useId, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { DataTable } from '../../components/DataTable';
import { TableGear, useTableList, type TableColumn } from '../../components/TableList';
import { Select } from '../../components/Select';
import { Tabs } from '../../components/Tabs';
import { Segmented } from '../../components/Segmented';
import { DetailDrawer } from '../../components/DetailDrawer';
import { useKept, useKeptForm } from '../../lib/useKeptForm';
import { Status } from '../../components/Status';
import { FileDrop } from '../../components/FileDrop';
import type { OverflowMenuItem } from '../../components/OverflowMenu';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton, refusalText } from '../../components/states';
import { PageExplain } from '../../components/PageExplain';
import './DocumentTemplates.css';

/** A fresh key per write, so a retry after a transport failure is a retry and not a second write. */
const newKey = () => crypto.randomUUID();

/** The engine's §H-ENUM kinds, mirrored (the engine refuses anything else with unknown_document_kind). */
const KINDS = ['invoice', 'credit_note', 'quote', 'dunning_run'] as const;
type Kind = (typeof KINDS)[number];

/** i18n key suffix per kind (`docTemplate.kind.*`, the spec §6 names). */
const KIND_KEY: Record<Kind, string> = {
  invoice: 'invoice',
  credit_note: 'creditNote',
  quote: 'quote',
  dunning_run: 'dunningRun',
};

/** The four render locales (P11), mirrored from the engine's TEMPLATE_LOCALES. */
const LOCALES = ['de-CH', 'en', 'fr-CH', 'it-CH'] as const;

/** The optional columns a paper prints. The engine keeps `discount`, `project` and `unit` a template holds; none changes a paper this page offers a template for, so it does not offer them (SA-S7). */
const COLUMNS = ['sku'] as const;

interface Template {
  templateId: string;
  documentKind: Kind;
  name: string;
  lineItemColumns: string[];
  footerI18n: Record<string, string>;
  languageMode: 'fixed' | 'per_contact_lang';
  fixedLocale: string;
  isDefault: boolean;
  archived: boolean;
  logoFileId: string | null;
}

interface Editor {
  templateId: string | null;
  name: string;
  footerI18n: Record<string, string>;
  languageMode: 'fixed' | 'per_contact_lang';
  fixedLocale: string;
  lineItemColumns: string[];
  logoFileId: string | null;
}

/** What a person types into a template; the logo file is not among it, a file is never kept. */
type Typed = Omit<Editor, 'templateId' | 'logoFileId'>;

interface Logo {
  base64: string;
  mime: string;
  name: string;
}

interface Preview {
  base64: string;
  sample: boolean;
  locale: string;
  /** The right this seat lacks to see a document of its own in the preview; null when nothing is held back. */
  withheld: string | null;
}

function parseTemplates(body: unknown): Template[] {
  const templates = (body as { templates?: unknown })?.templates;
  if (!Array.isArray(templates)) return [];
  return templates
    .filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object')
    .filter((x) => typeof x.templateId === 'string' && KINDS.includes(x.documentKind as Kind))
    .map((x) => ({
      templateId: x.templateId as string,
      documentKind: x.documentKind as Kind,
      name: typeof x.name === 'string' ? x.name : '',
      lineItemColumns: Array.isArray(x.lineItemColumns) ? (x.lineItemColumns as string[]) : [],
      footerI18n:
        x.footerI18n !== null && typeof x.footerI18n === 'object' ? (x.footerI18n as Record<string, string>) : {},
      languageMode: x.languageMode === 'per_contact_lang' ? 'per_contact_lang' : 'fixed',
      fixedLocale: typeof x.fixedLocale === 'string' ? x.fixedLocale : 'de-CH',
      isDefault: x.isDefault === true,
      archived: x.archived === true,
      logoFileId: typeof x.logoFileId === 'string' ? x.logoFileId : null,
    }));
}

const EMPTY_TYPED: Typed = { name: '', footerI18n: {}, languageMode: 'fixed', fixedLocale: 'de-CH', lineItemColumns: [] };

function editorOf(template: Template): Editor {
  return {
    templateId: template.templateId,
    name: template.name,
    footerI18n: { ...template.footerI18n },
    languageMode: template.languageMode,
    fixedLocale: template.fixedLocale,
    lineItemColumns: [...template.lineItemColumns],
    logoFileId: template.logoFileId,
  };
}

export function DocumentTemplates() {
  const t = useT();
  const formId = useId();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const canManage = can(CAP.manageDocumentTemplates);

  const [templates, setTemplates] = useState<Template[]>([]);
  const [kind, setKind] = useState<Kind>('invoice');
  const kept = useKeptForm(workspaceId, 'documentTemplates.new', { onAct: () => setWriteError(null) });
  const [fresh, setFresh] = useKept<Typed>(kept, 'template', EMPTY_TYPED);
  const [creating, setCreating] = useState(false);
  const [stored, setStored] = useState<Editor | null>(null);
  const [pendingLogo, setPendingLogo] = useState<Logo | null>(null);
  const editor: Editor | null = stored ?? (creating ? { templateId: null, logoFileId: null, ...fresh } : null);
  const change = (patch: Partial<Typed>) => {
    if (stored === null) setFresh((current) => ({ ...current, ...patch }));
    else setStored({ ...stored, ...patch });
  };
  const closeEditor = useCallback(() => {
    setStored(null);
    setCreating(false);
  }, []);
  const [footerLocale, setFooterLocale] = useState<string>('de-CH');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(false);
    setDenied(false);
    const listed = await client.call('list_document_templates', { workspaceId, includeArchived: true });
    if (isErr(listed.body)) {
      if (listed.body.error === 'permission_denied' || listed.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }
    setTemplates(parseTemplates(listed.body));
    setLoading(false);
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  /** The Vorschau, re-rendered on selection and on save, never per keystroke (spec §6). */
  const renderPreview = useCallback(
    async (templateId: string) => {
      if (workspaceId === null) return;
      const response = await client.call('preview_document_template', { workspaceId, templateId });
      if (isErr(response.body)) {
        setPreview(null);
        return;
      }
      const body = response.body as unknown as {
        pdf: { base64: string };
        sample: boolean;
        locale: string;
        withheld?: string;
      };
      setPreview({ base64: body.pdf.base64, sample: body.sample === true, locale: body.locale, withheld: typeof body.withheld === 'string' ? body.withheld : null });
    },
    [client, workspaceId],
  );

  const pick = useCallback(
    (template: Template) => {
      setWriteError(null);
      setCreating(false);
      setStored(editorOf(template));
      setPendingLogo(null);
      setFooterLocale(template.fixedLocale);
      void renderPreview(template.templateId);
    },
    [renderPreview],
  );

  const save = useCallback(async () => {
    if (workspaceId === null || editor === null || editor.name.trim() === '') return;
    setWriteError(null);
    setBusy(true);

    // The logo is an ordinary E00 file: upload first, then hand the id to the template write.
    let logoDocumentId: string | undefined;
    if (pendingLogo !== null) {
      const uploaded = await client.call('files_upload', {
        workspaceId,
        title: pendingLogo.name,
        mime: pendingLogo.mime,
        contentBase64: pendingLogo.base64,
        idempotencyKey: newKey(),
      });
      if (isErr(uploaded.body)) {
        setWriteError(uploaded.body);
        setBusy(false);
        return;
      }
      logoDocumentId = (uploaded.body as unknown as { file: { id: string } }).file.id;
    }

    const fields = {
      name: editor.name.trim(),
      footerI18n: editor.footerI18n,
      languageMode: editor.languageMode,
      fixedLocale: editor.fixedLocale,
      // The dunning letter's list format is fixed; the engine ignores columns for it anyway.
      ...(kind === 'dunning_run' ? {} : { lineItemColumns: editor.lineItemColumns }),
      ...(logoDocumentId !== undefined ? { logoDocumentId } : {}),
    };
    const response =
      editor.templateId === null
        ? await client.call('create_document_template', {
            idempotencyKey: kept.key(),
            workspaceId,
            documentKind: kind,
            ...fields,
          })
        : await client.call('update_document_template', {
            workspaceId,
            templateId: editor.templateId,
            patch: fields,
            idempotencyKey: newKey(),
          });
    setBusy(false);
    if (isErr(response.body)) {
      setWriteError(response.body);
      return;
    }
    const saved = (response.body as unknown as { template: { templateId: string } }).template.templateId;
    await load();
    closeEditor();
    void renderPreview(saved);
  }, [client, workspaceId, editor, pendingLogo, kind, load, renderPreview, kept, closeEditor]);

  const setDefault = useCallback(
    async (templateId: string) => {
      if (workspaceId === null) return;
      setWriteError(null);
      const response = await client.call('set_default_document_template', {
        workspaceId,
        documentKind: kind,
        templateId,
        idempotencyKey: newKey(),
      });
      if (isErr(response.body)) {
        setWriteError(response.body);
        return;
      }
      await load();
    },
    [client, workspaceId, kind, load],
  );

  const archive = useCallback(
    async (templateId: string) => {
      if (workspaceId === null) return;
      setWriteError(null);
      const response = await client.call('archive_document_template', {
        workspaceId,
        templateId,
        idempotencyKey: newKey(),
      });
      if (isErr(response.body)) {
        setWriteError(response.body);
        return;
      }
      if (editor?.templateId === templateId) closeEditor();
      await load();
    },
    [client, workspaceId, editor, load, closeEditor],
  );

  const pickLogo = useCallback((file: File | undefined) => {
    if (file === undefined) return;
    const reader = new FileReader();
    reader.onload = () => {
      const url = typeof reader.result === 'string' ? reader.result : '';
      const base64 = url.slice(url.indexOf(',') + 1);
      setPendingLogo({ base64, mime: file.type, name: file.name });
    };
    reader.readAsDataURL(file);
  }, []);

  const errorMessage = (error: Err): string => {
    if (error.error === 'needs_valid_logo_file') return t('docTemplate.needsValidLogoFile');
    if (error.error === 'permission_denied') return t('docTemplate.needsPermission');
    if (error.error === 'invalid_line_item_columns') return t('docTemplate.invalidColumns');
    if (error.error === 'template_archived') return t('docTemplate.archivedRefusal');
    return refusalText(t, error);
  };

  const ofKind = useMemo(() => templates.filter((x) => x.documentKind === kind), [templates, kind]);
  const columns = useMemo<TableColumn<Template>[]>(
    () => [
      { key: 'name', name: true, header: t('docTemplate.name'), value: (template) => template.name },
      {
        key: 'status',
        header: t('docTemplate.statusCol'),
        kind: 'status',
        value: (template) => (template.isDefault ? t('docTemplate.default') : template.archived ? t('docTemplate.archived') : null),
        render: (template) =>
          // K-22: the shared Status (glyph plus word), never a ★ dingbat or a bold-only word.
          template.isDefault ? (
            <Status kind="success" label={t('docTemplate.default')} />
          ) : template.archived ? (
            <Status kind="inactive" label={t('docTemplate.archived')} />
          ) : null,
      },
      {
        key: 'language',
        header: t('docTemplate.languageMode.label'),
        kind: 'category',
        hidden: true,
        value: (template) =>
          template.languageMode === 'fixed' ? t(`docTemplate.localeName.${template.fixedLocale}`) : t('docTemplate.languageMode.perContactLang'),
      },
    ],
    [t],
  );
  const list = useTableList<Template>({ id: 'document-templates', columns, rows: ofKind, rowKey: (template) => template.templateId, loads: 'all' });

  if (workspaceId === null) return <NoWorkspaceState />;
  if (denied) return <PermissionDenied body={t('docTemplate.permissionDenied.read')} />;

  const active = ofKind.filter((x) => !x.archived);

  // K-21: the row opens the editor; its other verbs sit behind ONE overflow, archive last.
  const rowActions = (template: Template): OverflowMenuItem[] => {
    if (template.archived) return [];
    const items: OverflowMenuItem[] = [];
    if (!template.isDefault) {
      items.push({
        key: 'default',
        label: t('docTemplate.setDefault'),
        disabled: !canManage || busy,
        onSelect: () => void setDefault(template.templateId),
      });
    }
    items.push({
      key: 'archive',
      label: t('docTemplate.archive'),
      danger: true,
      disabled: !canManage || busy,
      onSelect: () => void archive(template.templateId),
    });
    return items;
  };

  // The template list is the shared list (frame overflow, sort, filter, columns). A row opens the editor
  // beside the live Vorschau; the per-row lifecycle controls sit behind the row's menu.
  const table = (
    <DataTable
      list={list}
      caption={t('docTemplate.listCaption')}
      onRowClick={pick}
      rowLabel={(template) => template.name}
      rowClassName={(template) => (template.archived ? 'doctpl-row--archived' : undefined)}
      rowActions={rowActions}
      rowActionsLabel={(template) => t('docTemplate.rowActions', { name: template.name })}
      emptyState={<></>}
    />
  );

  const editorPanel = editor !== null && (
    <form
      id={formId}
      className="doctpl-editor form-stack"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <Field label={t('docTemplate.name')} size="name">
        <input className="field" type="text" value={editor.name} onChange={(e) => change({ name: e.target.value })} />
      </Field>

      <fieldset className="doctpl-field">
        <legend>
          {t('docTemplate.logo')}
          <PageExplain of="templateLogo" />
        </legend>
        {editor.logoFileId !== null && pendingLogo === null && (
          <p className="doctpl-muted">{t('docTemplate.logoCurrent')}</p>
        )}
        {pendingLogo !== null && <p className="doctpl-muted">{pendingLogo.name}</p>}
        {/* K-13: the one FileDrop (the real input stays the keyboard target), never the browser's
            own English "Choose File" control. */}
        <FileDrop
          variant="button"
          accept="image/*"
          label={t('docTemplate.uploadLogo')}
          onFiles={(files) => pickLogo(files[0])}
        />
      </fieldset>

      <fieldset className="doctpl-field">
        <legend>{t('docTemplate.footer')}</legend>
        {/* K-11: which language's footer is being edited is one of four sibling values, so it is the
            shared Segmented control; K-38: the languages read as words, not locale codes. */}
        <Segmented
          label={t('docTemplate.footer')}
          options={LOCALES.map((locale) => ({ value: locale, label: t(`docTemplate.localeName.${locale}`) }))}
          value={footerLocale}
          onChange={setFooterLocale}
        />
        <textarea
          className="field"
          rows={3}
          aria-label={t('docTemplate.footerFor', { locale: footerLocale })}
          value={editor.footerI18n[footerLocale] ?? ''}
          onChange={(e) =>
            change({ footerI18n: { ...editor.footerI18n, [footerLocale]: e.target.value } })
          }
        />
      </fieldset>

      <fieldset className="doctpl-field">
        <legend>{t('docTemplate.languageMode.label')}</legend>
        <label className="doctpl-radio">
          <input
            type="radio"
            name="doctpl-lang"
            checked={editor.languageMode === 'fixed'}
            onChange={() => change({ languageMode: 'fixed' })}
          />{' '}
          {t('docTemplate.languageMode.fixed')}
        </label>
        <label className="doctpl-radio">
          <input
            type="radio"
            name="doctpl-lang"
            checked={editor.languageMode === 'per_contact_lang'}
            onChange={() => change({ languageMode: 'per_contact_lang' })}
          />{' '}
          {t('docTemplate.languageMode.perContactLang')}
        </label>
        <Field label={t('docTemplate.fixedLocale')} size="short">
          <Select
            value={editor.fixedLocale}
            onChange={(val) => change({ fixedLocale: val })}
            options={LOCALES.map((locale) => ({ value: locale, label: t(`docTemplate.localeName.${locale}`) }))}
            ariaLabel={t('docTemplate.fixedLocale')}
          />
        </Field>
      </fieldset>

      {kind !== 'dunning_run' && (
        <fieldset className="doctpl-field">
          <legend>
            {t('docTemplate.columns')}
            <PageExplain of="templateColumns" />
          </legend>
          {COLUMNS.map((column) => (
            <label key={column} className="doctpl-check">
              <input
                type="checkbox"
                checked={editor.lineItemColumns.includes(column)}
                onChange={(e) =>
                  change({
                    lineItemColumns: e.target.checked
                      ? [...editor.lineItemColumns, column]
                      : editor.lineItemColumns.filter((c) => c !== column),
                  })
                }
              />{' '}
              {t(`docTemplate.column.${column}`)}
            </label>
          ))}
        </fieldset>
      )}
    </form>
  );

  const previewPane = (
    <aside className="doctpl-preview" aria-labelledby="doctpl-preview-title">
      <h2 id="doctpl-preview-title" className="doctpl-preview-title">
        {t('docTemplate.preview')}
      </h2>
      {preview === null ? (
        <p className="doctpl-muted">{t('docTemplate.previewHint')}</p>
      ) : (
        <>
          {preview.sample && (
            <p className="doctpl-muted">
              {preview.withheld === null ? t('docTemplate.samplePreview') : t('docTemplate.sampleWithheld', { capability: t(`capability.${preview.withheld}`) })}
            </p>
          )}
          <p className="doctpl-muted">{t('docTemplate.previewLocale', { locale: preview.locale })}</p>
          <object
            className="doctpl-preview-pdf"
            type="application/pdf"
            data={`data:application/pdf;base64,${preview.base64}`}
            aria-label={t('docTemplate.previewAria')}
          >
            <p className="doctpl-muted">{t('docTemplate.previewFallback')}</p>
          </object>
        </>
      )}
    </aside>
  );

  const openNew = () => {
    setWriteError(null);
    setStored(null);
    setPendingLogo(null);
    setCreating(true);
    setFooterLocale('de-CH');
  };

  // D187: the header's one primary opens the editor sheet from the right.
  const newTemplate = (
    <button
      type="button"
      className="btn btn--primary"
      disabled={!canManage || busy}
      onClick={openNew}
    >
      {t('docTemplate.new')}
    </button>
  );

  return (
    <section className="doctpl" aria-labelledby="doctpl-title">
      <SurfaceHeader
        title={t('docTemplate.title')}
        titleId="doctpl-title"
        help={<SurfaceHelp surface="DocumentTemplates" />}
        {...(loading || failed ? {} : list.count)}
        hints={!canManage ? [{ key: 'permission', title: t('docTemplate.hintTitle.permission'), body: t('docTemplate.needsPermission') }] : []}
        actions={
          <>
            <TableGear />
            {newTemplate}
          </>
        }
      />
      {/* The statutory line, in place: what a template can NEVER change. */}
      <p className="doctpl-lede">{t('docTemplate.lede')}</p>

      {/* K-11: the document kinds are views of this one surface, so they are the shared Tabs. */}
      <Tabs
        label={t('docTemplate.title')}
        tabs={KINDS.map((k) => ({ id: k, label: t(`docTemplate.kind.${KIND_KEY[k]}`) }))}
        activeId={kind}
        onChange={(id) => {
          setKind(id as (typeof KINDS)[number]);
          closeEditor();
          setPreview(null);
        }}
      >
        {writeError !== null && <ErrorBanner message={errorMessage(writeError)} />}
        {failed && <ErrorBanner context="read" onRetry={() => void load()} />}

        {loading ? (
          <Skeleton rows={4} height={36} labelKey="docTemplate.loading" />
        ) : failed ? null : (
          <div className="doctpl-body">
            {active.length === 0 && editor === null ? (
              <EmptyState
                title={t('docTemplate.empty')}
                hint={t('docTemplate.emptyHint')}
                action={canManage ? { label: t('docTemplate.create'), onClick: openNew } : undefined}
              />
            ) : (
              table
            )}
          </div>
        )}
      </Tabs>

      {editor !== null && (
        <DetailDrawer
          open
          width="wide"
          onClose={closeEditor}
          title={editor.templateId === null ? t('docTemplate.new') : editor.name || t('docTemplate.title')}
          closeLabel={t('docTemplate.cancel')}
          {...(stored === null ? { kept } : {})}
          footer={
            <>
              <button type="button" className="btn btn--secondary" disabled={busy} onClick={closeEditor}>
                {t('docTemplate.cancel')}
              </button>
              <button type="submit" form={formId} className="btn btn--primary" disabled={!canManage || busy || editor.name.trim() === ''}>
                {t('docTemplate.save')}
              </button>
            </>
          }
        >
          {editorPanel}
          {previewPane}
        </DetailDrawer>
      )}
    </section>
  );
}
export default DocumentTemplates;

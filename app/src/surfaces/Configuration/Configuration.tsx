/**
 * G23 (D230), Konfiguration (`/configuration`, a page of the Einstellungen area Daten): the workspace's setup as
 * one file. Exportieren saves the package (`config_export`); Importieren reads a package from a file, a Vorlage
 * picks one of the standard packages (`config_standards`); either opens the Vorschau (`config_diff`): what would be
 * added, changed or pinned, in words, with a money glyph where the books are touched, what is refused, and what
 * this build does not take. Übernehmen applies it (`config_apply`, a person's act: the agent sets a package up item
 * by item). Update prüfen reads an incoming build's manifest against this workspace (`config_upgrade_check`).
 *
 * Übernehmen is a primary button, never the money accent: it posts nothing (D137). It is offered only when the
 * preview has no refusal and at least one change. Without `manage_settings` every action but Exportieren is
 * hidden.
 *
 * `?vorlage=<id>` opens the Vorschau of that standard package at once (Erste Schritte, pick C: the first start's
 * offer of the profile «Mehrere Firmen» lands here). Only the Vorschau opens; Übernehmen stays the person's click.
 */
import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { useSearchParams } from 'react-router-dom';

import { useI18n } from '../../i18n';
import { useWorkspaceId } from '../../app/workspace';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCan } from '../../lib/capabilities';
import { ErrorBanner, NoWorkspaceState, PermissionDenied, refusalText } from '../../components/states';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { IconButton } from '../../components/IconButton';
import { ActionFeedback } from '../../components/ActionFeedback';
import './Configuration.css';
import { bookToday } from '../../lib/bookDay';

type Text = { en: string; 'de-CH': string };

export interface DiffItemDto {
  layer: 'settings' | 'forms' | 'fields' | 'views' | 'automations';
  path: string;
  change: 'add' | 'change' | 'pin';
  words: Text;
  moneyPath: boolean;
  humanOnly: boolean;
  widensAgent: boolean;
}

export interface DiffDto {
  items: DiffItemDto[];
  refusals: { path: string; code: string }[];
  retired: { path: string; successor: string | null }[];
  notApplied: { path: string; why: string }[];
  notAppliedWords: Record<string, Text>;
  same: number;
  kept: number;
  previewSha256: string;
}

interface StandardDto {
  meta: { id: string; label: Text };
  [k: string]: unknown;
}

interface FindingDto {
  path: string;
  moneyPath: boolean;
  words: Text;
}

let keySeq = 0;
const newKey = () => `config-${Date.now().toString(36)}-${(keySeq += 1)}`;

/** Save `text` as a file on this device. */
function download(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function Configuration() {
  const workspaceId = useWorkspaceId();
  if (workspaceId === null) return <NoWorkspaceState />;
  return <ConfigurationPage workspaceId={workspaceId} />;
}

export function ConfigurationPage({ workspaceId }: { workspaceId: string }) {
  const { t, locale } = useI18n();
  const client = useClient();
  const canRead = useCan(CAP.readMasterData);
  const canWrite = useCan(CAP.manageSettings);
  const words = (x: Text) => (locale === 'en' ? x.en : x['de-CH']);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const manifestRef = useRef<HTMLInputElement | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [standards, setStandards] = useState<StandardDto[] | null>(null);
  const [pkg, setPkg] = useState<unknown>(null);
  const [pkgName, setPkgName] = useState<string>('');
  const [diff, setDiff] = useState<DiffDto | null>(null);
  const [applied, setApplied] = useState<number | null>(null);
  const [findings, setFindings] = useState<FindingDto[] | null>(null);
  const [busy, setBusy] = useState(false);

  async function exportNow() {
    setError(null);
    const { body } = await client.call('config_export', { workspaceId });
    if (isErr(body)) {
      setError(body);
      return;
    }
    const answer = body as unknown as { package: unknown };
    download(`till-config-${bookToday()}.json`, `${JSON.stringify(answer.package, null, 2)}\n`);
  }

  async function preview(next: unknown, name: string) {
    setError(null);
    setApplied(null);
    setFindings(null);
    const { body } = await client.call('config_diff', { workspaceId, package: next as Record<string, unknown> });
    if (isErr(body)) {
      setError(body);
      setDiff(null);
      return;
    }
    setPkg(next);
    setPkgName(name);
    setDiff(body as unknown as DiffDto);
  }

  async function readJson(event: ChangeEvent<HTMLInputElement>): Promise<{ value: unknown; name: string } | null> {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file === undefined) return null;
    try {
      return { value: JSON.parse(await file.text()) as unknown, name: file.name };
    } catch {
      setError({ ok: false, error: 'invalid_package' } as Err);
      return null;
    }
  }

  async function onFile(event: ChangeEvent<HTMLInputElement>) {
    const read = await readJson(event);
    if (read !== null) await preview(read.value, read.name);
  }

  async function onManifest(event: ChangeEvent<HTMLInputElement>) {
    const read = await readJson(event);
    if (read === null) return;
    setDiff(null);
    const value = read.value as { manifest?: unknown };
    const { body } = await client.call('config_upgrade_check', { workspaceId, manifest: (value.manifest ?? value) as Record<string, unknown> });
    if (isErr(body)) {
      setError(body);
      return;
    }
    setFindings((body as unknown as { findings: FindingDto[] }).findings);
  }

  async function openStandards() {
    setError(null);
    const { body } = await client.call('config_standards', { workspaceId });
    if (isErr(body)) {
      setError(body);
      return;
    }
    setStandards((body as unknown as { standards: StandardDto[] }).standards);
  }

  const [searchParams] = useSearchParams();
  const vorlage = searchParams.get('vorlage');
  const openedVorlage = useRef<string | null>(null);
  useEffect(() => {
    if (vorlage === null || !canWrite || openedVorlage.current === vorlage) return;
    openedVorlage.current = vorlage;
    void (async () => {
      const { body } = await client.call('config_standards', { workspaceId });
      if (isErr(body)) {
        setError(body);
        return;
      }
      const list = (body as unknown as { standards: StandardDto[] }).standards;
      setStandards(list);
      const match = list.find((s) => s.meta.id === vorlage);
      if (match !== undefined) await preview(match, words(match.meta.label));
    })();
    // preview and words are recreated every render; the Vorlage opens once per id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vorlage, canWrite, client, workspaceId]);

  async function apply() {
    if (diff === null) return;
    setBusy(true);
    setError(null);
    const { body } = await client.call('config_apply', {
      workspaceId,
      package: pkg as Record<string, unknown>,
      expectPreviewSha256: diff.previewSha256,
      idempotencyKey: newKey(),
    });
    setBusy(false);
    if (isErr(body)) {
      setError(body);
      if (body.error === 'preview_stale') void preview(pkg, pkgName);
      return;
    }
    setApplied((body as unknown as { applied: number }).applied);
    setDiff(null);
  }

  if (!canRead) {
    return (
      <section className="configuration" aria-labelledby="configuration-title">
        <SurfaceHeader title={t('configuration.title')} titleId="configuration-title" help={<SurfaceHelp surface="Configuration" />} />
        <PermissionDenied body={t('configuration.denied')} />
      </section>
    );
  }

  const actions = (
    <span className="configuration__actions">
      <IconButton icon="download" name={t('configuration.export')} context={t('configuration.exportContext')} onClick={() => void exportNow()} />
      {canWrite && (
        <>
          <IconButton icon="import" name={t('configuration.import')} context={t('configuration.importContext')} onClick={() => fileRef.current?.click()} />
          <IconButton icon="add" name={t('configuration.standards')} context={t('configuration.standardsContext')} onClick={() => void openStandards()} />
          <IconButton icon="compare" name={t('configuration.upgradeCheck')} context={t('configuration.upgradeContext')} onClick={() => manifestRef.current?.click()} />
        </>
      )}
      <input ref={fileRef} type="file" accept="application/json,.json" hidden aria-hidden="true" tabIndex={-1} onChange={(e) => void onFile(e)} />
      <input ref={manifestRef} type="file" accept="application/json,.json" hidden aria-hidden="true" tabIndex={-1} onChange={(e) => void onManifest(e)} />
    </span>
  );

  const layerName = (layer: DiffItemDto['layer']) => t(`configuration.layer.${layer}`);

  return (
    <section className="configuration" aria-labelledby="configuration-title">
      <SurfaceHeader title={t('configuration.title')} titleId="configuration-title" help={<SurfaceHelp surface="Configuration" />} actions={actions} />
      {error !== null && <ErrorBanner context="action" error={error} message={refusalText(t, error, { own: 'configuration.refusal' })} />}
      {applied !== null && <ActionFeedback tone="success" message={t('configuration.applied', { count: applied })} />}

      {standards !== null && diff === null && (
        <section className="configuration__block" aria-labelledby="configuration-standards">
          <h2 id="configuration-standards" className="configuration__title">
            {t('configuration.standards')}
          </h2>
          <ul className="configuration__list">
            {standards.map((s) => (
              <li key={s.meta.id} className="configuration__row">
                <span>{words(s.meta.label)}</span>
                <IconButton icon="open" small name={t('configuration.previewIt')} context={words(s.meta.label)} onClick={() => void preview(s, words(s.meta.label))} />
              </li>
            ))}
          </ul>
        </section>
      )}

      {diff !== null && (
        <section className="configuration__block" aria-labelledby="configuration-preview" data-testid="configuration-preview">
          <h2 id="configuration-preview" className="configuration__title">
            {t('configuration.previewTitle', { name: pkgName })}
          </h2>
          {diff.refusals.length > 0 && (
            <ul className="configuration__list configuration__list--refused" aria-label={t('configuration.refused')}>
              {diff.refusals.map((r) => (
                <li key={`${r.path}:${r.code}`} className="configuration__row status-error">
                  <span className="configuration__path">{r.path}</span>
                  <span>{refusalText(t, r.code, { own: 'configuration.refusal', fallbackText: r.code })}</span>
                </li>
              ))}
            </ul>
          )}
          {diff.items.length === 0 && diff.refusals.length === 0 ? (
            <p className="configuration__empty">{t('configuration.nothing')}</p>
          ) : (
            <ul className="configuration__list" aria-label={t('configuration.changes')}>
              {diff.items.map((item) => (
                <li key={item.path} className="configuration__row" data-path={item.path}>
                  <span className="configuration__layer">{layerName(item.layer)}</span>
                  <span className="configuration__words">{words(item.words)}</span>
                  <span className="configuration__marks">
                    {item.moneyPath && <span className="configuration__mark" title={t('configuration.moneyMark')}>CHF</span>}
                    {item.humanOnly && <span className="configuration__mark">{t('configuration.personMark')}</span>}
                    {item.widensAgent && <span className="configuration__mark">{t('configuration.agentMark')}</span>}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {(diff.notApplied.length > 0 || diff.retired.length > 0) && (
            <details className="configuration__more">
              <summary>{t('configuration.notApplied', { count: diff.notApplied.length + diff.retired.length })}</summary>
              <ul className="configuration__list">
                {diff.retired.map((r) => (
                  <li key={r.path} className="configuration__row">
                    <span className="configuration__path">{r.path}</span>
                    <span>{r.successor === null ? t('configuration.retired') : t('configuration.retiredTo', { to: r.successor })}</span>
                  </li>
                ))}
                {diff.notApplied.map((n) => (
                  <li key={n.path} className="configuration__row">
                    <span className="configuration__path">{n.path}</span>
                    <span>{diff.notAppliedWords[n.why] !== undefined ? words(diff.notAppliedWords[n.why] as Text) : n.why}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          <div className="configuration__foot">
            <button type="button" className="btn btn--secondary" onClick={() => setDiff(null)}>
              {t('configuration.cancel')}
            </button>
            {canWrite && diff.refusals.length === 0 && diff.items.length > 0 && (
              <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void apply()}>
                {t('configuration.apply', { count: diff.items.length })}
              </button>
            )}
          </div>
        </section>
      )}

      {findings !== null && (
        <section className="configuration__block" aria-labelledby="configuration-upgrade">
          <h2 id="configuration-upgrade" className="configuration__title">
            {t('configuration.upgradeCheck')}
          </h2>
          {findings.length === 0 ? (
            <p className="configuration__empty">{t('configuration.upgradeClean')}</p>
          ) : (
            <ul className="configuration__list">
              {findings.map((f) => (
                <li key={f.path} className="configuration__row">
                  <span className="configuration__words">{words(f.words)}</span>
                  {f.moneyPath && <span className="configuration__mark">CHF</span>}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </section>
  );
}

export default Configuration;

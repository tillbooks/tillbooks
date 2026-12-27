/**
 * O01 §2d, the owner's pick of 26.12.2026 («TILL repairs it by itself»): WHAT STANDS BEHIND THE WARNING LINE, as parts
 * the three places share: the panel under the line (`WarningLine`), the page of its own (`surfaces/Warning`) and the
 * agent sheet (`WarningAgentSheet`). One sentence on what is wrong, one line on what it touches here, the records as
 * rows that open below themselves and end at the place they are repaired, one sentence on what the repair does, how
 * the repair comes, and «Mehr dazu».
 *
 * His words on the refused report (brand/DESIGN.md «Warnings about a faulty version»): nobody is named, no rule and no
 * switch stands here, and whatever is listed opens. Every word about a record comes from the engine's own check
 * (`src/core/releases/warningChecks.ts`); a person without the right to read the records sees the sentence, the repair
 * and «Mehr dazu», and nothing in the rows' place.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { useWorkspaceId } from '../app/workspace';
import { useI18n } from '../i18n';
import { CAP, useCan } from '../lib/capabilities';
import { useClient } from '../lib/client-context';
import { CopyButton } from './CopyButton';
import { ChevronDownGlyph, ChevronRightGlyph, FileGlyph, StatusSuccessGlyph, VOCABULARY, WarnTriangleGlyph } from './icons';
import { openVersionDialog, rereadUpdate, setWarningOpen, useUpdateStore, type WarningRecordView } from './UpdateNotice.store';
import { plannedClock, shortVersion, versionReportUrl, type WarningSay } from './warningModel';

const DownloadGlyph = VOCABULARY.download.glyph;
const OpenGlyph = VOCABULARY.open.glyph;

type T = (key: string, vars?: Record<string, string | number>) => string;
export type Warn = Extract<WarningSay, { kind: 'warn' }>;
export type Calm = Extract<WarningSay, { kind: 'calm' }>;

/** «Fehler in beta.11», or «Sicherheitslücke in beta.11». */
export function warningTitle(t: T, say: Warn): string {
  return t(say.security ? 'releases.warning.titleSecurity' : 'releases.warning.title', { version: shortVersion(say.warning.version) });
}

/** What it touches here, in a few words: the check's own («2 MWST-Abrechnungen betroffen»), else the general ones. */
export function warningHit(t: T, say: Warn): string {
  const hit = say.warning.hit ?? null;
  if (hit !== null) return hit;
  return t(say.security ? 'releases.warning.lead.security' : say.maybe ? 'releases.warning.lead.maybe' : 'releases.warning.lead.yes');
}

/** The few words after the title: what is touched here, and how the repair comes. */
export function warningLead(t: T, say: Warn, now: Date = new Date()): string {
  const words = warningHit(t, say);
  if (say.repair === null) return t('releases.warning.lead.follows', { words });
  const version = shortVersion(say.repair);
  if (say.way === 'manual') return t('releases.warning.lead.fixes', { words, version });
  if (say.install?.mode === 'next_start') return t('releases.warning.lead.installsNextStart', { words, version });
  const at = plannedClock(say.install?.plannedAt, now);
  if (at === null) return t('releases.warning.lead.installsSoon', { words, version });
  return at.day === null ? t('releases.warning.lead.installsToday', { words, version, time: at.time }) : t('releases.warning.lead.installsOn', { words, version, day: at.day, time: at.time });
}

/** The words of a calm line: its title and what follows it. */
export function calmWords(t: T, say: Calm): [string, string] {
  if (say.why === 'fixed') {
    const rest = say.repaired?.security === true ? t('releases.warning.holeClosed') : (say.repaired?.after?.lead ?? t('releases.warning.nothingToDo'));
    return [t('releases.warning.fixedWith', { version: shortVersion(say.installed) }), rest];
  }
  return [t('releases.warning.title', { version: shortVersion(say.version) }), t(say.why === 'no_longer' ? 'releases.warning.noLonger' : 'releases.warning.notHere')];
}

/** Whether a calm line has something behind it to open: the repaired warning's sentence. */
export function calmOpens(say: Calm): boolean {
  return say.why === 'fixed' && say.repaired !== null;
}

/** One sentence on what the repair does: the check's own, else the general one for this state. */
export function warningTodo(t: T, say: Warn): string {
  const own = say.warning.todo ?? null;
  if (own !== null) return own;
  if (say.repair === null) return t(say.maybe ? 'releases.warning.todo.maybeWait' : 'releases.warning.todo.wait');
  const version = shortVersion(say.repair);
  return t(say.security ? 'releases.warning.todo.closes' : say.maybe ? 'releases.warning.todo.maybeFixes' : 'releases.warning.todo.fixes', { version });
}

/** «2 MWST-Abrechnungen betroffen, zusammen CHF 332.50 zu wenig», or null where there is nothing to say (a security hole, no words of the check). */
export function warningTouch(t: T, say: Warn): string | null {
  const hit = say.warning.hit ?? null;
  if (say.security || hit === null) return null;
  const sum = say.warning.sum ?? null;
  return sum === null ? hit : t('releases.warning.touchSum', { hit, sum });
}

/**
 * The three acts on the repair. «Jetzt» and «Abbrechen» go to the installer (`repair_install_start`, `_cancel`) and read
 * the state again. «Aktualisieren» starts the install where this TILL can install by itself; where it cannot (or no
 * installer answers), it opens the version window, which holds the line to copy.
 */
export function useRepairActs(): { busy: boolean; may: boolean; start: () => Promise<void>; cancel: () => Promise<void>; update: (say: Warn) => Promise<void> } {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const may = useCan(CAP.manageSettings);
  const [busy, setBusy] = useState(false);
  const call = async (verb: 'repair_install_start' | 'repair_install_cancel'): Promise<Record<string, unknown> | null> => {
    if (workspaceId === null) return null;
    setBusy(true);
    try {
      const answer = await client.call(verb, { workspaceId });
      // The screens show what the installer says, not what was clicked.
      await rereadUpdate().catch(() => undefined);
      return answer.body as Record<string, unknown>;
    } catch {
      return null;
    } finally {
      setBusy(false);
    }
  };
  return {
    busy,
    may,
    start: async () => void (await call('repair_install_start')),
    cancel: async () => void (await call('repair_install_cancel')),
    update: async (say) => {
      if (may && say.install?.kind === 'able') {
        const answer = await call('repair_install_start');
        if (answer !== null && answer.ok === true && answer.state === 'running') return;
      }
      setWarningOpen(null);
      openVersionDialog('main');
    },
  };
}

/** A route of the Studio the engine named, or null for anything that is no plain inner address. */
function innerRoute(route: string): string | null {
  return /^\/[A-Za-z0-9_\-/?=&%.]*$/.test(route) && !route.startsWith('//') ? route : null;
}

/** Bring what a click just opened into view inside the panel that scrolls, so nothing of it stays cut at the edge. */
function useShown<E extends HTMLElement>(on: boolean) {
  const ref = useRef<E>(null);
  useEffect(() => {
    if (on) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [on]);
  return ref;
}

function WarningRow({ record, after, on, onToggle, onGo }: { record: WarningRecordView; after: boolean; on: boolean; onToggle: () => void; onGo?: () => void }) {
  const wrap = useShown<HTMLDivElement>(on);
  const target = after ? record.after.target : record.target;
  const to = innerRoute(target.route);
  // After the repair a record reads as it is then, where its check says so.
  const pairs = after ? (record.after.details ?? record.details) : record.details;
  return (
    <div className="warn-row-wrap" ref={wrap}>
      <button type="button" className="warn-row" aria-expanded={on} onClick={onToggle} data-testid="warning-row">
        {on ? <ChevronDownGlyph size={16} aria-hidden="true" /> : <ChevronRightGlyph size={16} aria-hidden="true" />}
        <span className="warn-row-name">{record.name}</span>
        <span className="warn-row-value">{after ? record.after.value : record.value}</span>
      </button>
      {on ? (
        <div className="warn-row-detail" data-testid="warning-row-detail">
          <dl>
            {pairs.map((pair) => (
              <div key={pair.label}>
                <dt>{pair.label}</dt>
                <dd>{pair.value}</dd>
              </div>
            ))}
          </dl>
          {to === null ? null : (
            <Link className="btn warn-btn warn-row-go" to={to} onClick={onGo} data-testid="warning-row-go">
              <FileGlyph size={16} aria-hidden="true" />
              <span>{target.label}</span>
            </Link>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** The records: one row each, arrow, name, value on the right. A click opens the row below itself. */
export function WarningRows({ records, after = false, onGo }: { records: readonly WarningRecordView[]; after?: boolean; onGo?: () => void }) {
  const [open, setOpen] = useState<string | null>(null);
  if (records.length === 0) return null;
  return (
    <div className="warn-rows" data-testid="warning-rows">
      {records.map((record) => (
        <WarningRow key={record.id} record={record} after={after} on={open === record.id} onToggle={() => setOpen(open === record.id ? null : record.id)} onGo={onGo} />
      ))}
    </div>
  );
}

/** The busy sign with «beta.11.1 wird installiert». */
export function InstallBusy({ version }: { version: string }) {
  const { t } = useI18n();
  return (
    <span className="warn-busy" role="status" data-testid="warning-busy">
      <span className="warn-spin" aria-hidden="true" />
      {t('releases.warning.installing', { version: shortVersion(version) })}
    </span>
  );
}

/** How the repair comes: the quiet line with «Jetzt installieren», the running install with «Abbrechen», or the one main button. */
export function WarningActs({ say }: { say: Warn }) {
  const { t } = useI18n();
  const acts = useRepairActs();
  // No repair is out yet: nothing to click, and the place stays, as on the picked page.
  if (say.repair === null) return <div className="warn-acts" data-testid="warning-acts" data-way="none" />;
  const version = shortVersion(say.repair);
  if (say.way === 'running') {
    return (
      <div className="warn-acts" data-testid="warning-acts" data-way="running">
        <InstallBusy version={say.repair} />
        {acts.may ? (
          <button type="button" className="btn warn-btn" disabled={acts.busy} onClick={() => void acts.cancel()} data-testid="warning-cancel">
            {t('releases.warning.cancel')}
          </button>
        ) : null}
      </div>
    );
  }
  if (say.way === 'planned') {
    const at = plannedClock(say.install?.plannedAt);
    const words =
      say.install?.mode === 'next_start'
        ? t('releases.warning.selfNextStart')
        : at === null
          ? t('releases.warning.selfSoon')
          : at.day === null
            ? t('releases.warning.selfToday', { time: at.time })
            : t('releases.warning.selfOn', { day: at.day, time: at.time });
    return (
      <div className="warn-acts" data-testid="warning-acts" data-way="planned">
        <span className="warn-dim" data-testid="warning-self">{words}</span>
        {acts.may ? (
          <button type="button" className="btn warn-btn" disabled={acts.busy} onClick={() => void acts.start()} data-testid="warning-install-now">
            <DownloadGlyph size={16} aria-hidden="true" />
            <span>{t('releases.warning.installNow')}</span>
          </button>
        ) : null}
      </div>
    );
  }
  return (
    <div className="warn-acts" data-testid="warning-acts" data-way="manual">
      <button type="button" className="btn warn-btn warn-btn--main" disabled={acts.busy} onClick={() => void acts.update(say)} data-testid="warning-update">
        <DownloadGlyph size={16} aria-hidden="true" />
        <span>{t('releases.warning.updateTo', { version })}</span>
      </button>
    </div>
  );
}

/** «Mehr dazu»: a row that opens the sentence for the person's own agent, with its copy button, and TILL's own link to GitHub. */
export function WarningMore({ installed, about }: { installed: string; about: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const prompt = t('releases.warning.prompt', { version: installed });
  const tech = useShown<HTMLDivElement>(open);
  return (
    <>
      <button type="button" className="warn-more" aria-expanded={open} onClick={() => setOpen(!open)} data-testid="warning-more">
        <FileGlyph size={16} aria-hidden="true" />
        <span>{t('releases.warning.more')}</span>
        {open ? <ChevronDownGlyph size={16} aria-hidden="true" /> : <ChevronRightGlyph size={16} aria-hidden="true" />}
      </button>
      {open ? (
        <div className="warn-tech" ref={tech} data-testid="warning-tech">
          <div className="warn-h">{t('releases.warning.forAgent')}</div>
          <div className="warn-cmd">
            <span data-testid="warning-prompt">{prompt}</span>
            <CopyButton icon value={prompt} label={t('releases.warning.copy')} context="" />
          </div>
          {/* TILL's own address, built from the version: a warning's text never carries a link TILL opens. */}
          <a className="warn-more" href={versionReportUrl(about)} target="_blank" rel="noopener noreferrer" data-testid="warning-github">
            <FileGlyph size={16} aria-hidden="true" />
            <span>{t('releases.warning.github')}</span>
            <OpenGlyph size={16} aria-hidden="true" />
          </a>
        </div>
      ) : null}
    </>
  );
}

/** A line with a sign before it: the green tick for what is done, the warning sign for what still needs a person. */
function Took({ ok, children }: { ok: boolean; children: ReactNode }) {
  return (
    <p className="warn-took" data-testid={ok ? 'warning-took-done' : 'warning-took-open'}>
      {ok ? <StatusSuccessGlyph className="warn-line-ok" size={16} /> : <WarnTriangleGlyph className="warn-mark" size={16} aria-hidden="true" />}
      <span>{children}</span>
    </p>
  );
}

/** After the update: what was done, and what still needs the person. */
export function WarningTook({ say }: { say: Calm }) {
  const { t } = useI18n();
  const repaired = say.repaired;
  if (repaired === null) return null;
  if (repaired.security) return <Took ok>{t('releases.warning.holeClosedDone')}</Took>;
  const after = repaired.after;
  if (after === null) return null;
  return (
    <>
      {after.done === null ? null : <Took ok>{after.done}</Took>}
      {after.open === null ? null : <Took ok={false}>{after.open}</Took>}
    </>
  );
}

/** What the panel under the line holds, top to bottom. `onGo` runs when a row's button leads away. */
export function WarningBody({ say, onGo }: { say: Warn | Calm; onGo?: () => void }) {
  const { t } = useI18n();
  const { status } = useUpdateStore();
  const installed = status?.installed ?? '';
  if (say.kind === 'calm') {
    const repaired = say.repaired;
    if (repaired === null) return null;
    return (
      <>
        <p className="warn-what" data-testid="warning-what">{repaired.sentence}</p>
        <WarningTook say={say} />
        {repaired.records === null ? null : <WarningRows records={repaired.records} after onGo={onGo} />}
        <WarningMore installed={installed} about={say.version} />
      </>
    );
  }
  const touch = warningTouch(t, say);
  const records = say.warning.records ?? null;
  return (
    <>
      <p className="warn-what" data-testid="warning-what">{say.warning.sentence ?? say.warning.text}</p>
      {touch === null ? null : <p className="warn-dim" data-testid="warning-touch">{touch}</p>}
      {records === null || say.security ? null : <WarningRows records={records} onGo={onGo} />}
      <p className="warn-todo" data-testid="warning-todo">{warningTodo(t, say)}</p>
      <WarningActs say={say} />
      <WarningMore installed={installed} about={say.warning.version} />
    </>
  );
}

/**
 * «Sicherungen» (owner pick of 23.12.2026, C «Zeitlinie»): the days of the books with the backups under them. Pick one, read
 * everything done since, then go back. Stories and what is left out: docs/ux/backups.md; engine: spec G04 §0d.
 *
 * Backups are files the engine writes and reads by path, so a backup from elsewhere is added by its path, never uploaded.
 * Going back opens a NEW company; the question in front of it is the human gate, and nothing is written before it is answered.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { useWorkspace } from '../../app/workspace';
import { countText, nameOf, type Right, type RightsInBackup } from '../../components/AgentRights';
import { Field } from '../../components/Field';
import { HelpHint } from '../../components/HelpHint';
import { Modal } from '../../components/Modal';
import { OverflowMenu } from '../../components/OverflowMenu';
import { PageViewMenu } from '../../components/PageViewMenu';
import { Select } from '../../components/Select';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { Tooltip } from '../../components/Tooltip';
import { WholeNumbers } from '../../components/WholeNumbers';
import { VOCABULARY, WarnTriangleGlyph } from '../../components/icons';
import { AlertGlyph, CheckGlyph, LockGlyph } from '../../components/states/glyphs';
import { ErrorBanner, PermissionDenied, refusalText } from '../../components/states';
import { useWidth } from '../../components/workspace/useWidth';
import { formatDate, useI18n } from '../../i18n';
import { CAP, useCan } from '../../lib/capabilities';
import { isErr, type Err } from '../../lib/client';
import { saveEnd } from '../../lib/keptEntry';
import { useClient } from '../../lib/client-context';
import { formatInstant } from '../../lib/instant';
import { usePref } from '../../lib/prefs';
import { restoreNotices } from '../../lib/restore-notices';
import { useSettingsCatalog } from '../../lib/settings-index';
import { useMemberNames } from '../../lib/useMemberNames';
import { useSetting } from '../../lib/useSetting';
import { BACKUP_SPAN_DAYS } from '../../../../src/core/customization/prefDefs/backups.js';
import { Differ } from './Differ';
import { GoBack, type GoBackAnswer } from './GoBack';
import { RIGHTS_RULE, RightsRule } from './RightsRule';
import { Since as SinceList } from './Since';
import { TimeLine } from './TimeLine';
import { useSince } from './useSince';
import {
  type Backup, badText, type BookDay, dayOf, deleteTexts, fileSize, findingText, readFinding, isArea, isBad, isGone, isIntact, isOther, isWayBack, KINDS, nearestIntact, refusalSentence, type Unsaved, unsavedDays,
} from './model';
import './backups.css';

const ALERT_DIALOG = 'alertdialog' as const;
const NONE: Backup[] = [];
const NO_DAYS: BookDay[] = [];
const VIEW_KEYS = ['backups.span', 'backups.remind_days', 'backups.today_books', 'backups.save_first'];
const RestoreGlyph = VOCABULARY.restore.glyph;
const AgentGlyph = VOCABULARY.agent.glyph;
/** Pendenzen with the line of the agent's rights open (`Attention/AgentRightsLine.tsx`). */
const RIGHTS_HREF = '/attention?open=restored_agent_powers';

type Load = { kind: 'loading' } | { kind: 'denied' } | { kind: 'error'; error: Err } | { kind: 'ready'; backups: Backup[]; days: BookDay[]; today: string; unsaved: Unsaved | null };

/** What came of going back: the new company, and what a person still has to do in it. */
interface Done {
  id: string;
  name: string;
  notices: string[];
  /** Today's company went to the archive. */
  archived: boolean;
  /** The agent's rights: how many are off, how many were given, and the ones that were wanted and refused. */
  off: number;
  given: number;
  refused: { name: string; why: string }[];
}

/** One entry of what became of the choices (`restore_backup`, `agentPowerChoices`). */
type Applied = { kind: string; refInBackup?: string; ref: string } & ({ ok: true; as: string } | { ok: false; refusal: Err });

let made = 0;
const newKey = (): string => `backups-${Date.now()}-${(made += 1)}`;

/** A restore nobody has the answer of: what was asked, under which key, and which companies stood before (`docs/planning/design/lost-answer-rights-paper.md`). */
interface OpenRestore {
  input: Record<string, unknown>;
  answer: GoBackAnswer;
  rights: RightsInBackup | undefined;
  before: ReadonlySet<string> | null;
}
/** At most one per company. It outlives the question and the page. */
const OPEN_RESTORES = new WeakMap<object, Map<string, OpenRestore>>();
const openRestores = (client: object) => {
  const known = OPEN_RESTORES.get(client) ?? new Map<string, OpenRestore>();
  OPEN_RESTORES.set(client, known);
  return known;
};
const UNSURE = { ok: false, error: 'unsure' } as Err;

export function BackupsPage() {
  const { t, locale } = useI18n();
  const client = useClient();
  const { workspaceId, setWorkspaceId } = useWorkspace();
  const navigate = useNavigate();
  const mayArchive = useCan(CAP.manageSettings);
  const { resolve } = useMemberNames();
  const [box, width] = useWidth();
  const phone = width < 560;
  const id = useId();
  const [span] = usePref<string>('backups.span');
  const [remind] = usePref<string>('backups.remind_days');
  const [todayBooks] = usePref<string>('backups.today_books');
  const [saveFirst] = usePref<string>('backups.save_first');
  const numbersRule = useSetting(workspaceId, 'documents.restore_numbers');
  const days = BACKUP_SPAN_DAYS[span ?? 'weeks_8'] ?? 56;

  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [pickedId, setPickedId] = useState<string | null>(null);
  /** One more reading: the question reads the books again, they may have moved since the page opened. */
  const [round, setRound] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Err | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [company, setCompany] = useState('');
  const [taken, setTaken] = useState<readonly string[]>([]);
  /** A company in the archive is read only: its files are still checked and brought back, nothing is written into it. */
  const [archived, setArchived] = useState(false);
  /** The kind of change the list is narrowed to, by its count. */
  const [only, setOnly] = useState<string | null>(null);
  /** The question is open: over the picked backup, or over a file named by its path. */
  const rightsRule = useSettingsCatalog(workspaceId).catalog?.settings.find((s) => s.key === RIGHTS_RULE);
  const [asking, setAsking] = useState<{ backup: Backup | null; source: string; entries: number | null; rights?: RightsInBackup | undefined } | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  /** The backup the engine called the last way back: at a deletion it reads the others again and may know better than the list. */
  const [lastId, setLastId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [path, setPath] = useState('');
  const [fileSaid, setFileSaid] = useState<string | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  /** One key per question, so a second click or a retry never makes a second company or a second backup. */
  const keys = useRef({ save: newKey(), restore: newKey(), archive: newKey(), answer: '' });
  /** The companies that stand, null while that is not known. */
  const companies = useRef<ReadonlySet<string> | null>(null);
  const at = useRef(workspaceId);
  at.current = workspaceId;
  /** The backup a question is being prepared for. Another one picked meanwhile takes it back. */
  const wanted = useRef<object | null>(null);
  /** The button that asks the question: the focus comes back to it when the question goes away unanswered. */
  const asker = useRef<HTMLButtonElement>(null);
  const [left, setLeft] = useState(0);
  useEffect(() => {
    if (left > 0) asker.current?.focus();
  }, [left]);

  const refresh = useCallback(async () => {
    if (workspaceId === null) return;
    const { body } = await client.call('list_backups', { workspaceId, days });
    if (at.current !== workspaceId) return;
    if (isErr(body)) setLoad(body.error === 'permission_denied' ? { kind: 'denied' } : { kind: 'error', error: body });
    else {
      const answer = body as unknown as { backups: Backup[]; bookDays?: BookDay[]; today?: string; unsaved?: Unsaved };
      setLoad({ kind: 'ready', backups: answer.backups, days: answer.bookDays ?? [], today: answer.today ?? dayOf(new Date().toISOString()), unsaved: answer.unsaved ?? null });
    }
  }, [client, workspaceId, days]);

  useEffect(() => void refresh(), [refresh]);
  useEffect(() => {
    setLoad({ kind: 'loading' });
    wanted.current = null;
    setPickedId(null);
    setAsking(null);
    setDeletingId(null);
    setError(null);
    setSaid(null);
    if (workspaceId === null) return;
    void client.call('list_workspaces', { includeArchived: true }).then(({ body }) => {
      if (at.current !== workspaceId || isErr(body)) return;
      const all = (body as unknown as { workspaces?: { workspaceId: string; name: string; archived?: boolean }[] }).workspaces ?? [];
      const mine = all.find((w) => w.workspaceId === workspaceId);
      setTaken(all.map((w) => w.name));
      companies.current = new Set(all.map((w) => w.workspaceId));
      setCompany(mine?.name ?? '');
      setArchived(mine?.archived === true);
    });
  }, [client, workspaceId]);

  const backups = load.kind === 'ready' ? load.backups : NONE;
  const bookDays = load.kind === 'ready' ? load.days : NO_DAYS;
  const today = load.kind === 'ready' ? load.today : dayOf(new Date().toISOString());
  // While the question stands, the page is about the backup it asks for, whatever became the newest one meanwhile.
  const picked = asking?.backup ?? backups.find((b) => b.backupId === pickedId) ?? backups.find(isWayBack) ?? backups[0] ?? null;
  const comparable = asking !== null ? asking.backup !== null : picked !== null && isWayBack(picked) && !(isBad(picked) && picked.lastCheck?.result !== 'unbalanced' && picked.lastCheck?.result !== 'dangling_reference');
  const reading = useSince(workspaceId, comparable && picked !== null ? picked.backupId : null, round);
  const pick = (next: string) => {
    wanted.current = null;
    setPickedId(next);
    setAsking(null);
    setSaid(null);
    setOnly(null);
  };

  const refused = useCallback((body: Err) => {
    setError(body);
    // Something was saved although the answer is a refusal: a second try would make it twice. And who is no member stays none:
    // another try would only save one more backup.
    // A file that is gone is no way back either.
    if (body.partial === true || body.error === 'not_a_member' || isGone(body)) setAsking(null);
    return null;
  }, []);
  /** Asks the engine, once more under the same key where the answer was lost. `sure`: a refusal says that nothing was written. */
  const put = useCallback(
    async (verb: string, input: Record<string, unknown>): Promise<{ body: Awaited<ReturnType<typeof client.call>>['body']; sure: boolean }> => {
      const lost = (a: Awaited<ReturnType<typeof client.call>>) => isErr(a.body) && a.body.partial !== true && a.body.completed !== true && saveEnd(a) === 'lost';
      const first = await client.call(verb, input);
      if (!lost(first) || verb === 'verify_backup') return { body: first.body, sure: true };
      if (input.idempotencyKey === undefined) return { body: UNSURE, sure: false };
      const second = await client.call(verb, input);
      return { body: lost(second) ? UNSURE : second.body, sure: false };
    },
    [client],
  );
  const run = useCallback(
    async (verb: string, input: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
      setBusy(true);
      setError(null);
      const { body, sure } = await put(verb, input);
      setBusy(false);
      if (isErr(body)) return refused(sure || body.partial === true ? body : UNSURE);
      return body as unknown as Record<string, unknown>;
    },
    [put, refused],
  );
  /** Asks a restore, or asks it again, until the engine has said what became of it; the paper names the steps. */
  const settle = async (company: string, open: OpenRestore): Promise<Record<string, unknown> | null> => {
    const known = openRestores(client);
    const again = known.get(company) === open;
    // From before the call goes out: whoever leaves the page now finds it open.
    known.set(company, open);
    setBusy(true);
    setError(null);
    const { body, sure } = await put('restore_backup', open.input);
    // Refused, and an earlier call has no answer: a company that was not there before says that it was made.
    const made = isErr(body) && body !== UNSURE && !(sure && !again) && body.partial !== true && (await anyNewCompany(open.before));
    setBusy(false);
    if (body === UNSURE || made) return refused(UNSURE);
    known.delete(company);
    return isErr(body) ? refused(body) : (body as unknown as Record<string, unknown>);
  };
  /** Also true where it cannot be told. */
  const anyNewCompany = async (before: ReadonlySet<string> | null): Promise<boolean> => {
    const { body } = await client.call('list_workspaces', { includeArchived: true });
    if (isErr(body) || before === null) return true;
    return ((body as unknown as { workspaces?: { workspaceId: string }[] }).workspaces ?? []).some((w) => !before.has(w.workspaceId));
  };

  if (workspaceId === null) return null;
  if (load.kind === 'denied')
    return (
      <section className="bkp">
        <PermissionDenied title={t('backups.title')} body={t('data.denied.body', { right: t('capability.manage_data_export') })} />
      </section>
    );

  const make = async (verb: 'create_backup' | 'export_workspace') => {
    setSaid(null);
    const body = await run(verb, { workspaceId, idempotencyKey: newKey() });
    if (body === null) return;
    await refresh();
    if (typeof body.backupId === 'string') setPickedId(body.backupId);
    setSaid(t(verb === 'create_backup' ? 'backups.said.saved' : 'backups.said.exported'));
  };
  const check = async (b: Backup) => {
    setSaid(null);
    if (archived) {
      // Nothing is written into a company in the archive, so the file is read and the answer is not kept.
      const read = await run('verify_backup', { source: b.artifactRef });
      if (read !== null) setSaid(readFinding(read) !== null ? findingText(t, readFinding(read) ?? '') : isWayBack(b) ? t('backups.said.intact', { entries: Number(read.entryCount ?? 0) }) : t('backups.said.intactExport'));
      return;
    }
    const body = await run('check_backup', { workspaceId, backupId: b.backupId, idempotencyKey: newKey() });
    if (body === null) return;
    setSaid(body.intact === true ? (typeof body.entryCount === 'number' && isWayBack(b) ? t('backups.said.intact', { entries: body.entryCount }) : t('backups.said.intactExport')) : findingText(t, String(body.finding), body.reason));
    await refresh();
  };
  /** The list is read again before the question: whether this one is the last may have changed since the page opened. */
  const askDelete = async (b: Backup) => {
    setSaid(null);
    setError(null);
    setBusy(true);
    await refresh();
    setBusy(false);
    setLastId(null);
    if (at.current === workspaceId) setDeletingId(b.backupId);
  };
  const remove = async (b: Backup) => {
    setDeletingId(null);
    // What the question said is what the call says: the last one, and that only the entry goes where no file is found.
    const said = { ...(b.lastWayBack === true || b.backupId === lastId ? { lastWayBackSeen: true } : {}), ...(b.status === 'missing' ? { fileStays: true } : {}) };
    const { body } = await client.call('delete_backup', { workspaceId, backupId: b.backupId, idempotencyKey: newKey(), ...said });
    await refresh();
    if (at.current !== workspaceId) return;
    if (!isErr(body)) {
      setPickedId(null);
      setSaid(t('backups.said.deleted'));
    } else if (body.error === 'last_way_back') {
      // It is the last one after all: the question comes back and says so.
      setLastId(b.backupId);
      setDeletingId(b.backupId);
    } else setError(body);
  };
  /** Opens the question over a file: it is read first, so a damaged one never gets that far. */
  const ask = async (backup: Backup | null, source: string) => {
    setSaid(null);
    setDone(null);
    const mine = {};
    wanted.current = mine;
    // What the restore would do about the agent's rights comes with it. Who may not be told that still sees whether the file is sound.
    setBusy(true);
    setError(null);
    const told = await client.call('verify_backup', { source, agentPowers: true });
    if (wanted.current !== mine) return setBusy(false);
    const body = isErr(told.body) ? await run('verify_backup', { source }) : (told.body as unknown as Record<string, unknown>);
    setBusy(false);
    // Refused: the list says what became of the file since it was read.
    if (body === null) void refresh();
    if (body === null || wanted.current !== mine) return;
    if (body.format !== 'sqlite_snapshot') {
      setError({ ok: false, error: 'unrestorable_format' } as Err);
      return;
    }
    const against = readFinding(body);
    if (against !== null) {
      setSaid(findingText(t, against));
      return;
    }
    keys.current = { save: newKey(), restore: newKey(), archive: newKey(), answer: '' };
    setAdding(false);
    setRound((n) => n + 1);
    // The engine says the path as the history does, so a file named by hand is still that backup of the list.
    const file = typeof body.source === 'string' ? body.source : source;
    setAsking({ backup: backup ?? backups.find((b) => b.artifactRef === file) ?? null, source: file, entries: typeof body.entryCount === 'number' ? body.entryCount : null, rights: body.agentPowers as RightsInBackup | undefined });
  };
  /** The rule was changed while the question stands: what the restore would do is read again. */
  const ruleChanged = async () => {
    setError(null);
    if (asking === null) return;
    const mine = wanted.current;
    const { body } = await client.call('verify_backup', { source: asking.source, agentPowers: true });
    if (wanted.current === mine && !isErr(body)) setAsking((was) => (was === null ? null : { ...was, rights: (body as { agentPowers?: RightsInBackup }).agentPowers }));
  };
  const checkFile = async () => {
    setBusy(true);
    setFileSaid(null);
    const { body } = await client.call('verify_backup', { source: path.trim() });
    setBusy(false);
    const v = body as { entryCount?: number; balanceOk?: boolean; danglingReferences?: unknown; format?: string };
    const against = readFinding(v);
    if (isErr(body)) setFileSaid(findingText(t, body.error, body.reason));
    else if (v.format !== 'sqlite_snapshot') setFileSaid(findingText(t, 'unrestorable_format'));
    else setFileSaid(against !== null ? findingText(t, against) : t('backups.said.intact', { entries: v.entryCount ?? 0 }));
  };
  const goBack = async (now: GoBackAnswer) => {
    if (asking === null) return;
    // One without an answer is settled first, with what was asked then: no other restore, and no saving of the books, before it.
    let open = openRestores(client).get(workspaceId);
    if (open === undefined) {
      // The same answer again is the same restore; another name, another rule for the numbers or another right is another one.
      const said = JSON.stringify([now.name, now.numbers ?? null, now.rights ?? null]);
      if (keys.current.answer !== said) keys.current = { ...keys.current, restore: newKey(), answer: said };
      if (now.saveFirst && (await run('create_backup', { workspaceId, idempotencyKey: keys.current.save })) === null) return;
      const input = {
        source: asking.source,
        newWorkspaceName: now.name,
        confirmed: true,
        idempotencyKey: keys.current.restore,
        ...(now.numbers === undefined ? {} : { documentNumbers: now.numbers }),
        ...(now.rights === undefined ? {} : { agentPowerChoices: now.rights }),
      };
      open = { input, answer: now, rights: asking.rights, before: companies.current };
    }
    const { answer, rights } = open;
    const body = await settle(workspaceId, open);
    if (body === null) {
      // The books may move before the next try: it saves them again and compares them again.
      keys.current = { ...keys.current, save: newKey() };
      setRound((n) => n + 1);
      void refresh();
      return;
    }
    if (companies.current !== null) companies.current = new Set([...companies.current, String(body.workspaceId ?? '')]);
    setAsking(null);
    let putAway = false;
    if (answer.archive) putAway = (await run('archive_workspace', { workspaceId, archived: true, idempotencyKey: keys.current.archive })) !== null;
    if (putAway) setArchived(true);
    setTaken((names) => [...names, answer.name]);
    const applied = (body.agentPowerChoices ?? []) as Applied[];
    const known: readonly Right[] = [...(rights?.powers ?? []), ...(rights?.addable ?? [])];
    const refused = applied.flatMap((a) => {
      if (a.ok) return [];
      const right = known.find((r) => r.kind === a.kind && r.ref === (a.refInBackup ?? a.ref));
      return [{ name: right === undefined ? t(`agentRights.kind.${a.kind}.one`) : nameOf(t, right, locale), why: refusalText(t, a.refusal, { own: 'agentRights.refused' }) }];
    });
    setDone({
      id: String(body.workspaceId ?? ''),
      name: answer.name,
      // The agent's rights have a line of their own on this card.
      notices: restoreNotices({ ...body, agentPowersOff: 0 }, t, locale),
      archived: putAway,
      off: Number(body.agentPowersOff ?? 0),
      given: applied.filter((a) => a.ok && a.as === 'on').length,
      refused,
    });
    void refresh();
  };
  const unarchive = async () => {
    if ((await run('archive_workspace', { workspaceId, archived: false, idempotencyKey: newKey() })) === null) return;
    setArchived(false);
    setDone((was) => (was === null ? null : { ...was, archived: false }));
  };

  const deleting = backups.find((b) => b.backupId === deletingId) ?? null;
  const seen = reading.state === 'ready' ? reading.answer : null;
  /** Entries of the backup's own day that came after it: the day's bar is dark only for those. */
  const ownDay = picked === null ? '' : dayOf(picked.createdAt);
  const after = (seen?.changes ?? []).filter((c) => c.kind === 'entry' && c.change === 'new' && c.at !== null && dayOf(c.at) === ownDay).length;
  const counted = KINDS.filter((k) => (seen?.counts[k] ?? 0) > 0);
  const unknown = reading.state === 'none' ? 'file' : reading.state === 'reading' ? 'loading' : reading.state === 'failed' ? 'failed' : null;
  const unsaved = unsavedDays(load.kind === 'ready' ? load.unsaved : null, today);
  const late = unsaved !== null && remind !== 'never' && unsaved >= Number(remind ?? '14');
  const nearest = picked !== null && isBad(picked) ? nearestIntact(backups, picked) : null;
  const bad = picked === null ? null : badText(t, picked);
  const locked = picked === null ? null : picked.kind === 'export' ? t('backups.found.export') : bad !== null ? bad : isOther(picked) ? t('backups.found.older', { version: picked.tillVersion ?? '' }) : null;
  const person = (who: string | null) => (who === null ? '' : who === 'studio' || who === 'agent' ? t(`backups.seat.${who}`) : resolve(who).label);

  return (
    <section className="bkp" aria-labelledby={`${id}-title`} ref={box}>
      <SurfaceHeader
        title={t('backups.title')}
        titleId={`${id}-title`}
        help={<SurfaceHelp surface="Backups" />}
        titleAside={
          late ? (
            <span className="bkp-chip">
              <AlertGlyph size={16} className="bkp-warn" />
              {t(unsaved === 1 ? 'backups.unsaved.one' : 'backups.unsaved.other', { count: unsaved })}
            </span>
          ) : undefined
        }
        {...(backups.length > 0 ? { count: backups.length } : {})}
        actions={
          <>
            <OverflowMenu
              label={t('backups.more')}
              disabled={busy}
              items={[
                { key: 'add', label: t('backups.addFile'), onSelect: () => setAdding(true) },
                { key: 'export', label: t('backups.export'), onSelect: () => void make('export_workspace') },
                ...(picked !== null && asking === null ? [{ key: 'delete', label: t(`backups.deleteThis.${picked.kind === 'export' ? 'export' : 'backup'}`), onSelect: () => void askDelete(picked) }] : []),
              ]}
            />
            <PageViewMenu
              keys={VIEW_KEYS}
              allHref="/settings/seiten/backups"
              words={{ all: t('backups.gearAll') }}
              lead={archived ? undefined : <RightsRule workspaceId={workspaceId} entry={rightsRule} onStored={() => void ruleChanged()} onRefused={setError} />}
              fit
            />
            <button type="button" className="btn btn--primary" disabled={busy || archived || load.kind === 'loading'} onClick={() => void make('create_backup')}>
              {t('data.action.backup')}
            </button>
          </>
        }
      />
      {error !== null && <ErrorBanner error={error} message={refusalSentence(t, error, refusalText)} />}
      {done !== null && (
        <div className="bkp-done" role="status">
          <div className="bkp-done-line">
            <span className="bkp-name">{t('backups.done.ready', { name: done.name })}</span>
            {(done.off > 0 || done.given > 0) && (
              <span className="bkp-inline">
                <AgentGlyph size={16} />
                {done.off > 0 ? countText(t, 'agentRights.offCount', done.off) : countText(t, 'agentRights.allowed', done.given)}
              </span>
            )}
            <span className="bkp-acts">
              {done.archived && (
                <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => void unarchive()}>
                  {t('backups.done.unarchive')}
                </button>
              )}
              {done.off > 0 && (
                <button
                  type="button"
                  className="btn btn--secondary"
                  onClick={() => {
                    setWorkspaceId(done.id);
                    navigate(RIGHTS_HREF);
                  }}
                >
                  {t('agentRights.see')}
                </button>
              )}
              <button type="button" className="btn btn--primary" onClick={() => setWorkspaceId(done.id)}>
                {t('backups.done.open')}
              </button>
            </span>
          </div>
          {done.refused.map((r) => (
            <p key={r.name} className="bkp-note bkp-refused">
              <WarnTriangleGlyph size={16} />
              <span>
                {r.name}: {r.why}
              </span>
            </p>
          ))}
          {done.notices.map((notice) => (
            <p key={notice} className="bkp-note">
              <WholeNumbers text={notice} />
            </p>
          ))}
        </div>
      )}
      {load.kind === 'error' ? (
        <ErrorBanner error={load.error} context="read" onRetry={() => void refresh()} />
      ) : (
        <>
          <div aria-busy={load.kind === 'loading'}>
            <TimeLine backups={backups} days={bookDays} today={today} span={days} picked={picked} after={after} onPick={pick} />
          </div>
          {load.kind === 'ready' && picked === null && <p className="bkp-none">{t('backups.none')}</p>}
          {picked !== null && asking === null && (
            <div className="bkp-head">
              <span className="bkp-inline bkp-when">
                <span className="bkp-name">{t(picked.kind === 'export' ? 'backups.exportOf' : 'backups.since.title')}</span>
                <Select
                  className="bkp-pick"
                  value={picked.backupId}
                  ariaLabel={t('backups.line.marks')}
                  options={backups.map((b) => ({ value: b.backupId, label: formatInstant(b.createdAt), hint: [badText(t, b) ?? '', t(`data.kind.${b.kind}`), fileSize(b.byteSize), person(b.createdBy)].filter((x) => x !== '').join(', ') }))}
                  popMinWidth={260}
                  onChange={pick}
                />
                <span className="bkp-inline">
                <span className={`bkp-inline${isBad(picked) ? ' bkp-warn' : ' bkp-dim'}`}>
                  {isBad(picked) ? <AlertGlyph size={16} /> : isIntact(picked) ? <CheckGlyph size={16} /> : null}
                  {bad !== null
                    ? bad
                    : isOther(picked)
                      ? picked.tillVersion === undefined
                        ? t('backups.found.incompatible')
                        : t('backups.found.other', { version: picked.tillVersion })
                      : isIntact(picked)
                        ? t('backups.checked', { day: formatDate(dayOf(picked.lastCheck?.at ?? picked.createdAt)) })
                        : t('backups.unchecked')}
                </span>
                <HelpHint
                  label={t('backups.about.label')}
                  title={`${t(`data.kind.${picked.kind}`)} ${formatInstant(picked.createdAt)}`}
                  body={
                    <dl className="bkp-facts">
                      {(
                        [
                          ['size', fileSize(picked.byteSize)],
                          ['by', person(picked.createdBy)],
                          ['status', t(`data.status.${picked.status}`)],
                          ['checkedBy', picked.lastCheck == null ? '' : `${formatInstant(picked.lastCheck.at)}, ${person(picked.lastCheck.by)}`],
                          ['version', picked.tillVersion ?? ''],
                          ['file', picked.artifactRef],
                        ] as const
                      )
                        .filter(([, value]) => value !== '')
                        .map(([what, value]) => (
                          <div key={what} className="bkp-fact">
                            <dt>{t(`backups.about.${what}`)}</dt>
                            <dd>{value}</dd>
                          </div>
                        ))}
                    </dl>
                  }
                />
                </span>
              </span>
              <span className="bkp-acts">
                {nearest !== null && (
                  <button type="button" className="btn btn--secondary" onClick={() => pick(nearest.backupId)}>
                    {t('backups.nearest', { day: formatDate(dayOf(nearest.createdAt)) })}
                  </button>
                )}
                <button type="button" className="btn btn--secondary" disabled={busy} onClick={() => void check(picked)}>
                  <CheckGlyph size={16} />
                  {t(isBad(picked) ? 'backups.checkAgain' : 'data.action.verify')}
                </button>
                {locked === null ? (
                  <button ref={asker} type="button" className="btn btn--secondary" disabled={busy} onClick={() => void ask(picked, picked.artifactRef)}>
                    <RestoreGlyph size={16} />
                    {t('backups.goBack')}
                  </button>
                ) : (
                  <Tooltip content={locked} placement="bottom">
                    <button type="button" className="btn btn--secondary" aria-disabled="true">
                      <LockGlyph size={16} />
                      {t('backups.goBack')}
                    </button>
                  </Tooltip>
                )}
              </span>
            </div>
          )}
          {said !== null && (
            <p className="bkp-note" role="status">
              {said}
            </p>
          )}
          {comparable && picked !== null && seen !== null && <Differ differ={seen.postedDiffer} />}
          {asking !== null && (
            <GoBack
              key={`${asking.source}:${archived}:${asking.rights?.rule ?? ''}`}
              workspaceId={workspaceId}
              rights={asking.rights}
              today={today}
              backup={asking.backup}
              entries={asking.entries}
              comparing={reading.state === 'reading'}
              lacks={counted.map((k) => [t(`backups.kinds.${k}`), String(seen?.counts[k] ?? 0)] as const)}
              companyName={company}
              taken={taken}
              defaults={{ archive: todayBooks === 'archive', saveFirst: saveFirst !== 'off', numbers: numbersRule === 'after_source' ? 'after_source' : numbersRule === 'say' ? 'say' : undefined }}
              mayArchive={mayArchive}
              archived={archived}
              busy={busy}
              onCancel={() => {
                setAsking(null);
                setLeft((n) => n + 1);
              }}
              onGo={(a) => void goBack(a)}
            />
          )}
          {picked !== null && asking === null && !comparable && <p className="bkp-none">{t('backups.noCompare')}</p>}
          {asking !== null && (
            <div className="bkp-lacks">
              <h3 className="bkp-col-title">{t(counted.length > 0 ? 'backups.back.lacksList' : 'backups.back.lacks')}</h3>
              {unknown !== null && <p className="bkp-none">{t(`backups.back.notCompared.${unknown}`)}</p>}
            </div>
          )}
          {comparable && picked !== null && (
            <>
              {asking === null && seen !== null && counted.length > 0 && (
                <ul className="bkp-counts">
                  {counted.map((k) => (
                    <li key={k}>
                      <button type="button" className="bkp-count" aria-pressed={only === k} onClick={() => setOnly((was) => (was === k ? null : k))}>
                        {isArea(k) ? t('backups.areaCount', { area: t(`backups.kinds.${k}`), count: seen.counts[k] ?? 0 }) : t(`backups.count.${k}.${seen.counts[k] === 1 ? 'one' : 'other'}`, { count: seen.counts[k] ?? 0 })}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {(seen?.notCompared ?? []).map((what) => (
                <p key={what} className="bkp-none">
                  {t(`backups.unseen.${what}`)}: {t('backups.unseen.how')}
                </p>
              ))}
              <SinceList reading={reading} phone={phone} only={asking === null && only !== null && counted.some((k) => k === only) ? only : null} onRetry={() => setRound((n) => n + 1)} />
            </>
          )}
        </>
      )}
      <Modal
        open={adding}
        onClose={() => setAdding(false)}
        title={t('backups.addFile')}
        closeLabel={t('data.restore.close')}
        footer={
          <>
            <button type="button" className="btn btn--secondary" disabled={busy || path.trim() === ''} onClick={() => void checkFile()}>
              {t('data.action.verify')}
            </button>
            <button type="button" className="btn btn--primary" disabled={busy || path.trim() === ''} onClick={() => void ask(null, path.trim())}>
              {t('backups.goBackDots')}
            </button>
          </>
        }
      >
        <Field label={t('backups.path')}>
          <input className="field" type="text" value={path} placeholder="~/.till/backups/…" onChange={(e) => (setPath(e.target.value), setFileSaid(null))} />
        </Field>
        {fileSaid !== null && (
          <p className="bkp-note" role="status">
            {fileSaid}
          </p>
        )}
        {error !== null && <ErrorBanner error={error} message={refusalSentence(t, error, refusalText)} />}
      </Modal>
      <Modal
        open={deleting !== null}
        role={ALERT_DIALOG}
        onClose={() => setDeletingId(null)}
        title={t(`backups.delete.title.${deleting?.kind === 'export' ? 'export' : 'backup'}`)}
        closeLabel={t('data.restore.close')}
        describedById={`${id}-delete`}
        footer={
          <>
            <button type="button" className="btn btn--secondary" onClick={() => setDeletingId(null)}>
              {t('backups.cancel')}
            </button>
            <button type="button" className="btn btn--danger" onClick={() => deleting !== null && void remove(deleting)}>
              {t('data.action.delete')}
            </button>
          </>
        }
      >
        <div id={`${id}-delete`}>
          {deleting !== null && <p>{t('backups.delete.what', { what: t(`data.kind.${deleting.kind}`), at: formatInstant(deleting.createdAt) })}</p>}
          {deleting !== null && deleteTexts(t, deleting.backupId === lastId ? { ...deleting, lastWayBack: true } : deleting).map((said) => <p key={said}>{said}</p>)}
        </div>
      </Modal>
    </section>
  );
}

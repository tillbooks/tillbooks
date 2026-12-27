/**
 * E03, Aufgaben (`/tasks`): the cross-entity due/overdue queue.
 *
 * WHY IT IS A ROUTE OF ITS OWN (spec §6, bar deliberately high): the queue's whole value is being
 * CROSS-entity. No existing surface (contacts, pipeline, documents) can host "everything due
 * today" without misfiling it under one module. Everything entity-scoped rides existing surfaces;
 * this screen is the one place the buckets meet.
 *
 * FOUR SECTIONS, one read. `tasks_list` answers every row WITH its bucket (derived in the engine
 * at query time, never cached), and the surface only groups. The title opens the task, Erledigen is the one visible row verb, and
 * Zurückstellen and Abbrechen sit behind the row overflow (K-21, D137); every one is a real button in
 * a sensible tab order, and status is the shared Status, glyph AND word (WCAG 2.2 AA).
 *
 * THE PERMISSION GATES HERE ARE A CONVENIENCE AND NOT THE ENFORCEMENT (the standing Studio rule):
 * `whoami` is the one source, it fails open, and the engine is the real gate. Erledigen stays enabled
 * for the ASSIGNEE even without `tasks.write`, because the engine's completion rule is
 * "tasks.write OR assignee" and pre-disabling the very allowance the engine makes would be the
 * Studio inventing a stricter policy than the product has.
 *
 * ## BUILT ON THE SHARED UI PRIMITIVES (D118 B2)
 *
 * The page header and its right-aligned controls (the saved-view picker and the primary create
 * action) are the shared `SurfaceHeader`. Create and edit both run through the shared `DetailDrawer`,
 * which adds the focus trap, Escape and scrim the old inline forms lacked, and stops the editor from
 * shoving the whole queue down the page. What stays deliberately bespoke is the ARCHETYPE: this is a
 * card queue, not a columnar ledger, so `DataTable` does not fit (see the report), and the four
 * bucket sections keep their own `<h2>`-headed `<ul>` of elevated row panels. Erledigen and the one-field
 * snooze form stay inline as queue quick-actions, where the work finishes. No `Provenance`/`ConsequenceLine`: a task has no engine consequence sentence and no
 * provenance line to show here.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { usePageParams } from '../../lib/addressState';
import { useClient } from '../../lib/client-context';
import { useKept, useKeptForm } from '../../lib/useKeptForm';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatDate } from '../../i18n';
import { DateField } from '../../components/DateField';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton } from '../../components/states';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { OverflowMenu } from '../../components/OverflowMenu';
import { Field } from '../../components/Field';
import { Status, type StatusKind } from '../../components/Status';
import { Select } from '../../components/Select';
import { ActionFeedback } from '../../components/ActionFeedback';
import { DetailDrawer } from '../../components/DetailDrawer';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { RecurrenceField } from './RecurrenceField';
import { draftOf, samePerson, taskErrorText, taskPatch, toInstant, useTaskPeople, type TaskDraft } from './taskFields';
import './Tasks.css';

/** A fresh key per write, so a retry after a transport failure is a retry and not a second write. */
const newKey = () => crypto.randomUUID();

export interface TaskItem {
  id: string;
  title: string;
  notes: string | null;
  assigneeUserId: string;
  dueAt: string | null;
  reminderAt: string | null;
  snoozedUntil: string | null;
  status: string;
  entityKind: string | null;
  entityId: string | null;
  recurrenceRule: string | null;
  bucket: string;
}

/** Read the engine's list payload defensively: a shape this surface cannot read is a failed READ. */
function parseTasks(body: unknown): TaskItem[] | null {
  if (body === null || typeof body !== 'object') return null;
  const tasks = (body as { tasks?: unknown }).tasks;
  if (!Array.isArray(tasks)) return null;
  const items: TaskItem[] = [];
  for (const raw of tasks) {
    if (raw === null || typeof raw !== 'object') return null;
    const t = raw as Record<string, unknown>;
    if (typeof t.id !== 'string' || typeof t.title !== 'string' || typeof t.bucket !== 'string') return null;
    items.push({
      id: t.id,
      title: t.title,
      notes: typeof t.notes === 'string' ? t.notes : null,
      assigneeUserId: typeof t.assigneeUserId === 'string' ? t.assigneeUserId : '',
      dueAt: typeof t.dueAt === 'string' ? t.dueAt : null,
      reminderAt: typeof t.reminderAt === 'string' ? t.reminderAt : null,
      snoozedUntil: typeof t.snoozedUntil === 'string' ? t.snoozedUntil : null,
      status: typeof t.status === 'string' ? t.status : 'open',
      entityKind: typeof t.entityKind === 'string' ? t.entityKind : null,
      entityId: typeof t.entityId === 'string' ? t.entityId : null,
      recurrenceRule: typeof t.recurrenceRule === 'string' ? t.recurrenceRule : null,
      bucket: t.bucket,
    });
  }
  return items;
}

interface SavedView {
  id: string;
  name: string;
}

function parseViews(body: unknown): SavedView[] {
  const views = (body as { savedViews?: unknown })?.savedViews;
  if (!Array.isArray(views)) return [];
  return views
    .filter((v): v is { viewId?: string; id?: string; name: string } => v !== null && typeof v === 'object' && typeof (v as { name?: unknown }).name === 'string')
    .map((v) => ({ id: (v.viewId ?? v.id ?? '') as string, name: v.name }))
    .filter((v) => v.id !== '');
}

/** K-22: the task state as the shared Status, a drawn glyph plus the word, never a dingbat. */
const STATUS_KIND: Record<string, StatusKind> = { open: 'neutral', doing: 'pending', done: 'success', cancelled: 'inactive' };

const BUCKETS = ['overdue', 'today', 'upcoming', 'done'] as const;

const EMPTY_DRAFT: TaskDraft = { title: '', assigneeUserId: '', dueAt: '', reminderAt: '', recurrenceRule: '' };

/** The editor drawer is either creating a new task or editing one by id; closed is `null`. */
type Editor = { mode: 'create' } | { mode: 'edit'; taskId: string; title: string; before: TaskDraft };

export function Tasks() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can, whoami } = useCapabilities();
  const people = useTaskPeople(workspaceId, whoami?.actor);
  const [params, setParams] = usePageParams();

  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [views, setViews] = useState<SavedView[]>([]);
  const [viewId, setViewId] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  // The new task and the edit of a stored one hold their own fields: only the new one is kept.
  const kept = useKeptForm(workspaceId, 'tasks.new', { onAct: () => setWriteError(null) });
  const [newDraft, setNewDraft] = useKept<TaskDraft>(kept, 'draft', EMPTY_DRAFT);
  const [editDraft, setEditDraft] = useState<TaskDraft>(EMPTY_DRAFT);
  const [snoozingId, setSnoozingId] = useState<string | null>(null);
  const [snoozeUntil, setSnoozeUntil] = useState('');

  const canWrite = can(CAP.tasksWrite);
  /** The seat a new task is for until the person picks somebody else. */
  const me = whoami?.actor ?? 'studio';

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(false);
    setDenied(false);
    const [listed, savedViews] = await Promise.all([
      client.call('tasks_list', { workspaceId, ...(viewId === '' ? {} : { savedViewId: viewId }) }),
      client.call('list_saved_views', { workspaceId, entityKind: 'task' }),
    ]);
    if (isErr(listed.body)) {
      if (listed.body.error === 'permission_denied' || listed.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }
    const parsed = parseTasks(listed.body);
    if (parsed === null) {
      setFailed(true);
      setLoading(false);
      return;
    }
    setTasks(parsed);
    // The picker degrades honestly: a refused view read leaves the picker empty, the queue intact.
    if (!isErr(savedViews.body)) setViews(parseViews(savedViews.body));
    setLoading(false);
  }, [client, workspaceId, viewId]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Run a write, surface the engine's own refusal, and re-read on success. */
  const write = useCallback(
    async (action: string, input: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
      if (workspaceId === null) return null;
      setWriteError(null);
      const response = await client.call(action, { workspaceId, ...input });
      if (isErr(response.body)) {
        setWriteError(response.body);
        return null;
      }
      await load();
      return response.body as unknown as Record<string, unknown>;
    },
    [client, workspaceId, load],
  );

  /** Open the drawer for a new task, with what was typed before. */
  const openCreate = useCallback(() => {
    setWriteError(null);
    setEditor({ mode: 'create' });
  }, []);

  /** Open the drawer to edit a task, seeding the form from the row. */
  const openEdit = useCallback((task: TaskItem) => {
    setWriteError(null);
    const before = draftOf(task);
    setEditDraft(before);
    setEditor({ mode: 'edit', taskId: task.id, title: task.title, before });
  }, []);

  const closeEditor = useCallback(() => setEditor(null), []);

  /**
   * `?focus=<taskId>` (a line of Pendenzen, a search hit, the Übersicht card) opens THAT task: its row comes into view,
   * marked, with the editor over it where this person may edit it. The link is used up once it has been followed, so a
   * reload shows the queue and the same link opens the task again. A task the list in hand does not hold (a view leaves
   * it out, or it is newer than the list) is looked for once in the whole queue before the page calls it gone.
   */
  const focusId = params.get('focus');
  const [markedId, setMarkedId] = useState<string | null>(null);
  const markedRow = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    if (focusId === null || workspaceId === null || loading || failed) return;
    const show = (task: TaskItem) => {
      setMarkedId(task.id);
      if (task.status === 'open' || task.status === 'doing') openEdit(task);
    };
    const task = tasks.find((row) => row.id === focusId);
    if (task !== undefined) show(task);
    else {
      void client.call('tasks_list', { workspaceId }).then(({ body }) => {
        if (isErr(body)) return setWriteError(body);
        const all = parseTasks(body) ?? [];
        const found = all.find((row) => row.id === focusId);
        if (found === undefined) return setNotice(t('tasks.gone'));
        setTasks(all);
        setViewId('');
        return show(found);
      });
    }
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('focus');
      return next;
    }, { replace: true });
  }, [focusId, workspaceId, loading, failed, tasks, client, t, openEdit, setParams]);
  useEffect(() => {
    if (markedId !== null) markedRow.current?.scrollIntoView?.({ block: 'center' });
  }, [markedId]);

  const create = useCallback(async () => {
    const body = await write('tasks_create', {
      idempotencyKey: kept.key(),
      title: newDraft.title,
      assigneeUserId: newDraft.assigneeUserId === '' ? me : newDraft.assigneeUserId,
      ...(newDraft.dueAt === '' ? {} : { dueAt: newDraft.dueAt }),
      ...(toInstant(newDraft.reminderAt) === undefined ? {} : { reminderAt: toInstant(newDraft.reminderAt) }),
      ...(newDraft.recurrenceRule === '' ? {} : { recurrenceRule: newDraft.recurrenceRule }),
    });
    if (body !== null) setEditor(null);
  }, [write, newDraft, me, kept]);

  const saveEdit = useCallback(
    async (taskId: string, before: TaskDraft) => {
      const patch = taskPatch(before, editDraft);
      if (Object.keys(patch).length === 0 || (await write('tasks_update', { taskId, patch, idempotencyKey: newKey() })) !== null) setEditor(null);
    },
    [write, editDraft],
  );

  const complete = useCallback(
    async (task: TaskItem) => {
      // A contact-linked completion logs itself onto the OP5 timeline (US-E03.2): the queue is
      // where work finishes, and the relationship memory should say so without a second step.
      const body = await write('tasks_complete', {
        taskId: task.id,
        ...(task.entityKind === 'contact' ? { logActivity: true } : {}),
        idempotencyKey: newKey(),
      });
      if (body !== null && body.seriesEnded === true) setNotice(t('tasks.recurring.series_ended'));
    },
    [write, t],
  );

  const snooze = useCallback(
    async (taskId: string) => {
      const until = toInstant(snoozeUntil);
      if (until === undefined) return;
      const body = await write('tasks_snooze', { taskId, until, idempotencyKey: newKey() });
      if (body !== null) {
        setSnoozingId(null);
        setSnoozeUntil('');
      }
    },
    [write, snoozeUntil],
  );

  if (workspaceId === null) return <NoWorkspaceState />;
  if (denied) return <PermissionDenied body={t('tasks.error.permissionDenied.read')} />;

  const editorFields = (value: TaskDraft, onChange: (next: TaskDraft) => void, idPrefix: string) => (
    <div className="form-stack">
      <Field label={t('tasks.field.title')} size="full">
        <input
          className="field"
          id={`${idPrefix}-title`}
          type="text"
          value={value.title}
          onChange={(e) => onChange({ ...value, title: e.target.value })}
          required
        />
      </Field>
      <Field label={t('tasks.field.assignee')} {...(people.denied ? { info: t('tasks.assignee.needsRight', { right: t('capability.read_members') }) } : {})}>
        <Select
          id={`${idPrefix}-assignee`}
          value={value.assigneeUserId === '' ? me : value.assigneeUserId}
          onChange={(assigneeUserId) => onChange({ ...value, assigneeUserId })}
          options={people.options(value.assigneeUserId === '' ? me : value.assigneeUserId, me)}
        />
      </Field>
      <div className="form-line">
        <Field label={t('tasks.field.due')} size="date">
          <DateField draft id={`${idPrefix}-due`} value={value.dueAt || null} onChange={(iso) => onChange({ ...value, dueAt: iso ?? '' })} />
        </Field>
        <Field label={t('tasks.field.reminder')} size="name">
          <input
            className="field"
            id={`${idPrefix}-reminder`}
            type="datetime-local"
            value={value.reminderAt}
            onChange={(e) => onChange({ ...value, reminderAt: e.target.value })}
          />
        </Field>
      </div>
      <RecurrenceField id={`${idPrefix}-recurrence`} value={value.recurrenceRule} onChange={(recurrenceRule) => onChange({ ...value, recurrenceRule })} />
    </div>
  );

  const section = (bucket: (typeof BUCKETS)[number]) => {
    const rows = tasks.filter((task) => task.bucket === bucket);
    return (
      <section key={bucket} className={`tasks-section tasks-section--${bucket}`} aria-labelledby={`tasks-h-${bucket}`}>
        <h2 id={`tasks-h-${bucket}`} className="tasks-section-title">
          {t(`tasks.bucket.${bucket}`)}
          <span className="tasks-count">{rows.length}</span>
          {rows.length === 0 && (
            // The count says it to the eye (no (i) on a page, round 2412-3); a reader hears the words.
            <span className="visually-hidden">{t(`tasks.section.empty.${bucket}`)}</span>
          )}
        </h2>
        {rows.length === 0 ? null : (
          <ul className="tasks-rows">
            {rows.map((task) => {
              const live = task.status === 'open' || task.status === 'doing';
              const mayComplete = canWrite || whoami === null || samePerson(whoami.actor, task.assigneeUserId);
              return (
                <li
                  key={task.id}
                  className={task.id === markedId ? 'tasks-row tasks-row--marked' : 'tasks-row'}
                  {...(task.id === markedId ? { ref: markedRow, 'aria-current': true as const } : {})}
                >
                  <div className="tasks-row-main">
                    <Status
                      kind={STATUS_KIND[task.status] ?? 'neutral'}
                      label={t(`tasks.status.${task.status}`)}
                      className="tasks-status"
                    />
                    {/* K-12: the title opens the task (ink 500); with no write right it is plain text. */}
                    {canWrite && live ? (
                      <button
                        type="button"
                        className="tasks-row-title tasks-row-open"
                        aria-label={`${t('tasks.action.edit')}: ${task.title}`}
                        onClick={() => openEdit(task)}
                      >
                        {task.title}
                      </button>
                    ) : (
                      <span className="tasks-row-title">{task.title}</span>
                    )}
                    {/* K-22: a quiet word, never a pill with a cycle dingbat. */}
                    {task.recurrenceRule !== null && <span className="tasks-note">{t('tasks.recurring.badge')}</span>}
                    <span className="tasks-meta">
                      {task.dueAt !== null && <span>{t('tasks.field.due')}: {formatDate(task.dueAt.slice(0, 10))}</span>}
                      {task.reminderAt !== null && (
                        <span>
                          {t('tasks.field.reminder')}: {formatDate(task.reminderAt.slice(0, 10))}
                          {task.snoozedUntil !== null && ` (${t('tasks.snoozed', { until: formatDate(task.snoozedUntil.slice(0, 10)) })})`}
                        </span>
                      )}
                      {/* K-38: the seat by name, never the raw user id. */}
                      <span>{t('tasks.field.assignee')}: {people.nameOf(task.assigneeUserId)}</span>
                    </span>
                  </div>
                  {live && (
                    <div className="tasks-row-actions">
                      {/* K-21: completing is the row's one visible verb; the rest sit behind ONE
                          overflow, Abbrechen last as danger. */}
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        disabled={!mayComplete}
                        aria-label={`${t('tasks.action.complete')}: ${task.title}`}
                        onClick={() => void complete(task)}
                      >
                        {t('tasks.action.complete')}
                      </button>
                      {canWrite && (
                        <OverflowMenu
                          quiet
                          label={t('tasks.rowActions', { title: task.title })}
                          items={[
                            ...(task.reminderAt !== null
                              ? [
                                  {
                                    key: 'snooze',
                                    label: t('tasks.action.snooze'),
                                    onSelect: () => {
                                      setSnoozingId(snoozingId === task.id ? null : task.id);
                                      setSnoozeUntil('');
                                    },
                                  },
                                ]
                              : []),
                            {
                              key: 'cancel',
                              label: t('tasks.action.cancel'),
                              danger: true,
                              onSelect: () => void write('tasks_cancel', { taskId: task.id, idempotencyKey: newKey() }),
                            },
                          ]}
                        />
                      )}
                    </div>
                  )}
                  {snoozingId === task.id && (
                    <form
                      className="tasks-editor"
                      aria-label={t('tasks.snooze.label', { title: task.title })}
                      onSubmit={(e) => {
                        e.preventDefault();
                        void snooze(task.id);
                      }}
                    >
                      <Field label={t('tasks.snooze.until')} size="name">
                        <input className="field" type="datetime-local" value={snoozeUntil} onChange={(e) => setSnoozeUntil(e.target.value)} required />
                      </Field>
                      <div className="form-actions tasks-editor-actions">
                        <button type="submit" className="btn btn--secondary btn--sm">
                          {t('tasks.action.snooze')}
                        </button>
                        <button type="button" className="btn btn--ghost btn--sm" onClick={() => setSnoozingId(null)}>
                          {t('tasks.editor.discard')}
                        </button>
                      </div>
                    </form>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    );
  };

  const headerActions = (
    <>
      {views.length > 0 && (
        <div className="tasks-view-picker">
          <Select
            value={viewId}
            onChange={(val) => setViewId(val)}
            options={[
              { value: '', label: t('tasks.view.all') },
              ...views.map((view) => ({ value: view.id, label: view.name })),
            ]}
            ariaLabel={t('tasks.view.label')}
          />
        </div>
      )}
      {canWrite && (
        <button type="button" className="btn btn--primary" onClick={openCreate}>
          {t('tasks.action.create')}
        </button>
      )}
    </>
  );

  return (
    <section className="tasks" aria-labelledby="tasks-title">
      <SurfaceHeader
        title={t('tasks.route.title')}
        titleId="tasks-title"
        count={loading || failed ? undefined : tasks.length}
        help={<SurfaceHelp surface="Tasks" />}
        actions={headerActions}
      />

      {notice !== null && (
        <ActionFeedback
          tone="info"
          message={notice}
          onDismiss={() => setNotice(null)}
          dismissLabel={t('tasks.notice.dismiss')}
        />
      )}
      {/* The write error rides the surface for the inline quick-actions (complete, snooze, cancel);
          while the editor drawer is open it shows INSIDE the drawer instead, above the fields. */}
      {writeError !== null && editor === null && <ErrorBanner message={taskErrorText(t, writeError)} />}
      {failed && <ErrorBanner context="read" message={t('tasks.error.transport')} onRetry={() => void load()} />}

      {loading ? (
        <Skeleton rows={4} height={56} labelKey="tasks.loading" />
      ) : failed ? null : tasks.length === 0 ? (
        <EmptyState
          title={t('tasks.empty')}
          hint={t('tasks.emptyHint')}
          {...(canWrite ? { action: { label: t('tasks.action.create'), onClick: openCreate } } : {})}
        />
      ) : (
        BUCKETS.map((bucket) => section(bucket))
      )}

      {editor !== null && canWrite && (
        <DetailDrawer
          open
          onClose={closeEditor}
          title={editor.mode === 'create' ? t('tasks.editor.createTitle') : t('tasks.editor.label', { title: editor.title })}
          closeLabel={t('tasks.editor.close')}
          {...(editor.mode === 'create' ? { kept } : {})}
          footer={
            <>
              {/* D257: brass is for what posts or issues; a task books nothing, so its save is edged ink. */}
              <button type="button" className="btn btn--ghost" onClick={() => { if (editor.mode === 'create') kept.discard(); closeEditor(); }}>
                {t('tasks.editor.discard')}
              </button>
              <button
                type="button"
                className="btn btn--secondary"
                onClick={() => {
                  if (editor.mode === 'create') void create();
                  else void saveEdit(editor.taskId, editor.before);
                }}
              >
                {t('tasks.editor.save')}
              </button>
            </>
          }
        >
          {writeError !== null && <ErrorBanner message={taskErrorText(t, writeError)} />}
          {editor.mode === 'create' ? editorFields(newDraft, setNewDraft, 'create') : editorFields(editDraft, setEditDraft, `edit-${editor.taskId}`)}
        </DetailDrawer>
      )}
    </section>
  );
}
export default Tasks;

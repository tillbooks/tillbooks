/**
 * What the line of the agent's rights reads and writes (G04 item 18). Every switch is one call at once: on through
 * `apply_restored_agent_powers`, back through the verb of the right's own kind. A right taken back or left off is opened again
 * (`reopen_restored_agent_powers`), so it stands in the list as before.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { isPlain, isTold, keyOf, RIGHT_KINDS, valueOf, type Rhythm, type Right, type RightKind, type RightValue, type Row } from '../../components/AgentRights';
import { CAP, useCan } from '../../lib/capabilities';
import { isErr, type Err } from '../../lib/client';
import { useClient } from '../../lib/client-context';
import { saveEnd } from '../../lib/keptEntry';
import { announceAttentionChanged } from './attentionSummary';

/** The rights that open the kinds; who holds them all reads the whole list. */
const READ_RIGHTS = ['read_master_data', 'read_sales', 'manage_agent_dial', 'read_automations'];
const NO_ROWS: readonly Row[] = [];

let made = 0;
const newKey = (): string => `rights-${Date.now()}-${(made += 1)}`;

/** A right on this page: `open` while the engine's list still has it. */
type Held = Row & { readonly open: boolean };
type Applied = { index: number } & ({ ok: true; as: string } | { ok: false; refusal: Err });
interface Member {
  readonly displayName: string | null;
  readonly email: string | null;
  readonly role: string;
  readonly status: string;
}

export type Loaded = { readonly state: 'reading' } | { readonly state: 'failed'; readonly error: Err } | { readonly state: 'ready' };

const held = (right: Right): Held => ({ right, on: false, open: true, ...(right.refused === undefined ? {} : { refusal: { ok: false, ...right.refused } as Err }) });

/** The entry that switches `row` on: the row of the list by its id, anything else by its name with all it needs. */
function choiceOf(row: Held, typed: RightValue | undefined): Record<string, unknown> {
  const { right } = row;
  // A row opened again still shows the value it was given here.
  const value = typed ?? row.value;
  if (row.open && right.id !== undefined) return { id: right.id, ...(value === undefined ? {} : { value: right.kind === 'schedule' ? { every: (value as Rhythm).every } : value }) };
  const full = value ?? valueOf(row);
  if (right.kind !== 'schedule') return { kind: right.kind, ref: right.ref, ...(full === undefined ? {} : { value: full }) };
  const { vorlageId, mode: _mode, ...was } = (right.switchOn?.input ?? {}) as Record<string, unknown>;
  return { kind: 'schedule', ref: vorlageId ?? right.ref, value: { ...was, ...(full as Rhythm) } };
}

/**
 * `afresh`: the line was mounted anew after a doubt, so it claims nothing until its list is read. `onDoubt`: an act has ended
 * and nobody knows what it did; the line has to be mounted anew (`docs/planning/design/lost-answer-rights-paper.md`).
 */
export function useAgentRights(workspaceId: string, open: boolean, afresh: boolean, onDoubt: () => void) {
  const client = useClient();
  const mayLeave = useCan(CAP.manageSettings);
  const mayReadMembers = useCan('read_members');
  const [loaded, setLoaded] = useState<Loaded>({ state: 'reading' });
  const [rows, setRows] = useState<readonly Held[]>([]);
  const [hidden, setHidden] = useState(0);
  const [offers, setOffers] = useState<readonly Right[]>([]);
  const [more, setMore] = useState(0);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [members, setMembers] = useState<{ name: string; rights: readonly string[] }[]>([]);
  /** Left off on this page; the rows are kept for «Rückgängig». */
  const [leaving, setLeaving] = useState<ReadonlySet<string>>(new Set());
  const now = useRef(rows);
  now.current = rows;
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const call = useCallback(async (verb: string, input: Record<string, unknown>) => (await client.call(verb, { workspaceId, ...input })).body, [client, workspaceId]);

  /** `asking`: an answer was lost and the call is out again; nothing is counted. `doubt`: no right is shown and nothing can be taken back. */
  const [standing, setStanding] = useState<'known' | 'asking' | 'doubt'>('known');
  const doubt = useRef(false);
  const running = useRef(0);
  const waiting = useRef<(() => void)[]>([]);
  /**
   * A write, asked until the engine has answered it: once more by itself, then on a person's press. Under its key the engine
   * tells what the first call did and does nothing twice. A refusal of a later call says nothing about the first one.
   */
  const write = useCallback(
    async (verb: string, input: Record<string, unknown>): Promise<Awaited<ReturnType<typeof client.call>>['body']> => {
      for (let tries = 1; ; tries += 1) {
        const answer = await client.call(verb, { workspaceId, ...input });
        const lost = saveEnd(answer) === 'lost';
        if (tries > 1 && (lost || isErr(answer.body))) {
          doubt.current = true;
          setStanding('doubt');
        }
        if (!lost) return answer.body;
        if (tries === 1) setStanding((was) => (was === 'known' ? 'asking' : was));
        else await new Promise<void>((again) => waiting.current.push(again));
      }
    },
    [client, workspaceId],
  );
  /** One act of a person, of one or more writes. What an act in doubt would say is never said: the line begins anew once the last one has ended. */
  const act = async <T,>(run: () => Promise<T>): Promise<T> => {
    // In doubt nothing new starts, an old «Rückgängig» by key included.
    if (doubt.current) return new Promise<never>(() => undefined);
    running.current += 1;
    const outcome = await run();
    running.current -= 1;
    const last = running.current === 0;
    if (!doubt.current) {
      if (last) setStanding('known');
      return outcome;
    }
    if (last && live.current) onDoubt();
    return new Promise<never>(() => undefined);
  };

  const load = useCallback(async () => {
    const body = await call('list_restored_agent_powers', {});
    if (!live.current) return;
    if (isErr(body)) return setLoaded({ state: 'failed', error: body });
    const { powers, notShown = 0 } = body as unknown as { powers: Right[]; notShown?: number };
    // What was switched here stays where it was pressed until the page is left, and so does a refused right with its
    // sentence and its way out; the rest is as the engine says.
    setRows((was) => [
      ...was.filter((r) => powers.some((p) => keyOf(p) === keyOf(r.right)) || r.on || !r.open || r.refusal !== undefined).map((r) => {
        const told = powers.find((p) => keyOf(p) === keyOf(r.right));
        if (told !== undefined) return { ...held(told), ...(r.refusal === undefined ? {} : { refusal: r.refusal }) };
        // Refused and gone from the engine's list: it was decided elsewhere. The row says so and offers nothing to press.
        return r.open && !r.on && r.refusal !== undefined ? { ...r, open: false, closed: true as const } : r;
      }),
      ...powers.filter((p) => !was.some((r) => keyOf(r.right) === keyOf(p))).map(held),
    ]);
    setHidden(notShown);
    setLoaded({ state: 'ready' });
  }, [call]);

  useEffect(() => {
    if ((open || afresh) && loaded.state === 'reading') void load();
  }, [open, afresh, loaded.state, load]);

  const locked = rows.some((r) => r.right.missingRight !== undefined) || hidden > 0;
  // What could be added, once the list stands; a person who lacks a right is offered nothing.
  const ready = loaded.state === 'ready';
  useEffect(() => {
    if (!ready || locked) return;
    let mine = true;
    void Promise.all(RIGHT_KINDS.map((addable) => call('list_restored_agent_powers', { addable, limit: 200 }))).then((bodies) => {
      if (!mine) return;
      const answers = bodies.filter((b) => !isErr(b)) as unknown as { addable?: Right[]; more?: number }[];
      setOffers(answers.flatMap((a) => a.addable ?? []));
      setMore(answers.reduce((n, a) => n + (a.more ?? 0), 0));
    });
    return () => {
      mine = false;
    };
  }, [ready, locked, call]);
  useEffect(() => {
    if (!ready || !locked || !mayReadMembers) return;
    let mine = true;
    void Promise.all([call('list_members', {}), call('list_roles', {})]).then(([people, roles]) => {
      if (!mine || isErr(people) || isErr(roles)) return;
      const rightsOf = new Map((roles as unknown as { roles: { id: string; capabilities: string[] }[] }).roles.map((r) => [r.id, r.capabilities]));
      const active = (people as unknown as { members: Member[] }).members.filter((m) => m.status === 'active');
      setMembers(active.flatMap((m) => ((m.displayName ?? m.email) === null ? [] : [{ name: (m.displayName ?? m.email) as string, rights: rightsOf.get(m.role) ?? [] }])));
    });
    return () => {
      mine = false;
    };
  }, [ready, locked, mayReadMembers, call]);

  const holders = useCallback((right: string) => members.filter((m) => m.rights.includes(right)).slice(0, 2).map((m) => m.name), [members]);
  const seers = useMemo(() => members.filter((m) => READ_RIGHTS.every((r) => m.rights.includes(r))).slice(0, 2).map((m) => m.name), [members]);

  const waitFor = (keys: readonly string[], on: boolean) =>
    setBusy((was) => {
      const next = new Set(was);
      for (const k of keys) {
        if (on) next.add(k);
        else next.delete(k);
      }
      return next;
    });
  const change = (key: string, next: Partial<Held>) => setRows((was) => was.map((r) => (keyOf(r.right) === key ? { ...r, ...next } : r)));

  /** Is this booking rule no longer among the live ones (replaced or removed since the list was read)? Unknown counts as no. */
  const ruleChanged = useCallback(
    async (standardId: string): Promise<boolean> => {
      const body = await call('list_bank_standards', { scope: 'bank' });
      if (isErr(body)) return false;
      const { standards } = body as unknown as { standards?: { id: string }[] };
      return Array.isArray(standards) && !standards.some((s) => s.id === standardId);
    },
    [call],
  );

  /** One press, one call; the engine answers right by right. Returns the keys that are on now, and the refusal of the whole call. */
  const give = useCallback(
    async (wanted: readonly { row: Held; value?: RightValue; inRow?: true }[]): Promise<{ on: string[]; refusal?: Err }> => {
      const keys = wanted.map((w) => keyOf(w.row.right));
      waitFor(keys, true);
      setLeaving((was) => new Set([...was].filter((k) => !keys.includes(k))));
      const on: string[] = [];
      let refusal: Err | undefined;
      let size = wanted.length;
      for (let from = 0; from < wanted.length; ) {
        const part = wanted.slice(from, from + size);
        const body = await write('apply_restored_agent_powers', { choices: part.map((w) => choiceOf(w.row, w.value)), idempotencyKey: newKey() });
        if (isErr(body)) {
          const max = Number((body as { max?: unknown }).max);
          if (body.error === 'batch_too_large' && max > 0 && max < size) {
            size = max;
            continue;
          }
          refusal = body;
          break;
        }
        for (const item of (body as unknown as { items: Applied[] }).items) {
          const w = part[item.index];
          if (w === undefined) continue;
          const key = keyOf(w.row.right);
          const value = w.value === undefined ? {} : { value: w.value };
          if (item.ok) {
            on.push(key);
            const next: Held = { right: w.row.right, on: true, open: false, ...(w.row.added === true ? { added: true as const } : {}), ...(w.row.value === undefined ? {} : { value: w.row.value }), ...value };
            setRows((was) => (was.some((r) => keyOf(r.right) === key) ? was.map((r) => (keyOf(r.right) === key ? next : r)) : [...was, next]));
          } else if (w.inRow !== true && (w.row.on || w.row.added === true)) refusal = item.refusal;
          else {
            change(key, { refusal: item.refusal });
            // Somebody else has decided meanwhile, or what the right stood for was changed: the list says how it stands, and
            // the row stays with its sentence. The engine's refusal names both; for a booking rule its own list tells them apart.
            if (item.refusal.error === 'restored_power_not_open') {
              void load();
              if (w.row.right.kind === 'autobook') void ruleChanged(w.row.right.ref).then((changed) => changed && live.current && change(key, { refusal: { ...item.refusal, error: 'rule_not_found' } }));
            }
          }
        }
        from += part.length;
      }
      waitFor(keys, false);
      announceAttentionChanged();
      return { on, ...(refusal === undefined ? {} : { refusal }) };
    },
    [write, load, ruleChanged],
  );

  /** Opens rows of the list again that are off; each has a new id then. Answers which are open and the first refusal. */
  const reopen = useCallback(
    async (ids: readonly string[]): Promise<{ opened: ReadonlySet<string>; listId?: ReadonlyMap<string, string>; refusal: Err | null }> => {
      if (ids.length === 0) return { opened: new Set(), refusal: null };
      const body = await write('reopen_restored_agent_powers', { ids, idempotencyKey: newKey() });
      announceAttentionChanged();
      if (isErr(body)) return { opened: new Set(), refusal: body };
      const { items } = body as unknown as { items: ({ id: string } & ({ ok: true; listId: string } | { ok: false; refusal: Err }))[] };
      const listId = new Map(items.flatMap((i) => (i.ok ? [[i.id, i.listId] as const] : [])));
      setRows((was) => was.map((r) => (r.right.id !== undefined && listId.has(r.right.id) ? { ...r, open: true, right: { ...r.right, id: listId.get(r.right.id) as string } } : r)));
      return { opened: new Set(listId.keys()), listId, refusal: items.flatMap((i) => (i.ok ? [] : [i.refusal]))[0] ?? null };
    },
    [write],
  );

  /** Takes one right back that was given here, as it stood before: through the verb of its own kind. */
  const switchOff = useCallback(
    async (row: Held, keep = false): Promise<Err | null> => {
      const { right } = row;
      const key = keyOf(right);
      const input = (right.switchOn?.input ?? {}) as Record<string, unknown>;
      const back = async (): Promise<Awaited<ReturnType<typeof call>>> => {
        const idempotencyKey = newKey();
        switch (right.kind) {
          case 'setting':
            return write('settings_set', { key: right.ref, value: right.now, idempotencyKey });
          case 'autobook':
            return write('revoke_rule_autobook', { standardId: right.ref, idempotencyKey });
          case 'dial':
            return write('set_agent_dial', { capability: right.ref, level: 'ask', idempotencyKey });
          case 'grounding':
            return write('update_contact', { contactId: right.ref, patch: { ledgerGroundingEnabled: false } });
          case 'automation':
            return write('disable_automation_rule', { ruleId: right.ref });
          case 'series':
            return write('update_recurring_schedule', { scheduleId: right.ref, patch: { autoIssue: false }, idempotencyKey });
          case 'schedule': {
            const vorlageId = String(input.vorlageId ?? right.ref);
            if (row.added === true && right.rhythm === undefined) {
              // It did not propose before either: the schedule itself goes again.
              const read = await call('vorlage_schedules', {});
              if (isErr(read)) return read;
              const mine = (read as unknown as { schedules: { scheduleId: string; liveVersionId: string | null; status: string }[] }).schedules.find((s) => s.liveVersionId === vorlageId && s.status === 'active');
              return mine === undefined ? read : write('clear_vorlage_schedule', { scheduleId: mine.scheduleId, idempotencyKey });
            }
            const was = row.added === true ? { ...right.rhythm, asks: Object.fromEntries((right.asks ?? []).flatMap((a) => (a.amountMinor === undefined ? [] : [[a.leg, a.amountMinor]]))) } : input;
            return write('set_vorlage_schedule', { ...was, vorlageId, mode: 'propose', idempotencyKey });
          }
        }
      };
      const body = await back();
      if (isErr(body)) return body;
      setRows((was) => (row.added === true && !keep ? was.filter((r) => keyOf(r.right) !== key) : was.map((r) => (keyOf(r.right) === key ? { right: r.right, on: false, open: false, ...(r.added === true ? { added: true as const } : {}), ...(r.value === undefined ? {} : { value: r.value }) } : r))));
      return null;
    },
    [call, write],
  );

  /** Takes rights back that were given here. Their rows stay where they are, off, and are opened again in the list, in one call. */
  const takeBack = useCallback(
    async (which: readonly Held[]): Promise<Err | null> => {
      const keys = which.map((r) => keyOf(r.right));
      waitFor(keys, true);
      const ids: string[] = [];
      let refusal: Err | null = null;
      for (const row of which) {
        const refused = await switchOff(row);
        if (refused !== null) refusal ??= refused;
        else if (row.added !== true && row.right.id !== undefined) ids.push(row.right.id);
      }
      // Without this right the switch is back all the same; the row is then given again by its name.
      if (mayLeave) {
        const { refusal: shut } = await reopen(ids);
        refusal ??= shut;
      }
      else announceAttentionChanged();
      waitFor(keys, false);
      return refusal;
    },
    [switchOff, reopen, mayLeave],
  );

  /**
   * Another value for a right that is on: the engine changes no limit that is in force, so the right is taken back and given
   * again with the new value, one act for the person. Where the second step is refused, the row ends off with the refusal in it,
   * never on with the old value.
   */
  const regive = useCallback(
    async (row: Held, value: RightValue): Promise<{ on: string[]; refusal?: Err }> => {
      const key = keyOf(row.right);
      // Only a right of the list can be opened again. Any other would have to earn it anew, so it is not taken back for a new limit.
      if (row.added === true || row.right.id === undefined || !mayLeave) return { on: [] };
      waitFor([key], true);
      const refused = await switchOff(row, true);
      if (refused !== null) {
        // Nothing was taken back: the right stands as it stood.
        waitFor([key], false);
        return { on: [], refusal: refused };
      }
      const id = (await reopen([row.right.id])).listId?.get(row.right.id);
      const next: Held = id === undefined ? { right: row.right, on: false, open: false } : { right: { ...row.right, id }, on: false, open: true };
      // The typed value stays in the row whatever the engine says to it.
      change(key, { value });
      return give([{ row: next, value, inRow: true }]);
    },
    [switchOff, reopen, give, mayLeave],
  );

  /** «Aus lassen»: the rows go once the engine has said so. Answers what opens the same rows again. */
  const leave = async (which: readonly Held[]): Promise<{ refusal: Err } | { undo: () => Promise<Err | null> }> => {
    const keys = which.map((r) => keyOf(r.right));
    const ids = which.flatMap((r) => (r.open && r.right.id !== undefined ? [r.right.id] : []));
    waitFor(keys, true);
    const body = ids.length === 0 ? null : await write('leave_restored_agent_powers_off', { ids, idempotencyKey: newKey() });
    waitFor(keys, false);
    if (body !== null && isErr(body)) return { refusal: body };
    // What somebody else had decided meanwhile is theirs, and is not opened again here.
    const left = body === null ? [] : (body as unknown as { leftOff: string[] }).leftOff;
    setLeaving((was) => new Set([...was, ...keys]));
    announceAttentionChanged();
    const undo = async (): Promise<Err | null> => {
      const { opened, refusal } = await reopen(left);
      if (left.length > 0 && opened.size === 0) return refusal;
      // One that cannot be opened (somebody has switched it on since) is no row of this list any more.
      const back = which.filter((r) => r.right.id === undefined || !left.includes(r.right.id) || opened.has(r.right.id)).map((r) => keyOf(r.right));
      setRows((was) => was.filter((r) => !keys.includes(keyOf(r.right)) || back.includes(keyOf(r.right))));
      setLeaving((was) => new Set([...was].filter((k) => !keys.includes(k))));
      return refusal;
    };
    return { undo };
  };

  const shown = useMemo(() => (leaving.size === 0 ? rows : rows.filter((r) => !leaving.has(keyOf(r.right)))), [rows, leaving]);
  return {
    loaded,
    retry: () => setLoaded({ state: 'reading' }),
    rows: ready ? shown : (NO_ROWS as readonly Held[]),
    hidden: ready ? hidden : 0,
    offers: locked ? [] : offers,
    more: locked ? 0 : more,
    busy,
    holders,
    seers,
    mayLeave,
    /** What stands is not known: no count, and no claim that all is allowed. */
    unsure: standing !== 'known' || (afresh && !ready),
    doubt: standing === 'doubt',
    askAgain: () => {
      for (const again of waiting.current.splice(0)) again();
    },
    /** Everything left to see was left off, or the list read anew holds nothing. */
    gone: ready && standing === 'known' && hidden === 0 && ((leaving.size > 0 && !shown.some((r) => !r.on && !isTold(r))) || (afresh && rows.length === 0)),
    give: (wanted: Parameters<typeof give>[0]) => act(() => give(wanted)),
    regive: (row: Held, value: RightValue) => act(() => regive(row, value)),
    takeBack: (which: readonly Held[]) => act(() => takeBack(which)),
    leave: async (which: readonly Held[]): ReturnType<typeof leave> => {
      const left = await act(() => leave(which));
      return 'refusal' in left ? left : { undo: () => act(left.undo) };
    },
    find: (key: string) => now.current.find((r) => keyOf(r.right) === key),
    ofKind: (kind: RightKind, on: boolean) => now.current.filter((r) => r.right.kind === kind && (on ? !r.on && isPlain(r) : r.on)),
  };
}

export type HeldRight = Held;

/**
 * The question in front of a restore: which of its rights the agent keeps. Nothing is written here; the answer goes along with
 * the restore, and what is not switched on is said as off, so nobody is asked twice.
 */
import { useI18n } from '../../i18n';
import { VOCABULARY } from '../icons';
import { useWidth } from '../workspace/useWidth';
import { isChanged, keyOf, type Right, type Rhythm, type RightValue, type Row } from './model';
import { RightRows } from './RightRows';

const DoneGlyph = VOCABULARY.done.glyph;

/** `verify_backup {agentPowers: true}`: what the restore of this file would do about the agent's rights. */
export interface RightsInBackup {
  readonly rule: 'off' | 'ask' | 'as_backup';
  readonly powers: readonly Right[];
  readonly addable: readonly Right[];
  readonly more: number;
}

/** One entry of `restore_backup {agentPowerChoices}`. */
export interface RightChoice {
  readonly kind: string;
  readonly ref: string;
  readonly on: boolean;
  readonly value?: unknown;
}

/** Every right as a person left it; a dial family never comes along, so there is nothing to say about it. */
export function choicesFor(rows: readonly Row[]): RightChoice[] {
  return rows
    .filter((r) => r.right.kind !== 'dial')
    .map((r) => {
      const { kind, ref } = r.right;
      if (!r.on) return { kind, ref, on: false };
      if (r.added === true) return { kind, ref, on: true, ...(r.value === undefined ? {} : { value: r.value }) };
      return { kind, ref, on: true, ...(isChanged(r) ? { value: kind === 'schedule' ? { every: (r.value as Rhythm).every } : r.value } : {}) };
    });
}

export function RightsQuestion({ workspaceId, rows, onRows, offers, more, today }: { workspaceId: string | null; rows: readonly Row[]; onRows: (rows: readonly Row[]) => void; offers: readonly Right[]; more: number; today: string }) {
  const { t } = useI18n();
  const [box, width] = useWidth();
  const open = rows.filter((r) => r.right.kind !== 'dial');
  const on = open.filter((r) => r.on).length;
  const set = (which: (r: Row) => boolean, change: Partial<Row>) => onRows(rows.flatMap((r) => (!which(r) ? [r] : r.added === true && change.on === false ? [] : [{ ...r, ...change }])));
  return (
    <section className="panel ar-card" aria-label={t('agentRights.title')} ref={box}>
      <div className="ar-head" data-phone={width > 0 && width < 560 ? '' : undefined}>
        <h3 className="ar-title">{t('agentRights.title')}</h3>
        <span className="ar-count t-num">{t('agentRights.onOf', { on, all: open.length })}</span>
        {open.length > 1 && on < open.length && (
          <span className="ar-acts">
            <button type="button" className="btn btn--secondary" onClick={() => set((r) => r.right.kind !== 'dial', { on: true })}>
              <DoneGlyph size={16} />
              {on > 0 ? t('agentRights.allowAll') : t('agentRights.allowMany', { count: open.length })}
            </button>
          </span>
        )}
      </div>
      <RightRows
        workspaceId={workspaceId}
        rows={rows}
        mode="question"
        today={today}
        offers={offers}
        more={more}
        onSwitch={(key, next) => set((r) => keyOf(r.right) === key, { on: next })}
        onValue={(key, value: RightValue) => set((r) => keyOf(r.right) === key, { value, on: true })}
        onKind={(kind, next) => set((r) => r.right.kind === kind, { on: next })}
        onAdd={(right, value) => onRows([...rows, { right, on: true, added: true, ...(value === undefined ? {} : { value }) }])}
      />
    </section>
  );
}

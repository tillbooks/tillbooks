/**
 * One planned purchase, opened: its fields, what it costs, and how it ends (the pick of 26.12.2026, P1 to P7 of the build
 * sheet). The same in all three views, and for a new plan. A field is stored when it is left; there is no save button.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

import { useT } from '../../i18n';
import { useCalendarFormat } from '../../lib/format';
import { parseAmountMinor } from '../../lib/decimalInput';
import { CopyButton } from '../../components/CopyButton';
import { DateField } from '../../components/DateField';
import { FloatingCard } from '../../components/FloatingCard';
import { OverflowMenu } from '../../components/OverflowMenu';
import { Select } from '../../components/Select';
import { TaxCodeCombobox, type TaxCodeLike } from '../../components/TaxCodeCombobox';
import { refusalText } from '../../components/states/refusalText';
import { ChevronDownGlyph, StatusWarnGlyph } from '../../components/icons';
import { LockGlyph } from '../../components/states/glyphs';
import { complete, fieldsOf, figure, laterDay, type Plan, type PlanPatch } from './assetPlans';
import { NEW, type PlanDesk } from './usePlanDesk';

/** From here on the assets of a category are searched, not listed. */
const LISTED = 8;

export interface PlanAsset {
  id: string;
  number: string;
  name: string;
  categoryId: string;
  acquisitionDate: string | null;
}

export interface PlanBodyProps {
  desk: PlanDesk;
  /** Null: the plan being written down. */
  plan: Plan | null;
  codes: readonly TaxCodeLike[];
  assets: readonly PlanAsset[];
  canWrite: boolean;
  /** Who gives the right to plan, for a person without it; null when that cannot be read. */
  grantedBy: string | null;
}

type Read<V> = { ok: true; value: V } | { ok: false; words: string };

function TypedField<V>({ label, value, placeholder, read, onStore, numeric = false, wide = false, disabled, autoFocus = false }: { label: string; value: string; placeholder?: string; read: (text: string) => Read<V>; onStore: (value: V) => void; numeric?: boolean; wide?: boolean; disabled: boolean; autoFocus?: boolean }) {
  const id = useId();
  // What is typed and not yet stored; null shows what the book has (or what it did not take).
  const [typed, setTyped] = useState<string | null>(null);
  const [wrong, setWrong] = useState<string | null>(null);
  const leave = () => {
    if (typed === null) return;
    if (typed.trim() === value) {
      setTyped(null);
      setWrong(null);
      return;
    }
    const got = read(typed.trim());
    if (!got.ok) {
      setWrong(got.words);
      return;
    }
    setTyped(null);
    setWrong(null);
    onStore(got.value);
  };
  // The view can go while the cursor still stands here (the way back, a link): what is typed is left with it.
  const last = useRef(leave);
  last.current = leave;
  useEffect(() => () => last.current(), []);
  return (
    <div className={`fa-pl-field${wide ? ' fa-pl-field--wide' : ''}`}>
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className={`field${numeric ? ' t-num' : ''}`}
        value={typed ?? value}
        disabled={disabled}
        // eslint-disable-next-line jsx-a11y/no-autofocus
        autoFocus={autoFocus}
        {...(placeholder === undefined ? {} : { placeholder })}
        {...(numeric ? { inputMode: 'decimal' as const } : {})}
        aria-invalid={wrong !== null}
        {...(wrong === null ? {} : { 'aria-describedby': `${id}-wrong` })}
        onChange={(e) => setTyped(e.target.value)}
        onBlur={(e) => {
          // Another window in front: the cursor is still here.
          if (document.activeElement !== e.currentTarget) leave();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          else if (e.key === 'Escape' && typed !== null) {
            e.stopPropagation();
            setTyped(null);
            setWrong(null);
          }
        }}
      />
      {wrong !== null && (
        <span className="field-error" id={`${id}-wrong`} role="alert">
          {wrong}
        </span>
      )}
    </div>
  );
}

/** «Ist gekauft»: which asset it became. */
function Bought({ assets, onPick }: { assets: readonly PlanAsset[]; onPick: (asset: PlanAsset | null) => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const anchor = useRef<HTMLButtonElement | null>(null);
  const card = useRef<HTMLDivElement | null>(null);
  const words = (
    <>
      {t('assets.plan.bought')}
      <span className="fa-pl-down" aria-hidden="true">
        <ChevronDownGlyph size={16} />
      </span>
    </>
  );
  if (assets.length <= LISTED) {
    return (
      <OverflowMenu
        label={t('assets.plan.bought')}
        triggerLabel={words}
        triggerClassName="btn btn--secondary"
        items={[...assets.map((a) => ({ key: a.id, label: `${a.number} ${a.name}`, onSelect: () => onPick(a) })), { key: 'none', label: t('assets.plan.boughtNoAsset'), onSelect: () => onPick(null) }]}
      />
    );
  }
  const wanted = search.trim().toLowerCase();
  const hits = assets.filter((a) => `${a.number} ${a.name}`.toLowerCase().includes(wanted)).slice(0, LISTED);
  const pick = (a: PlanAsset | null) => {
    setOpen(false);
    onPick(a);
  };
  return (
    <>
      <button ref={anchor} type="button" className="btn btn--secondary" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {words}
      </button>
      <FloatingCard open={open} anchorRef={anchor} cardRef={card} align="start" estimate={380} dialog onDismiss={() => setOpen(false)} className="fa-pl-pick" aria-label={t('assets.plan.bought')}>
        {/* eslint-disable-next-line jsx-a11y/no-autofocus */}
        <input className="field" autoFocus value={search} aria-label={t('assets.plan.searchAsset')} placeholder={t('assets.plan.searchAsset')} onChange={(e) => setSearch(e.target.value)} />
        {hits.map((a) => (
          <button key={a.id} type="button" className="btn btn--sm btn--secondary btn--menu" onClick={() => pick(a)}>
            {a.number} {a.name}
          </button>
        ))}
        <button type="button" className="btn btn--sm btn--secondary btn--menu" onClick={() => pick(null)}>
          {t('assets.plan.boughtNoAsset')}
        </button>
      </FloatingCard>
    </>
  );
}

export function AssetPlanBody({ desk, plan, codes, assets, canWrite, grantedBy }: PlanBodyProps) {
  const t = useT();
  const cal = useCalendarFormat();
  const id = plan?.id ?? NEW;
  const failure = desk.failed[id];
  // What is not stored yet, or was not taken, stays on its field, over what the book has.
  const shown: PlanPatch = plan === null ? (desk.draft ?? {}) : { ...fieldsOf(plan), ...desk.meant[plan.id] };
  const category = desk.categories.find((c) => c.id === shown.categoryId);
  const off = !canWrite;
  // A row that goes because its plan has ended hands nothing over: half a figure would stand on it unseen.
  const store = (patch: PlanPatch, said?: string) => {
    if (desk.stands(id)) desk.change(id, patch, said);
  };

  const text = (max: number, needed: boolean) => (v: string): Read<string | null> =>
    v === '' ? (needed ? { ok: false, words: t('assets.plan.wrong.name') } : { ok: true, value: null }) : v.length > max ? { ok: false, words: t('assets.plan.wrong.long', { max: String(max) }) } : { ok: true, value: v };
  const cost = (v: string): Read<number> => {
    const r = parseAmountMinor(v);
    if (r === null || r <= 0) return { ok: false, words: t('assets.plan.wrong.cost') };
    return r < (shown.residualValueRappen ?? 0) ? { ok: false, words: t('assets.plan.wrong.belowResidual') } : { ok: true, value: r };
  };
  const residual = (v: string): Read<number | null> => {
    if (v === '') return { ok: true, value: null };
    const r = parseAmountMinor(v);
    if (r === null || r < 0) return { ok: false, words: t('assets.plan.wrong.amount') };
    if (shown.costRappen !== undefined && r > shown.costRappen) return { ok: false, words: t('assets.plan.wrong.abovePrice') };
    return { ok: true, value: r };
  };
  const life = (v: string): Read<number | null> => (v === '' ? { ok: true, value: null } : /^\d{1,4}$/.test(v) && Number(v) > 0 ? { ok: true, value: Number(v) } : { ok: false, words: t('assets.plan.wrong.life') });

  const residualHint = category === undefined ? '0' : category.residualRappen !== null ? figure(category.residualRappen) : category.residualPct > 0 ? `${category.residualPct / 100} %` : '0';
  const code = codes.find((c) => c.code === shown.taxCode);
  const offered = codes.filter((c) => c.kind === 'input' || c.kind === 'reverse_charge' || c === code);
  const fields: ReactNode = (
    <div className="fa-pl-fields">
      <TypedField wide autoFocus={plan === null} label={t('assets.plan.name')} value={shown.name ?? ''} read={text(200, plan !== null)} onStore={(v) => store({ name: v ?? '' })} disabled={off} />
      <div className="fa-pl-field fa-pl-field--wide">
        <span>{t('assets.plan.category')}</span>
        <Select
          ariaLabel={t('assets.plan.category')}
          value={shown.categoryId ?? ''}
          placeholder={t('assets.plan.choose')}
          noActiveWhileEmpty
          disabled={off}
          options={desk.categories.filter((c) => c.active || c.id === shown.categoryId).map((c) => ({ value: c.id, label: c.name, ...(c.usefulLifeMonths === null ? {} : { hint: t('assets.plan.months', { n: String(c.usefulLifeMonths) }) }) }))}
          onChange={(v) => v !== '' && store({ categoryId: v })}
        />
      </div>
      <div className="fa-pl-field">
        <span>{t('assets.plan.usedFrom')}</span>
        <DateField
          ariaLabel={t('assets.plan.usedFrom')}
          value={shown.plannedOn ?? null}
          storesOnLeave
          required
          disabled={off}
          onChange={(v) => {
            if (v !== null && v !== shown.plannedOn) store({ plannedOn: v });
          }}
        />
      </div>
      <TypedField label={t('assets.plan.cost')} value={shown.costRappen === undefined ? '' : figure(shown.costRappen)} read={cost} onStore={(v) => store({ costRappen: v })} numeric disabled={off} />
      <div className="fa-pl-field">
        <span>{t('assets.plan.vat')}</span>
        <TaxCodeCombobox label={t('assets.plan.vat')} codes={offered} value={shown.taxCode ?? ''} direction="out" humanLabels={{ date: shown.plannedOn ?? null }} disabled={off} onChange={(v) => store({ taxCode: v === '' ? null : v })} />
      </div>
      <div className="fa-pl-field">
        <span>{t('assets.plan.payOn')}</span>
        <DateField
          ariaLabel={t('assets.plan.payOn')}
          value={shown.payOn ?? null}
          placeholder={shown.plannedOn === undefined ? t('assets.plan.sameDay') : cal.date(shown.plannedOn)}
          storesOnLeave
          disabled={off}
          onChange={(v) => {
            const day = v === shown.plannedOn ? null : v;
            if (day !== (shown.payOn ?? null)) store({ payOn: day });
          }}
        />
      </div>
      <TypedField label={t('assets.plan.life')} value={shown.usefulLifeMonths == null ? '' : String(shown.usefulLifeMonths)} placeholder={category?.usefulLifeMonths == null ? '' : String(category.usefulLifeMonths)} read={life} onStore={(v) => store({ usefulLifeMonths: v })} numeric disabled={off} />
      <TypedField label={t('assets.plan.residual')} value={shown.residualValueRappen == null ? '' : figure(shown.residualValueRappen)} placeholder={residualHint} read={residual} onStore={(v) => store({ residualValueRappen: v })} numeric disabled={off} />
      <TypedField wide label={t('assets.plan.note')} value={shown.note ?? ''} read={text(1000, false)} onStore={(v) => store({ note: v })} disabled={off} />
    </div>
  );

  const facts: [string, string][] = [];
  if (plan !== null) {
    if (plan.payRappen !== null) facts.push([plan.late ? t('assets.plan.fact.pay') : t('assets.plan.fact.payOn', { day: cal.date(plan.payOn) }), `CHF ${figure(plan.payRappen)}`]);
    const d = plan.depreciation;
    if (d !== null) {
      facts.push([t('assets.plan.fact.month'), `CHF ${figure(d.firstRappen)}`]);
      if (!plan.late) {
        d.years.forEach((y, i) => facts.push([i === 0 ? t(y.months === 1 ? 'assets.plan.fact.yearOne' : 'assets.plan.fact.year', { year: String(y.year), n: String(y.months) }) : t('assets.plan.fact.next', { year: String(y.year) }), `CHF ${figure(y.amountRappen)}`]));
        if (d.endsOn !== null) facts.push([t('assets.plan.fact.ends'), cal.month(d.endsOn)]);
      }
    }
  }
  const missing = plan === null && !complete(shown) ? [[shown.name, 'name'], [shown.categoryId, 'category'], [shown.plannedOn, 'usedFrom'], [shown.costRappen, 'price']].filter(([v]) => v === undefined || v === '').map(([, k]) => t(`assets.plan.${String(k)}`)) : [];
  const mine = plan === null ? [] : assets.filter((a) => a.categoryId === plan.categoryId).sort((a, b) => (b.acquisitionDate ?? '').localeCompare(a.acquisitionDate ?? '') || b.number.localeCompare(a.number));
  const lost = failure?.error.error === 'transport_error';

  return (
    <div className="fa-pl-body">
      {plan?.late === true && (
        <div className="fa-cc-note" role="status">
          <StatusWarnGlyph size={16} aria-hidden="true" />
          <span>{t('assets.plan.late', { day: cal.date(plan.plannedOn) })}</span>
          {canWrite && (
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => store({ plannedOn: laterDay(plan.plannedOn, desk.today) })}>
              {t('assets.plan.moveTo', { day: cal.date(laterDay(plan.plannedOn, desk.today)) })}
            </button>
          )}
        </div>
      )}
      {failure !== undefined && (
        <div className="fa-cc-note" role="alert">
          <StatusWarnGlyph size={16} aria-hidden="true" />
          <span>{lost ? t('assets.plan.unsaved') : `${t('assets.plan.refused')} ${refusalText(t, failure.error)}`}</span>
          <button type="button" className="btn btn--secondary btn--sm" onClick={() => desk.retry(id)}>
            {t('assets.plan.retry')}
          </button>
          <CopyButton className="btn btn--secondary btn--sm" label={t('assets.plan.copyError')} idleText={t('assets.plan.copyError')} value={`asset_plan_set: ${failure.error.error}`} />
        </div>
      )}
      {!canWrite && (
        <div className="fa-cc-readonly">
          <LockGlyph size={14} aria-hidden="true" />
          {grantedBy === null ? t('assets.plan.readOnly') : t('assets.plan.readOnlyBy', { name: grantedBy })}
        </div>
      )}
      <div className="fa-pl-two">
        {fields}
        <div className="fa-pl-side">
          {facts.length > 0 && (
            <dl className="fa-pl-facts">
              {facts.map(([k, v]) => (
                <div key={k}>
                  <dt>{k}</dt>
                  <dd className="t-num">{v}</dd>
                </div>
              ))}
            </dl>
          )}
          {missing.length > 0 && <p className="fa-pl-missing">{t('assets.plan.missing', { fields: missing.join(', ') })}</p>}
          {canWrite && (
            <div className="fa-pl-acts">
              {plan === null ? (
                <button type="button" className="btn btn--ghost" onClick={desk.discard}>
                  {t('assets.plan.discard')}
                </button>
              ) : (
                <>
                  <Bought assets={mine} onPick={(a) => store({ status: 'bought', assetId: a?.id ?? null }, a === null ? t('assets.plan.saidBought', { name: plan.name }) : t('assets.plan.saidBoughtAs', { name: plan.name, number: a.number }))} />
                  <button type="button" className="btn btn--ghost" onClick={() => store({ status: 'dropped' }, t('assets.plan.saidDropped', { name: plan.name }))}>
                    {t('assets.plan.drop')}
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

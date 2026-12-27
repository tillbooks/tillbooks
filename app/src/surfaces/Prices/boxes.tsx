/** What the boxes under the staircase say. A row is a question: a click asks it. */
import { useState, type ReactNode } from 'react';

import { formatDate, useI18n, type I18n } from '../../i18n';
import { per } from '../Items/page/itemFields';
import type { Facts, Other } from './facts';
import type { Question } from './question';
import { priceOf, qtyOf, waitingOf } from './words';

const SHOWN = 6;

export const None = ({ children }: { children: ReactNode }) => <p className="prices-none">{children}</p>;

interface Line {
  key: string;
  name: string;
  sub?: string | undefined;
  value: string;
  /** The length of its bar, 0 to 1. */
  bar?: number | undefined;
  onAsk?: (() => void) | undefined;
}

/** `head`: what the figures are, «CHF je Bund»; one in another currency names its own. Never cut in silence: the rest opens in place. */
function Lines({ label, head, lines }: { label: string; head: string; lines: readonly Line[] }) {
  const { t } = useI18n();
  const [all, setAll] = useState(false);
  // Every bar starts at the same place, whatever its figure is wide.
  const wide = { minWidth: `${Math.max(...lines.filter((l) => l.bar !== undefined).map((l) => l.value.length), 0)}ch` };
  return (
    <>
      <p className="prices-lines__head">{head}</p>
      <ul className="prices-lines" aria-label={label} data-unit={head}>
        {(all ? lines : lines.slice(0, SHOWN)).map((l) => {
          const inner = (
            <>
              <span className="prices-lines__name">
                {l.name}
                {l.sub === undefined ? null : <span className="prices-lines__sub">{l.sub}</span>}
              </span>
              {l.bar === undefined ? null : (
                <span className="prices-bar" aria-hidden="true">
                  <span style={{ width: `${Math.round(l.bar * 100)}%` }} />
                </span>
              )}
              <span className="prices-lines__value" style={wide}>{l.value}</span>
            </>
          );
          return (
            <li key={l.key}>
              {l.onAsk === undefined ? (
                <span className="prices-line">{inner}</span>
              ) : (
                <button type="button" className="prices-line" onClick={l.onAsk}>
                  {inner}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {lines.length <= SHOWN ? null : (
        <button type="button" className="btn btn--ghost btn--sm prices-more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? t('prices.others.less') : t('prices.others.more', { count: lines.length - SHOWN })}
        </button>
      )}
    </>
  );
}

interface BoxProps {
  facts: Facts;
  ask: (change: Partial<Question>) => void;
}

/** «CHF je Bund». */
export const headOf = (t: I18n['t'], { price }: Facts): string => per(t, price.currency, price.unit);

export function When({ facts, ask, mainUnit }: BoxProps & { mainUnit: string | null }) {
  const { t, locale } = useI18n();
  const waiting = waitingOf({ t, locale, facts, mainUnit });
  if (facts.changes.length + waiting.length === 0) return <None>{t('prices.when.none')}</None>;
  return (
    <Lines
      head={headOf(t, facts)}
      label={t('prices.box.wann')}
      lines={[
        ...facts.changes.map((c) => {
          const name = c.name === null ? undefined : t('prices.stairs.listPrice', { name: c.name });
          return { day: c.day, key: c.day, name: t('prices.when.from', { day: formatDate(c.day) }), sub: name === undefined ? undefined : c.ends ? t('prices.when.ends', { name }) : name, value: priceOf(t, c, facts.price.currency), onAsk: () => ask({ at: c.day }) };
        }),
        // Nothing is decided about it, so it is no question to ask: its day and what it would be.
        ...waiting.map((w) => ({ day: w.from ?? '', key: w.key, name: w.from === null ? t('prices.when.onceApproved') : t('prices.when.from', { day: formatDate(w.from) }), sub: t('prices.when.waiting', { name: w.name }), value: w.price ?? '' })),
      ].sort((a, b) => a.day.localeCompare(b.day))}
    />
  );
}

export function Others({ facts, ask, names, width }: BoxProps & { names: ReadonlyMap<string, string>; width: number }) {
  const { t } = useI18n();
  const { price } = facts;
  // Whom the lists of the page do not know (archived, a supplier) nobody can ask for: no row without a name.
  const others = facts.others.filter((o) => o.contactId === undefined || names.has(o.contactId));
  if (others.length === 0) return <None>{t('prices.others.none')}</None>;
  const here = (o: Other) => o.minor !== null && o.currency === price.currency;
  const rank = (o: Other) => (o.key === 'all' ? 0 : o.segment !== undefined ? 1 : 2);
  const sorted = [...others].sort((a, b) => rank(a) - rank(b) || Number(here(b)) - Number(here(a)) || (b.minor ?? 0) - (a.minor ?? 0));
  // A bar compares: one alone says nothing.
  const bars = width >= 230 && others.filter(here).length > 1;
  const top = Math.max(price.minor ?? 0, ...others.filter(here).map((o) => o.minor!));
  // The currency stands above only where a figure is in it; the others name their own.
  const head = others.some(here) ? headOf(t, facts) : per(t, '', price.unit).trim();
  const lineOf = (o: Other): Line => ({
    key: o.key,
    name: o.key === 'all' ? t('prices.ask.everybody') : o.segment !== undefined ? t('itemPage.sell.group', { name: o.segment }) : names.get(o.contactId!)!,
    value: priceOf(t, o, price.currency),
    ...(bars && here(o) && top > 0 ? { bar: Math.max(0, o.minor!) / top } : {}),
    // A group cannot be asked: the question knows customers.
    ...(o.segment !== undefined ? {} : { onAsk: () => ask({ contact: o.contactId ?? null }) }),
  });
  return <Lines head={head} label={t('prices.box.andere')} lines={sorted.map(lineOf)} />;
}

export function Many({ facts, ask }: BoxProps) {
  const { t } = useI18n();
  if (facts.many.length === 0) return <None>{t(facts.price.minor === null ? 'itemPage.sell.noPrice' : 'prices.many.none')}</None>;
  return <Lines head={headOf(t, facts)} label={t('prices.box.mehr')} lines={facts.many.map((m) => ({ key: String(m.milli), name: t('prices.many.from', { quantity: qtyOf(t, m.milli, facts.price.unit) }), value: priceOf(t, m, facts.price.currency), onAsk: () => ask({ milli: m.milli }) }))} />;
}

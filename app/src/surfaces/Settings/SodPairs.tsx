/**
 * `access.sod_rules`, the pairs that should not sit in one role, chosen BY NAME (D204: no keys or ids in the
 * interface). The engine keeps its text (`post+review, manage_members+hr.payroll`); a person sees "Buchen und
 * Buchungen prüfen und freigeben".
 *
 *  - the field says how many pairs hold; its list ticks each pair on and off (the ones in force, then the
 *    template's), like every other setting that holds several named values;
 *  - the plus puts a field in its place, a right or an action found by typing, then the second under it; that saves.
 *
 * A right takes its name from the roles page (`capability.*`), an action from the agent's and the palette's own names.
 * The last pair stays: the API takes no empty text, and the check itself is switched off by its own setting beside it.
 * An action without a name in the catalogue is not offered, but one already stored stays, in readable words.
 */
import { useEffect, useMemo, useRef, useState } from 'react';

import { Combobox, type ComboboxOption } from '../../components/AccountCombobox';
import { IconButton } from '../../components/IconButton';
import { ExchangeGlyph } from '../../components/icons';
import { MultiSelect } from '../../components/Select';
import { CATALOG, useT, type Locale } from '../../i18n';
import generated from '../../lib/command-source.generated.json';
import { SOD_RULES_TEMPLATE } from '../../../../src/core/access/sodTemplate.js';

export const SOD_RULES_KEY = 'access.sod_rules';

function entryAt(locale: Locale, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>((node, part) => (node !== null && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), CATALOG[locale]);
}

function wordAt(locale: Locale, path: string): string | undefined {
  const value = entryAt(locale, path);
  return typeof value === 'string' ? value : undefined;
}

const actionWord = (locale: Locale, id: string): string | undefined => wordAt(locale, `agent.verb.${id}`) ?? wordAt(locale, `command.${id}.label`);

/** One side of a pair in words: a right by its name on the roles page, else an action by its name. */
export function sideWords(locale: Locale, id: string): string {
  const named = wordAt(locale, `capability.${id}`) ?? actionWord(locale, id);
  if (named !== undefined) return named;
  const plain = id.replace(/[._]+/g, ' ').trim();
  return plain.charAt(0).toUpperCase() + plain.slice(1);
}

/** The stored text as its pairs, each `a+b`. */
export function pairsOf(value: unknown): string[] {
  return String(value ?? '')
    .split(',')
    .map((pair) => pair.split('+').map((side) => side.trim()).join('+'))
    .filter((pair) => pair !== '');
}

/** The same pair, whichever side was written first. */
const pairKey = (pair: string): string => pair.split('+').sort().join('+');

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** A pair in the open list: each right on its own line behind the sign that joins them, so nobody reads one as two. */
function PairLines({ locale, pair }: { locale: Locale; pair: string }) {
  return (
    <span className="settings-pair">
      <ExchangeGlyph size={16} />
      {pair.split('+').map((side) => (
        <span key={side}>{sideWords(locale, side)}</span>
      ))}
    </span>
  );
}

/**
 * A pair in words, for the option's name (what a screen reader says) and the history: a right's own name can hold «und»,
 * and a sign alone may go unspoken, so the two sides are joined by words that cannot be read as part of either.
 */
export function pairWords(locale: Locale, t: Translate, pair: string): string {
  const [a = '', b = ''] = pair.split('+').map((side) => sideWords(locale, side));
  return t('settingsHub.pairs.spoken', { a, b });
}

/** Every right, then every write action that has a name, as the two groups a side is chosen from. */
export function sideOptions(locale: Locale): ComboboxOption[] {
  const rights: ComboboxOption[] = [];
  const walk = (node: unknown, path: string): void => {
    if (typeof node === 'string') rights.push({ id: path, label: node, group: 'rights' });
    else if (node !== null && typeof node === 'object') for (const [key, child] of Object.entries(node)) walk(child, path === '' ? key : `${path}.${key}`);
  };
  walk(entryAt(locale, 'capability'), '');
  const taken = new Set(rights.map((r) => r.id));
  const actions = (generated.verbs as { name: string; kind: string }[]).flatMap((verb): ComboboxOption[] => {
    const label = verb.kind === 'write' && !taken.has(verb.name) ? actionWord(locale, verb.name) : undefined;
    return label === undefined ? [] : [{ id: verb.name, label, group: 'actions' }];
  });
  const byLabel = (a: ComboboxOption, b: ComboboxOption) => a.label.localeCompare(b.label, locale === 'en' ? 'en' : 'de-CH');
  return [...rights.sort(byLabel), ...actions.sort(byLabel)];
}

export function SodPairs({ value, label, locale, disabled, onChange }: { value: string; label: string; locale: Locale; disabled: boolean; onChange: (next: string) => void }) {
  const t = useT();
  const [adding, setAdding] = useState(false);
  const [first, setFirst] = useState('');
  const pairs = pairsOf(value);
  const held = new Set(pairs.map(pairKey));
  const offered = [...pairs, ...pairsOf(SOD_RULES_TEMPLATE).filter((pair) => !held.has(pairKey(pair)))];
  const sides = useMemo(() => (adding ? sideOptions(locale) : []), [adding, locale]);
  const groups = [
    { key: 'rights', label: t('settingsHub.pairs.rights') },
    { key: 'actions', label: t('settingsHub.pairs.actions') },
  ];
  const root = useRef<HTMLDivElement>(null);
  const [returnFocus, setReturnFocus] = useState(false);
  // The field that held the focus is gone once the flow ends: the focus goes back to the plus that started it.
  useEffect(() => {
    if (!returnFocus || adding) return;
    setReturnFocus(false);
    root.current?.querySelector<HTMLButtonElement>('button[aria-expanded]:not([role="combobox"])')?.focus();
  }, [returnFocus, adding]);
  const leave = () => {
    setAdding(false);
    setFirst('');
    setReturnFocus(true);
  };
  return (
    <div
      className="settings-pairs"
      ref={root}
      onKeyDown={(e) => {
        // The combobox keeps the first Escape to close its list; the next one leaves the add flow.
        if (e.key === 'Escape' && adding) {
          e.preventDefault();
          leave();
        }
      }}
    >
      <div className="settings-pairs-field">
        {adding && !disabled ? (
          <label className="settings-pairs-side">
            <span>{t('settingsHub.pairs.first')}</span>
            <Combobox id="sod-pair-first" autoFocus inputClassName="field" ariaLabel={t('settingsHub.pairs.first')} options={sides} groups={groups} value={first} onChange={setFirst} noMatchLabel={t('settingsHub.pairs.noMatch')} />
          </label>
        ) : (
          <MultiSelect
            className="settings-select"
            values={pairs}
            options={offered.map((pair) => ({ value: pair, label: pairWords(locale, t, pair), content: <PairLines locale={locale} pair={pair} />, disabled: pairs.length === 1 && pair === pairs[0] }))}
            onChange={(next) => onChange(next.join(', '))}
            ariaLabel={label}
            displayLabel={pairs.length === 0 ? t('settingsHub.noneChosen') : pairs.length === 1 ? t('settingsHub.pairs.one') : t('settingsHub.pairs.count', { n: String(pairs.length) })}
            disabled={disabled}
          />
        )}
        {!disabled && (
          <IconButton
            icon={adding ? 'close' : 'add'}
            small
            context={label}
            name={adding ? t('settingsHub.pairs.cancel') : t('settingsHub.pairs.add')}
            aria-expanded={adding}
            onClick={() => (adding ? leave() : setAdding(true))}
          />
        )}
      </div>
      {adding && !disabled && first !== '' && (
        <label className="settings-pairs-side">
          <span>{t('settingsHub.pairs.second')}</span>
          <Combobox
            id="sod-pair-second"
            autoFocus
            inputClassName="field"
            ariaLabel={t('settingsHub.pairs.second')}
            options={sides.filter((side) => side.id !== first && !held.has(pairKey(`${first}+${side.id}`)))}
            groups={groups}
            value=""
            onChange={(second) => {
              if (second === '') return;
              onChange([...pairs, `${first}+${second}`].join(', '));
              leave();
            }}
            noMatchLabel={t('settingsHub.pairs.noMatch')}
          />
        </label>
      )}
    </div>
  );
}

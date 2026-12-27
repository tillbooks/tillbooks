/**
 * «Ansicht» in a page's gear (US-G00.17): the table as the page brings it, my own views, the company's. A click opens one,
 * a name keeps what is on screen, each line's menu renames, shares and removes. Every act saves at once; a removed view has
 * its way back on the spot. `TableViewName` is the open view's name beside the gear.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';

import { useT } from '../../i18n';
import type { Err } from '../../lib/client';
import { useMountedLists } from '../../lib/columnLayout';
import { IconButton } from '../IconButton';
import { OverflowMenu, type OverflowMenuItem } from '../OverflowMenu';
import { Tooltip } from '../Tooltip';
import { ErrorBanner } from '../states/ErrorBanner';
import { ChevronDownGlyph, VOCABULARY } from '../icons';
import { MAX_VIEW_NAME, type NameProblem, type TableView, type TableViewsApi } from './tableViews';
import { ViewNameField } from './ViewNameField';
import './TableList.css';

const Check = VOCABULARY.done.glyph;

/** The two refusals whose code says nothing of a view. */
export function ViewProblem({ error }: { error: Err }) {
  const t = useT();
  return <ErrorBanner error={error} message={error.error === 'not_owner' || error.error === 'not_found' ? t(`dataTable.views.${error.error}`) : undefined} />;
}

/** What is wrong with a name, under its field. */
function Wrong({ wrong, id }: { wrong: NameProblem | Err | null; id: string }) {
  const t = useT();
  if (wrong === null) return null;
  if (typeof wrong !== 'string') return <ViewProblem error={wrong} />;
  return (
    <p className="field-error" id={id} role="alert">
      {t(`dataTable.views.${wrong}`)}
    </p>
  );
}

/** A new view: its name and its button. */
function NewName({ onSave }: { onSave: (name: string) => Promise<NameProblem | Err | null> }) {
  const t = useT();
  const [name, setName] = useState('');
  const [wrong, setWrong] = useState<NameProblem | Err | null>(null);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement | null>(null);
  const errorId = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    void onSave(name).then((answer) => {
      setBusy(false);
      setWrong(answer);
      if (answer === null) setName('');
      else field.current?.focus();
    });
  };
  const word = typeof wrong === 'string';
  return (
    <form className="table-views__form" onSubmit={submit}>
      <div className="table-views__name">
        <input
          ref={field}
          className="field"
          value={name}
          maxLength={MAX_VIEW_NAME}
          placeholder={t('dataTable.views.name')}
          aria-label={t('dataTable.views.name')}
          aria-invalid={word || undefined}
          aria-describedby={word ? errorId : undefined}
          autoComplete="off"
          onChange={(e) => {
            setName(e.target.value);
            setWrong(null);
          }}
        />
        <button type="submit" className="btn btn--secondary" disabled={busy || name.trim() === ''}>
          {t('dataTable.views.keep')}
        </button>
      </div>
      <Wrong wrong={wrong} id={errorId} />
    </form>
  );
}

/** A new name in the line of a view. */
function Rename({ view, onSave, onDone }: { view: TableView; onSave: TableViewsApi['rename']; onDone: (refocus: boolean) => void }) {
  const t = useT();
  const [wrong, setWrong] = useState<NameProblem | Err | null>(null);
  const errorId = useId();
  return (
    <div className="table-views__form">
      <ViewNameField
        view={view}
        label={t('dataTable.views.newName', { name: view.name })}
        wrongId={errorId}
        invalid={typeof wrong === 'string'}
        onEdit={() => setWrong(null)}
        onSave={async (name, was) => {
          const answer = await onSave(view.id, name, was);
          setWrong(answer);
          return answer;
        }}
        onDone={onDone}
      />
      <Wrong wrong={wrong} id={errorId} />
    </div>
  );
}

function OneTable({ views, title }: { views: TableViewsApi; title: string }) {
  const t = useT();
  const labelId = useId();
  const box = useRef<HTMLDivElement | null>(null);
  const [naming, setNaming] = useState<string | null>(null);
  const { list, open, canShare } = views;
  const own = list.filter((v) => !v.shared);
  const company = list.filter((v) => v.shared);

  // The button of an act goes with it: the focus is then on the open view, not on the page.
  const inside = useRef(false);
  /** The line it was put on; another view may open right after. */
  const given = useRef<Element | null>(null);
  useEffect(() => {
    const at = document.activeElement;
    const to = box.current?.querySelector<HTMLElement>('[role="radio"][tabindex="0"]');
    if (!inside.current || to == null || at === to || (at !== document.body && at !== given.current)) return;
    to.focus();
    given.current = to;
  });

  const walk = (event: KeyboardEvent<HTMLDivElement>) => {
    const by = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (by === undefined || (event.target as HTMLElement).getAttribute('role') !== 'radio') return;
    event.preventDefault();
    const stops = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')];
    stops[(stops.indexOf(document.activeElement as HTMLElement) + by + stops.length) % stops.length]?.focus();
  };
  const back = (id: string, refocus: boolean) => {
    setNaming(null);
    if (!refocus) return;
    requestAnimationFrame(() => box.current?.querySelector<HTMLElement>(`[data-view="${id}"] [role="radio"]`)?.focus());
  };
  const acts = (view: TableView): OverflowMenuItem[] =>
    view.shared && !canShare
      ? []
      : [
          { key: 'rename', label: t('dataTable.views.rename'), onSelect: () => setNaming(view.id) },
          ...(canShare ? [{ key: 'share', label: t(view.shared ? 'dataTable.views.onlyMe' : 'dataTable.views.forAll'), onSelect: () => views.share(view.id, !view.shared) }] : []),
          ...(canShare && view.shared ? [{ key: 'first', label: t(view.first ? 'dataTable.views.notFirst' : 'dataTable.views.first'), onSelect: () => views.openFirst(view.id, !view.first) }] : []),
          { key: 'remove', label: t('dataTable.views.remove'), onSelect: () => views.remove(view.id), rule: true },
        ];

  const line = (view: TableView | null) => {
    const on = (view?.id ?? null) === (open?.id ?? null);
    const items = view === null ? [] : acts(view);
    if (view !== null && naming === view.id) {
      return <Rename key={view.id} view={view} onSave={views.rename} onDone={(refocus) => back(view.id, refocus)} />;
    }
    const name = view?.name ?? t('dataTable.views.standard');
    const isFirst = view?.first === true && view.shared;
    const differs = on && (views.waits || views.moved);
    const said = [name, ...(isFirst ? [t('dataTable.views.isFirst')] : []), ...(differs ? [t('dataTable.views.changed')] : []), ...(view?.shared === true ? [t('dataTable.views.shared')] : [])];
    return (
      <div key={view?.id ?? ''} className="table-columns__row" data-view={view?.id ?? ''}>
        <button type="button" role="radio" aria-label={said.join(', ')} aria-checked={on} tabIndex={on ? 0 : -1} className="hf-value" onClick={() => (on ? undefined : views.show(view?.id ?? null))}>
          <span className="table-views__check" aria-hidden="true">
            {on && <Check size={16} />}
          </span>
          <span className="hf-value__text">{name}</span>
          {/* Words, not a sign: a share icon in a line looks like an act. What opens first is shared, so it says that alone. */}
          {view?.shared === true && <span className="table-views__note">{t(isFirst ? 'dataTable.views.isFirst' : 'dataTable.views.shared')}</span>}
        </button>
        {items.length > 0 && view !== null && <OverflowMenu label={t('dataTable.views.acts', { name: view.name })} items={items} />}
      </div>
    );
  };

  return (
    <div
      className="page-view__choice table-columns table-views"
      onFocus={() => {
        inside.current = true;
        given.current = null;
      }}
      onBlur={() => (inside.current = false)}
    >
      <span className="page-view__label" id={labelId}>
        {title}
      </span>
      <div className="table-views__box">
        <div role="radiogroup" aria-labelledby={labelId} ref={box} onKeyDown={walk}>
          {line(null)}
          {own.map(line)}
          {company.map(line)}
        </div>
        {(views.waits || views.moved) && (
          <div className="table-views__acts">
            {views.waits && views.canTake && (
              <button type="button" className="btn btn--secondary btn--sm" onClick={views.take}>
                {t(open?.shared === true ? 'dataTable.views.takeAll' : 'dataTable.views.take')}
              </button>
            )}
            <button type="button" className="btn btn--ghost btn--sm" onClick={views.drop}>
              {t('dataTable.views.drop')}
            </button>
          </div>
        )}
        {views.undo !== null && !views.waits && (
          <div className="table-views__acts">
            <button type="button" className="btn btn--ghost btn--sm" onClick={views.undo}>
              {t('dataTable.views.undo')}
            </button>
          </div>
        )}
        {views.removed !== null && (
          <div className="table-views__acts">
            <span className="table-views__said">{t('dataTable.views.removed', { name: views.removed.name })}</span>
            <IconButton icon="restore" small name={t('dataTable.views.restore')} context={views.removed.name} onClick={views.restore} />
            {views.removed.waits && <IconButton icon="close" small name={t('dataTable.views.drop')} context={views.removed.name} onClick={views.setAside} />}
          </div>
        )}
        {views.problem !== null && <ViewProblem error={views.problem} />}
        <NewName onSave={views.keep} />
      </div>
    </div>
  );
}

/** The named views of every list on screen that has them. */
export function TableViewsMenu() {
  const t = useT();
  const lists = useMountedLists();
  const withViews = lists.flatMap((l) => (l.views === null || l.namesOnPage === true ? [] : [{ id: l.api.id.split('@')[0] as string, name: l.name, views: l.views }]));
  return (
    <>
      {withViews.map((l) => (
        <OneTable key={l.id} views={l.views} title={lists.length > 1 && l.name !== '' ? t('dataTable.views.labelOf', { list: l.name }) : t('dataTable.views.label')} />
      ))}
    </>
  );
}

/** The open view's name beside the gear, with a dot while something lies over it. It opens the gear. */
export function TableViewName({ onOpen, controls }: { onOpen: () => void; controls: { 'aria-expanded': boolean; 'aria-controls'?: string } }) {
  const t = useT();
  const open = useMountedLists().flatMap((l) => (l.views?.open == null || l.namesOnPage === true ? [] : [{ id: l.api.id, name: l.views.open.name, waits: l.views.waits, idle: l.views.idle }]));
  const words = open.map((v) => v.name).join(', ');
  const waits = open.some((v) => v.waits);
  // A name with too little room says itself on hover.
  const name = useRef<HTMLSpanElement | null>(null);
  const [cut, setCut] = useState(false);
  useLayoutEffect(() => setCut(name.current !== null && name.current.scrollWidth > name.current.clientWidth));
  if (open.length === 0) return null;
  const changed = t('dataTable.views.changed');
  const button = (
    <Tooltip content={cut ? `${words}${waits ? `, ${changed}` : ''}` : waits ? changed : t('dataTable.views.label')} placement="bottom" suppressed={!waits && !cut}>
      <button type="button" className="btn btn--ghost btn--sm table-views__open" aria-label={`${t('dataTable.views.label')}: ${words}${waits ? `, ${changed}` : ''}`} aria-haspopup="true" {...controls} onClick={onOpen}>
        <span className="table-views__cut" ref={name}>{words}</span>
        {waits && <span className="table-views__dot" aria-hidden="true" />}
        <ChevronDownGlyph size={14} />
      </button>
    </Tooltip>
  );
  if (!open.some((v) => v.idle)) return button;
  return (
    <>
      <IconButton icon="info" small name={t('dataTable.views.idle')} context={t('dataTable.views.idleWhy')} />
      {button}
    </>
  );
}

/**
 * D260 point 5 (M2): the content of the topic "Menü und Bereiche". Two panels side by side, one column on a phone:
 *
 *   - "Bereiche des Buchs": every optional area of the book (D257, `areas.<id>`, a workspace setting for everyone in
 *     the book) with the pages it brings when their names differ from the area's, what still waits there (the warn
 *     ink), and its switch; on top the Betriebsart, which applies its G23 standard package through the same
 *     `config_standards` / `config_diff` / `config_apply` path "Anlegen" and Einrichten use. Switching an area off
 *     while something waits there asks once. Without `manage_settings` the switches and the Betriebsart are
 *     disabled and a padlock names the cause.
 *   - "Menü": the same editor list as the pencil's (`MenuEditList`), with Zurücksetzen.
 *
 * The real menu on the left changes on every click: both read and write the rail's one model (`useRail`). Every
 * change has its toast with Rückgängig, hosted here while the panel is mounted.
 *
 * The agent does all of this already through `prefs_set`, `settings_set` and `config_apply`; no verb is new.
 * The settings screen mounts it on its topic; it takes no props.
 */
import { useEffect, useState } from 'react';

import { useI18n, useT } from '../i18n';
import { IconButton } from '../components/IconButton';
import { Select } from '../components/Select';
import { Tooltip } from '../components/Tooltip';
import { LockGlyph } from '../components/states/glyphs';
import { useClient } from '../lib/client-context';
import { reloadSettingsCatalog } from '../lib/settings-index';
import { applyBetriebsart } from '../surfaces/FirstRun/FirstRun';
import {
  BOOK_AREA_DEFS,
  BETRIEBSART_DEFS,
  bookAreaKey,
  type BookArea,
  type Betriebsart,
} from '../../../src/core/settings/bookAreas.js';
import { AREA_ROWS, surfaceByNavId, menuContainerLabelKey } from './nav';
import { claimMenuToastPanel, showMenuToast, useRail } from './nav-prefs';
import { AreaSwitch, MenuEditList, MenuUndoToast, useAreaWaiting, useMenuEdits } from './MenuCustomiser';
import { useWorkspaceId } from './workspace';
import './MenuAreasPanel.css';

/** The Betriebsart whose areas are exactly the ones on, or null (an own choice). */
export function betriebsartOf(areasOn: ReadonlySet<BookArea>): Betriebsart | null {
  const match = BETRIEBSART_DEFS.find((b) => b.areas.length === areasOn.size && b.areas.every((a) => areasOn.has(a)));
  return match?.id ?? null;
}

/** The names of an area's menu rows that differ from the area's own name ("Belegeingang, Kreditorenzahlungen"). */
function usePagesOf(): (area: BookArea, areaLabel: string) => string {
  const t = useT();
  return (area, areaLabel) =>
    AREA_ROWS[area]
      .map((row) => {
        const surface = surfaceByNavId(row);
        const key = surface?.labelKey ?? menuContainerLabelKey(row);
        return key === null ? row : t(key);
      })
      .filter((name) => name !== areaLabel)
      .join(', ');
}

function BookAreasPanel() {
  const t = useT();
  const { locale } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const edits = useMenuEdits();
  const waiting = useAreaWaiting();
  const pagesOf = usePagesOf();
  const [busy, setBusy] = useState(false);
  const { areasOn, canManage } = edits;
  const locked = !canManage;
  const current = betriebsartOf(areasOn);

  const writeArea = async (area: BookArea, on: boolean): Promise<void> => {
    if (workspaceId === null) return;
    await client.call('settings_set', { workspaceId, key: bookAreaKey(area), value: on, idempotencyKey: `menu-area-${crypto.randomUUID()}` });
  };

  const pickBetriebsart = async (id: string): Promise<void> => {
    const def = BETRIEBSART_DEFS.find((b) => b.id === id);
    if (def === undefined || workspaceId === null || locked) return;
    const before = new Set(areasOn);
    setBusy(true);
    const ok = await applyBetriebsart(client, workspaceId, def.id, `menu-betriebsart-${crypto.randomUUID()}`);
    setBusy(false);
    if (!ok) {
      showMenuToast(t('nav.customise.toast.betriebsartFailed'), null);
      return;
    }
    reloadSettingsCatalog();
    showMenuToast(t('nav.customise.toast.betriebsart', { name: def.label[locale], count: def.areas.length }), () => {
      // Rückgängig: every area the package changed goes back to what it was.
      const changed = BOOK_AREA_DEFS.map((a) => a.id).filter((a) => before.has(a) !== def.areas.includes(a));
      void Promise.all(changed.map((a) => writeArea(a, before.has(a)))).then(() => reloadSettingsCatalog());
    });
  };

  return (
    <section className="menu-areas-card" aria-labelledby="menu-areas-title">
      <div className="menu-areas-head">
        <h3 id="menu-areas-title" className="menu-areas-title">
          {t('nav.customise.panel.areas')}
        </h3>
        {locked && (
          <Tooltip content={t('nav.customise.locked')}>
            <span className="rail-area-lock" tabIndex={0} aria-label={t('nav.customise.locked')}>
              <LockGlyph size={14} />
            </span>
          </Tooltip>
        )}
      </div>
      {/* The preset reads as a settings row: its name on the left, the chosen Betriebsart (or the own choice) on the
          right in the normal ink. */}
      <div className="menu-areas-row menu-areas-preset">
        <span className="menu-areas-name">
          {t('nav.customise.panel.betriebsart')}
        </span>
        <span />
        <Select
          className="menu-areas-betriebsart"
          ariaLabel={t('nav.customise.panel.betriebsart')}
          value={current ?? ''}
          disabled={locked || busy}
          fitLongest
          options={[
            { value: '', label: t('nav.customise.panel.betriebsartCustom'), disabled: true },
            ...BETRIEBSART_DEFS.map((b) => ({ value: b.id, label: b.label[locale] })),
          ]}
          onChange={(v) => void pickBetriebsart(v)}
        />
      </div>
      <ul className="menu-areas-list">
        {BOOK_AREA_DEFS.map((a) => {
          const on = areasOn.has(a.id);
          const label = a.label[locale];
          const pages = pagesOf(a.id, label);
          const count = on ? waiting(a.id) : 0;
          return (
            <li key={a.id} className="menu-areas-row" data-area={a.id} data-on={on ? '' : undefined}>
              <span className="menu-areas-name">
                <span>{label}</span>
                {pages !== '' && <span className="menu-areas-pages">{pages}</span>}
              </span>
              {count > 0 ? <span className="menu-areas-wait">{t('nav.customise.panel.waiting', { count })}</span> : <span />}
              <AreaSwitch area={a.id} on={on} label={label} locked={locked} lockMark={false} onSwitch={(next) => void edits.switchArea(a.id, next)} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function MenuPanel() {
  const t = useT();
  const { menu } = useRail();
  const edits = useMenuEdits();
  return (
    <section className="menu-areas-card" aria-labelledby="menu-areas-menu-title">
      <div className="menu-areas-head">
        <h3 id="menu-areas-menu-title" className="menu-areas-title">
          {t('nav.customise.panel.menu')}
        </h3>
        <span className="menu-areas-spacer" />
        {/* The same quiet reset as the rail editor's head, its word on hover. */}
        <IconButton icon="reset" name={t('nav.customise.reset')} context="" small className="rail-icon-btn" disabled={!menu.isCustom} onClick={edits.reset} />
      </div>
      {menu.error !== null && (
        <p className="rail-save-note" role="status">
          {t('nav.customise.saveFailed')}
        </p>
      )}
      <MenuEditList place="panel" />
    </section>
  );
}

/** The topic "Menü und Bereiche": the book's areas beside the menu editor. */
export function MenuAreasPanel() {
  // While mounted, the panel hosts the editor's undo toast (one toast, not the rail's too).
  useEffect(() => claimMenuToastPanel(), []);
  return (
    <div className="menu-areas">
      <BookAreasPanel />
      <MenuPanel />
      <MenuUndoToast host="panel" />
    </div>
  );
}

export default MenuAreasPanel;

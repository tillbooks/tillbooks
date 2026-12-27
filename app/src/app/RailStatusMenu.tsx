/**
 * The rail footer's one status pill and its menu (K-01, D137).
 *
 * WHY ONE PILL. The footer used to stack six rows (the egress dot, a Live chip beside an environment
 * select and a wrapping "Umgebungen verwalten" link, the feedback button, three icon buttons): 158px
 * of a 900px rail, and with the head it left the tree 500px, so opening one group made the tree
 * scroll on every laptop. The owner's pick: the footer is ONE row, the environment is a single pill
 * ("● Live · main"), and everything that lived beside it moves into the pill's menu. The feedback
 * and theme icon buttons stay in the row next to it (`Shell.tsx`).
 *
 * CALM FOOTER (D204, 16.11.2026): the pill is now a single 8px dot in a 32px icon button; its words
 * ("Live · main") ride the tooltip and the accessible name, and the menu below is unchanged. The
 * collapsed icon strip passes `dotOnly`: the dot stays, the menu waits for the expanded rail.
 *
 * WHAT THE PILL SAYS.
 *   - The dot is the E07 egress state. The shell has no live `egress_status` reader, so it rests on
 *     the honest `local` ("Lokal"; D210 dropped "keine Verbindung", because a saved settlement source can be fetched in the same process). It is never colour alone: the words ride the
 *     pill's accessible name, and the menu opens on the same dot with the words beside it.
 *   - The word is the environment's face (D135, see `EnvironmentIndicator.tsx`): calm "Live" on the
 *     writable local main, the loud orange "Test" on a sandbox, "Gehostet" with a padlock on a served
 *     read-only face. The environment's name follows it.
 *   - With no landscape (a pre-landscape build, a failed read) the pill shows the egress word alone,
 *     so the menu, and the density and collapse items in it, are always reachable.
 *
 * THE MENU, top to bottom: "Umgebungen verwalten" first (DESIGN.md, Navigation), the environments
 * as radio items when there is more than one, then the view items that used to be footer buttons:
 * the density switch (a checkbox item, checked in Kompakt) and "Menü anpassen" (D178 point 6, the menu
 * editor; the Menü header carries the same door). "Navigation einklappen" left the Shell's menu in D201
 * (the rail head carries a visible toggle for it, and one act has one place, D152 rule 3); the item
 * stays only for a caller that passes `onCollapse`. It is the
 * rail's shared menu button (`useMenuButton`), opening upward from the footer.
 */
import { useContext, useId, useState, type ReactElement } from 'react';
import { useNavigate } from 'react-router-dom';

import { useT } from '../i18n';
import { FloatingCard } from '../components/FloatingCard';
import { useClient } from '../lib/client-context';
import { Tooltip, TooltipOffContext } from '../components/Tooltip';
import type { EgressIndicatorState } from '../components/EgressIndicator';
import {
  FACE_WORD_KEY,
  environmentFace,
  switchEnvironment,
  useLandscape,
  type EnvironmentFace,
} from '../surfaces/Environments/EnvironmentIndicator';
import { envName as nameOf, isStandardTier } from '../surfaces/Environments/model';
import { useDensity } from './density';
import { useThemeOptional } from './theme';
import { useRailOptional } from './nav-prefs';
import { useMenuButton } from './useMenuButton';
import { openVersionDialog, shouldShowNewer, useUpdateStore } from '../components/UpdateNotice.store';
import { useWorkspaceId } from './workspace';
import { usePref } from '../lib/prefs';
import { shortVersion, warningSay } from '../components/warningModel';
import { WarnTriangleGlyph } from '../components/icons';

interface MenuEntry {
  key: string;
  label: string;
  role: 'menuitem' | 'menuitemradio' | 'menuitemcheckbox';
  checked?: boolean;
  disabled?: boolean;
  onSelect: () => void;
  /** Draw a separator ABOVE this entry. */
  separated?: boolean;
  /** Quiet words at the row's end (D276: «1.0.0-beta.11 verfügbar» on the version line). */
  trail?: string;
}

export interface RailStatusMenuProps {
  /**
   * Collapse the rail to its icon strip, as a menu item. The Shell no longer passes it since D201 (the
   * rail head's visible toggle is the one place for it); a caller that renders the pill without a rail
   * head may still offer it here.
   */
  onCollapse?: () => void;
  /** The E07 egress state the dot shows. The shell rests on `local` (no live reader is wired). */
  egress?: EgressIndicatorState;
  /** The collapsed strip: the dot and its words only, no menu (the rail clips a popup at 56px). */
  dotOnly?: boolean;
}

export function RailStatusMenu({ onCollapse, egress = 'local', dotOnly = false }: RailStatusMenuProps) {
  const t = useT();
  const client = useClient();
  const navigate = useNavigate();
  const workspaceId = useWorkspaceId();
  const landscape = useLandscape();
  const { density, toggle: toggleDensity } = useDensity();
  // Read optionally: the menu's own tests mount it without a ThemeProvider, and then it offers no switch.
  const themeCtx = useThemeOptional();
  // D178 point 6: "Menü anpassen" opens the menu editor; absent outside the rail's model (its tests).
  const rail = useRailOptional();
  const [busy, setBusy] = useState(false);
  // D276: a newer TILL rings the dot (the collapsed menu's only sign of it) and names itself on the version line,
  // which opens the one version dialog (`VersionDialogHost`, mounted with the release toast).
  const updateStore = useUpdateStore();
  const newer = shouldShowNewer(updateStore) ? (updateStore.status?.latest ?? null) : null;
  const availableWords = newer === null ? null : t('releases.update.available', { version: newer });
  // O01 §2d: a known error of this version that touches the company colours the dot, also after its line was put away.
  const [readWarning] = usePref<string>('releases.read_warning');
  const said = warningSay(updateStore.status, readWarning);
  const warned = said.kind === 'warn' ? said : null;
  const dotUpdate = warned !== null ? (warned.red ? 'warn-red' : 'warn') : newer !== null ? 'new' : undefined;
  // While the line stands, the version carries the warning sign itself (amber, red for a security hole); once the line
  // was put away, a plain dot in the same colour stays («Ausblenden, bleibt beim Zeichen im Menü»).
  const sign =
    warned !== null && !warned.read ? (
      <WarnTriangleGlyph className="rail-env-warn" data-level={warned.red ? 'red' : 'amber'} size={16} aria-hidden="true" data-testid="rail-warning-sign" />
    ) : (
      <span className="rail-env-dot" data-egress={egress} data-update={dotUpdate} aria-hidden="true" />
    );
  const warnedWords = warned === null ? null : t('releases.warning.sign', { version: shortVersion(warned.warning.version) });
  // The sign's hint, as picked: the version and its known error, and after the update the version that runs now. Only
  // then does the sign show a bubble in the menu; else the menu stays calm (21.12.2026).
  const signHint = warnedWords ?? (said.kind === 'calm' && said.why === 'fixed' ? t('releases.warning.signAfter', { version: shortVersion(said.installed) }) : null);
  // The dot's words and the version line's: the known error first, else the newer version.
  const newerWords = warnedWords ?? availableWords;
  const menuId = useId();
  const triggerId = useId();

  const face: EnvironmentFace | null = landscape === null ? null : environmentFace(landscape);
  const egressText = t(`egress.indicator.${egress}`);
  const faceWord = face === null || face === 'missing' ? null : t(FACE_WORD_KEY[face]);
  // `missing` names the engine's own fallback, develop, and the menu note says why.
  const envId = landscape === null ? null : face === 'missing' ? 'develop' : landscape.active;
  const envName = envId === null ? null : nameOf(t, envId);

  const entries: MenuEntry[] = [
    { key: 'manage', label: t('env.indicator.manage'), role: 'menuitem', onSelect: () => navigate('/environments') },
  ];
  if (landscape !== null && landscape.rows.length > 1) {
    for (const row of landscape.rows) {
      entries.push({
        key: `env:${row.name}`,
        label: nameOf(t, row.name),
        role: 'menuitemradio',
        checked: row.name === landscape.active,
        disabled: busy,
        onSelect: () => {
          if (row.name === landscape.active) return;
          setBusy(true);
          void switchEnvironment(client, workspaceId, row.name).finally(() => setBusy(false));
        },
      });
    }
  }
  entries.push({
    key: 'density',
    label: t('density.toDense'),
    role: 'menuitemcheckbox',
    checked: density === 'kompakt',
    onSelect: toggleDensity,
    separated: true,
  });
  // D210 (owner, 18.11.2026): light or dark sits beside the density, so the footer row keeps room for the
  // company's name. The collapsed icon strip keeps its own glyph, as it does for the density.
  if (themeCtx !== null) {
    entries.push({
      key: 'theme',
      label: t('theme.darkItem'),
      role: 'menuitemcheckbox',
      checked: themeCtx.theme === 'dark',
      onSelect: themeCtx.toggle,
    });
  }
  if (rail !== null && !rail.customising) {
    entries.push({ key: 'customise', label: t('nav.customise.open'), role: 'menuitem', onSelect: () => rail.setCustomising(true) });
  }
  if (onCollapse !== undefined) {
    entries.push({ key: 'collapse', label: t('nav.collapse'), role: 'menuitem', onSelect: onCollapse });
  }
  entries.push({
    key: 'version',
    label: t('releases.menu', { version: typeof __TILL_VERSION__ === 'string' ? __TILL_VERSION__ : '' }).trim(),
    role: 'menuitem',
    onSelect: () => openVersionDialog('main'),
    separated: true,
    ...(newerWords !== null ? { trail: newerWords } : {}),
  });

  const menu = useMenuButton(entries.length);
  const menuCalm = useContext(TooltipOffContext);

  const baseLabel =
    envName === null
      ? t('shell.status.labelLocal', { egress: egressText })
      : faceWord === null
        ? t('shell.status.labelNoFace', { name: envName, egress: egressText })
        : t('shell.status.label', { face: faceWord, name: envName, egress: egressText });
  const label = newerWords === null ? baseLabel : `${baseLabel}; ${newerWords}`;

  // The tooltip's words (the dot alone carries none): "Echte Bücher", "Test · probelauf", or the egress word with no
  // landscape. A fixed environment's name already says its face; only a hosted one adds that it is hosted.
  const words =
    envName === null
      ? t('shell.status.local')
      : faceWord === null || (face !== 'served' && envId !== null && isStandardTier(envId))
        ? envName
        : `${faceWord} · ${envName}`;

  function select(entry: MenuEntry) {
    if (entry.disabled === true) return;
    // Collapsing unmounts this very pill, so focus has nowhere to return: close quietly first.
    if (entry.key === 'collapse') menu.closeQuietly();
    else menu.closeAndRefocus();
    entry.onSelect();
  }

  const hint = (trigger: ReactElement) => {
    const bubble = (
      <Tooltip
        align="start"
        suppressed={menu.open}
        content={
          signHint !== null ? (
            <span className="tooltip-context">{signHint}</span>
          ) : (
            <>
              <span className="tooltip-name">{words}</span>
              <span className="tooltip-context">{egressText}</span>
              {newerWords !== null ? <span className="tooltip-context">{newerWords}</span> : null}
            </>
          )
        }
      >
        {trigger}
      </Tooltip>
    );
    return <TooltipOffContext.Provider value={signHint === null && menuCalm}>{bubble}</TooltipOffContext.Provider>;
  };

  if (dotOnly) {
    return hint(
      <span className="rail-env-btn" data-face={face ?? 'none'} role="img" aria-label={label} tabIndex={0}>
        {sign}
      </span>,
    );
  }

  return (
    <div className="rail-status" ref={menu.rootRef}>
      {hint(
        <button
          type="button"
          id={triggerId}
          ref={menu.triggerRef}
          className="rail-env-btn"
          data-face={face ?? 'none'}
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={menu.open}
          aria-controls={menu.open ? menuId : undefined}
          onClick={menu.onTriggerClick}
          onKeyDown={menu.onTriggerKeyDown}
        >
          {sign}
        </button>,
      )}

      <FloatingCard open={menu.open} anchorRef={menu.rootRef} cardRef={menu.popRef} align="stretch" onDismiss={menu.closeQuietly} className="ws-switcher-pop ws-switcher-pop--up">
          {/* The status lines sit OUTSIDE role="menu" (a menu owns items and separators only). */}
          <p className="rail-status-line">
            <span className="rail-env-dot" data-egress={egress} aria-hidden="true" />
            <span>{egressText}</span>
          </p>
          {face === 'served' && <p className="rail-status-line">{t('env.indicator.readOnlyServed')}</p>}
          {face === 'missing' && <p className="rail-status-line rail-status-line--warn">{t('env.indicator.missing')}</p>}
          <div
            className="ws-switcher-menu"
            id={menuId}
            role="menu"
            aria-labelledby={triggerId}
            onKeyDown={menu.onMenuKeyDown}
          >
            {entries.map((entry, index) => (
              <MenuRow
                key={entry.key}
                entry={entry}
                itemProps={menu.itemProps(index)}
                onSelect={() => select(entry)}
              />
            ))}
          </div>
      </FloatingCard>
    </div>
  );
}

function MenuRow({
  entry,
  itemProps,
  onSelect,
}: {
  entry: MenuEntry;
  itemProps: ReturnType<ReturnType<typeof useMenuButton>['itemProps']>;
  onSelect: () => void;
}) {
  return (
    <>
      {entry.separated === true && <div role="separator" className="ws-switcher-sep" />}
      <button
        type="button"
        role={entry.role}
        className="ws-switcher-item ws-switcher-item--single"
        aria-checked={entry.role === 'menuitem' ? undefined : entry.checked === true}
        aria-disabled={entry.disabled === true ? true : undefined}
        onClick={onSelect}
        {...itemProps}
      >
        <span className="ws-switcher-item-name">{entry.label}</span>
        {entry.trail !== undefined ? <span className="ws-switcher-item-trail">{entry.trail}</span> : null}
        {entry.role !== 'menuitem' && entry.checked === true && (
          <svg className="ws-switcher-item-check" width={16} height={16} viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
            <path d="M5 12.5l4.5 4.5L19 7.5" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
      </button>
    </>
  );
}

export default RailStatusMenu;

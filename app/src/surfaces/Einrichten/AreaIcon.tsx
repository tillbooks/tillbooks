/**
 * The glyph of an area of the Einrichten page: the rail's own shape where one fits, else a shared glyph of the
 * icon module (`../../components/icons`). Decorative: the area's name stands beside it.
 *
 * The agent's one mark on this page is the Studio's `AgentMarkGlyph` (owner pick, option A), imported where it is
 * used, so the hub and every Vorschlag agree.
 */
import { CompanyGlyph, GoLiveFlagGlyph, ShieldGlyph } from '../../components/icons';
import { NavIcon } from '../../app/nav-icons';
import type { NavIconName } from '../../app/nav';

const NAV: Readonly<Record<string, NavIconName>> = {
  migration: 'migration',
  verkauf: 'sales',
  bank: 'bank',
  betrieb: 'inventory',
  buchhaltung: 'journal',
  team: 'members',
};

/** The glyph of an area of the page (decorative: the area's name stands beside it). */
export function AreaIcon({ area, size = 16 }: { area: string; size?: number }) {
  const nav = NAV[area];
  if (nav !== undefined) return <NavIcon name={nav} size={size} />;
  if (area === 'firma') return <CompanyGlyph size={size} />;
  if (area === 'sicherheit') return <ShieldGlyph size={size} />;
  if (area === 'golive') return <GoLiveFlagGlyph size={size} />;
  return <CompanyGlyph size={size} />;
}

/**
 * D241 (area 11, row an-set-screen): where the Anlagen settings live. Every FixedAssets surface carries the one
 * settings icon of its header (`SurfaceHeader.settingsHref`), and it opens the settings screen on the Buchhaltung
 * area at its Anlagen rows; settings never stack under the content they configure.
 */
export const ASSET_SETTINGS_HREF = '/settings/buchhaltung?focus=assets.proceeds_check';

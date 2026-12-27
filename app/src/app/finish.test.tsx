/**
 * D214 round 2: the card finish is three person preferences stamped on the document root, like the density.
 * One case per value of each, the default first.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';

import { PrefsProvider, PrefsStore, type PrefValue } from '../lib/prefs';
import { TillClientProvider } from '../lib/client-context';
import { TillClient } from '../lib/client';
import { WorkspaceProvider } from './workspace';
import { CardFinish } from './finish';

function stampWith(prefs: Record<string, PrefValue>): HTMLElement {
  const store = new PrefsStore(null, null, { useCache: false });
  for (const [key, value] of Object.entries(prefs)) store.seed(key, value);
  const client = new TillClient(async () => ({ status: 404, body: { ok: false, error: 'unknown_action' } }));
  render(
    <TillClientProvider client={client}>
      <WorkspaceProvider initialId="ws_test">
        <PrefsProvider store={store}>
          <CardFinish />
        </PrefsProvider>
      </WorkspaceProvider>
    </TillClientProvider>,
  );
  return document.documentElement;
}

afterEach(() => {
  for (const name of ['data-card-depth', 'data-card-radius', 'data-row-hover', 'data-header-primary', 'data-focus-style', 'data-hover-edge', 'data-row-focus', 'data-row-actions']) document.documentElement.removeAttribute(name);
});

describe('D214 round 2: the card finish on the root', () => {
  it('by default a card has the soft edge, the large radius, and a row hover is inset', () => {
    const root = stampWith({});
    expect(root).toHaveAttribute('data-card-depth', 'soft');
    expect(root).toHaveAttribute('data-card-radius', 'large');
    expect(root).toHaveAttribute('data-row-hover', 'inset');
  });

  it('appearance.card_depth = flat stamps flat', () => {
    expect(stampWith({ 'appearance.card_depth': 'flat' })).toHaveAttribute('data-card-depth', 'flat');
  });

  it.each(['medium', 'small'])('appearance.card_radius = %s stamps it', (radius) => {
    expect(stampWith({ 'appearance.card_radius': radius })).toHaveAttribute('data-card-radius', radius);
  });

  it('appearance.row_hover = full stamps full', () => {
    expect(stampWith({ 'appearance.row_hover': 'full' })).toHaveAttribute('data-row-hover', 'full');
  });

  it('D257 item 7: a header primary is outlined by default; appearance.header_primary = filled brings the fill back', () => {
    expect(stampWith({})).toHaveAttribute('data-header-primary', 'outline');
    expect(stampWith({ 'appearance.header_primary': 'filled' })).toHaveAttribute('data-header-primary', 'filled');
  });

  it('D297: the focus and state effects default to the neutral picks', () => {
    const root = stampWith({});
    expect(root).toHaveAttribute('data-focus-style', 'rand');
    expect(root).toHaveAttribute('data-hover-edge', 'neutral');
    expect(root).toHaveAttribute('data-row-focus', 'grund');
    expect(root).toHaveAttribute('data-row-actions', 'voll');
  });

  it.each(['heute', 'hauch', 'grund'])('D297: appearance.focus_style = %s stamps it', (v) => {
    expect(stampWith({ 'appearance.focus_style': v })).toHaveAttribute('data-focus-style', v);
  });

  it('D297: appearance.hover_edge = akzent stamps akzent', () => {
    expect(stampWith({ 'appearance.hover_edge': 'akzent' })).toHaveAttribute('data-hover-edge', 'akzent');
  });

  it('D297: appearance.row_focus = box stamps box', () => {
    expect(stampWith({ 'appearance.row_focus': 'box' })).toHaveAttribute('data-row-focus', 'box');
  });

  it('D297: appearance.row_actions = bei_hover stamps bei_hover', () => {
    expect(stampWith({ 'appearance.row_actions': 'bei_hover' })).toHaveAttribute('data-row-actions', 'bei_hover');
  });
});

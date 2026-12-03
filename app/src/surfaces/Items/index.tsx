/**
 * Route entry for the Items surface (A09, D00).
 *
 * Default export so the orchestrator can wire `/items` in one line. Co-located CSS is imported here so the styles
 * load with the surface. D228 point 8 (Artikel U1): `/items` is the list, `/items/:itemId` the item page and
 * `/items/new` (with `?variantOf=<id>`) a new item or variant on its page, mounted as a splat like Documents.
 */
// The destructive-confirm dialog is `Accounts/ConfirmDialog`, the shared one (the `DocumentEditor`
// precedent), and its `.acc-confirm*` rules live in `Accounts.css`. Importing the stylesheet here is
// what makes the dialog styled when `/items` is the first surface a session opens; these are plain
// global stylesheets, so loading it twice costs nothing and duplicating the rules would drift.
import { Route, Routes } from 'react-router-dom';

import '../Accounts/Accounts.css';
import './Items.css';
import { Items } from './Items';
import { ItemPage } from './ItemPage';

export function ItemsSurface() {
  return (
    <Routes>
      <Route index element={<Items />} />
      <Route path=":itemId" element={<ItemPage />} />
    </Routes>
  );
}

export default ItemsSurface;
export { Items, ItemPage };

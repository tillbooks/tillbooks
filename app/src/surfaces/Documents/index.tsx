/**
 * Route entry for the Documents surface (A10, the document lifecycle).
 *
 * Documents owns a small nested route tree under `/documents` (S1 list, and the page of one document, which
 * is written on while it is a draft or does not exist yet and read once it is issued). The parent route in the app router mounts
 * this with a splat, so the sub-routes resolve here and the surface stays self-contained.
 */
import { Routes, Route } from 'react-router-dom';

import './Documents.css';
import { Documents } from './Documents';
import { DocumentRoute } from './DocumentDetail';

export function DocumentsSurface() {
  return (
    <Routes>
      <Route index element={<Documents />} />
      <Route path="new" element={<DocumentRoute />} />
      {/* A11 §6: there is no /invoices screen (the design CUT it, S1 with ?type=invoice is the same
          surface). This is the invoice-scoped CREATE entry point, where the type is pinned rather
          than read from a url that a stale link could carry. */}
      <Route path="new-invoice" element={<DocumentRoute forcedType="invoice" />} />
      <Route path=":id" element={<DocumentRoute />} />
    </Routes>
  );
}

export default DocumentsSurface;
export { Documents };

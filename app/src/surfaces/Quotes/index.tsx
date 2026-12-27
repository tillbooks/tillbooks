/**
 * Public entry point for the C02 Offerten surface, wired at `/quotes` in `router.tsx`: the list, and the page a quote is
 * written on (the same page as an invoice, `Documents/page`), under this address so that «Offerten» stays lit.
 */
import { Navigate, Route, Routes } from 'react-router-dom';

import { DocumentRoute } from '../Documents/DocumentDetail';
import { Quotes } from './Quotes';

export function QuotesSurface() {
  return (
    <Routes>
      <Route index element={<Quotes />} />
      <Route path="new" element={<DocumentRoute forcedType="quote" home="/quotes" />} />
      <Route path=":id" element={<DocumentRoute home="/quotes" />} />
      <Route path="*" element={<Navigate to="/quotes" replace />} />
    </Routes>
  );
}

export default QuotesSurface;
export { Quotes } from './Quotes';
export type { QuoteView } from './Quotes';

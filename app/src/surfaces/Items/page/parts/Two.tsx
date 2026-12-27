import type { ReactNode } from 'react';

/** A row's name with the fact that has no column of its own where the tab is tight. */
export function Two({ under, children }: { under: ReactNode; children: ReactNode }) {
  return under === '' ? (
    children
  ) : (
    <span className="ip-two">
      {children}
      <span>{under}</span>
    </span>
  );
}

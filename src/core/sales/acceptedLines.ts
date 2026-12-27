/**
 * What a customer accepted of a quote (C02 S5.5): every required line and the options they picked. `convertLineSet` takes the
 * lines of a conversion from here, `projectFromQuote` the net of a project. It imports nothing of the documents, so
 * the projects can read it without a circle.
 */

/** The picks a quote's acceptance stored (S5.5). NULL (accepted before S5a, or not accepted) is "none". */
export function acceptedSelectionOf(raw: string | null | undefined): { pickedOptions: number[] } {
  if (typeof raw !== 'string' || raw.length === 0) return { pickedOptions: [] };
  try {
    const parsed = JSON.parse(raw) as { pickedOptions?: unknown };
    const picked = Array.isArray(parsed.pickedOptions)
      ? parsed.pickedOptions.filter((p): p is number => Number.isInteger(p))
      : [];
    return { pickedOptions: picked };
  } catch {
    return { pickedOptions: [] };
  }
}

/** The accepted ones of a quote's lines. */
export function acceptedLinesOf<T extends { position: number; optional?: number | null }>(lines: readonly T[], selection: string | null | undefined): T[] {
  const picked = new Set(acceptedSelectionOf(selection).pickedOptions);
  return lines.filter((l) => l.optional !== 1 || picked.has(l.position));
}

/** A choice held with an entry, by id and by the words it was chosen under: it may have left the list since. */
export interface HeldChoice {
  id: string;
  label: string;
}

export const NO_CHOICE: HeldChoice = { id: '', label: '' };

type Options = { value: string; label: string }[];

/** The choice as it is held: with the words it stands under now. */
export const choiceFrom = (options: Options, id: string): HeldChoice => (id === '' ? NO_CHOICE : { id, label: options.find((o) => o.value === id)?.label ?? id });

/**
 * The options, and at the end the held choice when the list no longer offers it. It is never replaced by another one:
 * what was typed belongs to it, and the engine says why it does not take it any more.
 */
export const withHeldChoice = (options: Options, held: HeldChoice | null): Options =>
  held === null || held.id === '' || options.some((o) => o.value === held.id) ? options : [...options, { value: held.id, label: held.label }];

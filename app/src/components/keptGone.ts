import { createContext } from 'react';

/**
 * What a choice inside a kept entry says when its list no longer offers it. The form still holds the choice and sends it, so
 * the field never looks empty. Null outside such an entry: there a value without its option is a list still loading.
 */
export const KeptGone = createContext<string | null>(null);
